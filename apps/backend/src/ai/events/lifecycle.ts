import { Injectable } from "@nestjs/common";
import { InjectDataSource } from "@nestjs/typeorm";

import { DataSource, EntityManager, In, IsNull, Not, type Repository } from "typeorm";

import { appendChanges, day, insertChanges, openExpiry, terminal, type JobChange } from "./event-log";
import { phaseOf, progressDue, type Counter } from "./phase";

import { scheduleStop } from "./stopping";

import { UserEntity } from "../../user/user.entity";
import { dropHolds } from "../model/budget";

import { recordOutcome } from "../rollout/signals";

import { afterPrimary } from "../../database/primary-key";

import { transactionWithRetry } from "../../database/transaction-retry";

import { retireArchive } from "../ai-import-material";
import { AiTestdataManifestEntity } from "../ai-testdata-manifest.entity";
import { AiSessionEntity } from "../operation/operation.entity";
import { AiArtifactEntity } from "../artifact/artifact.entity";
import { AiJobEntity } from "../ai.entity";
import { AiJobEventEntity } from "../observability/ai-job-event.entity";
import { clock, lockJob } from "../operation/job-lock";
import { cancelOperations } from "../operation/cancellation";
import type { RetryRequest } from "../v2/views";
import { check } from "../v2/schema";

type Update = Parameters<Repository<AiJobEntity>["update"]>[1];

export interface RetryReceipt extends RetryRequest {
  version: 1;
  revision: number;
}
export type Collection = {
  version: 1;
  ownerId: number;
  retainedUntil: string;
  settledAt: string;
  publication?: { problemId: number; digest: string };
};

async function installedVersion(manager: EntityManager, job: AiJobEntity) {
  const row = await manager.findOne(AiTestdataManifestEntity, {
    where: { jobId: job.id, installed: true },
    select: ["problemId", "evidence"],
    order: { createdAt: "DESC" }
  });
  const digest = row?.evidence?.installation?.dataVersion;
  return digest ? { publication: { problemId: row.problemId, digest } } : {};
}

/** Take the exclusive owner lock after the job, before reading the budget or checking permissions. */
export async function lockReservationOwner(manager: EntityManager, job: AiJobEntity) {
  if (!job.input?.verification && !job.input?.protocol) return null;
  return await manager.findOne(UserEntity, { where: { id: job.ownerId }, lock: { mode: "pessimistic_write" } });
}

async function settle(manager: EntityManager, job: AiJobEntity, now: Date) {
  const scope = { ownerId: job.ownerId, jobId: job.id };
  if (job.input?.verification || job.input?.protocol) await dropHolds(manager, job.ownerId, job.id, () => true);
  const sessions = await manager.find(AiSessionEntity, {
    where: { ...scope, continuationArtifactId: Not(IsNull()) },
    select: ["id", "continuationArtifactId"]
  });
  if (sessions.length) {
    await manager.update(
      AiSessionEntity,
      { id: In(sessions.map(s => s.id)) },
      { continuationArtifactId: null, revision: () => "revision+1", updatedAt: now }
    );
    await manager.update(
      AiArtifactEntity,
      { ...afterPrimary(manager, scope), id: In(sessions.map(s => s.continuationArtifactId)), role: "context" },
      { expiresAt: now }
    );
  }
  await manager.update(
    AiSessionEntity,
    { ...scope, status: "active" },
    { status: "closed", revision: () => "revision+1", updatedAt: now }
  );
  const days = job.input?.policy?.retentionDays ?? job.input?.settings?.artifactDays ?? 30;
  const retainedUntil = new Date(+now + days * day);
  await manager.delete(AiJobEventEntity, { jobId: job.id, kind: "collection" });
  await manager.insert(AiJobEventEntity<Collection>, {
    jobId: job.id,
    kind: "collection",
    createdAt: now,
    expiresAt: new Date(+now + Math.min(days, 30) * day),
    payload: {
      version: 1,
      ownerId: job.ownerId,
      retainedUntil: retainedUntil.toISOString(),
      settledAt: now.toISOString(),
      ...(await installedVersion(manager, job))
    }
  });
}

@Injectable()
export class AiJobLifecycle {
  constructor(@InjectDataSource() private readonly db: DataSource) {}

  async admit(manager: EntityManager, job: AiJobEntity, receipt?: RetryRequest) {
    const now = await clock(manager);
    const current = await manager.findOneOrFail(AiJobEntity, {
      where: { id: job.id, ...afterPrimary(manager, { ownerId: job.ownerId }) },
      select: ["id", "revision", "attempt", "status"]
    });
    check(current.status === "queued");
    await manager.delete(AiJobEventEntity, { jobId: job.id, kind: "collection" });
    await insertChanges(manager, current, [phaseOf("queued", "queued")], now);
    if (receipt)
      await manager.insert(AiJobEventEntity<RetryReceipt>, {
        jobId: job.id,
        kind: "retry",
        createdAt: now,
        expiresAt: openExpiry,
        payload: { version: 1, ...receipt, revision: current.revision }
      });
  }

  async decision(manager: EntityManager, job: AiJobEntity, installed: boolean) {
    const locked = await lockJob(manager, { jobId: job.id, ownerId: job.ownerId }, false);
    if (locked.status !== "completed") return;
    const changes: JobChange[] = [];
    if (installed) {
      changes.push({ kind: "phase", phase: "activate", obligation: "publication" });
      const schedule = await manager.findOneBy(AiJobEventEntity<Collection>, { jobId: job.id, kind: "collection" });
      if (schedule)
        await manager.update(AiJobEventEntity<Collection>, schedule.id, {
          payload: { ...schedule.payload, ...(await installedVersion(manager, job)) }
        });
    }
    changes.push({ kind: "phase", phase: "completed" });
    await appendChanges(manager, locked, changes);
  }

  /** The conditional UPDATE owns the job row until the matching events have committed. */
  async write(job: AiJobEntity, data: Update, counter?: Counter) {
    return await transactionWithRetry(this.db, "READ COMMITTED", async manager => {
      const result = await manager.update(
        AiJobEntity,
        { id: job.id, ...afterPrimary(manager, { ownerId: job.ownerId, status: "running" }), runToken: job.runToken },
        data
      );
      if (!result.affected) return result;
      if (typeof data.status === "string" && terminal.includes(data.status)) await lockReservationOwner(manager, job);
      const current = await manager.findOneOrFail(AiJobEntity, {
        where: { id: job.id },
        select: ["id", "revision", "status", "attempt", "step"]
      });
      const now = await clock(manager);
      const changes: JobChange[] = [];
      const sealing =
        current.status === "running" && current.step === "testdata.upload" && job.state?.testdataManifestId;
      const pending =
        current.status === "completed" &&
        job.state?.testdataManifestId &&
        (await manager.existsBy(AiTestdataManifestEntity, {
          id: job.state.testdataManifestId,
          jobId: job.id,
          state: "pending"
        }));
      const next: Extract<JobChange, { kind: "phase" }> = pending
        ? { kind: "phase", phase: "review", obligation: "review", blocker: "review" }
        : phaseOf(
            current.status,
            sealing
              ? job.input?.candidatePreview || job.state?.reviewBeforeInstall
                ? "testdata.sealed"
                : "testdata.publish"
              : current.step,
            typeof data.error === "string" ? data.error : null
          );
      // A site pause returns existing work to the queue without a new owner decision.
      if (current.status === "queued") next.resumable = true;
      const latest = await manager.findOne(AiJobEventEntity<JobChange & { attempt: number }>, {
        where: { jobId: job.id, kind: "phase" },
        order: { id: "DESC" }
      });
      const prev = latest?.payload;
      if (prev?.attempt !== current.attempt && current.status === "running")
        changes.push({ kind: "phase", phase: "snapshot", obligation: "snapshot" });
      if (sealing && next.phase !== "sealed" && (prev?.kind !== "phase" || prev.phase !== "activate"))
        changes.push({ kind: "phase", phase: "sealed", obligation: "seal" });
      if (
        prev?.attempt !== current.attempt ||
        prev.kind !== "phase" ||
        prev.phase !== next.phase ||
        prev.obligation !== next.obligation
      )
        changes.push(next);
      if (counter) {
        const row = await manager.findOne(AiJobEventEntity<Counter & { attempt: number }>, {
          where: { jobId: job.id, kind: "progress" },
          order: { id: "DESC" }
        });
        if (
          progressDue(
            row?.payload.attempt === current.attempt ? { at: +row.createdAt, change: row.payload } : null,
            counter,
            +now
          )
        )
          changes.push(counter);
      }
      await insertChanges(manager, current, changes, now);
      if (terminal.includes(current.status)) await settle(manager, job, now);
      if (current.status === "completed" || current.status === "failed")
        await recordOutcome(manager, job, now, typeof data.error === "string" ? data.error : null);
      return result;
    });
  }

  async cancel(
    job: AiJobEntity,
    expectedRevision: number,
    authorize: (manager: EntityManager) => Promise<void>,
    attempt?: number
  ) {
    return await transactionWithRetry(this.db, "READ COMMITTED", async manager => {
      await authorize(manager);
      const scope = { jobId: job.id, ownerId: job.ownerId };
      const before = await manager.findOneOrFail(AiJobEntity, {
        where: { id: job.id, ...afterPrimary(manager, { ownerId: job.ownerId }) },
        select: ["status", "attempt", "problemId"],
        lock: { mode: "pessimistic_write" }
      });
      check(before.problemId === job.problemId);
      const status = await cancelOperations(manager, scope, {
        legacy: job.input?.engine !== "graph",
        expectedRevision,
        attempt
      });
      if (status.status !== "cancelled" || before.status === "cancelled") return false;
      const now = await clock(manager);
      await settle(manager, job, now);
      await retireArchive(manager, job);
      await scheduleStop(manager, job, before.status, status, now);
      return true;
    });
  }
}
