import { Inject, Injectable, OnModuleInit, OnModuleDestroy, Optional } from "@nestjs/common";
import { InjectDataSource } from "@nestjs/typeorm";

import { DataSource, EntityManager, In, IsNull, LessThan } from "typeorm";

import { SubmissionStatus } from "@libreoj/judge-protocol";

import { projectContestResult } from "./contest-score-projection";
import { SubmissionSubtaskScoreEntity } from "./contest-score-projection.entity";
import type { StoredSubmissionProgress } from "./submission-detail.entity";
import { StatisticsOutboxEntity, StatisticsOutboxKind } from "./statistics-outbox.entity";
import { SubmissionEntity } from "./submission.entity";
import { ContestScoreRevisionService } from "./contest-score-revision.service";

import { requireMaterialized } from "../contest/contest-publication";
import { isVirtualContestSubmission } from "../contest/contest-virtual-timeline";
import { logger } from "../logger";
import { ProblemEntity } from "../problem/problem.entity";
import { UserEntity } from "../user/user.entity";
import { RedisService } from "../redis/redis.service";
import { LockLeaseLostError } from "../redis/lock-lease";
import { MetricsService, sharedReading } from "../metrics/metrics.service";

// Records left by a process that stopped before applying them are applied by the others after this long
const REPLAY_INTERVAL = 60 * 1000;
const REPLAY_AGE = 30 * 1000;
const REPLAY_BATCH = 500;
const REDIS_KEY_REPLAY_TURN = "statistics-outbox:replay-turn";

export type CountedSubmission = Pick<
  SubmissionEntity,
  "problemId" | "submitterId" | "contestId" | "status" | "submitTime"
> &
  Partial<Pick<SubmissionEntity, "id" | "problemDataVersionId">>;

/**
 * Keeps the counts derived from non-contest submissions (problems' submissions and accepted submissions, users'
 * submissions and accepted problems) exact: the transaction that creates, changes or deletes a submission records
 * the change, and each record is applied once, in the transaction that deletes it. Applying locks one problem or
 * user row and nothing else, so it can't deadlock with submissions, which lock those rows for their foreign keys.
 */
@Injectable()
export class StatisticsOutboxService implements OnModuleInit, OnModuleDestroy {
  private replayTimer: ReturnType<typeof setInterval>;

  @Optional() @Inject(MetricsService) private readonly metricsService: MetricsService;

  @Inject(ContestScoreRevisionService) private readonly contestScores: ContestScoreRevisionService;

  constructor(
    @InjectDataSource()
    private readonly connection: DataSource,
    private readonly redisService: RedisService
  ) {}

  onModuleInit(): void {
    this.registerMetrics();
    this.replayTimer = setInterval(() => {
      this.replayTurn().catch(e => logger.error(`Failed to apply recorded count changes: ${e}`));
    }, REPLAY_INTERVAL);
    this.replayTimer.unref();
  }

  onModuleDestroy(): void {
    clearInterval(this.replayTimer);
  }

  /** Changes not applied yet, and how old the oldest is: counts lag behind submissions by this much. */
  private registerMetrics(): void {
    if (!this.metricsService) return;
    const pending = sharedReading(async () => {
      const [row]: { pending: string | number; oldestSeconds: string | number | null }[] = await this.connection.query(
        `SELECT COUNT(*) AS pending, TIMESTAMPDIFF(MICROSECOND, MIN(createdAt), NOW(3)) / 1000000 AS oldestSeconds
         FROM statistics_outbox`
      );
      return { pending: Number(row?.pending ?? 0), oldestSeconds: Number(row?.oldestSeconds ?? 0) };
    });
    this.metricsService.gauge("libreoj_statistics_outbox_pending", [], async gauge =>
      gauge.set((await pending()).pending)
    );
    this.metricsService.gauge("libreoj_statistics_outbox_oldest_seconds", [], async gauge =>
      gauge.set((await pending()).oldestSeconds)
    );
  }

  /**
   * Call in the transaction that writes the submission, after writing it.
   *
   * @param before `null` for a new submission
   * @param after `null` for a deleted submission
   * @return The records to `apply` after the transaction commits
   */
  async record(
    manager: EntityManager,
    before: CountedSubmission,
    after: CountedSubmission,
    grade?: StoredSubmissionProgress
  ): Promise<number[]> {
    const { problemId, submitterId, contestId } = after ?? before;
    // Contest submissions aren't counted, but what's computed from them is kept for each revision of the contest
    if (contestId != null) {
      if (before) await requireMaterialized(manager, contestId, before.id);
      const virtual = await isVirtualContestSubmission(manager, after ?? before);
      if (after?.id && grade !== undefined)
        await projectContestResult(
          manager,
          { id: after.id, status: after.status, problemDataVersionId: after.problemDataVersionId },
          grade
        );
      else if (before && after?.id && after.status === SubmissionStatus.Pending)
        await manager.delete(SubmissionSubtaskScoreEntity, after.id);
      await this.contestScores.noteChange(manager, contestId, virtual, submitterId, !before);
      return [];
    }
    const submissions = Number(!!after) - Number(!!before);
    const accepted =
      Number(after?.status === SubmissionStatus.Accepted) - Number(before?.status === SubmissionStatus.Accepted);
    if (!submissions && !accepted) return [];
    const ids: number[] = [];
    for (const [kind, targetId] of [
      [StatisticsOutboxKind.Problem, problemId],
      [StatisticsOutboxKind.User, submitterId]
    ] as const) {
      // eslint-disable-next-line no-await-in-loop -- One row each, so that the IDs never depend on auto-increment steps.
      const result = await manager.insert(StatisticsOutboxEntity, {
        kind,
        targetId,
        submissions,
        accepted,
        createdAt: new Date()
      });
      ids.push(result.identifiers[0].id);
    }
    return ids;
  }

  /**
   * Called under the problem write lock, in the deletion transaction. User locks exclude new
   * submission inserts and outbox applications. Lock surviving attempts too, so a concurrent
   * deletion or rejudge is either in the recount or still has its own record after commit.
   */
  async removeProblem(manager: EntityManager, problemId: number, remove: () => Promise<unknown>) {
    const users = await manager
      .createQueryBuilder(SubmissionEntity, "s")
      .select("DISTINCT s.submitterId", "id")
      .where({ problemId, contestId: IsNull() })
      .getRawMany<{ id: number }>();
    const ids = users.map(row => row.id);
    if (ids.length) {
      await manager
        .createQueryBuilder(UserEntity, "u")
        .select("u.id")
        .where({ id: In(ids) })
        .orderBy("u.id")
        .setLock("pessimistic_write")
        .getMany();
      await manager
        .createQueryBuilder(SubmissionEntity, "s")
        .select("COUNT(*)", "attempts")
        .where({ submitterId: In(ids), contestId: IsNull() })
        .setLock("pessimistic_write")
        .getRawOne();
    }
    await remove();
    await manager.delete(StatisticsOutboxEntity, { kind: StatisticsOutboxKind.Problem, targetId: problemId });
    if (!ids.length) return;
    await manager.delete(StatisticsOutboxEntity, { kind: StatisticsOutboxKind.User, targetId: In(ids) });
    const totals = await manager
      .createQueryBuilder(SubmissionEntity, "s")
      .select("s.submitterId", "id")
      .addSelect("COUNT(*)", "submissions")
      .addSelect("COUNT(DISTINCT CASE WHEN s.status = :accepted THEN s.problemId END)", "problems")
      .where({ submitterId: In(ids), contestId: IsNull() })
      .setParameter("accepted", SubmissionStatus.Accepted)
      .groupBy("s.submitterId")
      .getRawMany<{ id: number; submissions: string; problems: string }>();
    const byUser = new Map(totals.map(row => [row.id, row]));
    for (const id of ids) {
      const row = byUser.get(id);
      // eslint-disable-next-line no-await-in-loop -- Apply the locked totals, including zero survivors.
      await manager.update(
        UserEntity,
        { id },
        {
          submissionCount: Number(row?.submissions ?? 0),
          acceptedProblemCount: Number(row?.problems ?? 0)
        }
      );
    }
  }

  /** Applies records once each. A failure is logged and the record applied again later. */
  async apply(ids: number[]): Promise<void> {
    for (const id of ids) {
      try {
        // eslint-disable-next-line no-await-in-loop -- Each record in its own short transaction.
        await this.applyOne(id);
      } catch (e) {
        if (e instanceof LockLeaseLostError) throw e;
        logger.warn(`Failed to apply recorded count change ${id}, retrying later: ${e}`);
      }
    }
  }

  private async applyOne(id: number): Promise<void> {
    await this.connection.transaction("READ COMMITTED", async manager => {
      // Take target and record locks in the same order as problem removal. The first read is only a hint.
      const target = await manager.findOneBy(StatisticsOutboxEntity, { id });
      if (!target) return;
      const exists = await manager
        .createQueryBuilder(target.kind === StatisticsOutboxKind.Problem ? ProblemEntity : UserEntity, "target")
        .select("target.id")
        .where({ id: target.targetId })
        .setLock("pessimistic_write")
        .getRawOne();
      const record = await manager.findOne(StatisticsOutboxEntity, {
        where: { id },
        lock: { mode: "pessimistic_write" }
      });
      // Already applied by another process
      if (!record) return;
      const { kind, targetId, submissions, accepted } = record;
      if (kind === StatisticsOutboxKind.Problem) {
        if (submissions) await manager.increment(ProblemEntity, { id: targetId }, "submissionCount", submissions);
        if (accepted) await manager.increment(ProblemEntity, { id: targetId }, "acceptedSubmissionCount", accepted);
      } else {
        if (exists && submissions)
          await manager.increment(UserEntity, { id: targetId }, "submissionCount", submissions);
        if (exists && accepted) {
          const { count } = await manager
            .createQueryBuilder(SubmissionEntity, "submission")
            .select("COUNT(DISTINCT submission.problemId)", "count")
            .where({ submitterId: targetId, status: SubmissionStatus.Accepted, contestId: IsNull() })
            .getRawOne<{ count: string }>();
          await manager.update(UserEntity, { id: targetId }, { acceptedProblemCount: Number(count) });
        }
      }
      await manager.delete(StatisticsOutboxEntity, { id });
    });
  }

  // One backend process replays at a time; if Redis is unavailable, all do (applying is exactly-once anyway).
  private async replayTurn(): Promise<void> {
    let turn = true;
    try {
      turn = await this.redisService.takeTurn(REDIS_KEY_REPLAY_TURN, REPLAY_INTERVAL - 1000);
    } catch {
      /* replay anyway */
    }
    if (turn) await this.replay();
  }

  /**
   * Applies records that weren't applied after their transaction, e.g. because the process stopped.
   *
   * @return How many records were found.
   */
  async replay(olderThanMs = REPLAY_AGE): Promise<number> {
    const records = await this.connection.getRepository(StatisticsOutboxEntity).find({
      where: { createdAt: LessThan(new Date(Date.now() - olderThanMs)) },
      select: ["id"],
      order: { id: "ASC" },
      take: REPLAY_BATCH
    });
    await this.apply(records.map(record => record.id));
    return records.length;
  }
}
