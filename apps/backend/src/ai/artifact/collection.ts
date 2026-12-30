import { createHash } from "crypto";

import { DataSource, EntityManager, In, IsNull, LessThanOrEqual, MoreThan } from "typeorm";

import { collectible, type Inventory } from "./references";
import { AiArtifactEntity as Artifact } from "./artifact.entity";

import { releaseArtifacts } from "../../file/object-deletion";

import { afterPrimary } from "../../database/primary-key";

import { transactionWithRetry } from "../../database/transaction-retry";

import {
  AiOperationEntity as Operation,
  AiOperationDependencyEntity as Dependency,
  AiSessionEntity as Session
} from "../operation/operation.entity";
import { clock } from "../operation/job-lock";
import { AiVerificationReceiptEntity as Proof } from "../ai-verification-receipt.entity";
import { AiJobEventEntity } from "../observability/ai-job-event.entity";
import { AiJobEntity as Job } from "../ai.entity";
import { AiJobActionEntity } from "../ai-job-action.entity";
import { AiExecutionEntity } from "../ai-execution.entity";
import { AiCandidateScoreEntity, AiManifestFileEntity, AiTestdataManifestEntity } from "../ai-testdata-manifest.entity";
import { AiObservationEntity } from "../ai-observation.entity";
import { AiReservationEntity } from "../ai-reservation.entity";
import { AiResponseCheckpointEntity } from "../ai-usage.entity";
import { day, historyKinds } from "../events/event-log";
import type { Collection } from "../events/lifecycle";
import { StopRow } from "../events/stopping";
import { check } from "../v2/schema";
import type { FileService } from "../../file/file.service";
import { FileEntity } from "../../file/file.entity";
import { ProblemFileEntity } from "../../problem/problem-file.entity";
import { DeferredFileDeletionEntity } from "../../problem/deferred-file-deletion.entity";
import { ProblemDataVersionEntity } from "../../problem/problem-data-version.entity";

const Schedule = AiJobEventEntity<Collection>;

async function pinned(m: EntityManager, job: Job, now: Date, publication?: Collection["publication"]) {
  const jobId = job.id;
  if (
    (await m.existsBy(AiJobActionEntity, { jobId, expiresAt: MoreThan(now) })) ||
    (await m.existsBy(AiExecutionEntity, { jobId })) ||
    (await m.existsBy(AiObservationEntity, { jobId })) ||
    (await m.existsBy(AiReservationEntity, { jobId, ownerId: job.ownerId, settledAt: IsNull() })) ||
    (await m.existsBy(AiResponseCheckpointEntity, {
      jobId,
      ownerId: job.ownerId,
      lifecycle: In(["pending", "dispatching"])
    }))
  )
    return true;
  const manifests = await m.find(AiTestdataManifestEntity, {
    where: { jobId },
    select: ["id", "problemId", "state", "installed", "invalidate", "evidence"]
  });
  if (manifests.some(row => row.installed || row.invalidate || ["staging", "pending", "sealed"].includes(row.state)))
    return true;
  if (
    manifests.length &&
    (await m.existsBy(AiCandidateScoreEntity, { manifestId: In(manifests.map(r => r.id)), active: true }))
  )
    return true;
  const versions = manifests.flatMap(row =>
    row.evidence?.installation ? [{ problemId: row.problemId, digest: row.evidence.installation.dataVersion }] : []
  );
  if (publication) versions.push(publication);
  // A retained data version includes rollback, kept versions, historical grading and disputes.
  return versions.length > 0 && (await m.existsBy(ProblemDataVersionEntity, versions));
}

async function inventory(m: EntityManager, job: Job): Promise<Inventory> {
  const scope = { jobId: job.id, ownerId: job.ownerId };
  const operations = await m.findBy(Operation, scope);
  const dependencies = operations.length
    ? await m.findBy(Dependency, { operationId: In(operations.map(op => op.id)) })
    : [];
  const proofs = await m
    .createQueryBuilder(Proof, "p")
    .select(["p.id", "p.operationId", "p.evidenceArtifactId", "p.expiresAt"])
    .addSelect(
      "CASE WHEN p.kind LIKE 'proof.%' THEN JSON_VALUE(p.summary,'$.receipt.subject.id') ELSE NULL END",
      "subject"
    )
    .where({ jobId: job.id })
    .getRawAndEntities();
  return {
    operations,
    dependencies,
    proofs: proofs.entities.map((row, i) => ({ ...row, subject: proofs.raw[i].subject })),
    artifacts: await m.findBy(Artifact, scope),
    sessions: await m.findBy(Session, scope)
  };
}

function liveRoots(job: Job) {
  const roots: string[] = [];
  const visit = (v: unknown) => {
    if (typeof v === "string" && v.length === 36) roots.push(v);
    else if (v && typeof v === "object") Object.values(v).forEach(visit);
  };
  visit(job.input?.task);
  visit(job.state?.workspace);
  visit(job.state?.graphLinks);
  visit(job.state?.graphSealed);
  return roots;
}

/** De-register only private, hash-matched objects after the last reference is released. Physical deletion
 * belongs to the durable file outbox, even if this process dies immediately after the commit. */
async function retireFiles(m: EntityManager, files: Pick<FileService, "deleteFile">, rows: Artifact[]) {
  if (!rows.length) return;
  const ids = [...new Set(rows.map(r => r.objectUuid))].sort();
  const selected = { uuid: In(ids) };
  const registered = await m
    .createQueryBuilder(FileEntity, "f")
    .where(selected)
    .orderBy("f.uuid")
    .setLock("pessimistic_write")
    .getMany();
  const byId = new Map(registered.map(f => [f.uuid, f]));
  for (const row of rows) {
    const file = byId.get(row.objectUuid);
    check(file && !file.uploadUuid && file.sha256 === row.digest && Number(file.size) === Number(row.size));
  }
  await releaseArtifacts(m, rows);
  await m.delete(Artifact, { id: In(rows.map(a => a.id)) });
  const aliases = await m.find(Artifact, { select: ["objectUuid"], where: { objectUuid: In(ids) } });
  const referenced = new Set(aliases.map(a => a.objectUuid));
  for (const ref of await m.find(AiManifestFileEntity, { select: ["uuid"], where: selected })) referenced.add(ref.uuid);
  for (const ref of await m.find(ProblemFileEntity, { select: ["uuid"], where: selected })) referenced.add(ref.uuid);
  for (const ref of await m.findBy(DeferredFileDeletionEntity, selected)) referenced.add(ref.uuid);
  const unused = ids.filter(id => !referenced.has(id));
  if (unused.length) await files.deleteFile(unused, m, true);
}

const privateState = { role: "context", origin: "system", visibility: "holdout" } as const;

/** Private provider state has an absolute expiry, even if a job is still running,
 * pinned for review or awaiting settlement. Never retire ordinary context here. */
async function retireContinuations(m: EntityManager, files: Pick<FileService, "deleteFile">, job: Job, now: Date) {
  const scope = { jobId: job.id, ownerId: job.ownerId };
  const rows = await m.find(Artifact, {
    where: { ...scope, ...privateState, expiresAt: LessThanOrEqual(now) }
  });
  const expired = rows.filter(
    row => row.sessionId && row.nameHash === createHash("sha256").update(`continuation.${row.sessionId}`).digest("hex")
  );
  if (!expired.length) return;
  await m.update(
    Session,
    { ...scope, continuationArtifactId: In(expired.map(row => row.id)) },
    { continuationArtifactId: null, updatedAt: now, revision: () => "revision + 1" }
  );
  await retireFiles(m, files, expired);
}

export class AiCollection {
  constructor(
    private readonly db: DataSource,
    private readonly files: Pick<FileService, "deleteFile">
  ) {}

  async sweep() {
    const now = await clock(this.db.manager);
    const expired = await this.db.manager.find(AiJobEventEntity, {
      where: { kind: In(historyKinds), expiresAt: LessThanOrEqual(now) },
      select: ["id"],
      take: 1000,
      order: { expiresAt: "ASC" }
    });
    // Retries can extend the retention between listing and deletion.
    if (expired.length)
      await this.db.manager.delete(AiJobEventEntity, {
        id: In(expired.map(e => e.id)),
        kind: In(historyKinds),
        ...afterPrimary(this.db, { expiresAt: LessThanOrEqual(now) })
      });
    const due = await this.db.manager.find(Schedule, {
      where: { kind: "collection", expiresAt: LessThanOrEqual(now) },
      select: ["jobId"],
      order: { expiresAt: "ASC" },
      take: 16
    });
    // Pinned ordinary artifacts can occupy every slot of the general scan.
    const continuations = await this.db.manager.find(Artifact, {
      where: { ...privateState, expiresAt: LessThanOrEqual(now) },
      select: ["jobId"],
      order: { expiresAt: "ASC" },
      take: 32
    });
    const dated = await this.db.manager.find(Artifact, {
      where: { expiresAt: LessThanOrEqual(now) },
      select: ["jobId"],
      order: { expiresAt: "ASC" },
      take: 32
    });
    for (const id of new Set([...continuations, ...due, ...dated].map(row => row.jobId))) {
      // eslint-disable-next-line no-await-in-loop -- Limit the lock footprint to one job and its files.
      await this.collect(id);
    }
  }

  async collect(jobId: string) {
    return await transactionWithRetry(this.db, "READ COMMITTED", async m => {
      const job = await m.findOne(Job, { where: { id: jobId }, lock: { mode: "pessimistic_write" } });
      if (!job) return;
      const now = await clock(m);
      await retireContinuations(m, this.files, job, now);
      const schedule = await m.findOneBy(Schedule, { jobId, kind: "collection" });
      const due = schedule && schedule.expiresAt <= now;
      const defer = async (until = new Date(+now + day)) => {
        if (due) await m.update(Schedule, schedule.id, { expiresAt: until });
      };
      if (schedule) check(schedule.payload.version === 1 && schedule.payload.ownerId === job.ownerId);
      const stop = await m.findOneBy(StopRow, { jobId, kind: "stop" });
      if ((stop && !stop.payload.result.settled) || (await pinned(m, job, now, schedule?.payload.publication))) {
        await defer();
        return;
      }
      const standalone = job.action === "solve" || job.action === "verify";
      const settled =
        due && (["cancelled", "completed"].includes(job.status) || (standalone && job.status === "failed"));
      const artifacts = settled && new Date(schedule.payload.retainedUntil) <= now;
      const operations = settled && +new Date(schedule.payload.settledAt) + 30 * day <= +now;
      const rows = await inventory(m, job);
      // A closed standalone run cannot resume. Historical digests no longer pin private bytes,
      // but its session, operation and receipt records still get their full accounting period.
      const expired = collectible(
        rows,
        now,
        { artifacts, operations: operations || (standalone && artifacts) },
        artifacts ? [] : liveRoots(job)
      );
      if (operations && expired.proofs.length) await m.delete(Proof, { id: In(expired.proofs.map(p => p.id)) });
      if (operations && expired.operations.length) {
        const ids = In(expired.operations.map(op => op.id));
        await m.delete(Dependency, { operationId: ids });
        await m.delete(Operation, { id: ids });
      }
      if (operations && expired.sessions.length) await m.delete(Session, { id: In(expired.sessions.map(s => s.id)) });
      if (artifacts && job.input.engine === "graph" && !job.state.graphRetired) {
        const state: Job["state"] = { ...job.state, graphRetired: true };
        for (const name of ["workspace", "graphLinks", "graphSealed", "graphAuthorized", "graphRepair", "graphBase"])
          delete state[name];
        if (stop) state.stop = stop.payload.result;
        await m.update(Job, { id: jobId }, { state });
      } else if (settled && stop && job.input.engine !== "graph") {
        const state: Job["state"] = { ...job.state, stop: stop.payload.result };
        await m.update(Job, { id: jobId }, { state });
      }
      await retireFiles(m, this.files, expired.artifacts);
      if (!settled) {
        await defer();
        return;
      }
      if (stop && (artifacts || job.input.engine !== "graph")) await m.delete(StopRow, stop.id);
      if (standalone && artifacts && !operations && rows.artifacts.length === expired.artifacts.length) {
        await defer(new Date(+new Date(schedule.payload.settledAt) + 30 * day));
        return;
      }
      if (
        rows.operations.length === expired.operations.length &&
        rows.artifacts.length === expired.artifacts.length &&
        rows.sessions.length === expired.sessions.length &&
        rows.proofs.length === expired.proofs.length &&
        (artifacts || job.input.engine !== "graph")
      )
        await m.delete(Schedule, schedule.id);
      else await defer();
    });
  }
}
