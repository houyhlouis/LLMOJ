import { Inject, Injectable, Optional } from "@nestjs/common";
import { InjectDataSource } from "@nestjs/typeorm";

import { DataSource, EntityManager, In } from "typeorm";

import { ContestEntity } from "./contest.entity";
import { ContestProblemEntity } from "./contest-problem.entity";
import { scoreContest, ScoringSubmission } from "./contest-scoring";
import { ContestVirtualParticipationEntity } from "./contest-virtual-participation.entity";
import { virtualSubmissionJoin } from "./contest-virtual-timeline";

import { AccessTransaction, accessManager } from "../access/access-transaction";
import { SubmissionEntity } from "../submission/submission.entity";
import { SubmissionDetailEntity } from "../submission/submission-detail.entity";
import { ContestScoreRevisionService } from "../submission/contest-score-revision.service";

export type ContestScores = ReturnType<typeof scoreContest>;
type VirtualScores = (ContestScores[number] & { virtual?: true; virtualStartTime?: Date })[];
type ScoreProblems = { id: number; weight: number }[];
type ScoreCache<T> = Map<number | string, { key: string; at: number; scores: Promise<T> }>;

interface ContestTimeline {
  submissions: ScoringSubmission[];
  virtualStarts: Map<number, Date>;
  snapshots: Map<string, VirtualScores>;
}

// Cached scores are recomputed after this long even if no change was noticed.
const SCORE_CACHE_TIME = 60 * 1000;
const SCORE_CACHE_CONTESTS = 50;
// Each cached virtual timeline also retains a few scored prefixes, shared by everyone at the same point in the run.
const VIRTUAL_CACHE_CONTESTS = 8;
const VIRTUAL_CACHE_SNAPSHOTS = 8;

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
      this.cached(snapshot ?? db, this.scoreCache, contest, problems, false, userId, async () => {
        const query = db
          .getRepository(SubmissionEntity)
          .createQueryBuilder("s")
          .select(scoreColumns)
          .where(`s.contestId = :id AND ${officialWindow}`, {
            id: contest.id,
            start: contest.startTime,
            end: contest.endTime
          });
        if (userId != null) query.andWhere("s.submitterId = :userId", { userId });
        const submissions = await query.getMany();
        return scoreContest(
          contest.rule,
          contest.startTime,
          problems,
          await this.withSubtasks(db, contest, submissions)
        );
      })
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
      Record<"priorVersion" | "judgedVersion" | "priorScore" | "judgedScore", number | string | null>)[] =
      await manager.query(
        `SELECT s.id,s.submitterId,u.username,s.contestProblemId,s.submitTime,virtualRun.startTime virtualStart,
        ${fields("prior")}, ${fields("judged")}
       FROM submission s JOIN user u ON u.id=s.submitterId
       ${contest.rule === "strictioi" ? "LEFT JOIN submission_detail d ON d.submissionId=s.id" : ""}
       LEFT JOIN contest_virtual_participation virtualRun ON ${virtualSubmissionJoin}
       LEFT JOIN contest_rejudge_candidate_result r ON r.batchId=? AND r.submissionId=s.id
       WHERE s.contestId=? AND ((s.submitTime>=? AND s.submitTime<?) OR virtualRun.id IS NOT NULL)`,
        [batchId, contest.id, contest.startTime, contest.endTime]
      );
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
            submitTime: r.virtualStart
              ? new Date(+contest.startTime + (+r.submitTime - +r.virtualStart))
              : r.submitTime,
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
          }))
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
      this.cached(snapshot ?? db, this.virtualCache, contest, problems, true, userId, () =>
        this.loadTimeline(db, contest, userId)
      )
    );

    // A prefix changes only when another submission is reached. Users with different start times can share it,
    // including at an exact submission timestamp, without a rounded clock showing a future verdict.
    const cutoff = +contest.startTime + elapsedMs;
    let low = 0;
    let high = timeline.submissions.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (+timeline.submissions[middle].submitTime <= cutoff) low = middle + 1;
      else high = middle;
    }
    const key = `${includeVirtual}:${low}`;
    const cached = timeline.snapshots.get(key);
    if (cached) return cached;
    const prefix = timeline.submissions.slice(0, low);
    const submissions = includeVirtual ? prefix : prefix.filter(s => !timeline.virtualStarts.has(s.submitterId));
    const scores = scoreContest(contest.rule, contest.startTime, problems, submissions).map(row => {
      const start = timeline.virtualStarts.get(row.userId);
      return start ? { ...row, virtual: true as const, virtualStartTime: start } : row;
    });
    timeline.snapshots.set(key, scores);
    if (timeline.snapshots.size > VIRTUAL_CACHE_SNAPSHOTS)
      timeline.snapshots.delete(timeline.snapshots.keys().next().value);
    return scores;
  }

  private scoreSnapshot<T>(
    snapshot: EntityManager | undefined,
    read: (db: EntityManager | DataSource) => Promise<T>
  ): Promise<T> {
    // Pin the cache revision, summary, data versions and subtask evidence to the same grade.
    if (snapshot) return read(snapshot);
    return this.db.transaction("REPEATABLE READ", read);
  }

  private async loadTimeline(
    db: EntityManager | DataSource,
    contest: ContestEntity,
    userId?: number
  ): Promise<ContestTimeline> {
    const query = db
      .getRepository(SubmissionEntity)
      .createQueryBuilder("s")
      .leftJoinAndMapOne("s.virtualRun", ContestVirtualParticipationEntity, "virtualRun", virtualSubmissionJoin)
      .select([...scoreColumns, "virtualRun.id", "virtualRun.startTime"])
      .where(`s.contestId = :id AND ((${officialWindow}) OR virtualRun.id IS NOT NULL)`, {
        id: contest.id,
        start: contest.startTime,
        end: contest.endTime
      });
    if (userId != null) query.andWhere("s.submitterId = :userId", { userId });
    const rows = (await query.getMany()) as (SubmissionEntity & {
      virtualRun?: Pick<ContestVirtualParticipationEntity, "startTime">;
    })[];
    const virtualStarts = new Map<number, Date>();
    const shifted = rows.map(row => {
      if (!row.virtualRun) return row;
      const start = row.virtualRun.startTime;
      virtualStarts.set(row.submitterId, start);
      return { ...row, submitTime: new Date(+contest.startTime + (+row.submitTime - +start)) };
    });
    const submissions = await this.withSubtasks(db, contest, shifted);
    submissions.sort((a, b) => +a.submitTime - +b.submitTime || a.id - b.id);
    return { submissions, virtualStarts, snapshots: new Map() };
  }

  private async withSubtasks(
    db: EntityManager | DataSource,
    contest: ContestEntity,
    submissions: ScoringSubmission[]
  ): Promise<ScoringSubmission[]> {
    if (contest.rule !== "strictioi" || !submissions.length) return submissions;
    const rows = await db.getRepository(SubmissionDetailEntity).find({
      select: { submissionId: true, result: true },
      where: { submissionId: In(submissions.map(s => s.id)) }
    });
    // Cache only the scoring fields; judge output and testcase details are not part of a virtual timeline.
    const grades = new Map(
      rows.map(row => [
        row.submissionId,
        {
          scoring: row.result?.completion?.scoring,
          subtasks: row.result?.subtasks?.map(({ score, fullScore }) => ({ score, fullScore }))
        }
      ])
    );
    return submissions.map(s => ({ ...s, ...grades.get(s.id) }));
  }

  private async cached<T>(
    db: AccessTransaction | DataSource,
    cache: ScoreCache<T>,
    contest: ContestEntity,
    problems: ScoreProblems,
    virtual: boolean,
    userId: number | undefined,
    compute: () => Promise<T>
  ): Promise<T> {
    let revision: string;
    try {
      revision = await this.scoreRevisions?.revision(contest.id, virtual, db);
    } catch {
      /* compute without the cache */
    }
    if (revision == null) return await compute();
    const key = JSON.stringify([
      revision,
      contest.rule,
      +contest.startTime,
      +contest.endTime,
      problems.map(problem => [problem.id, problem.weight])
    ]);
    const audience = userId == null ? contest.id : `${contest.id}:${userId}`;
    const cached = cache.get(audience);
    if (cached?.key === key && Date.now() - cached.at < SCORE_CACHE_TIME) return await cached.scores;
    const scores = compute();
    cache.delete(audience);
    cache.set(audience, { key, at: Date.now(), scores });
    if (cache.size > (virtual ? VIRTUAL_CACHE_CONTESTS : SCORE_CACHE_CONTESTS)) cache.delete(cache.keys().next().value);
    try {
      return await scores;
    } catch (e) {
      if (cache.get(audience)?.scores === scores) cache.delete(audience);
      throw e;
    }
  }
}
