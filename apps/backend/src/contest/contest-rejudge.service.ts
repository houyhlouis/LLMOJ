import { randomUUID } from "crypto";

import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit
} from "@nestjs/common";
import { InjectDataSource } from "@nestjs/typeorm";

import { DataSource, EntityManager, In } from "typeorm";

import { SubmissionStatus } from "@libreoj/judge-protocol";

import { copyReviewedGrades, prepareDeltas, publishGrades, verifiedDeltas } from "./contest-candidate-publication";
import { candidateOwnerIds } from "./contest-candidate-owners";
import { gradesUnchanged, invalidateGrades, observeGrades } from "./contest-grade-generation";
import { reviewBaseline } from "./contest-review-baseline";
import { ContestGradeReleaseEntity as Release } from "./contest-publication.entity";
import { ContestAccessService } from "./contest-access.service";
import { ContestRejudgeCandidateEntity as Candidate, candidateMode } from "./contest-rejudge-candidate.entity";
import { CandidateSummary, candidateConflict, ContestRejudgeCandidates } from "./contest-rejudge-candidate";
import { ContestScoreService } from "./contest-score.service";
import { ContestEntity } from "./contest.entity";
import { ContestProblemEntity } from "./contest-problem.entity";
import {
  ContestRejudgeBatchEntity as Batch,
  ContestRejudgeItemEntity as Item,
  RejudgeItemStatus
} from "./contest-rejudge.entity";

import { AccessTransaction, accessLock, accessManager } from "../access/access-transaction";
import { AuditLogEntity } from "../audit/audit-log.entity";
import { getCurrentRequest } from "../auth/auth.middleware";
import { sqlIdEquals, sqlTextId } from "../database/database.utils";
import { isTransactionConflict, transactionWithRetry } from "../database/transaction-retry";
import { logger } from "../logger";
import { UserEntity } from "../user/user.entity";
import { SubmissionEntity } from "../submission/submission.entity";
import { SubmissionDetailEntity } from "../submission/submission-detail.entity";
import { SubmissionJudgingService } from "../submission/submission-judging.service";
import { ProblemEntity } from "../problem/problem.entity";
import { ProblemDataVersionEntity } from "../problem/problem-data-version.entity";
import { teamResourceAccess } from "../team/team-access";
import { LockLeaseLostError } from "../redis/lock-lease";

// Admit up to eight replacements per second, with at most eight outstanding, at the existing rejudge priority.
const WINDOW = 8;
const TICK_MS = 1000;
const LEASE_SECONDS = 30;
const RETENTION_DAYS = 30;
const DECISION_ATTEMPTS = 3;
const counts = () => ({ total: 0, queued: 0, dispatched: 0, done: 0, skipped: 0, failed: 0 });
const denied = () =>
  new ForbiddenException({ error: "PERMISSION_DENIED", message: "Contest rejudge permission required" });

@Injectable()
export class ContestRejudgeService implements OnModuleInit, OnModuleDestroy {
  constructor(
    @InjectDataSource() private readonly db: DataSource,
    private readonly access: ContestAccessService,
    private readonly judging: SubmissionJudgingService
  ) {
    this.candidates = new ContestRejudgeCandidates(db, judging);
  }

  private readonly candidates: ContestRejudgeCandidates;

  private timer: ReturnType<typeof setInterval>;
  private sweep: ReturnType<typeof setInterval>;
  private working = false;

  onModuleInit() {
    this.timer = setInterval(() => this.wake(), TICK_MS);
    this.timer.unref();
    this.sweep = setInterval(() => this.cleanup().catch(e => logger.error(`Rejudge retention: ${e}`)), 3600000);
    this.sweep.unref();
    this.wake();
  }

  onModuleDestroy() {
    clearInterval(this.timer);
    clearInterval(this.sweep);
    this.timer = null;
  }

  private wake() {
    if (!this.timer || this.working) return;
    this.working = true;
    this.recover()
      .catch(e => logger.error(`Contest rejudge recovery: ${e}`))
      .finally(() => {
        this.working = false;
      });
  }

  private async authorize(userId: number, id: number, tx?: AccessTransaction, exclusive = false) {
    if (!userId) throw denied();
    const manager = accessManager(tx) ?? this.db.manager;
    const actor = await manager.findOne(UserEntity, {
      where: { id: userId },
      ...accessLock(tx)
    });
    if (!actor) throw denied();
    if (
      exclusive &&
      !(await manager.findOne(ContestEntity, {
        where: { id },
        select: ["id"],
        lock: { mode: "pessimistic_write" }
      }))
    )
      throw new NotFoundException();
    if (!(await this.access.get(actor, id, false, tx)).manager || !(await this.access.canRejudge(actor, tx)))
      throw denied();
    return actor;
  }

  private async audit(
    manager: EntityManager,
    actorId: number,
    batch: Batch,
    action: "start" | "resume" | "cancel" | "apply" | "revert" | "discard",
    digest?: string
  ) {
    return await manager.insert(AuditLogEntity, {
      userId: actorId,
      action: `contest.rejudge.${action}`,
      time: new Date(),
      ip: getCurrentRequest()?.ip || "127.0.0.1",
      details: {
        contestId: batch.contestId,
        batchId: batch.id,
        operationId: batch.operationId,
        ...(digest ? { digest } : {})
      }
    });
  }

  private async assertNoOtherBatch(manager: EntityManager, contestId: number, except?: number) {
    // A cancelled batch may still be settling its last replacements. Let those finish before another batch can
    // supersede them; resuming the same batch keeps its in-flight work.
    const active = await manager
      .createQueryBuilder(Batch, "b")
      .select("b.id")
      .where("b.contestId = :contestId AND b.id <> :except", { contestId, except: except ?? 0 })
      .andWhere(
        "(b.state = 'running' OR EXISTS (SELECT 1 FROM contest_rejudge_item i WHERE i.batchId=b.id AND i.status='dispatched'))"
      )
      .getOne();
    const release = active ? null : await manager.findOneBy(Release, { contestId });
    if (active || release)
      throw new ConflictException({
        error: "REJUDGE_IN_PROGRESS",
        message: "A contest rejudge is already running",
        batchId: active?.id ?? release.batchId
      });
  }

  private async verifySelection(
    manager: EntityManager,
    batch: Batch,
    contestId: number,
    selection: number[],
    mode: "candidate" | "official"
  ) {
    if (
      batch.contestId !== contestId ||
      JSON.stringify(batch.selection) !== JSON.stringify(selection) ||
      (mode === "candidate") !== (await manager.existsBy(Candidate, { batchId: batch.id }))
    )
      throw new ConflictException({
        error: "REJUDGE_OPERATION_MISMATCH",
        message: "Operation already used for a different selection"
      });
  }

  async start(
    user: UserEntity,
    contestId: number,
    operationId: string,
    problemIds?: number[],
    mode: "candidate" | "official" = "official"
  ) {
    // Reject unauthorized requests before acquiring locks on every selected problem.
    await this.authorize(user?.id, contestId);
    const selection = problemIds ? [...new Set(problemIds)].sort((a, b) => a - b) : null;
    const generation = mode === "candidate" && candidateMode() ? await observeGrades(this.db, contestId) : undefined;
    const prepared =
      generation &&
      (await this.db.transaction("REPEATABLE READ", async manager => {
        if (await manager.existsBy(Release, { contestId })) return null;
        return await reviewBaseline(manager, contestId);
      }));
    const create = async (manager: EntityManager) => {
      // Discover all possible pins without locks, including removed slots with historical submissions.
      // Verify the set again under the contest lock before taking any data versions.
      const observed: { problemId: number }[] = await manager.query(
        `SELECT problemId FROM contest_problem WHERE contestId=?
         UNION SELECT problemId FROM submission WHERE contestId=?`,
        [contestId, contestId]
      );
      const locked = await manager.find(ProblemEntity, {
        where: { id: In(observed.map(row => row.problemId).filter(id => !selection || selection.includes(id))) },
        select: ["id"],
        order: { id: "ASC" },
        lock: { mode: "pessimistic_read" }
      });
      const actor = await this.authorize(user?.id, contestId, manager, true);
      if (mode === "candidate" && !candidateMode()) throw candidateConflict("CANDIDATE_MODE_DISABLED");
      const same = await manager.findOneBy(Batch, { operationId });
      if (same) {
        await this.verifySelection(manager, same, contestId, selection, mode);
        return (await this.describe([same], manager))[0];
      }
      await this.assertNoOtherBatch(manager, contestId);
      if (mode === "candidate" && (!prepared || !(await gradesUnchanged(manager, contestId, generation))))
        throw candidateConflict("CANDIDATE_STALE");
      const slots = await manager.find(ContestProblemEntity, {
        where: { contestId, ...(selection ? { problemId: In(selection) } : {}) },
        select: ["problemId"]
      });
      if (selection && (!selection.length || slots.length !== selection.length))
        throw new BadRequestException("Unknown contest problem selection");
      // Admission holds a shared contest lock through commit. The exclusive creator snapshots membership in SQL
      // without materializing the submission list in Node, even on contests with many thousands of submissions.
      const [{ cutoff }] = await manager.query("SELECT COALESCE(MAX(id),0) cutoff FROM submission WHERE contestId=?", [
        contestId
      ]);
      const batch = await manager.save(Batch, {
        operationId,
        contestId,
        operatorId: actor.id,
        operatorName: actor.username,
        actingOperatorId: actor.id,
        selection,
        pins: [],
        cutoff: Number(cutoff),
        state: "running",
        createdAt: new Date(),
        workAfter: new Date(0)
      });
      await manager.query(
        `INSERT INTO contest_rejudge_item (batchId,submissionId,submitterId,problemId,status,reason,finishedAt)
         SELECT ?,id,submitterId,problemId,IF(status IN ('Fake','Hacked'),'skipped','queued'),
           CASE status WHEN 'Fake' THEN 'SUBMISSION_FAKE' WHEN 'Hacked' THEN 'SUBMISSION_HACKED' END,
           IF(status IN ('Fake','Hacked'),NOW(3),NULL) FROM submission
         WHERE contestId=? AND id<=?${selection ? " AND problemId IN (?)" : ""}`,
        [batch.id, contestId, batch.cutoff, ...(selection ? [selection] : [])]
      );
      const groups: { problemId: number }[] = await manager.query(
        "SELECT DISTINCT problemId FROM contest_rejudge_item WHERE batchId=? ORDER BY problemId",
        [batch.id]
      );
      /* eslint-disable no-await-in-loop -- Lock problems in a fixed order; each gets one immutable data version. */
      const problems = [...new Set([...slots, ...groups].map(p => p.problemId))].sort((a, b) => a - b);
      const lockedIds = new Set(locked.map(row => row.id));
      if (problems.some(id => !lockedIds.has(id)))
        throw new ConflictException("Contest problems changed. Retry the rejudge.");
      for (const problemId of problems) {
        const version = await this.judging.dataVersionToPin(manager.create(ProblemEntity, { id: problemId }), manager, {
          rejudgeFrom: null
        });
        batch.pins.push({ problemId, dataVersionId: version.id });
        await manager.update(Item, { batchId: batch.id, problemId }, { dataVersionId: version.id });
      }
      /* eslint-enable no-await-in-loop */
      if (!(await manager.existsBy(Item, { batchId: batch.id, status: "queued" }))) {
        batch.state = "completed";
        batch.finishedAt = new Date();
        batch.workAfter = null;
      }
      await manager.save(Batch, batch);
      if (mode === "candidate") await this.candidates.capture(manager, batch, prepared.baseline);
      await this.audit(manager, actor.id, batch, "start");
      return (await this.describe([batch], manager))[0];
    };
    try {
      const batch = await transactionWithRetry(this.db, "READ COMMITTED", create);
      this.wake();
      return { batch };
    } catch (error) {
      // Different contests have different locks. The global UUID unique index resolves their simultaneous insert.
      if (error?.driverError?.code !== "ER_DUP_ENTRY") throw error;
      const same = await this.db.manager.findOneBy(Batch, { operationId });
      if (!same) throw error;
      await this.verifySelection(this.db.manager, same, contestId, selection, mode);
      return { batch: (await this.describe([same]))[0] };
    }
  }

  async legacy(user: UserEntity, contestId: number) {
    const { batch } = await this.start(user, contestId, randomUUID());
    return { count: batch.counts.total - batch.counts.skipped, batchId: batch.id };
  }

  private async describe(batches: Batch[], manager = this.db.manager) {
    const summaries = batches.map(
      ({
        id,
        operationId,
        contestId,
        operatorId,
        operatorName,
        state,
        reason,
        createdAt,
        finishedAt,
        cutoff,
        pins
      }) => ({
        id,
        operationId,
        contestId,
        operatorId,
        operatorName,
        state,
        reason,
        createdAt,
        finishedAt,
        cutoff,
        mode: "official" as "official" | "candidate",
        counts: counts(),
        problems: pins.map(pin => ({ ...pin, total: 0, done: 0, failed: 0 }))
      })
    );
    if (!summaries.length) return summaries;
    const byId = new Map(summaries.map(summary => [summary.id, summary]));
    const candidates = await manager.findBy(Candidate, { batchId: In([...byId.keys()]) });
    for (const c of candidates) byId.get(c.batchId).mode = "candidate";
    const problemsByBatch = new Map(
      summaries.map(summary => [summary.id, new Map(summary.problems.map(p => [p.problemId, p]))])
    );
    const groups: {
      batchId: number;
      problemId: number;
      dataVersionId: number;
      status: RejudgeItemStatus;
      n: number;
    }[] = await manager.query(
      "SELECT batchId,problemId,dataVersionId,status,COUNT(*) n FROM contest_rejudge_item WHERE batchId IN (?) " +
        "GROUP BY batchId,problemId,dataVersionId,status ORDER BY batchId,problemId",
      [batches.map(batch => batch.id)]
    );
    for (const { batchId, problemId, status, n } of groups) {
      const summary = byId.get(batchId);
      const problem = problemsByBatch.get(batchId).get(problemId);
      const amount = Number(n);
      summary.counts.total += amount;
      summary.counts[status] += amount;
      problem.total += amount;
      if (status === "done" || status === "failed") problem[status] += amount;
    }
    return summaries;
  }

  async list(user: UserEntity, contestId: number) {
    await this.authorize(user?.id, contestId);
    const latest = await this.db.manager.find(Batch, { where: { contestId }, order: { id: "DESC" }, take: 20 });
    return { batches: await this.describe(latest), candidateMode: candidateMode() };
  }

  async page(user: UserEntity, contestId: number, batchId: number, status?: RejudgeItemStatus, cursor?: string) {
    await this.authorize(user?.id, contestId);
    const batch = await this.db.manager.findOneBy(Batch, { id: batchId, contestId });
    if (!batch) throw new NotFoundException();
    const query = this.db.manager
      .createQueryBuilder(Item, "i")
      .select([
        "i.submissionId",
        "i.submitterId",
        "i.problemId",
        "i.status",
        "i.reason",
        "i.dataVersionId",
        "i.finishedAt"
      ])
      .where("i.batchId=:batchId AND i.submissionId>:after", { batchId, after: Number(cursor ?? 0) });
    if (status) query.andWhere("i.status=:status", { status });
    const rows = await query.orderBy("i.submissionId", "ASC").take(51).getMany();
    return {
      batch: (await this.describe([batch]))[0],
      items: rows.slice(0, 50),
      nextCursor: rows.length > 50 ? String(rows[49].submissionId) : null
    };
  }

  async change(user: UserEntity, contestId: number, batchId: number, action: "cancel" | "resume") {
    const summary = await this.db.transaction("READ COMMITTED", async manager => {
      const actor = await this.authorize(user?.id, contestId, manager, true);
      const batch = await manager.findOne(Batch, {
        where: { id: batchId, contestId },
        lock: { mode: "pessimistic_write" }
      });
      if (!batch) throw new NotFoundException();
      const candidate = await manager.findOneBy(Candidate, { batchId });
      if (candidate && candidate.phase !== "pending") return { candidate, batch };
      if (candidate && action === "resume" && !candidateMode()) throw candidateConflict("CANDIDATE_MODE_DISABLED");
      if (action === "cancel" && batch.state === "running") {
        Object.assign(batch, {
          state: "cancelled",
          reason: "CANCELLED_BY_OPERATOR",
          finishedAt: new Date(),
          leaseToken: null,
          workAfter: new Date(0)
        });
      } else if (action === "resume" && batch.state !== "running") {
        await this.assertNoOtherBatch(manager, contestId, batch.id);
        const pending = await manager.existsBy(Item, { batchId, status: In(["queued", "failed", "dispatched"]) });
        if (!pending) return (await this.describe([batch], manager))[0];
        await manager.update(Item, { batchId, status: "failed" }, { status: "queued", reason: null, finishedAt: null });
        Object.assign(batch, {
          state: "running",
          reason: null,
          finishedAt: null,
          leaseToken: null,
          workAfter: new Date(0),
          actingOperatorId: actor.id
        });
      } else return (await this.describe([batch], manager))[0];
      await manager.save(batch);
      await this.audit(manager, actor.id, batch, action);
      return (await this.describe([batch], manager))[0];
    });
    if ("candidate" in summary)
      throw candidateConflict(
        summary.candidate.phase === "stale" ? "CANDIDATE_STALE" : "CANDIDATE_FINISHED",
        await this.candidates.summary(this.db.manager, summary.batch, summary.candidate)
      );
    this.wake();
    return { batch: summary };
  }

  async candidatePage(user: UserEntity, contestId: number, batchId: number, cursor?: string) {
    return await this.db.transaction("REPEATABLE READ", async manager => {
      const view = { snapshot: manager };
      const actor = await this.authorize(user?.id, contestId, view);
      const batch = await manager.findOneBy(Batch, { id: batchId, contestId });
      if (!batch) throw new NotFoundException();
      const record = await manager.findOneBy(Candidate, { batchId });
      if (!record) throw new NotFoundException();
      const candidate = await this.candidates.summary(manager, batch, record);
      if (record.phase === "pending" && !(await this.candidates.current(manager, batch, record)))
        candidate.state = "stale";
      const offset = Number(cursor ?? 0);
      const changes = await this.candidates.changes(manager, batchId, offset);
      const contest = await manager.findOneByOrFail(ContestEntity, { id: contestId });
      const ranks =
        (await this.access.scoreboard(actor, contest, true, Date.now(), undefined, view)) === "allowed"
          ? await ContestScoreService.candidateRanks(manager, contest, batchId)
          : [];
      return {
        candidate,
        changes: changes.slice(0, 50),
        rankChanges: ranks.slice(offset, offset + 50),
        nextCursor: changes.length > 50 || ranks.length > offset + 50 ? String(offset + 50) : null
      };
    });
  }

  async decide(
    user: UserEntity,
    contestId: number,
    batchId: number,
    action: "apply" | "discard" | "revert",
    digest?: string,
    confirm?: boolean
  ) {
    await this.authorize(user?.id, contestId);
    const original = await this.db.manager.findOneBy(Batch, { id: batchId, contestId });
    const observed = await this.db.manager.findOneBy(Candidate, { batchId });
    if (!original || !observed) throw new NotFoundException();
    const summary = await this.candidates.summary(this.db.manager, original, observed);
    const applying =
      action === "apply" &&
      confirm === true &&
      observed.phase === "pending" &&
      summary.state === "ready" &&
      summary.digest === digest;
    const reverting = action === "revert" && observed.phase === "applied";
    const prepare = () =>
      candidateMode() && (applying || reverting)
        ? this.prepareDecision(original, observed, summary, applying)
        : undefined;
    let prepared = await prepare();
    const publishDecision = () =>
      this.db.transaction("READ COMMITTED", async manager => {
        const actor = await this.authorize(user.id, contestId, manager, true);
        const batch = await manager.findOne(Batch, {
          where: { id: batchId, contestId },
          lock: { mode: "pessimistic_write" }
        });
        const record = await manager.findOne(Candidate, { where: { batchId }, lock: { mode: "pessimistic_write" } });
        if (!batch || !record) throw new NotFoundException();
        const candidate = { ...summary, state: record.phase === "pending" ? summary.state : record.phase };
        if (
          record.phase === "discarded" ||
          record.phase === "reverted" ||
          (record.phase === "applied" && action !== "revert")
        )
          return { error: "CANDIDATE_FINISHED", candidate };
        if (action === "revert" && record.phase !== "applied")
          throw candidateConflict(record.phase === "stale" ? "CANDIDATE_STALE" : "CANDIDATE_INCOMPLETE", candidate);
        if (action !== "discard" && !candidateMode()) throw candidateConflict("CANDIDATE_MODE_DISABLED");
        if (action === "apply" && confirm !== true)
          throw new BadRequestException("Explicit publication confirmation required");
        if (action === "apply" && record.phase === "pending") {
          if (candidate.state !== "ready") throw candidateConflict("CANDIDATE_INCOMPLETE", candidate);
          if (digest !== candidate.digest) throw candidateConflict("CANDIDATE_DIGEST_MISMATCH", candidate);
        }
        // A token can change on an unrelated edit. Only a fresh comparison can
        // establish whether the reviewed grades or settings actually changed.
        if (prepared && !(await gradesUnchanged(manager, contestId, prepared.generation))) return null;
        if (
          action !== "discard" &&
          (!prepared ||
            record.phase !== observed.phase ||
            record.baseline !== observed.baseline ||
            record.published !== observed.published ||
            record.revision !== observed.revision ||
            batch.operationId !== original.operationId ||
            JSON.stringify(batch.selection) !== JSON.stringify(original.selection) ||
            JSON.stringify(batch.pins) !== JSON.stringify(original.pins) ||
            (action === "apply" && !(await this.candidates.authorized(manager, batch, prepared.owners, true))))
        ) {
          if (record.phase === "pending") await manager.update(Candidate, batchId, { phase: "stale" });
          return {
            candidate: { ...candidate, state: record.phase === "applied" ? "applied" : "stale" } as CandidateSummary,
            error: "CANDIDATE_STALE"
          };
        }
        let activated = false;
        if (action === "discard") {
          const active = await manager.findBy(Item, { batchId, status: "dispatched" });
          for (const item of active) {
            // eslint-disable-next-line no-await-in-loop -- Close at most WINDOW leases with their attempt record in this transaction.
            await this.judging.cancelShadow(manager, item.taskId);
          }
          await manager.update(
            Item,
            { batchId, status: In(["queued", "dispatched", "failed"]) },
            { status: "skipped", reason: "CANDIDATE_DISCARDED", finishedAt: new Date() }
          );
          record.phase = "discarded";
        } else {
          if (await manager.existsBy(Release, { contestId })) throw candidateConflict("CANDIDATE_STALE", candidate);
          await invalidateGrades(manager, contestId, true);
          activated = await publishGrades(
            manager,
            this.judging,
            contestId,
            batchId,
            actor.id,
            action,
            candidate.counts.total
          );
          record.phase = action === "apply" ? "applied" : "reverted";
        }
        const audit = await this.audit(manager, actor.id, batch, action, candidate.digest);
        if (action !== "discard") record.revision = audit.identifiers[0].id;
        if (action === "apply") record.published = prepared.after(record.revision);
        await manager.save(record);
        await manager.update(Batch, batchId, {
          state: "completed",
          leaseToken: null,
          finishedAt: new Date(),
          workAfter: null
        });
        return { candidate: { ...candidate, state: record.phase } as CandidateSummary, activated };
      });
    const decideOnce = () =>
      action === "discard"
        ? publishDecision()
        : this.judging.withPublicationLocks(
            original.pins.map(pin => pin.problemId),
            publishDecision
          );
    /* eslint-disable no-await-in-loop -- Release all locks before retrying the full decision or preparing again. */
    for (let attempt = 1; ; attempt++) {
      let result: Awaited<ReturnType<typeof decideOnce>>;
      try {
        result = await decideOnce();
      } catch (error) {
        // Clarifications and virtual starts lock a participant before the contest.
        // Team authorization can meet that participant after locking the contest.
        const driver = error?.driverError ?? error;
        const timeout = driver?.errno === 1205 || driver?.code === "ER_LOCK_WAIT_TIMEOUT";
        if (attempt >= DECISION_ATTEMPTS || !(timeout || isTransactionConflict(error))) throw error;
        continue;
      }
      if (!result) {
        if (attempt >= DECISION_ATTEMPTS) throw candidateConflict("CANDIDATE_STALE", summary);
        prepared = await prepare();
        continue;
      }
      // The client reads the winning state from an action response; HTTP errors expose only their code.
      if (result.error === "CANDIDATE_FINISHED") return result;
      if (result.error) throw candidateConflict(result.error, result.candidate);
      if (result.activated) this.wake();
      return { candidate: result.candidate };
    }
    /* eslint-enable no-await-in-loop */
  }

  private async prepareDecision(batch: Batch, record: Candidate, summary: CandidateSummary, apply: boolean) {
    if (!apply) await this.finishPublication(batch);
    const { id: batchId, contestId } = batch;
    await prepareDeltas(this.db, batchId);
    const generation = await observeGrades(this.db, contestId);
    return await this.db.transaction("REPEATABLE READ", async manager => {
      // Ready images are immutable. A competing decision must change the locked
      // candidate phase. Hash the images and grade history without any writer locks.
      if ((await manager.existsBy(Release, { contestId })) || !(await verifiedDeltas(manager, batchId))) return null;
      if ((await this.candidates.summary(manager, batch, record)).digest !== summary.digest) return null;
      const snapshot = await reviewBaseline(
        manager,
        contestId,
        apply ? { batchId, total: summary.counts.total } : undefined
      );
      if (
        apply
          ? record.baseline !== snapshot.baseline
          : record.published !== snapshot.published && record.published !== snapshot.baseline
      )
        return null;
      return { generation, after: snapshot.after, owners: apply ? await candidateOwnerIds(manager, batchId) : [] };
    });
  }

  private async copyPage(batch: Batch) {
    return await this.judging.withPublicationLocks(
      batch.pins.map(pin => pin.problemId),
      () =>
        this.db.transaction("READ COMMITTED", async manager => {
          const release = await manager.findOne(Release, {
            where: { contestId: batch.contestId, batchId: batch.id },
            lock: { mode: "pessimistic_write" }
          });
          if (!release) return false;
          return await copyReviewedGrades(manager, this.judging, batch.id, release.actorId, release.action, release);
        })
    );
  }

  private async finishPublication(batch: Batch) {
    // A revert may immediately follow activation. Never hold a lock between pages.
    // eslint-disable-next-line no-await-in-loop -- Each page commits before acquiring the next release lock.
    while (await this.copyPage(batch)) {
      // eslint-disable-next-line no-await-in-loop -- Yield between committed checkpoints.
      await new Promise(resolve => setImmediate(resolve));
    }
  }

  /** One bounded turn. Oldest due first, including cancelled batches whose dispatched jobs still need outcomes. */
  async recover() {
    const [active] = await this.db.manager.find(Release, { order: { activatedAt: "ASC", contestId: "ASC" }, take: 1 });
    if (active) {
      const batch = await this.db.manager.findOneBy(Batch, { id: active.batchId });
      if (batch) await this.copyPage(batch);
    }
    const due: { id: number }[] = await this.db.query(
      "SELECT id FROM contest_rejudge_batch WHERE workAfter<=NOW(3) ORDER BY workAfter,id LIMIT 4"
    );
    for (const { id } of due) {
      // eslint-disable-next-line no-await-in-loop -- One active slice per process.
      await this.work(id);
    }
  }

  async cleanup() {
    await this.db.query(`DELETE FROM contest_rejudge_batch WHERE state <> 'running' AND workAfter IS NULL
      AND NOT EXISTS (SELECT 1 FROM contest_grade_release a WHERE a.contestId=contest_rejudge_batch.contestId AND a.batchId=contest_rejudge_batch.id)
      AND finishedAt < NOW(3) - INTERVAL ${RETENTION_DAYS} DAY LIMIT 20`);
  }

  async work(id: number) {
    const token = randomUUID();
    const lease = await this.db.query(
      `UPDATE contest_rejudge_batch SET leaseToken=?,workAfter=NOW(3)+INTERVAL ${LEASE_SECONDS} SECOND WHERE id=? AND workAfter<=NOW(3)`,
      [token, id]
    );
    if (!lease.affectedRows) return;
    const batch = await this.db.manager.findOneBy(Batch, { id, leaseToken: token });
    if (!batch) return;
    await this.settleJobs(id, token);
    if (batch.state === "running") {
      const active = await this.db.manager.countBy(Item, { batchId: id, status: "dispatched" });
      if (active < WINDOW) {
        const items = await this.db.manager.find(Item, {
          where: { batchId: id, status: "queued" },
          order: { submissionId: "ASC" },
          take: WINDOW - active
        });
        for (const item of items) {
          // eslint-disable-next-line no-await-in-loop -- Bounded, serialized with permission changes and cancellation.
          if (!(await this.processItem(batch, item, token))) break;
        }
      }
    }
    await this.db.transaction("READ COMMITTED", async manager => {
      const current = await manager.findOne(Batch, {
        where: { id, leaseToken: token },
        lock: { mode: "pessimistic_write" }
      });
      if (!current) return;
      const inFlight = await manager.existsBy(Item, { batchId: id, status: "dispatched" });
      if (
        current.state === "running" &&
        !inFlight &&
        !(await manager.existsBy(Item, { batchId: id, status: "queued" }))
      ) {
        current.state = "completed";
        current.finishedAt = new Date();
      }
      await manager.update(Batch, id, {
        state: current.state,
        finishedAt: current.finishedAt,
        leaseToken: null,
        workAfter: current.state === "running" || inFlight ? () => "NOW(3)+INTERVAL 1 SECOND" : null
      });
    });
  }

  private async settleJobs(id: number, token: string) {
    // Finished is committed in the judge's fenced result transaction. A failed job becomes retryable once the
    // submission's SystemError has committed; queue reconciliation finishes that step after a crash.
    await this.db.query(
      "UPDATE contest_rejudge_item i JOIN contest_rejudge_batch b ON b.id=i.batchId " +
        `JOIN judge_job j ON ${sqlIdEquals("j.taskId", "i.taskId")} ` +
        "LEFT JOIN submission s ON s.id=i.submissionId " +
        "SET i.status=CASE j.state WHEN 'Finished' THEN 'done' WHEN 'Failed' THEN 'failed' ELSE 'skipped' END," +
        "i.reason=CASE WHEN j.state='Canceled' THEN 'SUBMISSION_SUPERSEDED' WHEN j.state='Failed' THEN " +
        "IF(j.lastError LIKE '%Pinned data version%', 'DATA_VERSION_UNAVAILABLE','JUDGE_TASK_FAILED') ELSE NULL END,i.finishedAt=j.finishedAt " +
        "WHERE i.batchId=? AND b.leaseToken=? AND b.workAfter>NOW(3) AND i.status='dispatched' AND " +
        `(j.state IN ('Finished','Canceled') OR (j.state='Failed' AND NOT (${sqlTextId("s.taskId")} <=> ${sqlTextId("j.taskId")})))`,
      [id, token]
    );
  }

  private async processItem(batch: Batch, item: Item, token: string): Promise<boolean> {
    const key = { batchId: batch.id, submissionId: item.submissionId };
    try {
      return await this.judging.lockSubmission({ id: item.submissionId, problemId: item.problemId }, true, async () => {
        const result = await this.db.transaction("READ COMMITTED", async manager => {
          // Same order as the actions and contest admission: user, contest, batch, submission.
          let actor: UserEntity;
          try {
            actor = await this.authorize(batch.actingOperatorId, batch.contestId, manager);
          } catch (error) {
            if (!(error instanceof ForbiddenException)) throw error;
          }
          const current = await manager
            .createQueryBuilder(Batch, "b")
            .where({ id: batch.id, state: "running", leaseToken: token })
            .andWhere("b.workAfter>NOW(3)")
            .setLock("pessimistic_write")
            .getOne();
          if (!current) return { proceed: false };
          if (!actor) {
            await manager.update(Batch, batch.id, {
              state: "stopped",
              reason: "PERMISSION_DENIED",
              finishedAt: new Date()
            });
            return { proceed: false };
          }
          const row = await manager.findOneBy(Item, { ...key, status: "queued" });
          if (!row) return { proceed: true };
          const s = await manager.findOne(SubmissionEntity, {
            where: { id: row.submissionId },
            lock: { mode: "pessimistic_write" }
          });
          const candidate = await manager.findOneBy(Candidate, { batchId: batch.id });
          if (candidate && (!candidateMode() || candidate.phase !== "pending")) {
            await manager.update(Batch, batch.id, {
              state: "stopped",
              reason: candidateMode() ? "CANDIDATE_STALE" : "CANDIDATE_MODE_DISABLED",
              finishedAt: new Date()
            });
            return { proceed: false };
          }
          const skipped = await this.ineligible(manager, row, s, batch.contestId, !!candidate);
          if (skipped) {
            await manager.update(Item, key, { status: "skipped", reason: skipped, finishedAt: new Date() });
            return { proceed: true };
          }
          if (!(await this.available(manager, row))) {
            await manager.update(Item, key, {
              status: "failed",
              reason: "DATA_VERSION_UNAVAILABLE",
              finishedAt: new Date()
            });
            return { proceed: true };
          }
          if (candidate) return { proceed: true, afterCommit: await this.candidates.dispatch(manager, row) };
          const afterCommit = await this.judging.queuePinnedSubmission(
            manager,
            s,
            row.dataVersionId,
            true,
            actor.id,
            row.taskId
          );
          await manager.update(Item, key, { status: "dispatched", taskId: s.taskId, reason: null, finishedAt: null });
          return { proceed: true, afterCommit };
        });
        await result.afterCommit?.();
        return result.proceed;
      });
    } catch (error) {
      if (LockLeaseLostError.isShutdown(error)) throw error;
      // The dispatch transaction rolled back, or already committed its marker. A stale worker cannot mark newer work.
      logger.error(`Contest rejudge batch ${batch.id}, submission ${item.submissionId}: ${error}`);
      await this.db.query(
        "UPDATE contest_rejudge_item i JOIN contest_rejudge_batch b ON b.id=i.batchId " +
          "SET i.status='failed',i.reason='DISPATCH_FAILED',i.finishedAt=NOW(3) WHERE i.batchId=? AND i.submissionId=? AND i.status='queued' " +
          "AND b.state='running' AND b.leaseToken=? AND b.workAfter>NOW(3)",
        [batch.id, item.submissionId, token]
      );
      return true;
    }
  }

  private async ineligible(manager: EntityManager, item: Item, s: SubmissionEntity, contestId: number, shadow = false) {
    if (!s) return "SUBMISSION_DELETED";
    if (s.submitterId !== item.submitterId) return "SUBMISSION_OWNER_CHANGED";
    if (s.contestId !== contestId || s.problemId !== item.problemId) return "SUBMISSION_LEFT_CONTEST";
    if (s.status === SubmissionStatus.Fake) return "SUBMISSION_FAKE";
    if (s.status === SubmissionStatus.Hacked) return "SUBMISSION_HACKED";
    const owner = await manager.findOneBy(UserEntity, { id: item.submitterId });
    if (!owner || (await teamResourceAccess(manager, owner, "contest", contestId)) === false)
      return "SUBMISSION_LEFT_CONTEST";
    if (item.taskId && !shadow) {
      const detail = await manager.findOneBy(SubmissionDetailEntity, { submissionId: s.id });
      if (s.taskId || detail?.result?.completion?.taskId !== item.taskId) return "SUBMISSION_SUPERSEDED";
    }
    return null;
  }

  private async available(manager: EntityManager, row: Item) {
    if (!row.dataVersionId) return false;
    const version = await manager
      .createQueryBuilder(ProblemDataVersionEntity, "v")
      .select("v.id")
      .where({ id: row.dataVersionId, problemId: row.problemId })
      .andWhere(
        "NOT EXISTS (SELECT 1 FROM JSON_TABLE(v.testData,'$[*]' COLUMNS(uuid CHAR(36) CHARACTER SET ascii PATH '$.uuid')) d " +
          `LEFT JOIN file f ON ${sqlIdEquals("f.uuid", "d.uuid")} WHERE f.uuid IS NULL)`
      )
      .getRawOne();
    return !!version;
  }
}
