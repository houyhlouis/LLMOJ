import { In, type DataSource, type EntityManager } from "typeorm";

import { afterPrimary } from "../../database/primary-key";

import { transactionWithRetry } from "../../database/transaction-retry";
import { AiJobEntity } from "../ai.entity";
import { AiError } from "../ai.types";
import { AiJobEventEntity } from "../observability/ai-job-event.entity";
import { clock, identity, lockRun, type JobRun, type LockedJob } from "../operation/job-lock";
import { lockLease, type Lease } from "../operation/lease";
import { eventPayload, jobEvent, type EventPayload, type JobScope, type Ref } from "../v2/contracts";
import { check, integer, serial } from "../v2/schema";

type Change<T> = T extends EventPayload ? Omit<T, "version" | "revision" | "attempt"> : never;
export type JobChange = Change<EventPayload>;
export const kinds: JobChange["kind"][] = ["phase", "operation", "progress", "workspace", "cancellation"];
export const terminal = ["completed", "failed", "cancelled"];
export const EventRow = AiJobEventEntity<EventPayload>;

export const openExpiry = new Date("9998-01-01T00:00:00.000Z");
export const day = 86400000;
export const historyKinds = [...kinds, "retry"];

export async function insertChanges(
  manager: EntityManager,
  job: Pick<AiJobEntity, "id" | "revision" | "attempt" | "status">,
  changes: JobChange[],
  now: Date
) {
  check(manager.queryRunner?.isTransactionActive);
  const { revision } = job;
  const settled = terminal.includes(job.status);
  const expiresAt = settled ? new Date(now.getTime() + 30 * day) : openExpiry;
  if (changes.some(c => c.kind === "phase" && (settled || c.phase === "admitted")))
    await manager.update(EventRow, { jobId: job.id, kind: In(historyKinds) }, { expiresAt });
  const events = changes.map(change => ({
    jobId: job.id,
    kind: change.kind,
    createdAt: now,
    expiresAt,
    payload: eventPayload.parse({ ...change, version: 1, revision, attempt: job.attempt })
  }));
  if (events.length) await manager.insert(EventRow, events);
}

/** One revision for the whole transaction. The caller already owns the job row. */
export async function appendChanges(
  manager: EntityManager,
  job: LockedJob,
  changes: JobChange[],
  update: { workspace?: Ref; cancel?: boolean; now?: Date } = {}
) {
  check(manager.queryRunner?.isTransactionActive && changes.length > 0 && changes.length <= 256);
  const revision = job.revision + 1;
  const now = update.now ?? (await clock(manager));
  const result = await manager
    .createQueryBuilder()
    .update(AiJobEntity)
    .set({
      revision,
      ...(update.cancel ? { status: "cancelled" as const, stageEndedAt: now, runToken: null } : {}),
      ...(update.workspace ? { state: () => "JSON_SET(state, '$.workspace', JSON_EXTRACT(:head, '$'))" } : {})
    })
    .where({
      id: job.jobId,
      revision: job.revision,
      ...afterPrimary(manager, { ownerId: job.ownerId, status: job.status }),
      ...(job.status === "running" ? { runToken: job.runToken } : {})
    })
    .setParameter("head", JSON.stringify(update.workspace || null))
    .execute();
  if (result.affected !== 1) throw new AiError("JOB_LEASE_LOST");
  await insertChanges(
    manager,
    { id: job.jobId, revision, attempt: job.attempt, status: update.cancel ? "cancelled" : job.status },
    changes,
    now
  );
  job.revision = revision;
  return revision;
}

export class AiEventLog {
  constructor(private readonly db: DataSource) {}

  async append(scope: JobRun | Lease, change: Extract<JobChange, { kind: "phase" | "progress" }>) {
    return await transactionWithRetry(this.db, "READ COMMITTED", async manager => {
      const job = "operationId" in scope ? (await lockLease(manager, scope)).job : await lockRun(manager, scope);
      if (change.kind === "phase" && terminal.includes(change.phase)) throw new AiError("JOB_LEASE_LOST");
      return await appendChanges(manager, job, [change]);
    });
  }

  private live(scope: JobScope) {
    return this.db
      .createQueryBuilder(EventRow, "e")
      .innerJoin(AiJobEntity, "j", "j.id=e.jobId AND j.ownerId=:ownerId")
      .where("e.jobId=:jobId AND e.kind IN (:...kinds) AND e.expiresAt > CURRENT_TIMESTAMP(3)", {
        ...identity(scope),
        kinds
      });
  }

  async latest(scope: JobScope) {
    const row = await this.live(scope).select("e.id", "id").orderBy("e.id", "DESC").limit(1).getRawOne();
    return serial.parse(String(row?.id ?? "0"));
  }

  async retained(scope: JobScope, cursor: string) {
    return (
      cursor !== "0" &&
      (await this.live(scope)
        .andWhere("e.id=:cursor", { cursor: serial.parse(cursor) })
        .getExists())
    );
  }

  async after(scope: JobScope, cursor = "0", limit = 128) {
    const rows = await this.live(scope)
      .andWhere("e.id > :cursor", { cursor: serial.parse(cursor) })
      .orderBy("e.id", "ASC")
      .limit(integer(1, 256).parse(limit))
      .getMany();
    return rows.map(({ id, jobId, kind, createdAt, payload }) => {
      const event = jobEvent.parse({ id: String(id), jobId, createdAt: createdAt.toISOString(), payload });
      check(event.payload.kind === kind);
      return event;
    });
  }
}
