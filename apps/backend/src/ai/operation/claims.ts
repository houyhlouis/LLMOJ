import { aiContractDigest } from "@libreoj/judge-protocol";
import type { DataSource, EntityManager } from "typeorm";

import { assertSession, resolve } from "./dependencies";
import { identity, lockJob } from "./job-lock";
import type { Lease } from "./lease";
import { AiOperationDependencyEntity, AiOperationEntity } from "./operation.entity";

import { transactionWithRetry } from "../../database/transaction-retry";

import { AiJobEntity } from "../ai.entity";
import { AiError } from "../ai.types";
import { appendChanges } from "../events/event-log";
import { AiJobEventEntity } from "../observability/ai-job-event.entity";
import type { Operation } from "../v2/contracts";
import { integer, uuid } from "../v2/schema";

const pools = {
  model: ["model", "search"],
  judge: ["judge", "verify"],
  local: ["tool", "seal", "publish"]
} satisfies Record<string, Operation["kind"][]>;
export type Pool = keyof typeof pools;
export interface Capacity {
  slots: number;
  perOwner: number;
}
export interface Claim {
  lease: Lease;
  operation: Operation;
  started: boolean;
  recovery: boolean;
  previousStatus: AiOperationEntity["status"];
  outcome: AiOperationEntity["outcome"];
  executionId: string | null;
  generationId: string | null;
}

export const leaseDuration = integer(1, 3600000);
export const until = () => "LEAST(deadline, TIMESTAMPADD(MICROSECOND, :micros, CURRENT_TIMESTAMP(3)))";

const runnable = `((op.status='ready' AND op.nextEligibleAt <= CURRENT_TIMESTAMP(3))
  OR (op.status IN ('claimed','running') AND op.leaseUntil <= CURRENT_TIMESTAMP(3)))
  AND op.deadline > CURRENT_TIMESTAMP(3)`;

/** The pool lock covers only admission through COMMIT. No work, recovery or renewal holds it. */
export async function claim(
  db: DataSource,
  pool: Pool,
  capacity: Capacity,
  worker: string,
  duration: number,
  eligible?: string[],
  startTokens?: ReadonlyMap<string, string>
): Promise<Claim | null> {
  const kinds = pools[pool];
  if (eligible && !eligible.length) return null;
  const leaseOwner = uuid.parse(worker);
  const micros = leaseDuration.parse(duration) * 1000;
  const slots = integer(1).parse(capacity.slots);
  const perOwner = integer(1).parse(capacity.perOwner);
  const table = (entity: typeof AiOperationEntity | typeof AiJobEntity | typeof AiOperationDependencyEntity) =>
    db.driver.escape(db.getMetadata(entity).tableName);
  const operations = table(AiOperationEntity);
  const jobs = table(AiJobEntity);
  const edges = table(AiOperationDependencyEntity);
  const events = db.driver.escape(db.getMetadata(AiJobEventEntity).tableName);
  const key = aiContractDigest(["ai-operation", db.options.database, operations, pool]);
  const runner = db.createQueryRunner();
  await runner.connect();
  try {
    const [lock] = await runner.query("SELECT GET_LOCK(?, 2) AS acquired", [key]);
    if (Number(lock.acquired) !== 1) return null;
    try {
      // Rank under the same connection's pool lock, before opening a transaction.
      // A repeatable-read snapshot taken by the ranking query can otherwise be
      // stale by the time another progress writer lets us lock this job (1020).
      // Only this pool's claimant can increase the number of live leases.
      const [{ active }] = await runner.query(
        `SELECT COUNT(*) AS active FROM ${operations}
          WHERE kind IN (?) AND status IN ('claimed','running') AND leaseUntil > CURRENT_TIMESTAMP(3)`,
        [kinds]
      );
      if (Number(active) >= slots) return null;
      // Live counts are bounded by pool capacity. Fairness across coordinators uses a
      // bounded primary-key tail of the event log, independent of operation retention.
      const [next] = await runner.query(
        `SELECT op.id, op.jobId, op.ownerId FROM ${operations} op
          JOIN ${jobs} j ON j.id=op.jobId AND j.ownerId=op.ownerId
          LEFT JOIN (SELECT ownerId, COUNT(*) AS busy FROM ${operations}
            WHERE status IN ('claimed','running') AND leaseUntil > CURRENT_TIMESTAMP(3) AND kind IN (?)
            ${eligible ? `AND ownerId IN (SELECT candidate.ownerId FROM ${operations} candidate WHERE candidate.id IN (?))` : ""}
            GROUP BY ownerId) owners ON owners.ownerId=op.ownerId
          LEFT JOIN (SELECT prior.ownerId, MAX(recent.id) AS lastWork FROM
            (SELECT id,jobId,kind FROM ${events} ORDER BY id DESC LIMIT 256) recent
            JOIN ${events} entry ON entry.id=recent.id
            JOIN ${jobs} prior ON prior.id=recent.jobId
            WHERE recent.kind='operation' AND JSON_VALUE(entry.payload,'$.status')='claimed'
              AND JSON_VALUE(entry.payload,'$.operationKind') IN (?)
            GROUP BY prior.ownerId) history ON history.ownerId=op.ownerId
          WHERE op.kind IN (?) AND ${runnable} AND COALESCE(owners.busy,0) < ? ${eligible ? "AND op.id IN (?)" : ""}
          AND j.status='running' AND j.runToken IS NOT NULL AND JSON_VALUE(j.input, '$.engine')='graph'
          AND NOT EXISTS (SELECT 1 FROM ${edges} e LEFT JOIN ${operations} parent ON parent.id=e.upstreamId
            AND parent.jobId=op.jobId AND parent.ownerId=op.ownerId
            WHERE e.operationId=op.id AND e.upstreamId IS NOT NULL AND parent.status IN ('ready','claimed','running','blocked'))
          AND (op.kind NOT IN ('seal','publish') OR NOT EXISTS (
            SELECT 1 FROM ${operations} w JOIN ${jobs} other ON other.id=w.jobId
            WHERE (other.problemId=j.problemId OR other.id=j.id) AND w.kind IN ('seal','publish')
            AND w.status IN ('claimed','running') AND w.leaseUntil > CURRENT_TIMESTAMP(3)))
          ORDER BY COALESCE(owners.busy,0), history.lastWork, op.nextEligibleAt, op.createdAt, op.id LIMIT 1`,
        [kinds, ...(eligible ? [eligible] : []), kinds, kinds, perOwner, ...(eligible ? [eligible] : [])]
      );
      if (!next) return null;
      return await transactionWithRetry(runner.manager, "READ COMMITTED", async (manager: EntityManager) => {
        // Take a current lock first, then check the live run, deadline, dependencies
        // and operation fence. Search results are never themselves a lease.
        const job = await lockJob(manager, next);
        if (job.status !== "running" || !job.runToken) return null;
        const row = await manager
          .createQueryBuilder(AiOperationEntity, "op")
          .where({ id: next.id })
          .andWhere(`CASE WHEN ${runnable} THEN 1 ELSE 0 END = 1`)
          .setLock("pessimistic_write")
          .getOne();
        if (!row || row.jobId !== job.jobId || row.ownerId !== job.ownerId) return null;
        // A stale or corrupt edge must not prevent other owners from using this pool.
        let work: Operation;
        try {
          await assertSession(manager, job, row.sessionId);
          work = await resolve(manager, row);
        } catch (error) {
          if (!(error instanceof AiError)) throw error;
          await manager.update(
            AiOperationEntity,
            { id: row.id, fence: row.fence },
            {
              status: "blocked",
              outcome: "conflict",
              leaseOwner: null,
              leaseUntil: null,
              fence: () => "fence + 1",
              updatedAt: () => "CURRENT_TIMESTAMP(3)"
            }
          );
          await appendChanges(manager, job, [
            { kind: "operation", operationId: row.id, operationKind: row.kind, status: "blocked", outcome: "conflict" }
          ]);
          return null;
        }
        // The graph has no separate session or generation binding to install at start.
        // Use the same locked job, resolved edges and lease for both transitions.
        const started = !row.sessionId && startTokens?.get(row.id) === job.runToken;
        const changed = await manager
          .createQueryBuilder()
          .update(AiOperationEntity)
          .set({
            status: started ? "running" : "claimed",
            leaseOwner,
            leaseUntil: until,
            ...(started && { outcome: null }),
            fence: () => "fence + 1",
            attempt: () => "attempt + 1",
            updatedAt: () => "CURRENT_TIMESTAMP(3)"
          })
          .where({ id: row.id, fence: row.fence })
          .andWhere("deadline > CURRENT_TIMESTAMP(3)")
          .setParameter("micros", micros)
          .execute();
        if (changed.affected !== 1) return null;
        const lease: Lease = {
          ...identity(job),
          runToken: job.runToken,
          operationId: row.id,
          leaseOwner,
          fence: String(BigInt(row.fence) + BigInt(1))
        };
        const operation = { ...work, attempt: row.attempt + 1, fence: lease.fence };
        const event = { kind: "operation" as const, operationId: row.id, operationKind: row.kind };
        await appendChanges(manager, job, [
          { ...event, status: "claimed" },
          ...(started ? [{ ...event, status: "running" as const }] : [])
        ]);
        return {
          lease,
          operation,
          started,
          recovery: row.attempt > 0,
          previousStatus: row.status,
          outcome: row.outcome,
          executionId: row.executionId,
          generationId: row.generationId
        };
      });
    } finally {
      await runner.query("SELECT RELEASE_LOCK(?)", [key]);
    }
  } finally {
    await runner.release();
  }
}
