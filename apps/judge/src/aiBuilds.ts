import crypto from "crypto";
import fs from "fs";
import path from "path";

import {
  AI_EXECUTION_PROTOCOL_VERSION,
  aiAbiProbe,
  aiBuildSubject,
  aiContractDigest,
  type AiBuildReport,
  type AiBuildSubject,
  type AiRuntimeIdentity
} from "@libreoj/judge-protocol";

import { buildKey, JobBuilds } from "./aiCheckpoint";
import { roleProfile } from "./aiProfile";
import type { Request } from "./aiRunner";
import { timed } from "./aiTelemetry";
import { currentCancelScope, runInTurn, withCancelScope } from "./cancelScope";

// A control panel can run the oracle in an alternative slot. In a
// single-source batch build neither the slot nor its execution limits
// enter the compiler. Keep both in the logical receipt and every run key.
function executableKey(request: Request, subject: AiBuildSubject, key: string) {
  const abi = request.taskContract?.interface;
  if (
    request.problemType !== "Traditional" ||
    request.protocol ||
    request.graderCode ||
    (request.taskContract && request.taskContract.mode !== "batch") ||
    abi?.headers.length ||
    abi?.functions.length ||
    Object.keys(request.extraSourceFiles || {}).length
  )
    return key;
  const { profile, dependencies, role } = subject;
  const solution = role === "quality-oracle" || /^quality-(alt|challenge)-/.test(role);
  // Use the ordinary std cache address when nothing is mounted. Preserve
  // every actual compiler option, including the testlib and link settings.
  if (solution && request.profiles.roles.std) {
    const { timeLimitMs, memoryLimitMiB, extraSources } = request.profiles.roles.std;
    return aiContractDigest({
      ...subject,
      role: "std",
      dependencies: { ...dependencies, abi: null, headers: extraSources ? {} : null },
      profile: { ...profile, extraSources, timeLimitMs, memoryLimitMiB }
    });
  }
  return dependencies.abi ? aiContractDigest({ ...subject, dependencies: { ...dependencies, abi: null } }) : key;
}

const digest = (data: Buffer) => crypto.createHash("sha256").update(data).digest("hex");

export function validateBuildPolicy(request: Request) {
  const policy = request.buildReceipts;
  if (policy === undefined) return;
  if (
    policy?.version !== 1 ||
    !request.operationKey ||
    !request.profiles ||
    Object.keys(policy).some(key => !["version", "admission", "challenges"].includes(key))
  )
    throw new Error("Invalid build policy");
  const { replay } = request;
  if (
    policy.admission !== undefined &&
    (policy.admission !== true ||
      request.operation !== "replay" ||
      replay?.check !== "compile" ||
      replay.repeat !== 1 ||
      Object.keys(replay.programs || {}).length !== 1 ||
      Object.keys(replay.files || {}).length !== 0)
  )
    throw new Error("Invalid build admission");
  const { challenges } = policy;
  if (
    challenges !== undefined &&
    (request.operation !== "qualify" ||
      !Array.isArray(challenges) ||
      challenges.length !== request.quality?.challenges?.length ||
      new Set(challenges).size !== challenges.length ||
      challenges.some(index => !Number.isInteger(index) || index < 0 || index >= 4))
  )
    throw new Error("Invalid challenge roles");
}

// Different remote assignments can need the same job's binary concurrently.
// A waiter checks the file itself. A failed or canceled owner cannot poison it.
interface PendingBuild {
  turn: Promise<void>;
  callers: Set<() => boolean>;
  listeners: Set<() => void>;
}
const pending = new Map<string, PendingBuild>();
async function serialized<T>(key: string, work: () => Promise<T>) {
  const scope = currentCancelScope();
  if (scope?.isCanceled()) throw scope.error();
  const build: PendingBuild = pending.get(key) || { turn: Promise.resolve(), callers: new Set(), listeners: new Set() };
  pending.set(key, build);
  // Each assignment can leave independently. Stop the compiler only when
  // no one is waiting for this job's binary, including the original caller.
  const live = () => !scope?.isCanceled();
  build.callers.add(live);
  const leave = () => {
    if (!build.callers.delete(live) || build.callers.size) return;
    pending.delete(key);
    for (const stop of build.listeners) stop();
  };
  const off = scope?.onCancel(leave);
  const enqueue = (run: () => Promise<T | void>) => {
    const result = build.turn.then(run);
    build.turn = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  };
  try {
    if (!scope) return (await enqueue(work)) as T;
    const isCanceled = () => ![...build.callers].some(wanted => wanted());
    const result = await runInTurn(enqueue, scope, () =>
      withCancelScope(
        {
          isCanceled,
          error: scope.error,
          onCancel(stop) {
            if (isCanceled()) stop();
            else build.listeners.add(stop);
            return () => build.listeners.delete(stop);
          }
        },
        work
      )
    );
    if (scope.isCanceled()) throw scope.error();
    return result;
  } finally {
    off?.();
    leave();
  }
}

export type AiCompiler = (
  testlib: Buffer,
  record: (result: { time: number; memory: number }) => void
) => Promise<Buffer>;

/** One operation's builds. The job store holds binaries, never an assertion from the backend. */
export class AiBuilds extends JobBuilds {
  readonly report?: AiBuildReport;
  private publication?: AiBuildReport;

  private constructor(
    private readonly request: Request,
    private readonly runtime: AiRuntimeIdentity,
    private readonly testlib: Buffer
  ) {
    super(request.jobId, !!request.buildReceipts || !!request.buildDependencies || request.sharedQualification === 1);
    if (request.buildReceipts)
      this.report = {
        version: 1,
        operationKey: request.operationKey,
        testlib: testlib ? digest(testlib) : null,
        items: []
      };
  }

  static async create(request: Request, runtime: AiRuntimeIdentity) {
    // Hash and install the same bytes even across a concurrent installation change.
    const testlib = Object.values(request.profiles.roles).some(profile => profile.testlib)
      ? await fs.promises.readFile(path.resolve(__dirname, "../vendor/testlib/testlib.h"))
      : null;
    return new AiBuilds(request, runtime, testlib);
  }

  // The publication checks use the same captured testlib and runtime.
  companion(request: Request) {
    const companion = new AiBuilds(request, this.runtime, this.testlib);
    this.publication = companion.report;
    return companion;
  }

  // Each AiChecks retains its own executable map throughout the run.
  // Combine the independent builds only in the outgoing report.
  completedReport(): AiBuildReport {
    if (!this.publication) return this.report;
    const items = [...this.report.items];
    for (const role of ["make", "validator"]) {
      const item = this.publication.items.find(entry => entry.role === role);
      if (item) items.push({ ...item, selfEval: true });
    }
    return { ...this.report, items };
  }

  async prepare(name: string, source: string, compile: AiCompiler, install: (binary: Buffer) => Promise<void>) {
    const { request, report, runtime } = this;
    const profile = roleProfile(request.profiles, name);
    const subject =
      report && aiBuildSubject(request, name, source, runtime, AI_EXECUTION_PROTOCOL_VERSION, report.testlib);
    const key = subject
      ? aiContractDigest(subject)
      : buildKey(
          {
            source,
            options: profile.compileAndRunOptions,
            testlib: profile.testlib,
            extraSources: profile.extraSources
              ? {
                  ...request.extraSourceFiles,
                  ...(name === "std" && request.graderCode && request.taskContract
                    ? { "__abi.cpp": aiAbiProbe(request.taskContract.interface) }
                    : {})
                }
              : null,
            grader: name === "std" ? request.graderCode || null : null,
            runtime
          },
          this.verified || profile.wholeProgram || profile.selfEvalLinkFlags
            ? { role: name, profile, contract: AI_EXECUTION_PROTOCOL_VERSION }
            : undefined
        );
    const cacheKey = subject ? executableKey(request, subject, key) : key;
    const diagnostic =
      request.operation === "replay" && request.replay.check === "compile" && !request.buildReceipts?.admission;
    const caller = currentCancelScope();
    const work = async () => {
      const kept = diagnostic ? null : await this.take(cacheKey);
      let binary = kept;
      let binaryDigest: string;
      let steps = 0;
      let time = 0;
      let memoryBytes = 0;
      try {
        if (kept) await timed("reusedBuild", () => install(kept));
        else {
          await timed("freshBuild", async () => {
            binary = await compile(this.testlib, result => {
              if (steps === 0) this.fresh++;
              steps++;
              time += result.time;
              memoryBytes = Math.max(memoryBytes, result.memory);
            });
            if (!caller?.isCanceled()) await install(binary);
            const scope = currentCancelScope();
            if (scope?.isCanceled()) throw scope.error();
            if (!diagnostic) await this.keep(cacheKey, binary, scope?.isCanceled);
          });
        }
      } finally {
        if (report && (kept || steps)) {
          binaryDigest = binary ? digest(binary) : null;
          report.items.push({
            role: subject.role,
            key,
            binary: binaryDigest,
            reused: !!kept,
            steps,
            timeMs: time / 1e6,
            memoryBytes
          });
        }
      }
      // Downstream evidence also depends on the actual executable bytes.
      return report ? aiContractDigest({ key, binary: binaryDigest }) : key;
    };
    return diagnostic ? await work() : await serialized(request.jobId.toLowerCase() + cacheKey, work);
  }
}
