import { In, type EntityManager } from "typeorm";

import { identity, lockJob, type LockedJob } from "./job-lock";
import { AiOperationEntity, AiSessionEntity } from "./operation.entity";

import { AiError } from "../ai.types";
import { appendChanges } from "../events/event-log";
import { AiJobEventEntity } from "../observability/ai-job-event.entity";
import { cancellation, eventPayload, type EventPayload, type JobScope } from "../v2/contracts";
import { check, type Parsed } from "../v2/schema";

type Fact = Parsed<typeof cancellation>;

export async function facts(manager: EntityManager, job: Pick<LockedJob, "jobId" | "attempt">) {
  const rows = await manager.find(AiJobEventEntity<EventPayload>, {
    where: { jobId: job.jobId, kind: "cancellation" },
    order: { id: "DESC" },
    take: 8
  });
  return rows
    .flatMap(row => {
      const event = eventPayload.parse(row.payload);
      check(event.kind === "cancellation");
      return event.attempt === job.attempt ? [event.fact] : [];
    })
    .reverse();
}

/** Authorize in the caller's transaction. Send stop signals only after it commits. */
export async function cancelOperations(
  manager: EntityManager,
  scope: JobScope,
  options?: { legacy: boolean; expectedRevision?: number; attempt?: number }
) {
  const job = await lockJob(manager, scope, !options?.legacy);
  if (options?.attempt != null) {
    // A claim counts worker takeovers too. Only a new admission supersedes the owner's decision.
    const admission = await manager
      .createQueryBuilder(AiJobEventEntity<EventPayload>, "e")
      .where({ jobId: job.jobId, kind: "phase" })
      .andWhere("JSON_VALUE(e.payload,'$.phase')='admitted' AND JSON_VALUE(e.payload,'$.resumable') IS NULL")
      .orderBy("e.id", "DESC")
      .limit(1)
      .getOne();
    if (
      options.attempt > job.attempt ||
      (options.attempt < job.attempt && options.expectedRevision >= job.revision) ||
      (admission
        ? options.expectedRevision < admission.payload.revision || options.attempt < admission.payload.attempt
        : options.attempt !== job.attempt)
    )
      throw new AiError("STALE_ATTEMPT");
    if (job.status === "completed" || job.status === "cancelled") throw new AiError("JOB_FINISHED");
    if (options.expectedRevision > job.revision) throw new AiError("STALE_REVISION");
  } else if (
    options?.expectedRevision != null &&
    options.expectedRevision !== job.revision &&
    job.status !== "cancelled" &&
    job.status !== "completed"
  )
    throw new AiError("STALE_REVISION");
  if (job.status === "running" || job.status === "queued" || (options && job.status === "failed")) {
    if (!options?.legacy)
      await manager.update(
        AiOperationEntity,
        {
          ...identity(job),
          status: In(["ready", "claimed", "running", "blocked"])
        },
        {
          status: "cancelled",
          outcome: "cancelled",
          leaseOwner: null,
          leaseUntil: null,
          fence: () => "fence + 1",
          updatedAt: () => "CURRENT_TIMESTAMP(3)"
        }
      );
    if (!options?.legacy)
      await manager.update(
        AiSessionEntity,
        { ...identity(job), status: "active" },
        {
          status: "cancelled",
          revision: () => "revision + 1",
          updatedAt: () => "CURRENT_TIMESTAMP(3)"
        }
      );
    await appendChanges(
      manager,
      job,
      [
        { kind: "cancellation", fact: "requested" },
        { kind: "phase", phase: "cancelled" }
      ],
      { cancel: true }
    );
    job.status = "cancelled";
  }
  return { status: job.status, revision: job.revision, attempt: job.attempt, facts: await facts(manager, job) };
}

export async function recordCancellation(
  manager: EntityManager,
  scope: JobScope,
  attempt: number,
  value: Exclude<Fact, "requested">
) {
  const fact = cancellation.parse(value);
  const job = await lockJob(manager, scope, false);
  if (job.status !== "cancelled" || job.attempt !== attempt) throw new AiError("JOB_LEASE_LOST");
  const recorded = await facts(manager, job);
  if (recorded.includes(fact) || (fact === "provider-unknown" && recorded.includes("provider-confirmed")))
    return job.revision;
  check(recorded.includes("requested") && (fact === "stopping" || recorded.includes("stopping")));
  if (fact === "accounting-complete") check(recorded.includes("cleanup-complete"));
  return await appendChanges(manager, job, [{ kind: "cancellation", fact }]);
}
