import { Inject, Injectable, Optional } from "@nestjs/common";
import { InjectDataSource } from "@nestjs/typeorm";

import { DataSource, EntityManager, In } from "typeorm";

import { joinPublishedScore } from "./contest-publication";
import type { PreparedVerdict } from "./contest-publication.entity";
import { ContestEntity } from "./contest.entity";
import { ContestProblemEntity } from "./contest-problem.entity";
import {
  boundCache,
  changedOwners,
  ContestScores,
  ContestTimeline,
  ScoreCache,
  ScoreProblems,
  scoreBytes,
  scorePrefix,
  timelineBytes,
  updateRanks,
  VirtualScores
} from "./contest-score-cache";
import { scoreContest, ScoringSubmission, submissionOrder } from "./contest-scoring";
import { ContestVirtualParticipationEntity } from "./contest-virtual-participation.entity";
import { virtualSubmissionJoin } from "./contest-virtual-timeline";

import { AccessTransaction, accessManager } from "../access/access-transaction";
import { subtaskGrade } from "../submission/contest-score-projection";
import { SubmissionSubtaskScoreEntity, SubtaskGrade } from "../submission/contest-score-projection.entity";
import { SubmissionEntity } from "../submission/submission.entity";
import { SubmissionDetailEntity } from "../submission/submission-detail.entity";
import { ContestScoreRevisionService } from "../submission/contest-score-revision.service";

export type { ContestScores } from "./contest-score-cache";

const SCORE_CACHE_TIME = 60 * 1000;
const PAGE = 512;

const scoreColumns = [
  "s.id",
  "s.submitterId",
  "s.contestProblemId",
  "s.submitTime",
  "s.status",
  "s.score",
  "s.problemDataVersionId"
];

const officialWindow = "s.submitTime >= :start AND s.submitTime < :end";

function parseProjection<T>(value: T | string | null): T | undefined {
  if (value == null || value === "") return undefined;
  return typeof value === "string" ? JSON.parse(value) : value;
}

/** Everyone's scores in a contest, computed by its rule. ContestAccessService decides who may see them. */
@Injectable()
export class ContestScoreService {
  constructor(@InjectDataSource() private readonly db: DataSource) {}

  @Optional() @Inject(ContestScoreRevisionService) private readonly scoreRevisions: ContestScoreRevisionService;

  private scoreCache: ScoreCache<ContestScores>;
  private virtualCache: ScoreCache<ContestTimeline>;

  /** The official scoreboard, always restricted to the official window. */
  async contestScores(
    contest: ContestEntity,
    problems: ScoreProblems,
    userId?: number,
    snapshot?: AccessTransaction
  ): Promise<ContestScores> {
    this.scoreCache ??= new Map();
    return await this.scoreSnapshot(accessManager(snapshot), db =>
      this.cached(
        db,
        snapshot,
        this.scoreCache,
        contest,
        problems,
        false,
        userId,
        async (previous, owners) => {
          const { submissions } = await this.load(db, contest, false, userId, owners);
          const rows = scoreContest(contest.rule, contest.startTime, problems, submissions, true);
          return previous ? updateRanks(previous, owners, rows) : rows;
        },
        scoreBytes
      )
    );
  }

  /** Full jury preview. Official ranks exclude virtual runs; virtual participants rank on the shifted, merged board. */
  static async candidateRanks(manager: EntityManager, contest: ContestEntity, batchId: number) {
    const slots = await manager.findBy(ContestProblemEntity, { contestId: contest.id });
    const fields = (key: "prior" | "judged") => {
      const image = key === "prior" ? "r.prior" : "COALESCE(r.judged,r.prior)";
      const field = (name: string) => `IF(${image} IS NULL,s.${name},JSON_VALUE(${image},'$.${name}'))`;
      // Keep numeric projections as decimal text until JS parses them, including the
      // last digit of legacy layout keys. Do not load compiler output, source or cases.
      const result = `COALESCE(IF(${image} IS NULL,d.result,JSON_EXTRACT(${image},'$.result')),'{}')`;
      const subtasks =
        contest.rule === "strictioi"
          ? `(SELECT JSON_ARRAYAGG(JSON_OBJECT('score',t.score,'fullScore',t.fullScore) ORDER BY t.pos)
             FROM JSON_TABLE(${result},
               '$.subtasks[*]' COLUMNS(pos FOR ORDINALITY,score VARCHAR(64) PATH '$.score',fullScore VARCHAR(64) PATH '$.fullScore')) t)`
          : "NULL";
      const scoring = contest.rule === "strictioi" ? `JSON_EXTRACT(${result},'$.completion.scoring')` : "NULL";
      return `${field("status")} ${key}Status,CAST(${field("score")} AS SIGNED) ${key}Score,
        CAST(${field("problemDataVersionId")} AS SIGNED) ${key}Version,${subtasks} ${key}Subtasks,${scoring} ${key}Scoring`;
    };
    const rows: (Pick<ScoringSubmission, "id" | "submitterId" | "submitTime" | "contestProblemId"> & {
      username: string;
      virtualStart: Date;
    } & Record<"priorStatus" | "judgedStatus", string> &
      Record<"priorSubtasks" | "judgedSubtasks", string | ScoringSubmission["subtasks"] | null> &
      Record<"priorScoring" | "judgedScoring", string | ScoringSubmission["scoring"] | null> &
      Record<"priorVersion" | "judgedVersion" | "priorScore" | "judgedScore", number | string | null>)[] = [];
    let after = 0;
    for (;;) {
      // eslint-disable-next-line no-await-in-loop -- Keep the jury comparison in the same snapshot across keyset pages.
      const page: typeof rows = await manager.query(
        `SELECT s.id,s.submitterId,u.username,s.contestProblemId,s.submitTime,virtualRun.startTime virtualStart,
        ${fields("prior")}, ${fields("judged")}
       FROM submission s JOIN user u ON u.id=s.submitterId
       ${contest.rule === "strictioi" ? "LEFT JOIN submission_detail d ON d.submissionId=s.id" : ""}
       LEFT JOIN contest_virtual_participation virtualRun ON ${virtualSubmissionJoin}
       LEFT JOIN contest_rejudge_candidate_result r ON r.batchId=? AND r.submissionId=s.id
       WHERE s.contestId=? AND ((s.submitTime>=? AND s.submitTime<?) OR virtualRun.id IS NOT NULL)
       AND s.id>? ORDER BY s.id LIMIT ?`,
        [batchId, contest.id, contest.startTime, contest.endTime, after, PAGE]
      );
      rows.push(...page);
      if (page.length < PAGE) break;
      after = page[page.length - 1].id;
    }
    for (const row of rows)
      if (row.virtualStart) row.submitTime = new Date(+contest.startTime + (+row.submitTime - +row.virtualStart));
    rows.sort(submissionOrder);
    const names = new Map(rows.map(r => [r.submitterId, r.username]));
    const virtual = new Set(rows.filter(r => r.virtualStart).map(r => r.submitterId));
    const compare = (includeVirtual: boolean) => {
      const selected = rows.filter(r => includeVirtual || !r.virtualStart);
      const scores = (key: "prior" | "judged") =>
        scoreContest(
          contest.rule,
          contest.startTime,
          slots,
          selected.map(r => ({
            id: r.id,
            submitterId: r.submitterId,
            contestProblemId: r.contestProblemId,
            submitTime: r.submitTime,
            status: r[`${key}Status`],
            // CAST(... AS SIGNED) values are BIGINTs, which the driver returns as strings; JSON_ARRAYAGG can arrive as
            // text or already parsed
            score: r[`${key}Score`] == null ? null : Number(r[`${key}Score`]),
            problemDataVersionId: r[`${key}Version`] == null ? null : Number(r[`${key}Version`]),
            scoring: parseProjection(r[`${key}Scoring`]),
            subtasks: parseProjection(r[`${key}Subtasks`])?.map(part => ({
              score: Number(part.score),
              fullScore: Number(part.fullScore)
            }))
          })),
          true
        );
      const before = new Map(scores("prior").map(r => [r.userId, r]));
      return scores("judged").flatMap(({ userId, rank, score }) => {
        if (includeVirtual && !virtual.has(userId)) return [];
        const prev = before.get(userId);
        if (prev.rank === rank && prev.score === score) return [];
        return [
          {
            userId,
            username: names.get(userId),
            before: { rank: prev.rank, score: prev.score },
            after: { rank, score },
            virtual: includeVirtual
          }
        ];
      });
    };
    return [...compare(false), ...(virtual.size ? compare(true) : [])];
  }

  /** Empty runs and submissions whose contest problem was removed have no scored row. */
  async hasVirtualParticipants(contest: ContestEntity, snapshot?: EntityManager): Promise<boolean> {
    return !!(await (snapshot ?? this.db)
      .getRepository(SubmissionEntity)
      .createQueryBuilder("s")
      .select("1")
      .innerJoin(ContestVirtualParticipationEntity, "virtualRun", virtualSubmissionJoin)
      .innerJoin(ContestProblemEntity, "p", "p.id = s.contestProblemId AND p.contestId = s.contestId")
      .where("s.contestId = :contestId", { contestId: contest.id })
      .limit(1)
      .getRawOne());
  }

  /**
   * Score the official and virtual submissions through the viewer's exact elapsed time. Without a cutoff this is the
   * merged final scoreboard. Exports during a run request only the official submissions visible by that time.
   */
  async virtualScores(
    contest: ContestEntity,
    problems: ScoreProblems,
    elapsedMs = Infinity,
    includeVirtual = true,
    userId?: number,
    snapshot?: AccessTransaction
  ): Promise<VirtualScores> {
    this.virtualCache ??= new Map();
    const timeline = await this.scoreSnapshot(accessManager(snapshot), db =>
      this.cached(
        db,
        snapshot,
        this.virtualCache,
        contest,
        problems,
        true,
        userId,
        async (previous, owners) => {
          const next = await this.load(db, contest, true, userId, owners);
          if (previous) {
            for (const [id, start] of previous.virtualStarts) if (!owners.has(id)) next.virtualStarts.set(id, start);
            const retained = previous.submissions.filter(s => !owners.has(s.submitterId));
            next.submissions = retained.concat(next.submissions).sort(submissionOrder);
            const prior = [...previous.snapshots.values()].pop();
            if (prior) next.previous = { ...prior, changed: owners };
          }
          return next;
        },
        timelineBytes
      )
    );
    const rows = scorePrefix(
      timeline,
      (input, end) => scoreContest(contest.rule, contest.startTime, problems, input, true, end),
      +contest.startTime + elapsedMs,
      includeVirtual
    );
    const entry = this.virtualCache.get(userId == null ? contest.id : `${contest.id}:${userId}`);
    if (entry?.value === timeline) {
      entry.bytes = entry.baseBytes + [...timeline.snapshots.values()].reduce((n, s) => n + s.bytes, 0);
      boundCache(this.virtualCache, true);
    }
    return rows;
  }

  private scoreSnapshot<T>(snapshot: EntityManager | undefined, read: (db: EntityManager) => Promise<T>): Promise<T> {
    return snapshot ? read(snapshot) : this.db.transaction("REPEATABLE READ", read);
  }

  private async load(
    db: EntityManager,
    contest: ContestEntity,
    virtual: boolean,
    userId?: number,
    owners?: Set<number>
  ): Promise<ContestTimeline> {
    const virtualStarts = new Map<number, Date>();
    const submissions: ScoringSubmission[] = [];
    if (!owners || (owners.size && (userId == null || owners.has(userId)))) {
      const query = db
        .getRepository(SubmissionEntity)
        .createQueryBuilder("s")
        .select(scoreColumns)
        .where(
          `s.contestId = :id AND ${virtual ? `((${officialWindow}) OR virtualRun.id IS NOT NULL)` : officialWindow}`,
          { id: contest.id, start: contest.startTime, end: contest.endTime }
        );
      joinPublishedScore(query);
      if (virtual)
        query
          .leftJoin(ContestVirtualParticipationEntity, "virtualRun", virtualSubmissionJoin)
          .addSelect("virtualRun.startTime", "virtualStart");
      if (contest.rule === "strictioi")
        query
          .leftJoin(
            SubmissionDetailEntity,
            "attempt",
            "attempt.submissionId=s.id AND attempt.scoreInvalidatedAt IS NULL"
          )
          .leftJoin(
            SubmissionSubtaskScoreEntity,
            "p",
            "p.submissionId=attempt.submissionId AND (p.versionId=s.problemDataVersionId OR (p.versionId IS NULL AND s.problemDataVersionId IS NULL)) AND p.status=s.status"
          )
          .addSelect("p.grade", "grade");
      if (userId != null) query.andWhere("s.submitterId = :userId", { userId });
      else if (owners) query.andWhere("s.submitterId IN (:...owners)", { owners: [...owners] });
      query.andWhere("s.id > :after").orderBy("s.id", "ASC").limit(PAGE);
      let after = 0;
      let sorted = true;
      /* eslint-disable no-await-in-loop -- Keyset pages and legacy evidence share one read snapshot. */
      for (;;) {
        const page = await query.setParameter("after", after).getRawMany<{
          s_id: number;
          s_submitterId: number;
          s_contestProblemId: number;
          s_submitTime: Date;
          s_status: string;
          s_score: number;
          s_problemDataVersionId: number;
          virtualStart?: Date;
          grade?: string;
          effective?: string;
        }>();
        const missing: ScoringSubmission[] = [];
        for (const row of page) {
          const start = row.virtualStart && new Date(row.virtualStart);
          const time = new Date(row.s_submitTime);
          if (start) virtualStarts.set(row.s_submitterId, start);
          const submission: ScoringSubmission = {
            id: row.s_id,
            submitterId: row.s_submitterId,
            contestProblemId: row.s_contestProblemId,
            submitTime: start ? new Date(+contest.startTime + (+time - +start)) : time,
            status: row.s_status,
            score: row.s_score,
            problemDataVersionId: row.s_problemDataVersionId
          };
          if (row.effective) {
            const effective = parseProjection<PreparedVerdict>(row.effective);
            submission.status = effective.status;
            submission.score = effective.score;
            submission.problemDataVersionId = effective.problemDataVersionId;
            if (contest.rule === "strictioi") Object.assign(submission, effective.grade);
          } else if (row.grade != null) Object.assign(submission, parseProjection<SubtaskGrade>(row.grade));
          else if (contest.rule === "strictioi" && !["Pending", "Fake", "Hacked"].includes(submission.status))
            missing.push(submission);
          if (sorted && after && submissionOrder(submissions[submissions.length - 1], submission) > 0) sorted = false;
          after = submission.id;
          submissions.push(submission);
        }
        if (missing.length) await this.withSubtasks(db, missing);
        if (page.length < PAGE) break;
      }
      /* eslint-enable no-await-in-loop */
      if (!sorted) submissions.sort(submissionOrder);
    }
    return { submissions, virtualStarts, snapshots: new Map() };
  }

  private async withSubtasks(db: EntityManager, submissions: ScoringSubmission[]) {
    const repo = db.getRepository(SubmissionDetailEntity);
    for (let i = 0; i < submissions.length; i += 32) {
      const group = new Map(submissions.slice(i, i + 32).map(s => [s.id, s]));
      // eslint-disable-next-line no-await-in-loop -- Legacy results can include large compiler and case output.
      const rows = await repo.find({
        select: { submissionId: true, result: true },
        where: { submissionId: In([...group.keys()]) }
      });
      for (const row of rows) Object.assign(group.get(row.submissionId), subtaskGrade(row.result));
    }
  }

  private async cached<T>(
    db: EntityManager,
    snapshot: AccessTransaction,
    cache: ScoreCache<T>,
    contest: ContestEntity,
    problems: ScoreProblems,
    virtual: boolean,
    userId: number | undefined,
    compute: (previous?: T, owners?: Set<number>) => Promise<T>,
    estimate: (value: T) => number
  ): Promise<T> {
    let revision: string;
    const observed: { lastChange?: string; owned?: number } = {};
    try {
      revision = await this.scoreRevisions?.revision(contest.id, virtual, snapshot ?? db, observed);
    } catch {
      // An unreadable revision bypasses both the cache and the incremental path.
    }
    if (revision == null) return await compute();
    const key = JSON.stringify([
      contest.rule,
      +contest.startTime,
      +contest.endTime,
      problems.map(p => [p.id, p.weight])
    ]);
    const audience = userId == null ? contest.id : `${contest.id}:${userId}`;
    const prior = cache.get(audience);
    const reusable = prior?.key === key && Date.now() - prior.at < SCORE_CACHE_TIME;
    if (reusable && revision === prior.revision) return await prior.scores;
    const refresh = async () => {
      if (reusable && prior.value && prior.lastChange != null && observed.owned) {
        const owners = await changedOwners(db, contest.id, prior, revision);
        if (owners) return await compute(prior.value, owners);
      }
      return await compute();
    };
    const entry: import("./contest-score-cache").ScoreEntry<T> = {
      scores: refresh(),
      key,
      revision,
      lastChange: observed.lastChange,
      at: Date.now(),
      bytes: 0
    };
    cache.delete(audience);
    cache.set(audience, entry);
    boundCache(cache, virtual);
    try {
      const value = await entry.scores;
      if (cache.get(audience) === entry) {
        entry.value = value;
        entry.baseBytes = 512 + key.length * 2 + estimate(value);
        entry.bytes = entry.baseBytes;
        boundCache(cache, virtual);
      }
      return value;
    } catch (e) {
      if (cache.get(audience) === entry) cache.delete(audience);
      throw e;
    }
  }
}
