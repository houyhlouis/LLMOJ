import { randomUUID } from "crypto";

import { aiContractDigest } from "@libreoj/judge-protocol";
import type { DataSource, EntityManager } from "typeorm";

import type { ModelPolicy } from "./settings";

import { releaseArtifacts } from "../../file/object-deletion";

import type { FileService } from "../../file/file.service";
import type { AiExecutionService } from "../ai-execution.service";
import { currentAiRuntime, renewalError, withAiRuntime } from "../ai-runtime";
import type { AiJobEntity } from "../ai.entity";
import { AiError } from "../ai.types";
import { identityTransaction, transactionWithRetry } from "../../database/transaction-retry";
import { AiArtifactEntity } from "../artifact/artifact.entity";
import type { AiArtifactStore } from "../artifact/artifact-store";
import { activeNode } from "../graph/context";
import { LEASE_MS, ReadyQueue } from "../graph/queue";
import { assertSession } from "../operation/dependencies";
import { clock, identity, lockRun } from "../operation/job-lock";
import type { Lease } from "../operation/lease";
import { AiSessionEntity } from "../operation/operation.entity";
import type { AiOperationStore } from "../operation/operation-store";
import { limits, type Operation, type OperationPlan, type Ref } from "../v2/contracts";
import { check, uuid } from "../v2/schema";
import type { AiWorkspaceStore } from "../workspace/workspace-store";

export interface ModelServices {
  db: DataSource;
  job: AiJobEntity;
  artifacts: AiArtifactStore;
  workspace: AiWorkspaceStore;
  operations: AiOperationStore;
  execution: AiExecutionService;
  files: Pick<FileService, "deleteFile">;
  authorize: () => Promise<void>;
  beforeGeneration?: () => Promise<void>;
  judgeBatch?: { ids: readonly string[]; callId: string };
  mandatory?: {
    tools: number;
    cases: number;
    cpuMs: number;
    networkBytes: number;
    artifacts: number;
    storedBytes: number;
    quota: number;
  };
  reading?: string;
}

export interface ModelSession extends ModelServices {
  id: string;
  role: string;
  correction?: { name: string; ref: Ref };
  // Independent, single-turn submissions within a single author's budget.
  proposalOnly?: true;
}

export function scopeOf({ job }: ModelServices) {
  return { jobId: job.id, ownerId: job.ownerId, runToken: job.runToken };
}

export async function openSession(
  services: ModelServices,
  policy: ModelPolicy,
  bindingHash: string,
  model: string,
  ordinal: number
): Promise<ModelSession> {
  const { job, db } = services;
  const run = scopeOf(services);
  const budget = limits.parse(job.input.task.budget);
  const policyHash = aiContractDigest(policy);
  await services.authorize();
  const sessionId = await identityTransaction(db, "READ COMMITTED", async manager => {
    await lockRun(manager, run);
    const where = { ...identity(run), role: policy.role, ordinal };
    const prior = await manager.findOneBy(AiSessionEntity, where);
    if (prior) {
      await assertSession(manager, run, prior.id);
      check(prior.policyHash === policyHash && prior.bindingHash === bindingHash && prior.model === model);
      return prior.id;
    }
    const now = await clock(manager);
    const expiresAt = new Date(policy.startedAt + Math.min(budget.wallMs, policy.limits.wallSeconds * 1000));
    if (
      !(Number.isSafeInteger(ordinal) && ordinal > 0) ||
      !(expiresAt > now) ||
      (await manager.countBy(AiSessionEntity, identity(run))) >= Math.min(budget.sessions, policy.limits.sessions)
    )
      throw new AiError("AI_BUDGET_EXCEEDED");
    const spent = limits.parse({
      ...Object.fromEntries(Object.keys(budget).map(key => [key, 0])),
      version: 1,
      wallMs: 1
    });
    const id = randomUUID();
    await manager.insert(AiSessionEntity, {
      ...where,
      id,
      bindingHash,
      model,
      policyHash,
      capabilitiesHash: aiContractDigest(policy.proof ?? null),
      contextArtifactId: null,
      continuationArtifactId: null,
      budget,
      spent,
      status: "active",
      revision: 1,
      createdAt: now,
      updatedAt: now,
      expiresAt
    });
    return id;
  });
  return { ...services, id: sessionId, role: policy.role };
}

export async function loadSession(s: ModelSession) {
  await s.authorize();
  const scope = scopeOf(s);
  return await transactionWithRetry(s.db, "READ COMMITTED", async manager => {
    await lockRun(manager, scope);
    await assertSession(manager, scope, uuid.parse(s.id));
    const row = await manager.findOneBy(AiSessionEntity, { ...identity(scope), id: s.id });
    if (!row || row.role !== s.role) throw new AiError("PERMISSION_DENIED");
    return row;
  });
}

/** Releasing a session drops its private protocol state. The durable turn proposals remain available for review. */
export async function closeSession(s: ModelSession) {
  await s.authorize();
  const run = scopeOf(s);
  const cleanup = await transactionWithRetry(s.db, "READ COMMITTED", async manager => {
    await lockRun(manager, run);
    const where = { ...identity(run), id: s.id };
    const row = await manager.findOneBy(AiSessionEntity, where);
    if (!row || row.role !== s.role) throw new AiError("PERMISSION_DENIED");
    if (row.status !== "active") return null;
    const update = await manager.update(
      AiSessionEntity,
      { id: s.id, revision: row.revision },
      {
        revision: row.revision + 1,
        status: "closed",
        continuationArtifactId: null,
        updatedAt: await clock(manager)
      }
    );
    check(update.affected === 1);
    if (!row.continuationArtifactId) return null;
    const artifact = await manager.findOneBy(AiArtifactEntity, {
      ...identity(run),
      sessionId: s.id,
      id: row.continuationArtifactId,
      role: "context",
      visibility: "holdout",
      origin: "system"
    });
    if (!artifact) return null;
    check(!!artifact.expiresAt);
    await releaseArtifacts(manager, [artifact]);
    await manager.delete(AiArtifactEntity, { id: artifact.id });
    return await s.files.deleteFile(artifact.objectUuid, manager, true);
  });
  await cleanup?.().catch(() => undefined);
}

export async function sessionOperation<T>(
  s: ModelSession,
  plan: OperationPlan,
  signal: AbortSignal,
  ids: { callId?: string; generationId?: string; beforeCreate?: (manager: EntityManager) => Promise<void> },
  restore: (op: Operation, outputId: string) => Promise<T>,
  work: (lease: Lease, op: Operation, signal: AbortSignal) => Promise<T>
) {
  const { operations, job } = s;
  const run = scopeOf(s);
  check(plan.sessionId === s.id && plan.jobId === job.id);
  const { operation, status, outputArtifactId } = await operations.enqueue(run, plan, ids.callId, ids.beforeCreate);
  if (ids.callId && operation.id !== ids.callId) throw new AiError("TURN_IDENTITY_CONFLICT");
  if (status === "completed") return await restore(operation, outputArtifactId);
  if (status === "blocked") throw new AiError("PROVIDER_ACKNOWLEDGEMENT_UNKNOWN");
  if (!["claimed", "ready", "running"].includes(status)) throw new AiError("OPERATION_DEADLINE");
  const pool = plan.kind === "tool" ? "local" : plan.kind === "judge" ? "judge" : "model";
  const queue = ReadyQueue.for(s.db, operations, pool);
  const local = pool === "judge" && job.input.policy.execution === "local" ? job.id : undefined;
  const claim = await queue.take(operation.id, operation.deadline, signal, local);
  const { lease } = claim;
  const lost = new AbortController();
  const timer = setInterval(
    () => operations.renew(lease, LEASE_MS).catch(e => lost.abort(renewalError(e))),
    LEASE_MS / 3
  );
  timer.unref();
  try {
    check(lease.runToken === run.runToken && claim.operation.logicalKey === operation.logicalKey);
    const op = await operations.start(lease, { generationId: ids.generationId });
    const runtime = currentAiRuntime();
    const deadline = AbortSignal.timeout(Math.max(0, Date.parse(op.deadline) - Date.now()));
    const stop = AbortSignal.any([signal, lost.signal, deadline, ...(runtime?.signal ? [runtime.signal] : [])]);
    const active = async () => {
      stop.throwIfAborted();
      await s.authorize();
      await runtime?.checkActive?.();
      await operations.renew(lease, LEASE_MS);
      stop.throwIfAborted();
    };
    await active();
    const execute = () => work(lease, op, stop);
    return await activeNode.run({ lease, operation: op }, () =>
      runtime ? withAiRuntime({ ...runtime, signal: stop, checkActive: active }, execute) : execute()
    );
  } catch (error) {
    const uncertain =
      error instanceof AiError &&
      ["PROVIDER_ACKNOWLEDGEMENT_UNKNOWN", "PROVIDER_RESULT_UNRECOVERABLE", "DATABASE_CONFLICT_UNCERTAIN"].includes(
        error.code
      );
    await operations
      .stop(lease, uncertain ? "blocked" : "ready", uncertain ? "uncertain" : "inconclusive")
      .catch(() => undefined);
    throw error;
  } finally {
    clearInterval(timer);
    queue.release(local);
  }
}
