import { randomUUID } from "crypto";

import { In, type DataSource, type EntityManager } from "typeorm";

import { claim, leaseDuration, until, type Pool, type Capacity } from "./claims";
import { assertSession, dependencies, logicalKey, resolve } from "./dependencies";
import { clock, EMPTY_HEAD, identity, lockRun, type JobRun, type LockedJob } from "./job-lock";
import { leaseWhere, LIVE, lockLease, lockedOperation, type Lease } from "./lease";
import { AiOperationDependencyEntity, AiOperationEntity } from "./operation.entity";
import { saveProofs } from "./receipts";

import { afterPrimary } from "../../database/primary-key";

import { identityTransaction, transactionWithRetry } from "../../database/transaction-retry";

import { AiError } from "../ai.types";
import { artifactRows } from "../artifact/artifact-store";
import { appendChanges, type JobChange } from "../events/event-log";
import { operationOutcome, plan, ref, type OperationPlan, type Receipt, type Ref } from "../v2/contracts";
import { check, instant, uuid } from "../v2/schema";
import { checkWorkspace, type AiWorkspaceStore } from "../workspace/workspace-store";

type Status = AiOperationEntity["status"];
type Outcome = AiOperationEntity["outcome"];
type Failure = Exclude<Outcome, "success" | "deadline" | "cancelled">;
type Finish = {
  executionId?: string;
  output?: Ref;
  workspace?: Ref;
  receipts?: Receipt[];
};
const change = (row: AiOperationEntity, status: Status, outcome?: Outcome): JobChange => ({
  kind: "operation",
  operationId: row.id,
  operationKind: row.kind,
  status,
  ...(outcome ? { outcome } : {})
});

export const transitions: Record<Status, readonly Status[]> = {
  ready: ["claimed", "blocked", "expired", "cancelled"],
  claimed: ["running", "ready", "blocked", "failed", "cancelled", "expired"],
  running: ["completed", "ready", "blocked", "failed", "cancelled", "expired"],
  blocked: ["ready", "cancelled", "expired"],
  failed: [],
  completed: [],
  expired: [],
  cancelled: []
};

function fenced(manager: EntityManager, lease: Lease, row: AiOperationEntity, next: Status) {
  if (!transitions[row.status].includes(next)) throw new AiError("INVALID_OPERATION_TRANSITION");
  return manager
    .createQueryBuilder()
    .update(AiOperationEntity)
    .where({ ...leaseWhere(lease, manager), ...afterPrimary(manager, { status: row.status }) })
    .andWhere(LIVE);
}

function saved(affected: number) {
  if (affected !== 1) throw new AiError("OPERATION_LEASE_LOST");
}

export class AiOperationStore {
  constructor(
    private readonly db: DataSource,
    private readonly workspace: AiWorkspaceStore,
    private readonly capacity: Record<Pool, Capacity>
  ) {}

  async enqueue(
    run: JobRun,
    request: OperationPlan,
    callId?: string,
    beforeCreate?: (manager: EntityManager) => Promise<void>
  ) {
    const work = plan.parse(request);
    const key = logicalKey(work);
    check(work.jobId === run.jobId);
    return await identityTransaction(this.db, "READ COMMITTED", async manager => {
      const job = await lockRun(manager, run);
      const scope = identity(job);
      const prior = await manager.findOneBy(AiOperationEntity, { ...scope, logicalKey: key });
      if (prior)
        return {
          operation: await resolve(manager, prior, prior.status === "completed"),
          status: prior.status,
          outputArtifactId: prior.outputArtifactId
        };
      if ((job.head?.digest ?? EMPTY_HEAD) !== work.workspaceHead) throw new AiError("WORKSPACE_CONFLICT");
      const now = await clock(manager);
      const deadline = new Date(work.deadline);
      if (deadline <= now) throw new AiError("OPERATION_DEADLINE");
      await assertSession(manager, job, work.sessionId);
      await beforeCreate?.(manager);
      const tools = ["judge", "verify", "tool"] as const;
      if (
        work.kind !== "model" &&
        work.kind !== "search" &&
        work.kind !== "seal" &&
        work.kind !== "publish" &&
        (await manager.countBy(AiOperationEntity, { ...scope, kind: In(tools) })) >= work.limits.tools
      )
        throw new AiError("AI_TOOL_LIMIT");
      // Tool call identities are minted when the complete generation is persisted.
      if (callId !== undefined) check(work.kind === "tool" || work.kind === "judge");
      const id = callId === undefined ? randomUUID() : uuid.parse(callId);
      const row: AiOperationEntity = {
        id,
        ...scope,
        sessionId: work.sessionId ?? null,
        logicalKey: key,
        kind: work.kind,
        status: "ready",
        inputArtifactId: work.inputs[0]?.id ?? null,
        outputArtifactId: null,
        policyHash: work.policy,
        workspaceHead: work.workspaceHead,
        budget: { version: 1, node: work.node, limits: work.limits, inputs: work.inputs.length },
        nextEligibleAt: now,
        deadline,
        leaseOwner: null,
        leaseUntil: null,
        fence: "0",
        attempt: 0,
        executionId: null,
        generationId: null,
        outcome: null,
        createdAt: now,
        updatedAt: now,
        expiresAt: null
      };
      const edges = dependencies(id, work);
      await manager.insert(AiOperationEntity, row);
      if (edges.length) await manager.insert(AiOperationDependencyEntity, edges);
      const operation = await resolve(manager, row, false, edges);
      await appendChanges(manager, job, [change(row, "ready")], { now });
      return { operation, status: row.status, outputArtifactId: null };
    });
  }

  claim(pool: Pool, worker: string, leaseMs: number, eligible?: string[], startTokens?: ReadonlyMap<string, string>) {
    return claim(this.db, pool, this.capacity[pool], worker, leaseMs, eligible, startTokens);
  }

  async renew(lease: Lease, leaseMs: number) {
    return await transactionWithRetry(this.db, "READ COMMITTED", async manager => {
      await lockRun(manager, lease);
      const result = await manager
        .createQueryBuilder()
        .update(AiOperationEntity)
        .set({ leaseUntil: () => `GREATEST(leaseUntil, ${until()})`, updatedAt: () => "CURRENT_TIMESTAMP(3)" })
        .where(leaseWhere(lease, manager))
        .andWhere(LIVE)
        .setParameter("micros", leaseDuration.parse(leaseMs) * 1000)
        .execute();
      saved(result.affected);
      return (await lockedOperation(manager, lease)).leaseUntil;
    });
  }

  async start(lease: Lease, binding: { generationId?: string; executionId?: string } = {}) {
    return await transactionWithRetry(this.db, "READ COMMITTED", async manager => {
      const { job, row } = await lockLease(manager, lease);
      await assertSession(manager, job, row.sessionId);
      const operation = await resolve(manager, row);
      const generationId = binding.generationId === undefined ? row.generationId : uuid.parse(binding.generationId);
      if (
        binding.generationId &&
        !row.generationId &&
        (await manager.existsBy(AiOperationEntity, { ...identity(lease), generationId }))
      )
        throw new AiError("TURN_IDENTITY_CONFLICT");
      const executionId = binding.executionId === undefined ? row.executionId : uuid.parse(binding.executionId);
      check(
        !generationId ||
          (["model", "search"].includes(row.kind) && (!row.generationId || generationId === row.generationId))
      );
      check(
        !executionId ||
          (["judge", "verify"].includes(row.kind) && (!row.executionId || executionId === row.executionId))
      );
      const result = await fenced(manager, lease, row, "running")
        .set({ status: "running", generationId, executionId, outcome: null, updatedAt: () => "CURRENT_TIMESTAMP(3)" })
        .execute();
      saved(result.affected);
      await appendChanges(manager, job, [change(row, "running")]);
      return operation;
    });
  }

  async stop(lease: Lease, status: "ready" | "blocked" | "failed", reason: Failure, eligibleAt?: string) {
    check(["ready", "blocked", "failed"].includes(status));
    const outcome = operationOutcome.parse(reason);
    check(!["success", "deadline", "cancelled"].includes(outcome) && (reason !== "uncertain" || status === "blocked"));
    await transactionWithRetry(this.db, "READ COMMITTED", async manager => {
      const { job, row } = await lockLease(manager, lease);
      const nextEligibleAt = eligibleAt === undefined ? await clock(manager) : new Date(instant.parse(eligibleAt));
      if (status === "ready" && nextEligibleAt >= row.deadline) throw new AiError("OPERATION_DEADLINE");
      const result = await fenced(manager, lease, row, status)
        .set({
          status,
          outcome,
          leaseOwner: null,
          leaseUntil: null,
          nextEligibleAt,
          updatedAt: () => "CURRENT_TIMESTAMP(3)"
        })
        .execute();
      saved(result.affected);
      await appendChanges(manager, job, [change(row, status, outcome)]);
    });
  }

  async resume(run: JobRun, operationId: string, expected: Failure) {
    await transactionWithRetry(this.db, "READ COMMITTED", async manager => {
      const job = await lockRun(manager, run);
      const row = await manager.findOneBy(AiOperationEntity, {
        ...identity(job),
        id: uuid.parse(operationId),
        status: "blocked"
      });
      if (!row || row.outcome !== operationOutcome.parse(expected)) throw new AiError("INVALID_OPERATION_TRANSITION");
      await resolve(manager, row);
      const result = await manager
        .createQueryBuilder()
        .update(AiOperationEntity)
        .set({ status: "ready", nextEligibleAt: () => "CURRENT_TIMESTAMP(3)", updatedAt: () => "CURRENT_TIMESTAMP(3)" })
        .where({ id: row.id, ...afterPrimary(manager, { status: "blocked" }), fence: row.fence, outcome: expected })
        .andWhere("deadline > CURRENT_TIMESTAMP(3)")
        .execute();
      saved(result.affected);
      await appendChanges(manager, job, [change(row, "ready", expected)]);
    });
  }

  async expire(run: JobRun) {
    return await transactionWithRetry(this.db, "READ COMMITTED", async manager => {
      const job = await lockRun(manager, run);
      const rows = await manager
        .createQueryBuilder(AiOperationEntity, "op")
        .where({ ...identity(job), status: In(["ready", "claimed", "running", "blocked"]) })
        .andWhere("deadline <= CURRENT_TIMESTAMP(3)")
        .limit(256)
        .setLock("pessimistic_write")
        .getMany();
      if (!rows.length) return 0;
      await manager.update(
        AiOperationEntity,
        { id: In(rows.map(row => row.id)) },
        {
          status: "expired",
          outcome: "deadline",
          leaseOwner: null,
          leaseUntil: null,
          fence: () => "fence + 1",
          updatedAt: () => "CURRENT_TIMESTAMP(3)"
        }
      );
      await appendChanges(
        manager,
        job,
        rows.map(row => change(row, "expired", "deadline"))
      );
      return rows.length;
    });
  }

  async complete(lease: Lease, result: Finish = {}) {
    const candidate = result.workspace ? await this.workspace.candidate(lease, result.workspace) : null;
    return await transactionWithRetry(this.db, "READ COMMITTED", manager =>
      this.finish(manager, lease, result, candidate)
    );
  }

  async completeModel(lease: Lease, output: Ref, advance: (manager: EntityManager) => Promise<void>) {
    return await transactionWithRetry(this.db, "READ COMMITTED", async manager => {
      const { row } = await lockLease(manager, lease);
      check(row.kind === "model" && !!row.sessionId && !!row.generationId);
      await advance(manager);
      return await this.finish(manager, lease, { output }, null);
    });
  }

  /** Called inside the publisher's existing problem and authorization transaction, before any installation. */
  async publish<T>(manager: EntityManager, lease: Lease, install: (job: LockedJob) => Promise<T>) {
    const { job, row } = await lockLease(manager, lease);
    if (row.kind !== "publish" || row.status !== "running" || (job.head?.digest ?? EMPTY_HEAD) !== row.workspaceHead)
      throw new AiError("WORKSPACE_CONFLICT");
    await resolve(manager, row);
    const installed = await install(job);
    await this.finish(manager, lease, {}, null, true);
    return installed;
  }

  private async finish(
    manager: EntityManager,
    lease: Lease,
    result: Finish,
    candidate: Awaited<ReturnType<AiWorkspaceStore["candidate"]>> | null,
    publishing = false
  ) {
    const { job, row } = await lockLease(manager, lease);
    if ((row.kind === "publish") !== publishing) throw new AiError("INVALID_OPERATION_TRANSITION");
    await assertSession(manager, job, row.sessionId);
    const operation = await resolve(manager, row);
    const output = result.output ? ref.parse(result.output) : null;
    if (output) {
      const [file] = await artifactRows(manager, job, [output]);
      if (file.operationId !== row.id) throw new AiError("ARTIFACT_UNAVAILABLE");
    }
    if (candidate) await checkWorkspace(manager, job, row, candidate);
    if (publishing && (job.head?.digest ?? EMPTY_HEAD) !== row.workspaceHead) throw new AiError("WORKSPACE_CONFLICT");
    const executionId = result.executionId === undefined ? row.executionId : uuid.parse(result.executionId);
    check(
      !executionId || (["judge", "verify"].includes(row.kind) && (!row.executionId || row.executionId === executionId))
    );
    await saveProofs(manager, job, operation, output, result.receipts || []);
    const done = await fenced(manager, lease, row, "completed")
      .set({
        status: "completed",
        outcome: "success",
        outputArtifactId: output?.id ?? null,
        executionId,
        leaseOwner: null,
        leaseUntil: null,
        updatedAt: () => "CURRENT_TIMESTAMP(3)"
      })
      .execute();
    saved(done.affected);
    const changes = [change(row, "completed", "success")];
    if (candidate) changes.push({ kind: "workspace", revisionNumber: candidate.ref.revision });
    return await appendChanges(manager, job, changes, { workspace: candidate?.ref });
  }
}
