import {
  aiContractDigest,
  developmentMax,
  validDevelopment,
  type DevelopmentPlan,
  type DevelopmentProgram,
  type DevelopmentReport,
  type AiExecutionRecord
} from "@libreoj/judge-protocol";

import { names, type Check, type Evidence } from "./contract";

import { AiError } from "../ai.types";
import type { AiProblemSnapshot } from "../ai-artifact-publisher.service";
import { AiVerificationReceiptEntity } from "../ai-verification-receipt.entity";
import { aiRunProfiles } from "../ai-run-profiles";
import { currentAiRuntime } from "../ai-runtime";
import { configuredChecker } from "../ai-test-plan";
import type { NodeRunner, Use } from "../graph/runner";
import type { ModelServices } from "../model/session";
import { readProof } from "../operation/receipts";
import { dispatchDevelopment } from "../tools/development";
import { covered, interrupted, type CompilerExit } from "../tools/development-evidence";
import type { Receipt, Ref, Operation } from "../v2/contracts";
import { check } from "../v2/schema";

export function grading(
  snapshot: AiProblemSnapshot,
  whole: boolean
): ReturnType<typeof aiRunProfiles> & {
  checker: ReturnType<typeof configuredChecker>;
  stdFileIo?: { inputFilename: string; outputFilename: string };
} {
  const { timeLimit, memoryLimit, fileIo } = snapshot.judgeInfo;
  const io = fileIo ? { inputFilename: fileIo.inputFilename, outputFilename: fileIo.outputFilename } : undefined;
  const checker = configuredChecker({ action: "solve", id: "", state: {} }, snapshot);
  if (!checker || checker.type === "custom") throw new AiError("AI_HELPER_SETTINGS_UNSUPPORTED");
  return {
    checker,
    ...aiRunProfiles(
      snapshot.type,
      snapshot.judgeInfo,
      { timeLimitMs: timeLimit, memoryLimitMiB: memoryLimit },
      io,
      whole
    ),
    ...(io && { stdFileIo: io })
  };
}

export type RecordOfCheck = {
  version: 1;
  report: DevelopmentReport;
  builds: { role: string; key: string; passed: boolean; reused: boolean }[];
  failedBuild?: DevelopmentProgram;
  compiler?: CompilerExit;
  tokenIdentity?: boolean;
  runtime: AiExecutionRecord["runtime"];
  attempt: string;
  key: string;
  time: string;
};

function proof(op: Operation, plan: Check, record: RecordOfCheck, ref: Ref, profile: string): Receipt {
  const {
    report: { counts, status }
  } = record;
  const kind =
    plan.kind === "compile"
      ? "build"
      : plan.kind === "validate_cases"
        ? "legality"
        : plan.kind === "differential_test"
          ? "agreement"
          : plan.kind === "run_samples" && !plan.witness
            ? "samples"
            : "run";
  return {
    version: 1,
    operationId: op.id,
    attemptId: record.attempt,
    kind,
    subject: plan.sources.find(s => names[s.role] === record.failedBuild)?.ref ?? plan.subject.ref,
    basis: aiContractDigest([record.key, ref.digest, op.logicalKey]),
    profile,
    runtime: record.runtime,
    policy: op.policy,
    fresh: counts.cases > 0,
    outcome:
      interrupted(record.report, record.compiler) ||
      (status === "ok" &&
        plan.kind === "differential_test" &&
        !covered(record.report, plan.count, record.tokenIdentity))
        ? "inconclusive"
        : status === "ok"
          ? "pass"
          : status === "failed"
            ? "fail"
            : "inconclusive",
    counters: {
      builds: record.builds.length,
      cases: counts.cases,
      passed: counts.passed,
      launches: counts.launches,
      cpuMs: counts.cpuMs,
      bytes: counts.bytes,
      comparisons: counts.comparisons
    },
    evidence: ref,
    createdAt: record.time
  };
}

// A retained public sample is legal by identity. A replay must reject any different input before running the subject.
function exactSample(input: string) {
  const bytes = Buffer.from(input);
  if (bytes.length > 48000) throw new AiError("AI_TOOL_LIMIT");
  return `#include <iostream>\nint main(){const unsigned char a[]={${[...bytes, 0].join(
    ","
  )}};for(unsigned i=0;i+1<sizeof(a);++i)if(std::cin.get()!=a[i])return 1;return std::cin.get()!=EOF;}`;
}

export class Checks {
  constructor(
    private readonly s: ModelServices,
    private readonly runner: NodeRunner,
    private readonly snapshot: AiProblemSnapshot,
    private readonly progress: (step: string, count?: { completed: number; total: number }) => Promise<void>
  ) {}
  async test(head: string, plan: Check): Promise<Evidence> {
    const { job } = this.s;
    const { task } = job.input;
    const profile = grading(this.snapshot, !!job.state.wholeProgram);
    const profileHash = aiContractDigest(profile);
    check(task.policy.profiles === profileHash && plan.sources.some(s => s.ref.id === plan.subject.ref.id));
    const step =
      plan.phase === "replay"
        ? "replay"
        : plan.kind === "run_samples"
          ? "samples"
          : plan.kind === "validate_cases"
            ? "validate-inputs"
            : plan.kind === "differential_test"
              ? "differential"
              : "compile";
    const parents: Use[] = [
      { purpose: "source", input: { ref: task.source } },
      ...plan.sources.map(s => ({ purpose: "source" as const, input: { ref: s.ref } }))
    ];
    if (plan.witness) parents.push({ purpose: "evidence", input: { ref: plan.witness } });
    const basis = aiContractDigest([task.policy.verifier, profileHash, plan]);
    const node = {
      kind: "judge" as const,
      name: `check.${basis}`,
      basis,
      parents,
      head,
      role: "report" as const,
      origin: "judge" as const
    };
    await this.progress(step);
    const value = await this.runner.execute(node, async (lease, op) => {
      const programs: DevelopmentPlan["programs"] = {};
      for (const source of plan.sources) {
        // eslint-disable-next-line no-await-in-loop -- Preserve build order and bounded object reads.
        const { bytes, info } = await this.s.artifacts.read(lease, source.ref, "verifier");
        const role = names[source.role];
        const own = source.author === "owner";
        const visibility = own ? "holdout" : source.author === "solver" ? "development" : "independent";
        check(
          !programs[role] &&
            source.role === info.role &&
            info.visibility === visibility &&
            info.origin === (own ? "snapshot" : "model") &&
            bytes.length <= 262144
        );
        programs[role] = bytes.toString();
      }
      if (plan.kind === "replay_failure" && !programs.validator) {
        check(
          plan.cases.length === 1 &&
            this.snapshot.samples.some(
              s => s.inputData === plan.cases[0].input && s.outputData === plan.cases[0].expected
            )
        );
        programs.validator = exactSample(plan.cases[0].input);
      }
      const development: DevelopmentPlan = {
        version: 1,
        operationId: op.id,
        kind: plan.kind,
        programs,
        subject: names[plan.subject.role],
        cases: plan.cases,
        args: [],
        subtask: 1,
        first: plan.first ?? 1,
        count: plan.count,
        ...(plan.predicate && { predicate: plan.predicate }),
        limits: { ...developmentMax, wallMs: Math.min(developmentMax.wallMs, task.budget.wallMs) }
      };
      if (!validDevelopment(development)) throw new AiError("AI_TOOL_LIMIT");
      const request = {
        jobId: job.id,
        operation: "development",
        problemType: "Traditional",
        cases: [],
        buildReceipts: { version: 1 },
        ...profile,
        development
      };
      const { signal } = currentAiRuntime();
      const { report, execution, executionId, operationKey, compiler, tokenIdentity } = await dispatchDevelopment(
        this.s,
        request,
        signal
      );
      const failed = execution.builds.items.find(item => !item.binary);
      if (report.failure?.verdict === "compile" ? !failed || !programs[failed.role] : !!failed)
        throw new AiError("INVALID_SANDBOX_RESPONSE");
      const record: RecordOfCheck = {
        version: 1,
        report,
        compiler,
        tokenIdentity,
        builds: execution.builds.items.map(item => ({
          role: item.role,
          key: item.key,
          passed: !!item.binary,
          reused: item.reused
        })),
        failedBuild: failed?.role as DevelopmentProgram,
        key: operationKey,
        runtime: execution.runtime,
        attempt: execution.attemptId,
        time: execution.finishedAt
      };
      await this.s.authorize();
      signal.throwIfAborted();
      return {
        executionId,
        bytes: Buffer.from(JSON.stringify(record)),
        proofs: ref => [proof(op, plan, record, ref, profileHash)]
      };
    });
    const record: RecordOfCheck = JSON.parse(value.bytes.toString());
    const expected = proof(value.operation, plan, record, value.ref, profileHash);
    const stored = await this.s.db.manager.findOneBy(AiVerificationReceiptEntity, {
      jobId: job.id,
      operationId: value.operation.id,
      kind: `proof.${expected.kind}`,
      attemptId: record.attempt
    });
    if (
      !stored ||
      (stored.expiresAt && stored.expiresAt.getTime() <= Date.now()) ||
      aiContractDigest(readProof(stored)) !== aiContractDigest(expected)
    )
      throw new AiError("OPERATION_DEPENDENCY_CONFLICT");
    const { counts } = record.report;
    if (plan.kind !== "compile") await this.progress(step, { completed: counts.passed, total: plan.count });
    return {
      report: record.report,
      compiler: record.compiler,
      tokenIdentity: record.tokenIdentity,
      failedBuild: record.failedBuild,
      ref: value.ref,
      receipt: expected
    };
  }
}
