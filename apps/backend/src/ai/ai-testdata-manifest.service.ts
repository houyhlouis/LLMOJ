import { randomUUID } from "crypto";

import { Injectable, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { InjectDataSource } from "@nestjs/typeorm";

import { DataSource, EntityManager, In, LessThanOrEqual } from "typeorm";

import { AiArtifactPublisher, AiProblemSnapshot } from "./ai-artifact-publisher.service";
import { AiJobCoordinator } from "./ai-job-coordinator.service";
import { AiJobEntity } from "./ai.entity";
import { AiError } from "./ai.types";
import { measure, milestone } from "./observability/trace";
import { withJobEvents } from "./observability/events";
import { recordObjectBytes } from "./ai-job-metrics";
import { authorizePromotions, isPromotion } from "./ai-promotion";
import {
  AiCandidateScoreEntity,
  AiTestdataManifestEntity,
  AiManifestFileEntity,
  ManifestEvidence,
  ManifestFile
} from "./ai-testdata-manifest.entity";
import {
  manifestLayout,
  caseChanges,
  currentTestcases,
  publicHeaderSources,
  publicationBase,
  publicationDigest,
  PublicationSource,
  validatePublicationFiles
} from "./ai-testdata-plan";
import { AiCandidateScoreService } from "./ai-candidate-score.service";

import { registerSealedProblemFiles } from "../problem/problem-file.service";
import { ProblemAccessService, ProblemPermissionType } from "../problem/problem-access.service";
import { ProblemEntity } from "../problem/problem.entity";
import { ProblemFileEntity, ProblemFileType } from "../problem/problem-file.entity";
import { ProblemJudgeInfoEntity } from "../problem/problem-judge-info.entity";
import { invalidatePreprocessedJudgeInfo } from "../problem/problem-judge-info-cache";
import { ProblemTypeFactoryService } from "../problem-type/problem-type-factory.service";
import { UserEntity } from "../user/user.entity";
import { UserPrivilegeService, UserPrivilegeType } from "../user/user-privilege.service";
import { aiManifestObjectUuid } from "../file/ai-manifest-object";
import { FileService } from "../file/file.service";
import { ConfigService } from "../config/config.service";
import { RedisService } from "../redis/redis.service";
import { logger } from "../logger";

const DAY = 86400000;
const LIMIT = 4;
const TEST = ProblemFileType.TestData;
const HEADER = ProblemFileType.AdditionalFile;
const enabled = () => process.env.LLMOJ_AI_TESTDATA_MANIFEST !== "0";
const lock = { mode: "pessimistic_write" as const };

type Settings = AiTestdataManifestEntity["judgeInfo"];

@Injectable()
export class AiTestdataManifestService implements OnModuleInit, OnModuleDestroy {
  private timer: ReturnType<typeof setInterval>;
  constructor(
    @InjectDataSource() private readonly db: DataSource,
    private readonly files: FileService,
    private readonly publisher: AiArtifactPublisher,
    private readonly coordinator: AiJobCoordinator,
    private readonly privileges: UserPrivilegeService,
    private readonly access: ProblemAccessService,
    private readonly types: ProblemTypeFactoryService,
    private readonly redis: RedisService,
    private readonly config: ConfigService,
    private readonly scores: AiCandidateScoreService
  ) {}

  onModuleInit() {
    if (!enabled()) return;
    this.timer = setInterval(() => this.sweep().catch(e => logger.error(`AI manifest cleanup failed: ${e}`)), 600000);
    this.timer.unref();
  }
  onModuleDestroy() {
    clearInterval(this.timer);
  }

  async baseline(problem: ProblemEntity, snapshot: AiProblemSnapshot) {
    if (!enabled()) throw new AiError("AI_MANIFEST_DISABLED");
    return publicationBase(
      snapshot,
      await this.db.manager.findBy(ProblemFileEntity, { problemId: problem.id }),
      problem
    );
  }

  private async locked<T>(work: (manager: EntityManager) => Promise<T>) {
    for (let attempt = 0; ; attempt++) {
      try {
        // eslint-disable-next-line no-await-in-loop -- A serialization conflict must restart all checks.
        return await measure("transaction", { cause: "database", attempt: attempt + 1 }, () =>
          this.db.transaction("SERIALIZABLE", work)
        );
      } catch (e) {
        if (attempt >= 3 || !["ER_CHECKREAD", "ER_LOCK_DEADLOCK"].includes(e?.driverError?.code)) throw e;
      }
    }
  }

  private async current(manager: EntityManager, problemId: number) {
    const problem = await manager.findOne(ProblemEntity, { where: { id: problemId }, lock });
    if (!problem) throw new AiError("NO_SUCH_PROBLEM");
    await manager.findOne(ProblemJudgeInfoEntity, { where: { problemId }, lock });
    const rows = await manager.findBy(ProblemFileEntity, { problemId });
    const snapshot = await this.publisher.snapshot(problem, manager);
    return { problem, snapshot, rows, base: publicationBase(snapshot, rows, problem) };
  }

  private async owner(manager: EntityManager, actor: UserEntity, job: AiJobEntity, problem: ProblemEntity) {
    if (!actor || !job || job.ownerId !== actor.id) throw new AiError("NO_SUCH_JOB");
    const current = await manager.findOne(UserEntity, { where: { id: actor.id }, lock: { mode: "pessimistic_read" } });
    await this.coordinator.requirePrivilege(current, UserPrivilegeType.UseAi, manager);
    await this.coordinator.requirePrivilege(current, UserPrivilegeType.GenerateTestdata, manager);
    if (
      !(await this.access.userHasPermission(current, problem, ProblemPermissionType.Modify, undefined, manager)) ||
      !(await this.privileges.permissionDecision(current, UserPrivilegeType.EditProblemData, true, manager))
    )
      throw new AiError("PERMISSION_DENIED");
    return current;
  }

  private async checkQuota(
    manager: EntityManager,
    user: UserEntity,
    keep: ProblemFileEntity[],
    staged: ManifestFile[]
  ) {
    const unlimited = await this.privileges.userHasPrivilege(user, UserPrivilegeType.ManageProblem, manager);
    if (unlimited) return true;
    const limit = this.config.config.resourceLimit;
    for (const [type, count, bytes] of [
      [TEST, limit.problemTestdataFiles, limit.problemTestdataSize],
      [HEADER, limit.problemAdditionalFileFiles, limit.problemAdditionalFileSize]
    ] as const) {
      const old = keep.filter(f => f.type === type);
      const next = staged.filter(f => f.type === type);
      if (old.length + next.length > count) throw new AiError("TOO_MANY_FILES");
      // eslint-disable-next-line no-await-in-loop -- Recheck each namespace in the publication transaction.
      const sizes = await this.files.getFileSizes(
        old.map(f => f.uuid),
        manager
      );
      if (sizes.reduce((a, b) => a + b, 0) + next.reduce((a, b) => a + b.size, 0) > bytes)
        throw new AiError("TOTAL_SIZE_TOO_LARGE");
    }
    return false;
  }

  private validate(problem: ProblemEntity, info: Settings, proposed: ProblemFileEntity[], unlimited: boolean) {
    try {
      this.types.type(problem.type).validateAndFilterJudgeInfo(
        info,
        proposed.filter(f => f.type === TEST),
        unlimited
      );
    } catch (e) {
      if (Array.isArray(e)) throw new AiError("INVALID_GENERATED_JUDGE_INFO", e.join(" "));
      throw e;
    }
  }

  /** Reserve the entire attempt before sending bytes. The private UUIDs have never had a signed write form. */
  async stage(
    job: AiJobEntity,
    problem: ProblemEntity,
    snapshot: AiProblemSnapshot,
    base: string,
    info: Settings,
    sources: PublicationSource[],
    evidence: Omit<ManifestEvidence, "cases">,
    progress?: (done: number, total: number) => Promise<void>
  ) {
    if (!enabled()) throw new AiError("AI_MANIFEST_DISABLED");
    const manifestId = randomUUID();
    const previous = await this.db.manager.findBy(ProblemFileEntity, { problemId: problem.id });
    const headers = previous.filter(f => f.type === HEADER);
    const requestedHeaders = publicHeaderSources(
      job.state.protocolExtraSourceFiles || {},
      job.state.protocolPublicHeaderNames || [],
      snapshot,
      headers
    );
    for (const header of requestedHeaders) {
      const existing = headers.find(f => f.filename.toLowerCase() === header.filename.toLowerCase());
      if (!existing) sources.push(header);
      else {
        // eslint-disable-next-line no-await-in-loop -- An existing public API may only be reused byte-for-byte.
        const object = await this.files.hashStoredObject(existing.uuid);
        if (existing.filename !== header.filename || object.sha256 !== header.sha256 || object.size !== header.size)
          throw new AiError("FILE_ALREADY_EXISTS");
      }
    }
    validatePublicationFiles(sources);
    const entries = sources.map(({ type, filename, size, sha256 }) => ({
      manifestId,
      uuid: aiManifestObjectUuid(),
      type,
      filename,
      size,
      sha256
    }));
    const oldTest = previous.filter(f => f.type === TEST);
    let changes = { added: 0, removed: 0, kept: 0 };
    if (job.input.candidatePreview) {
      const names = new Set(currentTestcases(snapshot, oldTest).flatMap(c => [c.inputFile, c.outputFile]));
      for (const group of info.subtasks || [])
        for (const file of group.testcases || []) {
          names.add(file.inputFile);
          names.add(file.outputFile);
        }
      const relevant = oldTest.filter(f => names.has(f.filename));
      const hashes = await this.files.getContentHashes(relevant.map(f => f.uuid));
      for (const old of relevant.filter(f => !hashes[f.uuid])) {
        // Historical files can predate SHA-256. Compare only active cases and leave the registry untouched.
        // eslint-disable-next-line no-await-in-loop -- One streaming hash at a time.
        hashes[old.uuid] = (await this.files.hashStoredObject(old.uuid)).sha256;
      }
      changes = caseChanges(snapshot, oldTest, hashes, info, entries);
    }
    const createdAt = new Date();
    const superseded = await this.locked(async manager => {
      const current = await this.current(manager, problem.id);
      if (current.base !== base) throw new AiError("PROBLEM_CHANGED_DURING_AI");
      const user = await this.coordinator.assertJob(job, manager, current.problem);
      const { keep, proposed, remove } = await manifestLayout(manager, current.problem, current.rows, entries, info);
      const unfinished = await manager.findBy(AiTestdataManifestEntity, {
        jobId: job.id,
        state: In(["staging", "sealed"])
      });
      for (const earlier of unfinished) {
        // eslint-disable-next-line no-await-in-loop -- Only the fenced worker can supersede an uncheckpointed attempt.
        await this.retire(manager, earlier, "discarded");
      }
      const waiting = await manager.find(AiTestdataManifestEntity, {
        select: ["id"],
        where: { problemId: problem.id, state: In(["staging", "sealed", "pending"]) }
      });
      const reserved = waiting.length
        ? await manager.findBy(AiManifestFileEntity, { manifestId: In(waiting.map(row => row.id)) })
        : [];
      const unlimited = await this.checkQuota(manager, user, keep, [...reserved, ...entries]);
      this.validate(current.problem, info, proposed, unlimited);
      await authorizePromotions(
        manager,
        job,
        { ownerId: user.id, problemId: current.problem.id },
        sources,
        entries,
        remove
      );
      await manager.insert(AiTestdataManifestEntity, {
        id: manifestId,
        jobId: job.id,
        problemId: problem.id,
        base,
        digest: publicationDigest(base, problem.type, info, entries),
        review: job.input.candidatePreview === true,
        installed: false,
        invalidate: false,
        state: "staging",
        judgeInfo: info,
        evidence: { ...evidence, cases: changes },
        createdAt,
        expiresAt: new Date(+createdAt + DAY)
      });
      await manager.insert(AiManifestFileEntity, entries);
      return unfinished.map(r => r.id);
    });
    for (const earlier of superseded) {
      // eslint-disable-next-line no-await-in-loop -- Never collect another job's owned UUIDs.
      await this.cleanupPrivateFiles(earlier);
    }
    const start = Date.now();
    try {
      // Complete every in-flight write before cleanup or advancing to the next bounded group.
      for (let i = 0; i < entries.length; i += LIMIT) {
        // eslint-disable-next-line no-await-in-loop -- Fence the current attempt between bounded groups.
        await this.coordinator.assertJob(job);
        // eslint-disable-next-line no-await-in-loop -- At most four open objects at a time.
        const results = await Promise.allSettled(
          entries.slice(i, i + LIMIT).map(async (entry, index) => {
            const { data } = sources[i + index];
            if (isPromotion(data)) {
              const sealed = await this.files.sealAiGeneration(data.taskId, data.name, entry.uuid, entry.size);
              if (sealed.uuid !== entry.uuid || sealed.size !== entry.size || sealed.sha256 !== entry.sha256)
                throw new AiError("FILE_HASH_MISMATCH");
              // The streamed digest read is this leg's only backend transfer.
              recordObjectBytes(job, entry.size);
              return;
            }
            const digest = await this.files.uploadFile(entry.uuid, data, 1);
            const stored = await this.files.hashStoredObject(entry.uuid);
            if (digest !== entry.sha256 || stored.sha256 !== entry.sha256 || stored.size !== entry.size)
              throw new AiError("FILE_HASH_MISMATCH");
            recordObjectBytes(job, entry.size);
          })
        );
        for (const result of results) if (result.status === "rejected") throw result.reason;
        const completed = i + results.length;
        // eslint-disable-next-line no-await-in-loop -- Keep progress monotonic at the old ten-file cadence.
        if (Math.floor(completed / 10) > Math.floor(i / 10)) await progress?.(completed, entries.length);
      }
      await this.db.transaction("READ COMMITTED", async manager => {
        await this.coordinator.assertJob(job, manager, problem);
        const result = await manager.update(
          AiTestdataManifestEntity,
          { id: manifestId, state: "staging" },
          { state: "sealed" }
        );
        if (result.affected !== 1) throw new AiError("CANDIDATE_EXPIRED");
      });
    } catch (e) {
      await this.abandon(manifestId);
      throw e;
    }
    job.state.ioProfile.publicationMs = Date.now() - start;
    job.state.ioProfile.complete = true;
    milestone("sealed");
    return manifestId;
  }

  private async retire(
    manager: EntityManager,
    row: AiTestdataManifestEntity,
    state: "discarded" | "expired" | "stale"
  ) {
    const active = await manager.find(AiCandidateScoreEntity, {
      where: { manifestId: row.id, active: true },
      select: ["taskId"],
      order: { taskId: "ASC" }
    });
    for (const { taskId } of active) {
      // eslint-disable-next-line no-await-in-loop -- Retire jobs in a consistent order before removing the manifest.
      await this.scores.cancel(manager, taskId);
    }
    await manager.update(AiTestdataManifestEntity, row.id, {
      state,
      review: row.review && row.state === "pending",
      expiresAt: new Date(Date.now() + 30 * DAY)
    });
    row.state = state;
    // Keep the UUID ownership ledger until cleanup has acknowledged deletion in object storage.
  }

  private async cleanupPrivateFiles(id: string) {
    // Callers have committed an irreversible terminal decision. A crash replays the same object deletions.
    const terminal = await this.db.manager.existsBy(AiTestdataManifestEntity, {
      id,
      state: In(["discarded", "expired", "stale"])
    });
    if (!terminal) return;
    for (;;) {
      // eslint-disable-next-line no-await-in-loop -- One bounded S3 batch at a time.
      const batch = await this.db.manager.find(AiManifestFileEntity, {
        where: { manifestId: id },
        select: ["uuid"],
        take: 500
      });
      if (!batch.length) return;
      const ids = batch.map(f => f.uuid);
      // eslint-disable-next-line no-await-in-loop -- The ledger survives a lost object-store response.
      await this.files.discardUnregisteredObjects(ids);
      // eslint-disable-next-line no-await-in-loop -- Remove only this terminal attempt's acknowledged UUIDs.
      await this.db.manager.delete(AiManifestFileEntity, { manifestId: id, uuid: In(ids) });
    }
  }

  private async abandon(id: string) {
    await this.db.transaction("READ COMMITTED", async manager => {
      const row = await manager.findOne(AiTestdataManifestEntity, { where: { id }, lock });
      if (row?.state === "staging" || row?.state === "sealed") await this.retire(manager, row, "discarded");
    });
    await this.cleanupPrivateFiles(id);
  }

  private async flushInvalidation(id: string) {
    await this.db.transaction("READ COMMITTED", async manager => {
      const row = await manager.findOne(AiTestdataManifestEntity, { where: { id }, lock });
      if (!row?.invalidate) return;
      await invalidatePreprocessedJudgeInfo(this.redis.generationCache, row.problemId);
      await manager.update(AiTestdataManifestEntity, id, { invalidate: false });
    });
  }

  private async install(
    manager: EntityManager,
    row: AiTestdataManifestEntity,
    problem: ProblemEntity,
    existing: ProblemFileEntity[],
    user: UserEntity
  ) {
    const entries = await manager.findBy(AiManifestFileEntity, { manifestId: row.id });
    if (!entries.length || publicationDigest(row.base, problem.type, row.judgeInfo, entries) !== row.digest)
      throw new AiError("CANDIDATE_DIGEST_MISMATCH");
    const { installed, remove, keep, proposed } = await manifestLayout(
      manager,
      problem,
      existing,
      entries,
      row.judgeInfo
    );
    const unlimited = await this.checkQuota(manager, user, keep, entries);
    this.validate(problem, row.judgeInfo, proposed, unlimited);
    try {
      await registerSealedProblemFiles(manager, problem.id, entries, remove);
    } catch (error) {
      if (error?.driverError?.code === "ER_DUP_ENTRY") throw new AiError("FILE_ALREADY_EXISTS");
      throw error;
    }
    await manager.update(
      ProblemJudgeInfoEntity,
      { problemId: problem.id },
      { judgeInfo: row.judgeInfo, submittable: true }
    );
    if (installed.length) {
      await manager.update(
        AiTestdataManifestEntity,
        { id: In(installed.map(m => m.id)) },
        { installed: false, expiresAt: new Date(Date.now() + 30 * DAY) }
      );
      // Some of an older generation's private helpers can be inherited by this one. Keep their ownership proof.
      const priorEntries = await manager.findBy(AiManifestFileEntity, { manifestId: In(installed.map(m => m.id)) });
      const inherited = new Map(keep.filter(f => f.type === TEST).map(f => [f.uuid, f.filename]));
      const keptOwned = priorEntries.filter(f => inherited.get(f.uuid) === f.filename);
      // Only manifest-owned UUIDs participate. Old rows can no longer be approved or used as a digest.
      if (keptOwned.length)
        await manager.update(AiManifestFileEntity, { uuid: In(keptOwned.map(f => f.uuid)) }, { manifestId: row.id });
      await manager.delete(AiManifestFileEntity, { manifestId: In(installed.map(m => m.id)) });
    }
    await manager.update(AiTestdataManifestEntity, row.id, {
      state: "approved",
      installed: true,
      invalidate: true,
      expiresAt: new Date(Date.now() + 30 * DAY)
    });
    row.state = "approved";
  }

  /** A persisted checkpoint names this sealed attempt before the settings transaction. A lost commit reply reuses it. */
  async finish(job: AiJobEntity, id: string, snapshot: AiProblemSnapshot) {
    if (!enabled()) throw new AiError("AI_MANIFEST_DISABLED");
    const reviewed = await this.locked(async manager => {
      const current = await this.current(manager, job.problemId);
      const user = await this.coordinator.assertJob(job, manager, current.problem);
      const row = await manager.findOne(AiTestdataManifestEntity, { where: { id, jobId: job.id }, lock });
      if (!row) throw new AiError("CANDIDATE_EXPIRED");
      if (
        row.state === "approved" ||
        row.state === "pending" ||
        (row.review && ["stale", "discarded"].includes(row.state))
      )
        return false;
      if (row.state !== "sealed" || +row.expiresAt <= Date.now()) throw new AiError("CANDIDATE_EXPIRED");
      if (row.base !== current.base) throw new AiError("PROBLEM_CHANGED_DURING_AI");
      await this.publisher.authorizeTestdataCommit(job, snapshot, manager, current.problem);
      if (row.review) {
        await manager.update(AiTestdataManifestEntity, id, {
          state: "pending",
          expiresAt: new Date(+row.createdAt + 7 * DAY)
        });
        await this.scores.enqueue(manager, job, user, current.problem, id);
        return true;
      }
      await this.install(manager, row, current.problem, current.rows, user);
      return "installed";
    });
    if (reviewed === "installed") milestone("active");
    else if (reviewed) {
      milestone("review");
      this.scores.wake();
    }
    await this.flushInvalidation(id);
  }

  async candidate(actor: UserEntity, jobId: string, action: "get" | "approve" | "discard" = "get", digest?: string) {
    if (!actor) throw new AiError("PERMISSION_DENIED");
    if (!enabled()) {
      if (action === "get") return { candidate: null };
      throw new AiError("NO_CANDIDATE");
    }
    const job = await this.db.manager.findOne(AiJobEntity, {
      where: { id: jobId, ownerId: actor.id },
      select: ["id", "ownerId", "problemId"]
    });
    if (!job) throw new AiError("NO_SUCH_JOB");
    const displayed = {
      jobId,
      review: true,
      state: In(["pending", "approved", "discarded", "stale", "expired"] as const)
    };
    if (!job.problemId || !(await this.db.manager.existsBy(AiTestdataManifestEntity, displayed))) {
      if (action === "get") return { candidate: null };
      throw new AiError("NO_CANDIDATE");
    }
    const outcome = await this.locked(async manager => {
      let installed = false;
      const current = await this.current(manager, job.problemId);
      const locked = await manager.findOne(AiJobEntity, {
        where: { id: jobId },
        lock,
        ...(action === "approve"
          ? {}
          : { select: ["id", "ownerId", "problemId", "status", "action", "projection"] as (keyof AiJobEntity)[] })
      });
      const user = await this.owner(manager, actor, locked, current.problem);
      const row = await manager.findOne(AiTestdataManifestEntity, {
        where: displayed,
        order: { createdAt: "DESC", id: "DESC" },
        lock
      });
      if (!row) return { error: action === "get" ? null : "NO_CANDIDATE", candidate: null, id: null };
      const expiresAt = new Date(+row.createdAt + 7 * DAY);
      if (row.state === "pending" && +row.expiresAt <= Date.now()) await this.retire(manager, row, "expired");
      if (row.state === "pending" && (current.base !== row.base || locked.status === "cancelled"))
        await this.retire(manager, row, "stale");
      let error: string = null;
      if (action !== "get") {
        if (
          row.state === "stale" ||
          (row.state === "discarded" && action === "approve") ||
          (row.state === "approved" && action === "discard")
        )
          error = "CANDIDATE_STALE";
        else if (row.state === "expired") error = "CANDIDATE_EXPIRED";
        else if (action === "approve" && row.digest !== digest) error = "CANDIDATE_DIGEST_MISMATCH";
        else if (row.state === "pending" && action === "approve") {
          if (
            (locked.state.provenanceRequired || process.env.LLMOJ_AI_REQUIRE_VERIFIED_PROVENANCE === "1") &&
            locked.state.workflow?.provenance?.status !== "verified"
          )
            throw new AiError("AI_PROVENANCE_POLICY");
          if (await manager.existsBy(AiCandidateScoreEntity, { manifestId: row.id, active: true }))
            error = "CANDIDATE_INCOMPLETE";
          else {
            await this.install(manager, row, current.problem, current.rows, user);
            installed = true;
            await this.coordinator.recordAiAudit(user, "candidate.approve", locked, { digest: row.digest }, manager);
          }
        } else if (row.state === "pending" && action === "discard") {
          await this.retire(manager, row, "discarded");
          await this.coordinator.recordAiAudit(user, "candidate.discard", locked, { digest: row.digest }, manager);
        }
      }
      const scoreChanges = await this.scores.visible(manager, row.id, user, current.problem);
      return {
        id: row.id,
        installed,
        error,
        candidate: {
          state: row.state,
          digest: row.digest,
          createdAt: row.createdAt,
          expiresAt,
          ...row.evidence,
          cost: locked.projection?.metrics ?? null,
          scoreChanges
        }
      };
    });
    if (outcome.installed)
      withJobEvents(this.db, job, async () => milestone("active"), "external").catch(() => undefined);
    if (outcome.id && ["discarded", "stale", "expired"].includes(outcome.candidate?.state))
      await this.cleanupPrivateFiles(outcome.id);
    if (outcome.error) throw new AiError(outcome.error);
    if (outcome.id && outcome.candidate?.state === "approved") await this.flushInvalidation(outcome.id);
    return { candidate: outcome.candidate };
  }

  async sweep(now = new Date()) {
    if (!enabled()) return;
    const repository = this.db.getRepository(AiTestdataManifestEntity);
    const invalidations = await repository.find({ where: { invalidate: true }, select: ["id"], take: 20 });
    for (const row of invalidations) {
      // eslint-disable-next-line no-await-in-loop -- Each eviction has its own durable acknowledgement.
      await this.flushInvalidation(row.id);
    }
    const dirty = await repository
      .createQueryBuilder("manifest")
      .innerJoin(AiManifestFileEntity, "file", "file.manifestId = manifest.id")
      .where("manifest.state IN (:...states)", { states: ["discarded", "expired", "stale"] })
      .select("manifest.id", "id")
      .distinct(true)
      .limit(20)
      .getRawMany<{ id: string }>();
    for (const { id } of dirty) {
      // eslint-disable-next-line no-await-in-loop -- Resume orphaned cleanup after a lost object-store response.
      await this.cleanupPrivateFiles(id);
    }
    const expired = await repository.find({
      where: { expiresAt: LessThanOrEqual(now) },
      select: ["id"],
      order: { expiresAt: "ASC" },
      take: 50
    });
    for (const { id } of expired) {
      // eslint-disable-next-line no-await-in-loop -- A short row lock serializes expiry against a decision.
      await this.db.transaction("READ COMMITTED", async manager => {
        const row = await manager.findOne(AiTestdataManifestEntity, { where: { id }, lock });
        if (!row || row.expiresAt > now) return;
        if (["staging", "sealed", "pending"].includes(row.state)) {
          await this.retire(manager, row, "expired");
          return;
        }
        if (row.installed && (await manager.existsBy(ProblemEntity, { id: row.problemId }))) {
          await manager.update(AiTestdataManifestEntity, id, { expiresAt: new Date(+now + 30 * DAY) });
          return;
        }
        await manager.delete(AiCandidateScoreEntity, { manifestId: id });
        await manager.delete(AiManifestFileEntity, { manifestId: id });
        await manager.delete(AiTestdataManifestEntity, id);
      });
      // eslint-disable-next-line no-await-in-loop -- The expiry decision commits before any object is removed.
      await this.cleanupPrivateFiles(id);
    }
  }
}
