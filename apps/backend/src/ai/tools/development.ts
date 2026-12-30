import { createHash } from "crypto";

import {
  aiCompilerDiagnostic,
  aiContractDigest,
  developmentDataBytes,
  type DevelopmentPlan,
  type DevelopmentReport,
  validDevelopmentReport
} from "@libreoj/judge-protocol";
import type { EntityManager } from "typeorm";

import { compilerExit, type CompilerExit } from "./development-evidence";

import { transactionWithRetry } from "../../database/transaction-retry";
import { AiError } from "../ai.types";
import { AiArtifactEntity } from "../artifact/artifact.entity";
import { toArtifact } from "../artifact/artifact-store";
import { currentExecution, aiOperationKey } from "../ai-operation";
import { currentAiRuntime } from "../ai-runtime";
import { currentNode } from "../graph/context";
import { runOperation } from "../graph/execution-port";
import type { ModelServices } from "../model/session";
import { identity } from "../operation/job-lock";
import { lockLease } from "../operation/lease";
import { AiOperationEntity } from "../operation/operation.entity";
import { check } from "../v2/schema";
import type { Ref } from "../v2/contracts";
import type { AiExecutionService } from "../ai-execution.service";

type Request = Parameters<AiExecutionService["run"]>[1] & { development: DevelopmentPlan };
type Usage = Pick<DevelopmentReport["counts"], "cases" | "bytes" | "cpuMs" | "launches" | "wallMs" | "comparisons">;
export interface Allocation {
  digest: string;
  limits: DevelopmentPlan["limits"];
  transfer: number;
  settled?: { ref: Ref; usage: Usage };
}

type Budget = AiOperationEntity["budget"]["limits"];

function available(budget: Budget, rows: Allocation[], hold?: ModelServices["mandatory"]) {
  let cpuMs = budget.cpuMs - (hold?.cpuMs ?? 0);
  let cases = budget.cases - (hold?.cases ?? 0);
  let networkBytes = budget.networkBytes - (hold?.networkBytes ?? 0);
  for (const prior of rows) {
    const used = prior.settled?.usage ?? prior.limits;
    cpuMs -= used.cpuMs;
    cases -= used.cases;
    networkBytes -= prior.transfer + used.bytes;
  }
  return { cpuMs, cases, networkBytes };
}

// Runs under the enqueue job lock, only for a new recovery. Never compete with a sibling still allocating.
export async function recoveryFits(m: EntityManager, s: ModelServices, callId: string, outputs: number) {
  const hold = s.mandatory;
  if (!hold) return true;
  const scope = { jobId: s.job.id, ownerId: s.job.ownerId };
  const { budget } = s.job.input.task;
  const ops = (await m.findBy(AiOperationEntity, scope)).filter(o => ["judge", "tool", "verify"].includes(o.kind));
  const original = ops.find(o => o.id === callId)?.budget.development;
  if (
    !original?.settled ||
    ops.length + hold.tools >= budget.tools ||
    ops.some(o => o.status !== "completed") ||
    s.judgeBatch?.ids.some(id => !ops.some(o => o.id === id))
  )
    return false;
  const left = available(
    budget,
    ops.flatMap(o => o.budget.development ?? []),
    hold
  );
  if (left.cpuMs < 1 || left.cases < original.limits.cases || left.networkBytes <= 2 * original.transfer) return false;
  const { used, count } = await m
    .createQueryBuilder(AiArtifactEntity, "a")
    .select("COALESCE(SUM(a.size), 0)", "used")
    .addSelect("COUNT(*)", "count")
    .where(scope)
    .getRawOne();
  // A retry writes a physical report, experiment evidence, the paired result and any returned handles.
  return (
    Number(count) + hold.artifacts + 3 + outputs <= budget.artifacts &&
    Number(used) + hold.storedBytes + 8 * developmentDataBytes <= hold.quota
  );
}

export function allocate(
  request: DevelopmentPlan,
  transfer: number,
  budget: Budget,
  rows: Allocation[],
  parallel = 1,
  hold?: ModelServices["mandatory"]
) {
  const limits = { ...request.limits };
  const { cpuMs, cases, networkBytes } = available(budget, rows, hold);
  // The remaining budget is shared by calls that have not reserved yet.
  limits.cpuMs = Math.min(limits.cpuMs, Math.floor(cpuMs / parallel));
  limits.bytes = Math.min(limits.bytes, Math.floor(networkBytes / parallel) - transfer);
  limits.cases = Math.min(limits.cases, cases, request.count);
  if (limits.cpuMs < 1 || limits.bytes < 1 || limits.cases < request.count) throw new AiError("AI_BUDGET_EXCEEDED");
  return limits;
}

/** Reserve against all outstanding judge work under the same job lock. Reclaims reuse the original wire limits. */
async function reserve(s: ModelServices, request: Request) {
  const lease = currentNode()?.lease;
  if (!lease || lease.jobId !== s.job.id || lease.ownerId !== s.job.ownerId || lease.runToken !== s.job.runToken)
    throw new AiError("OPERATION_LEASE_LOST");
  const digest = aiContractDigest(request);
  return await transactionWithRetry(s.db, undefined, async m => {
    const { row } = await lockLease(m, lease);
    check(row.id === request.development.operationId && row.kind === "judge" && row.status === "running");
    if (row.budget.development) {
      check(row.budget.development.digest === digest);
      return row.budget.development;
    }
    const attempts = await m.findBy(AiOperationEntity, { ...identity(lease), kind: "judge" });
    const transfer = Buffer.byteLength(JSON.stringify(request));
    const pending = new Set(s.judgeBatch?.ids);
    for (const op of attempts) if (op.budget.development) pending.delete(op.id);
    const callId = s.judgeBatch?.callId ?? row.id;
    pending.add(callId);
    const limits = allocate(
      request.development,
      transfer,
      row.budget.limits,
      attempts.flatMap(op => (op.budget.development ? [op.budget.development] : [])),
      pending.size,
      row.budget.node.startsWith("recovery.") ? s.mandatory : undefined
    );
    if (callId !== row.id) {
      // A recovery of the same call may overlap another recovery. Keep its original cap.
      const original = attempts.find(op => op.id === callId)?.budget.development;
      check(original?.settled);
      limits.cpuMs = Math.min(limits.cpuMs, original.limits.cpuMs);
      limits.bytes = Math.min(limits.bytes, original.limits.bytes);
    }
    const allocation: Allocation = { digest, limits, transfer };
    const update = await m.update(
      AiOperationEntity,
      { id: row.id },
      {
        budget: { ...row.budget, development: allocation }
      }
    );
    check(update.affected === 1);
    return allocation;
  });
}

type Saved = {
  version: 1;
  operationKey: string;
  executionId: string;
  execution: NonNullable<ReturnType<typeof currentExecution>>;
  report: DevelopmentReport;
  compiler?: CompilerExit;
  tokenIdentity?: boolean;
};

// Development jobs accept standalone programs only. Project even previously
// stored reports before handing diagnostics to a tool, author or progress view.
export function visibleReport(report: DevelopmentReport): DevelopmentReport {
  const { failure } = report;
  if (failure?.verdict !== "compile" || !failure.diagnostic) return report;
  return { ...report, failure: { ...failure, diagnostic: aiCompilerDiagnostic(failure.diagnostic) } };
}

export async function dispatchDevelopment(s: ModelServices, original: Request, signal: AbortSignal) {
  const { job } = s;
  const runtime = currentAiRuntime();
  const active = async () => {
    signal.throwIfAborted();
    await s.authorize();
    await runtime?.checkActive?.();
    signal.throwIfAborted();
  };
  await active();
  const allocation = await reserve(s, original);
  const development: DevelopmentPlan = {
    ...original.development,
    limits: allocation.limits
  };
  const request = { ...original, development };
  const { lease } = currentNode();
  const key = aiOperationKey(job.id, request);
  let saved: Saved;
  const physical = `physical.${lease.operationId}`;
  const recorded = await s.db.manager.findOneBy(AiArtifactEntity, {
    ...identity(lease),
    operationId: lease.operationId,
    role: "report",
    origin: "judge",
    visibility: "holdout",
    nameHash: createHash("sha256").update(physical).digest("hex")
  });
  if (allocation.settled && recorded?.id !== allocation.settled.ref.id) throw new AiError("ARTIFACT_UNAVAILABLE");
  if (recorded) {
    const { bytes, info } = await s.artifacts.read(lease, toArtifact(recorded).ref, "verifier");
    check(info.origin === "judge" && info.visibility === "holdout" && info.role === "report");
    saved = JSON.parse(bytes.toString());
  } else {
    if (job.input.policy?.engine === "hybrid" && s.execution.mode(job.id) !== job.input.policy.execution)
      throw new AiError("AI_CAPABILITY_UNSUPPORTED");
    await active();
    const response = await runOperation(s.execution, s.db, job, request, active, active);
    const execution = currentExecution(response);
    if (!execution || response.files?.length || response.validation?.profiles !== aiContractDigest(request.profiles))
      throw new AiError("INVALID_SANDBOX_RESPONSE");
    saved = {
      version: 1,
      executionId: response.operation.task ?? execution.attemptId,
      operationKey: response.operation.key,
      execution,
      compiler: compilerExit(response.validation.compiler),
      tokenIdentity: response.validation.inputIdentity === "tokens",
      report: response.development
    };
  }
  const { execution, report } = saved;
  if (
    saved.version !== 1 ||
    !execution?.builds ||
    execution.verification ||
    !validDevelopmentReport(development, report) ||
    saved.operationKey !== key ||
    execution.builds.operationKey !== key ||
    (report.status === "ok" &&
      (["run_samples", "differential_test"].includes(development.kind) ||
        (development.kind === "replay_failure" &&
          (development.cases[0].expected !== undefined || development.programs["quality-oracle"]))) &&
      (report.counts.comparisons !== development.count || !report.counts.distinct))
  )
    throw new AiError("INVALID_SANDBOX_RESPONSE");
  if (!allocation.settled) {
    // Retain the validated response independently of collection and workspace effects.
    const { ref } = recorded
      ? toArtifact(recorded)
      : await s.artifacts.put(
          lease,
          {
            name: physical,
            origin: "judge",
            role: "report",
            parents: [],
            visibility: "holdout",
            expiresAt: null
          },
          Buffer.from(JSON.stringify(saved))
        );
    const { cases, bytes, cpuMs, launches, wallMs, comparisons } = report.counts;
    // A returned failure consumed resources too. A lost or invalid report
    // has no trustworthy counters, so its original hold remains in force.
    const usage = { cases, bytes, cpuMs, launches, wallMs, comparisons };
    await transactionWithRetry(s.db, undefined, async m => {
      const { row } = await lockLease(m, lease);
      check(row.budget.development?.digest === allocation.digest && !row.budget.development.settled);
      const update = await m.update(
        AiOperationEntity,
        { id: row.id },
        {
          budget: { ...row.budget, development: { ...allocation, settled: { ref, usage } } }
        }
      );
      check(update.affected === 1);
    });
  }
  await active();
  return { ...saved, report: visibleReport(saved.report) };
}
