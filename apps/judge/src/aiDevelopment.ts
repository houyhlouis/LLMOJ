import fs from "fs";
import path from "path";

import {
  aiContractDigest,
  developmentDataBytes,
  parseAiExecutionProfiles,
  validDevelopment,
  validDevelopmentReport,
  type AiExecutionMeasure,
  type DevelopmentReport,
  type AiRuntimeIdentity
} from "@libreoj/judge-protocol";

import { developmentRuns } from "./aiBatch";
import { AiBuilds } from "./aiBuilds";
import { runtimeIdentity } from "./aiCheckpoint";
import { AiChecks } from "./aiChecks";
import { detailsOf } from "./aiFailure";
import { roleProfile } from "./aiProfile";
import { AiReceipts } from "./aiReceipts";
import type { Request } from "./aiRunner";
import { invocationId } from "./aiTelemetry";
import { currentCancelScope, withCancelScope } from "./cancelScope";
import config from "./config";

interface Sandbox {
  compile(source: string, role: string, directory: string, request: Request, builds: AiBuilds): Promise<string>;
  execute(directory: string, role: string, request: Request, input: Buffer, args: string[]): Promise<Buffer>;
  compare(
    directory: string,
    binaries: string,
    request: Request,
    input: Buffer,
    actual: Buffer,
    expected: Buffer,
    label: string,
    inProcess: () => void
  ): Promise<void>;
}
type Failure = DevelopmentReport["failure"];
class Limit extends Error {}

export function validateDevelopment(request: Request) {
  const profiles = parseAiExecutionProfiles(request.profiles);
  const allowed = [
    "operation",
    "operationKey",
    "jobId",
    "problemType",
    "requiredQualityPolicy",
    "requiredReceiptVersion",
    "cases",
    "profiles",
    "buildReceipts",
    "development",
    "checker",
    "stdTimeLimitMs",
    "stdMemoryLimitMiB",
    "timeLimitMs",
    "memoryLimitMiB",
    "stdFileIo"
  ];
  if (
    !profiles ||
    !profiles.roles.std ||
    request.problemType !== "Traditional" ||
    !request.buildReceipts ||
    !Array.isArray(request.cases) ||
    request.cases.length ||
    Object.keys(request).some(key => !allowed.includes(key)) ||
    !validDevelopment(request.development) ||
    profiles.roles.std.fileIo?.inputFilename !== request.stdFileIo?.inputFilename ||
    profiles.roles.std.fileIo?.outputFilename !== request.stdFileIo?.outputFilename
  )
    throw new Error("Invalid development operation");
  request.profiles = profiles;
  for (const role of Object.keys(request.development.programs)) roleProfile(profiles, role);
  request.stdTimeLimitMs = profiles.roles.std.timeLimitMs;
}

// A reduction is accepted only after rerunning the validator and the same predicate on the new bytes.
function* reductions(input: string) {
  const tokens = input.match(/\S+\s*/g) || [];
  for (let span = Math.floor(tokens.length / 2); span > 0; span = Math.floor(span / 2))
    for (let i = 0; i + span <= tokens.length; i += span)
      yield tokens
        .slice(0, i)
        .concat(tokens.slice(i + span))
        .join("");
  for (const match of input.matchAll(/-?[0-9]+/g)) {
    for (const replacement of ["0", "1"]) {
      const candidate = input.slice(0, match.index) + replacement + input.slice(match.index + match[0].length);
      if (candidate.length < input.length || (candidate.length === input.length && candidate < input)) yield candidate;
    }
  }
}

function text(bytes: Buffer) {
  if (!bytes || bytes.length > developmentDataBytes || !Buffer.from(bytes.toString()).equals(bytes)) throw new Limit();
  return bytes.toString();
}
function reason(error: unknown): Failure["verdict"] {
  const detail = detailsOf(error);
  if (!detail?.kind || ["infrastructure_error", "canceled"].includes(detail.kind)) throw error;
  if (detail.verdict === "TLE") return "time";
  if (detail.verdict === "MLE") return "memory";
  if (detail.verdict === "WA") return "mismatch";
  return "runtime";
}

export async function runDevelopment(request: Request, root: string, check: () => void, sandbox: Sandbox) {
  validateDevelopment(request);
  const started = Date.now();
  const p = request.development;
  const { limits, programs, subject, kind } = p;
  const runtime: AiRuntimeIdentity = await runtimeIdentity();
  const builds = await AiBuilds.create(request, runtime);
  const directory = await fs.promises.mkdtemp(path.join(root, ".development-"));
  const binaries = path.join(directory, "bin");
  // Force fresh diagnostic observations. No official confirmation set or credits enter this operation.
  const run: Request = {
    ...request,
    checkerCode: programs.checker,
    verification: { version: 1, task: request.operationKey }
  };
  const checks = new AiChecks(
    run,
    builds.report,
    runtime,
    new AiReceipts(config.dataStore, request.jobId),
    invocationId()
  );
  checks.phase = "diagnostic";
  const counts = {
    cases: 0,
    passed: 0,
    bytes: 0,
    distinct: 0,
    comparisons: 0,
    launches: 0,
    cpuMs: 0,
    wallMs: 0,
    maxMs: 0,
    medianMs: 0,
    p95Ms: 0,
    peakBytes: 0
  };
  const result: DevelopmentReport = {
    version: 1,
    phase: "development",
    plan: aiContractDigest(p),
    status: "ok",
    counts,
    generated: [],
    outputs: [],
    truncated: false
  };
  const distinct = new Set<string>();
  let compiler: AiExecutionMeasure;
  const times: number[] = [];
  let cpu = 0;
  const active = () => {
    check();
    counts.wallMs = Date.now() - started;
    counts.cpuMs = Math.ceil(cpu);
    if (counts.wallMs >= limits.wallMs || counts.bytes > limits.bytes || counts.cpuMs > limits.cpuMs) throw new Limit();
  };
  function reserve(bytes: number) {
    active();
    if (counts.cpuMs >= limits.cpuMs || counts.launches >= limits.launches || bytes + counts.bytes > limits.bytes)
      throw new Limit();
    counts.bytes += bytes;
    counts.launches++;
  }
  const measured = async <T>(work: () => Promise<T>, name: string) => {
    const start = checks.report.checks.length;
    try {
      return await work();
    } finally {
      const item = checks.report.checks[start];
      if (item) {
        cpu += item.timeMs || 0;
        if (item.inProcess) counts.launches--;
        counts.peakBytes = Math.max(counts.peakBytes, item.memoryBytes || 0);
        if (name === subject && item.timeMs !== undefined) times.push(Math.ceil(item.timeMs));
      }
      active();
    }
  };
  const execute = async (name: string, input: Buffer, args: string[] = []) => {
    reserve(input.length);
    const output = await measured(
      () => checks.run(name, input, args, () => sandbox.execute(binaries, name, run, input, args)),
      name
    );
    counts.bytes += output.length;
    active();
    return output;
  };
  const compare = async (input: Buffer, actual: Buffer, expected: Buffer) => {
    reserve(input.length + actual.length + expected.length);
    counts.comparisons++;
    await measured(
      () =>
        checks.compare(
          subject,
          input,
          actual,
          expected,
          programs["quality-oracle"] ? "candidate_oracle" : "official_sample",
          inProcess => sandbox.compare(directory, binaries, run, input, actual, expected, "development", inProcess)
        ),
      "checker"
    );
  };
  const test = async (data?: string, answer?: string): Promise<Failure> => {
    const index = counts.cases++;
    const coordinate = [String(p.subtask), String(p.first + index)];
    let stage: Failure["verdict"] = "generator";
    let expected = answer;
    let actual: string;
    try {
      if (data === undefined)
        data = text(
          await execute(
            programs.make ? "make" : "quality-small-make",
            Buffer.from(`${coordinate.join(" ")}\n`),
            kind === "stress_test" ? [...coordinate, ...p.args] : coordinate
          )
        );
      distinct.add(aiContractDigest(data.match(/\S+/g) ?? []));
      const input = Buffer.from(data);
      if (programs.validator && kind !== "run_program") {
        stage = "invalid";
        await execute("validator", input, coordinate);
      }
      if (kind === "generate_cases") {
        if (Buffer.byteLength(JSON.stringify([...result.generated, data])) > developmentDataBytes) throw new Limit();
        result.generated.push(data);
      } else if (kind !== "validate_cases") {
        if (kind === "differential_test" || (p.predicate && programs["quality-oracle"] && expected === undefined)) {
          stage = "oracle";
          expected = text(await execute("quality-oracle", input));
        }
        stage = "runtime";
        const output = text(await execute(subject, input, kind === "run_program" ? p.args : []));
        if (kind === "run_program") {
          if (Buffer.byteLength(JSON.stringify([...result.outputs, output])) <= developmentDataBytes)
            result.outputs.push(output);
          else result.truncated = true;
        } else if (expected !== undefined) {
          actual = output;
          await compare(input, Buffer.from(actual), Buffer.from(expected));
        }
      }
      counts.passed++;
      return undefined;
    } catch (error) {
      const verdict = reason(error);
      return { index, verdict: stage === "runtime" ? verdict : stage, input: data ?? "", expected, actual };
    }
  };
  const work = async () => {
    await fs.promises.mkdir(binaries, { mode: 0o755 });
    for (const [name, source] of Object.entries(programs)) {
      reserve(Buffer.byteLength(source));
      try {
        await sandbox.compile(source, name, binaries, run, builds);
      } catch (error) {
        const detail = detailsOf(error);
        if (
          detail?.caseOrigin !== "program_source" ||
          !detail.execution ||
          !["compile_error", "infrastructure_error"].includes(detail.kind)
        )
          throw error;
        compiler = detail.execution;
        result.status = detail.kind === "compile_error" ? "failed" : "unreproduced";
        result.failure = { index: 0, input: "", verdict: "compile", diagnostic: String(error.message).slice(0, 1024) };
      } finally {
        const item = builds.report.items.at(-1);
        if (item?.reused) counts.launches--;
        cpu += item?.timeMs || 0;
        active();
      }
      if (result.failure) return;
    }
    if (kind === "compile") return;
    if (kind === "minimize_failure" || kind === "replay_failure") {
      const original = p.cases[0];
      let best = await test(original.input, original.expected);
      if (kind === "replay_failure") {
        for (let i = 1; i < p.count; i++) {
          const again = await test(original.input, original.expected);
          if (again?.verdict !== best?.verdict) {
            result.status = "unstable";
            result.failure = best || again;
            return;
          }
        }
        if (!best) return;
      }
      if (best?.verdict !== p.predicate) {
        result.status = "unreproduced";
        result.failure = best;
        return;
      }
      result.status = "failed";
      result.failure = best;
      if (kind === "minimize_failure") {
        while (counts.cases < p.count) {
          let smaller = false;
          for (const candidate of reductions(best.input)) {
            if (counts.cases >= p.count) break;
            const observed = await test(candidate);
            if (observed?.verdict === p.predicate) {
              smaller = true;
              best = observed;
              result.failure = observed;
              break;
            }
          }
          if (!smaller) break;
        }
      }
      return;
    }
    for (let i = 0; i < p.count; i++) {
      // One lane ensures the first failure stops further launches, even on a multi-slot worker.
      const [failure] = await developmentRuns([() => test(p.cases[i]?.input, p.cases[i]?.expected)]);
      if (failure) {
        result.failure = failure;
        result.status = "failed";
        return;
      }
    }
  };
  const parent = currentCancelScope();
  const timeout = AbortSignal.timeout(Math.max(1, limits.wallMs - (Date.now() - started)));
  try {
    await withCancelScope(
      {
        isCanceled: () => timeout.aborted || !!parent?.isCanceled(),
        error: () => (timeout.aborted ? new Limit() : parent.error()),
        onCancel: fn => {
          const off = parent?.onCancel(fn);
          timeout.addEventListener("abort", fn, { once: true });
          if (timeout.aborted) fn();
          return () => {
            off?.();
            timeout.removeEventListener("abort", fn);
          };
        }
      },
      work
    );
    active();
  } catch (error) {
    check();
    if (!(error instanceof Limit) && !timeout.aborted) throw error;
    result.status = "limit";
    result.truncated = true;
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
  counts.distinct = distinct.size;
  times.sort((a, b) => a - b);
  counts.maxMs = times.at(-1) || 0;
  counts.medianMs = times[Math.floor(times.length / 2)] || 0;
  counts.p95Ms = times[Math.ceil(times.length * 0.95) - 1] || 0;
  if (result.failure && Buffer.byteLength(JSON.stringify(result)) > developmentDataBytes) {
    delete result.failure.expected;
    delete result.failure.actual;
    result.truncated = true;
  }
  if (!validDevelopmentReport(p, result)) throw new Error("Invalid development report");
  return {
    development: result,
    validation: {
      profiles: aiContractDigest(request.profiles),
      inputIdentity: "tokens",
      ...(compiler && { compiler })
    },
    details: {
      runtime,
      startedAt: new Date(started).toISOString(),
      builds: builds.report,
      work: { freshBuilds: builds.fresh, freshSeeds: 0 },
      reuse: { builds: builds.reused, inputs: 0 }
    }
  };
}
