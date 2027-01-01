import { randomUUID } from "crypto";

import { Injectable, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { InjectDataSource } from "@nestjs/typeorm";

import { DataSource, EntityManager, In, LessThanOrEqual } from "typeorm";

import { ReferenceReplay, ReviewDecision, reviewScope, verifiedRevision } from "./ai-reviewed-installation";
import { aiSite } from "./configuration/site";
import { manifestEnabled } from "./configuration/job";
import { checkActivation, guardPublication } from "./rollout/publication";

import { AiArtifactPublisher, AiProblemSnapshot } from "./ai-artifact-publisher.service";
import { AiJobCoordinator } from "./ai-job-coordinator.service";
import { DevelopmentPurpose, developmentCase, loadExclusions, retireHoldout } from "./ai-holdout";
import { rememberProtectedFiles } from "./ai-sample-provenance";
import { AiObservationEntity } from "./ai-observation.entity";
import { evidenceObject } from "./ai-evidence.service";
import { projectJob } from "./ai-job-view";
import { compactState } from "./graph/state";
import { currentGraph, currentNode } from "./graph/context";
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
  compatibleLegacyJudging,
  manifestLayout,
  matchesPublicationBase,
  caseChanges,
  currentTestcases,
  publicHeaderSources,
  publicationBase,
  publicationSections,
  changedSection,
  publicationMetadata,
  publicationDigest,
  PublicationSource,
  validatePublicationFiles
} from "./ai-testdata-plan";
import { verifyPackage } from "./verification/package-proof";
import { AiCandidateScoreService } from "./ai-candidate-score.service";
import { decideComparisons, reviewBeforeInstall } from "./ai-candidate-comparisons";
import type { AiComparisonWaiverDto } from "./ai.dto";
import { preservesAuthoredContent } from "./ai-translation";
import {
  installationProof,
  judgingIdentity,
  manifestPublication,
  PublicationJob,
  readPublications,
  unverifiedPublication
} from "./ai-publication";

import { afterPrimary } from "../database/primary-key";

import { registerSealedProblemFiles } from "../problem/problem-file.service";
import { ProblemActiveDataEntity } from "../problem/problem-active-data.entity";
import { ProblemDataVersionEntity } from "../problem/problem-data-version.entity";
import { ProblemEntity } from "../problem/problem.entity";
import { ProblemFileEntity, ProblemFileType } from "../problem/problem-file.entity";
import { ProblemJudgeInfoEntity } from "../problem/problem-judge-info.entity";
import { invalidatePreprocessedJudgeInfo } from "../problem/problem-judge-info-cache";
import { ProblemTypeFactoryService } from "../problem-type/problem-type-factory.service";
import { UserEntity } from "../user/user.entity";
import { UserPrivilegeService, UserPrivilegeType } from "../user/user-privilege.service";
import { retryTransaction, transactionWithRetry } from "../database/transaction-retry";
import { aiManifestObjectUuid } from "../file/ai-manifest-object";
import { FileService } from "../file/file.service";
import { ConfigService } from "../config/config.service";
import { RedisService } from "../redis/redis.service";
import { logger } from "../logger";

const DAY = 86400000;
const LIMIT = 4;
const TEST = ProblemFileType.TestData;
const HEADER = ProblemFileType.AdditionalFile;
const enabled = () => aiSite().manifest;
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
    private readonly types: ProblemTypeFactoryService,
    private readonly redis: RedisService,
    private readonly config: ConfigService,
    private readonly scores: AiCandidateScoreService
  ) {}

  onModuleInit() {
    this.timer = setInterval(() => this.sweep().catch(() => logger.error("AI manifest cleanup failed")), 600000);
    this.timer.unref();
  }
  onModuleDestroy() {
    clearInterval(this.timer);
  }

  async publications(
    jobs: PublicationJob[],
    manager?: EntityManager
  ): Promise<Map<string, import("./ai-publication").PublicationEvidence>> {
    if (!jobs.some(job => job.state?.testdataManifestId))
      return new Map(jobs.map(job => [job.id, unverifiedPublication(job.state)]));
    const read = (tx: EntityManager) =>
      readPublications(tx, jobs, this.types, this.config.config.resourceLimit.problemSamplesToRun, this.publisher);
    return manager ? await read(manager) : await this.db.transaction("REPEATABLE READ", read);
  }

  /**
   * Server-side maintenance only. Run both sources on a trusted isolated judge outside
   * the transaction. No HTTP input or user-provided verdict may supply the replay.
   * Check the exact owner, intent, version and files again under lock before recording it.
   */
  async reviewInstallation(
    actor: UserEntity,
    decision: ReviewDecision,
    replay: (version: ProblemDataVersionEntity, alternative: string) => Promise<ReferenceReplay[]>
  ) {
    const read = async (manager: EntityManager) => {
      const { problem, rows, snapshot } = await this.current(manager, decision.problemId);
      const job = await manager.findOne(AiJobEntity, { where: { id: decision.jobId }, lock });
      await this.owner(manager, actor, job, problem);
      if (
        problem.isPublic ||
        problem.isArchived ||
        problem.ownerId !== actor.id ||
        !snapshot.submittable ||
        !decision.statementRevision ||
        snapshot.statementRevision !== decision.statementRevision ||
        !["completed", "failed"].includes(job.status) ||
        !job.state.testdataManifestId
      )
        throw new AiError("PROBLEM_CHANGED_DURING_AI");
      const manifest = await manager.findOne(AiTestdataManifestEntity, {
        where: { id: job.state.testdataManifestId },
        lock
      });
      if (!manifest || !manifest.installed || manifest.problemId !== problem.id || manifest.jobId !== job.id)
        throw new AiError("CANDIDATE_DIGEST_MISMATCH");
      const active = await manager.findOneBy(ProblemActiveDataEntity, { problemId: problem.id });
      const current = judgingIdentity(
        this.types,
        this.config.config.resourceLimit.problemSamplesToRun,
        problem,
        snapshot.judgeInfo,
        rows,
        snapshot.samples
      );
      if (active?.digest !== decision.proposed || current.dataVersion !== active.digest)
        throw new AiError("PROBLEM_CHANGED_DURING_AI");
      const before = await manager.findOneByOrFail(ProblemDataVersionEntity, {
        problemId: problem.id,
        digest: decision.original
      });
      const after = await manager.findOneByOrFail(ProblemDataVersionEntity, {
        problemId: problem.id,
        id: active.versionId
      });
      const hashes = await this.files.getContentHashes(
        after.testData.map(f => f.uuid),
        manager,
        true
      );
      const alternatives = job.state.qualityArtifacts?.alternatives;
      return { manifest, after, ...reviewScope(decision, manifest, before, after, hashes, alternatives) };
    };
    const first = await this.locked(read);
    const runs = await replay(first.after, first.alternative);
    return await this.locked(async manager => {
      const { manifest, scope, after } = await read(manager);
      const reviewedInstallation = verifiedRevision(scope, actor.id, runs);
      await rememberProtectedFiles(
        manager,
        manifest.problemId,
        after.testData.map(f => f.sha256)
      );
      await manager.update(AiTestdataManifestEntity, manifest.id, {
        evidence: { ...manifest.evidence, reviewedInstallation }
      });
      return reviewedInstallation;
    });
  }

  /** Internal only. A separate committed retirement and a new verified generation must precede the read. */
  async independentCase(
    actor: UserEntity,
    problemId: number,
    jobId: string,
    observationId: string,
    purpose: DevelopmentPurpose,
    action: "retire" | "develop"
  ) {
    const access = async (manager: EntityManager) => {
      const problem = await manager.findOne(ProblemEntity, { where: { id: problemId }, lock });
      const job = await manager.findOne(AiJobEntity, {
        where: { id: jobId, ...afterPrimary(manager, { problemId }) },
        lock
      });
      const user = await this.owner(manager, actor, job, problem);
      await this.coordinator.requirePrivilege(user, UserPrivilegeType.ManageProblem, manager);
      await this.coordinator.assertEvidenceRead(user, manager);
      const row = await manager.findOne(AiObservationEntity, {
        where: { id: observationId, ...afterPrimary(manager, { jobId }) },
        lock
      });
      if (!row) throw new AiError("EVIDENCE_UNAVAILABLE");
      return { user, job, row };
    };
    const request = await this.locked(async manager => {
      const { user, job, row } = await access(manager);
      if (action === "retire") {
        if (await retireHoldout(manager, job, row, user.id, purpose)) {
          await manager.update(AiJobEntity, job.id, { state: job.state, projection: projectJob(job) });
          await this.coordinator.recordAiAudit(user, "holdout.retire", job, { observationId, purpose }, manager);
        }
        return undefined;
      }
      if (action !== "develop") throw new AiError("EVIDENCE_UNAVAILABLE");
      return await developmentCase(manager, job, row, user.id, purpose);
    });
    if (!request) return undefined;
    const bytes = await this.files.readObjectRange(evidenceObject(observationId, "input"), 0, request.size);
    return await this.locked(async manager => {
      const { user, job, row } = await access(manager);
      const current = await developmentCase(manager, job, row, user.id, purpose);
      if (current.identity !== request.identity) throw new AiError("EVIDENCE_UNAVAILABLE");
      const result = current.verify(bytes);
      await this.coordinator.recordAiAudit(user, "holdout.develop", job, { observationId, purpose }, manager);
      return result;
    });
  }

  async baseline(problem: ProblemEntity, snapshot: AiProblemSnapshot, job?: AiJobEntity, frozen?: string) {
    if (!enabled()) throw new AiError("AI_MANIFEST_DISABLED");
    if (job) await loadExclusions(this.db.manager, job);
    const rows = await this.db.manager.findBy(ProblemFileEntity, { problemId: problem.id });
    // Admission plans saved before v3 have only their versioned digest.
    const expected = frozen ?? job?.input?.verification?.baseline ?? job?.input?.protocol?.baseline;
    if (expected && expected === publicationBase(snapshot, rows, problem, 2)) return expected;
    if (job) job.state.publicationSections = publicationSections(snapshot, rows, problem);
    return publicationBase(snapshot, rows, problem);
  }

  /** Called only by the fenced translation writer, in the same transaction as the statement and job checkpoint. */
  async recordTranslation(
    manager: EntityManager,
    job: AiJobEntity,
    problem: ProblemEntity,
    snapshot: AiProblemSnapshot,
    content: AiProblemSnapshot["statements"][number]
  ) {
    const id = job.state.testdataManifestId;
    if (!id || job.problemId !== problem.id || snapshot.id !== problem.id) return;
    const row = await manager.findOne(AiTestdataManifestEntity, {
      where: { id, ...afterPrimary(manager, { jobId: job.id, problemId: problem.id }), state: "pending" },
      lock
    });
    const version = row?.evidence.baseVersion;
    if ((version !== 2 && version !== 3) || row.evidence.translation) return;
    const statements = [...snapshot.statements];
    const index = statements.findIndex(entry => entry.locale === content.locale);
    if (!preservesAuthoredContent(statements[index], content)) return;
    const rows = await manager.findBy(ProblemFileEntity, { problemId: problem.id });
    const locales = statements.map(entry => entry.locale);
    const before = publicationBase(snapshot, rows, { ...problem, locales }, version);
    if (before !== row.base) return;
    statements[index < 0 ? statements.length : index] = content;
    const after = publicationBase({ ...snapshot, statements }, rows, problem, version);
    const translation = { jobId: job.id, problemId: problem.id, manifestId: row.id, before, after };
    await manager.update(AiTestdataManifestEntity, row.id, {
      evidence: {
        ...row.evidence,
        translation,
        ...(version === 3 && { baseSections: publicationSections({ ...snapshot, statements }, rows, problem) })
      }
    });
  }

  private async locked<T>(work: (manager: EntityManager) => Promise<T>) {
    return await guardPublication(this.db, () =>
      retryTransaction(attempt =>
        measure("transaction", { cause: "database", attempt: attempt + 1 }, () =>
          this.db.transaction("SERIALIZABLE", work)
        )
      )
    );
  }

  private async current(manager: EntityManager, problemId: number) {
    const problem = await manager.findOne(ProblemEntity, { where: { id: problemId }, lock });
    if (!problem) throw new AiError("NO_SUCH_PROBLEM");
    await manager.findOne(ProblemJudgeInfoEntity, { where: { problemId }, lock });
    const rows = await manager.findBy(ProblemFileEntity, { problemId });
    const snapshot = await this.publisher.snapshot(problem, manager);
    return { problem, snapshot, rows };
  }

  private async owner(manager: EntityManager, actor: UserEntity, job: AiJobEntity, problem: ProblemEntity) {
    if (!actor || !job || job.ownerId !== actor.id || job.problemId !== problem.id) throw new AiError("NO_SUCH_JOB");
    const current = await manager.findOne(UserEntity, { where: { id: actor.id }, lock: { mode: "pessimistic_read" } });
    await this.coordinator.assertCandidateAccess(current, job, problem, manager);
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
    progress?: (done: number, total: number) => Promise<void>,
    describe?: (id: string) => void
  ) {
    if (!enabled()) throw new AiError("AI_MANIFEST_DISABLED");
    const sealing = currentNode();
    if (job.input?.engine === "graph" && (sealing?.operation.kind !== "seal" || !describe))
      throw new AiError("OPERATION_LEASE_LOST");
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
    if (
      job.state.pinnedReference &&
      (!reviewBeforeInstall(job) ||
        sources.find(f => f.type === TEST && f.filename === "std.cpp")?.sha256 !== job.state.pinnedReference.digest)
    )
      throw new AiError("SOLUTION_UNAVAILABLE");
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
    if (reviewBeforeInstall(job)) {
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
    const { superseded, filtered } = await this.locked(async manager => {
      const current = await this.current(manager, problem.id);
      const baseSections = publicationSections(current.snapshot, current.rows, current.problem);
      const frozen = job.input.verification?.baseline ?? job.input.protocol?.baseline;
      const baseVersion =
        frozen === base && publicationBase(current.snapshot, current.rows, current.problem, 2) === base ? 2 : 3;
      if (publicationBase(current.snapshot, current.rows, current.problem, baseVersion) !== base)
        throw new AiError("PROBLEM_CHANGED_DURING_AI", changedSection(job.state.publicationSections, baseSections));
      const user = await this.coordinator.assertJob(job, manager, current.problem);
      await verifyPackage(manager, job, base);
      const { keep, proposed, remove } = await manifestLayout(
        manager,
        current.problem,
        current.rows,
        entries,
        info,
        !!job.input.verification
      );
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
      const settings = structuredClone(info);
      this.validate(current.problem, settings, proposed, unlimited);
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
        digest: publicationDigest(base, problem.type, settings, entries),
        review: reviewBeforeInstall(job),
        installed: false,
        invalidate: false,
        state: "staging",
        judgeInfo: settings,
        evidence: {
          ...evidence,
          caseOrigin: "protected_holdout",
          cases: changes,
          baseVersion,
          ...(baseVersion === 3 && { baseSections })
        },
        createdAt,
        expiresAt: new Date(+createdAt + DAY)
      });
      await manager.insert(AiManifestFileEntity, entries);
      await rememberProtectedFiles(
        manager,
        problem.id,
        entries.filter(entry => entry.type === TEST).map(entry => entry.sha256)
      );
      return { superseded: unfinished.map(r => r.id), filtered: settings };
    });
    // The subsequent workflow checkpoint fingerprints the settings accepted by the committed validator.
    for (const key of Object.keys(info)) if (!Object.prototype.hasOwnProperty.call(filtered, key)) delete info[key];
    Object.assign(info, filtered);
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
      await transactionWithRetry(this.db, "READ COMMITTED", async manager => {
        await this.coordinator.assertJob(job, manager, problem);
        const result = await manager.update(
          AiTestdataManifestEntity,
          { id: manifestId, state: "staging" },
          { state: "sealed" }
        );
        if (result.affected !== 1) throw new AiError("CANDIDATE_EXPIRED");
        job.state.testdataManifestDigest = publicationDigest(base, problem.type, filtered, entries);
        if (sealing) {
          job.state.graphSealed = {
            id: manifestId,
            base,
            digest: job.state.testdataManifestDigest,
            operationId: sealing.operation.id
          };
          describe(manifestId);
          // A restarted worker can commit the head and publish this exact manifest even after scratch is gone.
          await this.coordinator.saveInTransaction(manager, job, { state: compactState(job) });
        }
      });
    } catch (e) {
      if (sealing && job.state.graphSealed?.id === manifestId) {
        const sealed = await this.db.manager.existsBy(AiTestdataManifestEntity, {
          id: manifestId,
          jobId: job.id,
          state: "sealed"
        });
        if (sealed) throw e;
        delete job.state.testdataManifestId;
        delete job.state.graphSealed;
        delete job.state.generated;
      }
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
      await this.db.manager.delete(AiManifestFileEntity, {
        ...afterPrimary(this.db, { manifestId: id }),
        uuid: In(ids)
      });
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

  private async compatible(manager: EntityManager, row: AiTestdataManifestEntity, snapshot: AiProblemSnapshot) {
    return (
      row.evidence.baseVersion !== undefined ||
      compatibleLegacyJudging(row, snapshot, await manager.findBy(AiManifestFileEntity, { manifestId: row.id }))
    );
  }

  private async install(
    manager: EntityManager,
    row: AiTestdataManifestEntity,
    problem: ProblemEntity,
    existing: ProblemFileEntity[],
    samples: AiProblemSnapshot["samples"],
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
    await manager.update(ProblemEntity, problem.id, { privateTestData: true });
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
    const identity = judgingIdentity(
      this.types,
      this.config.config.resourceLimit.problemSamplesToRun,
      problem,
      row.judgeInfo,
      proposed,
      samples
    );
    row.evidence.installation = installationProof(row, entries, identity);
    await manager.update(AiTestdataManifestEntity, row.id, {
      state: "approved",
      installed: true,
      evidence: row.evidence,
      invalidate: true,
      expiresAt: new Date(Date.now() + 30 * DAY)
    });
    row.state = "approved";
    row.installed = true;
    await checkActivation(manager, row, async () => {
      const actual = await this.current(manager, problem.id);
      if (!actual.snapshot.submittable) throw new AiError("CANDIDATE_DIGEST_MISMATCH");
      return judgingIdentity(
        this.types,
        this.config.config.resourceLimit.problemSamplesToRun,
        actual.problem,
        actual.snapshot.judgeInfo,
        actual.rows,
        actual.snapshot.samples
      );
    });
    return identity;
  }

  /** A persisted checkpoint names this sealed attempt before the settings transaction. A lost commit reply reuses it. */
  async finish(job: AiJobEntity, id: string, snapshot: AiProblemSnapshot) {
    if (!manifestEnabled(job)) throw new AiError("AI_MANIFEST_DISABLED");
    const reviewed = await this.locked(async manager => {
      const current = await this.current(manager, job.problemId);
      const user = await this.coordinator.assertJob(job, manager, current.problem);
      const row = await manager.findOne(AiTestdataManifestEntity, {
        where: { id, ...afterPrimary(manager, { jobId: job.id, problemId: current.problem.id }) },
        lock
      });
      if (!row) throw new AiError("CANDIDATE_EXPIRED");
      if (
        row.state === "approved" ||
        row.state === "pending" ||
        (row.review && ["stale", "discarded"].includes(row.state))
      )
        return false;
      const activate = async () => {
        if (row.state !== "sealed" || +row.expiresAt <= Date.now()) throw new AiError("CANDIDATE_EXPIRED");
        if (!matchesPublicationBase(row, current.snapshot, current.rows, current.problem))
          throw new AiError(
            "PROBLEM_CHANGED_DURING_AI",
            changedSection(
              row.evidence.baseSections,
              publicationSections(current.snapshot, current.rows, current.problem)
            )
          );
        if (!(await this.compatible(manager, row, current.snapshot)))
          throw new AiError("CANDIDATE_REGENERATION_REQUIRED");
        // The locked base already verified every judging input. Carry forward concurrent metadata without writing it.
        const expected =
          row.evidence.baseVersion !== undefined ? { ...snapshot, ...publicationMetadata(current.snapshot) } : snapshot;
        await this.publisher.authorizeTestdataCommit(job, expected, manager, current.problem);
        await verifyPackage(manager, job, row.base);
        if (row.review || reviewBeforeInstall(job)) {
          const requests = await this.scores.enqueue(manager, job, user, current.problem, id);
          await manager.update(AiTestdataManifestEntity, id, {
            review: true,
            state: "pending",
            evidence: { ...row.evidence, comparisons: { version: 1, requests } },
            expiresAt: new Date(+row.createdAt + 7 * DAY)
          });
          return true;
        }
        await this.install(manager, row, current.problem, current.rows, current.snapshot.samples, user);
        return "installed";
      };
      if (job.input?.engine !== "graph") return await activate();
      const graph = currentGraph();
      if (!graph || row.digest !== job.state.graphSealed?.digest || id !== job.state.graphSealed.id)
        throw new AiError("WORKSPACE_CONFLICT");
      return await graph.install(manager, activate);
    });
    if (reviewed === "installed") milestone("active");
    else if (reviewed) {
      milestone("review");
      this.scores.wake();
    }
    await this.flushInvalidation(id);
  }

  async candidate(
    actor: UserEntity,
    jobId: string,
    action: "get" | "approve" | "discard" = "get",
    digest?: string,
    waiver?: AiComparisonWaiverDto
  ) {
    if (!actor) throw new AiError("PERMISSION_DENIED");

    const job = await this.db.manager.findOne(AiJobEntity, {
      where: { id: jobId, ownerId: actor.id },
      select: ["id", "ownerId", "problemId", "input"]
    });
    if (!job) throw new AiError(action === "get" ? "NO_SUCH_JOB" : "PERMISSION_DENIED");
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
        select: ["id", "ownerId", "problemId", "status", "action", "projection", "state", "input"]
      });
      const user = await this.owner(manager, actor, locked, current.problem);
      const attempt = locked.state.testdataManifestId;
      const row = await manager.findOne(AiTestdataManifestEntity, {
        where: attempt
          ? { id: attempt, ...afterPrimary(manager, { ...displayed, problemId: current.problem.id }) }
          : { ...displayed, problemId: current.problem.id },
        order: { createdAt: "DESC", id: "DESC" },
        lock
      });
      if (
        !row ||
        (!attempt &&
          (row.evidence.baseVersion !== undefined ||
            (await manager.countBy(AiTestdataManifestEntity, { jobId })) !== 1))
      )
        return { error: action === "get" ? null : "NO_CANDIDATE", candidate: null, id: null };
      const wasPending = row.state === "pending";
      const expiresAt = new Date(+row.createdAt + 7 * DAY);
      if (row.state === "pending" && +row.expiresAt <= Date.now()) await this.retire(manager, row, "expired");
      if (
        row.state === "pending" &&
        (!matchesPublicationBase(row, current.snapshot, current.rows, current.problem) || locked.status === "cancelled")
      )
        await this.retire(manager, row, "stale");
      if (row.state === "pending" && !(await this.compatible(manager, row, current.snapshot))) {
        row.evidence.regenerationRequired = true;
        await manager.update(AiTestdataManifestEntity, row.id, { evidence: row.evidence });
        await this.retire(manager, row, "stale");
      }
      let error: string = null;
      let identity: ReturnType<typeof judgingIdentity>;
      if (action !== "get") {
        if (row.evidence.regenerationRequired) error = "CANDIDATE_REGENERATION_REQUIRED";
        else if (
          row.state === "stale" ||
          (row.state === "discarded" && action === "approve") ||
          (row.state === "approved" && action === "discard")
        )
          error = "CANDIDATE_STALE";
        else if (row.state === "expired") error = "CANDIDATE_EXPIRED";
        else if (action === "approve" && row.digest !== digest) error = "CANDIDATE_DIGEST_MISMATCH";
        else if (row.state === "pending" && action === "discard") {
          await this.retire(manager, row, "discarded");
          await this.coordinator.recordAiAudit(user, "candidate.discard", locked, { digest: row.digest }, manager);
        }
      }
      const manage = await this.privileges.userHasPrivilege(user, UserPrivilegeType.ManageProblem, manager);
      const review = await this.scores.review(manager, row, locked, user, current.problem, manage);
      if (!error && action === "approve") {
        const decision = decideComparisons(row, review, user.id, manage, waiver);
        if (decision.error) error = decision.error;
        else if (row.state === "pending") {
          if (
            (locked.state.provenanceRequired || (locked.input?.settings ?? aiSite()).provenance) &&
            locked.state.workflow?.provenance?.status !== "verified"
          )
            throw new AiError("AI_PROVENANCE_POLICY");
          await verifyPackage(manager, locked, row.base);
          if (decision.receipt) {
            row.evidence.waiver = decision.receipt;
            review.comparisons.status = "waived";
            review.comparisons.canWaive = false;
          }
          await this.coordinator.assertControls?.(locked, user, manager);
          identity = await this.install(manager, row, current.problem, current.rows, current.snapshot.samples, user);
          installed = true;
          await this.coordinator.recordAiAudit(
            user,
            "candidate.approve",
            locked,
            {
              digest: row.digest,
              manifestId: row.id,
              comparisons: review.comparisons,
              ...(decision.receipt ? { waiver: decision.receipt } : {})
            },
            manager
          );
        }
      }
      if (wasPending && row.state !== "pending") await this.coordinator.reviewDecision?.(manager, locked, installed);
      if (!installed && row.installed && current.snapshot.submittable)
        identity = judgingIdentity(
          this.types,
          this.config.config.resourceLimit.problemSamplesToRun,
          current.problem,
          current.snapshot.judgeInfo,
          current.rows,
          current.snapshot.samples
        );
      return {
        id: row.id,
        installed,
        error,
        candidate: {
          state: row.state,
          publication: manifestPublication(row, identity).publication,
          digest: row.digest,
          createdAt: row.createdAt,
          expiresAt,
          cases: row.evidence.cases,
          referenceAgreement: row.evidence.referenceAgreement,
          rejectedPrograms: row.evidence.rejectedPrograms,
          cost: locked.projection?.metrics ?? null,
          scoreChanges: review.scoreChanges,
          comparisons: review.comparisons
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
          // Reconcile installations edited by older writers before renewing ownership.
          const files = await manager.findBy(AiManifestFileEntity, { manifestId: id });
          const actual = await manager.findBy(ProblemFileEntity, { problemId: row.problemId });
          const live = new Map(actual.map(file => [file.uuid, file]));
          const gone = files.filter(file => {
            const current = live.get(file.uuid);
            return !current || current.filename !== file.filename || current.type !== file.type;
          });
          if (gone.length)
            await manager.delete(AiManifestFileEntity, { manifestId: id, uuid: In(gone.map(f => f.uuid)) });
          await manager.update(AiTestdataManifestEntity, id, {
            installed: gone.length < files.length,
            expiresAt: new Date(+now + 30 * DAY)
          });
          return;
        }
        // Distinguish deliberate retirement from a missing live reference in
        // restored backups. Never attach the marker to a newer attempt.
        const owner = await manager.findOne(AiJobEntity, { where: { id: row.jobId }, lock });
        if (owner?.state.testdataManifestId === id) {
          if (["queued", "running"].includes(owner.status)) {
            await manager.update(AiTestdataManifestEntity, id, { expiresAt: new Date(+now + DAY) });
            return;
          }
          const state: AiJobEntity["state"] = {
            ...owner.state,
            testdataManifestDigest: row.digest,
            retiredManifest: { id, digest: row.digest }
          };
          if (state.graphSealed?.id === id) delete state.graphSealed;
          await manager.update(AiJobEntity, owner.id, { state });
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
