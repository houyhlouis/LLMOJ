import { ConflictException } from "@nestjs/common";

import { DataSource, EntityManager } from "typeorm";

import { ContestRejudgeBatchEntity as Batch, ContestRejudgeItemEntity as Item } from "./contest-rejudge.entity";
import {
  CandidateImage,
  ContestRejudgeCandidateEntity as Candidate,
  ContestRejudgeCandidateResultEntity as Result
} from "./contest-rejudge-candidate.entity";
import { candidateOwnerIds, candidateOwnersAllowed } from "./contest-candidate-owners";
import { beginReviewDigest, reviewBaseline } from "./contest-review-baseline";

import { SubmissionEntity } from "../submission/submission.entity";
import { SubmissionDetailEntity } from "../submission/submission-detail.entity";
import { SubmissionProgress, SubmissionProgressType } from "../submission/submission-progress.interface";
import { SubmissionJudgingService } from "../submission/submission-judging.service";
import { ShadowSubmissionHandler, shadowTaskId } from "../submission/shadow-submission";
import { makeSubmissionPriority } from "../submission/submission-priority";
import { JudgeTaskPriorityType } from "../judge/judge-queue.service";
import { JudgeTaskCompletion } from "../judge/judge-task-service.interface";
import { sqlIdEquals } from "../database/database.utils";
import { canonicalJson } from "../problem/canonical-json";
import { ProblemEntity, ProblemType } from "../problem/problem.entity";
import { ProblemDataVersionEntity } from "../problem/problem-data-version.entity";

const prefix = "ca5e4a11";
const imageSql = `JSON_OBJECT('status',s.status,'score',s.score,'timeUsed',s.timeUsed,'memoryUsed',s.memoryUsed,
  'totalOccupiedTime',s.totalOccupiedTime,'judgeRuntimeId',s.judgeRuntimeId,'problemDataVersionId',s.problemDataVersionId,
  'result',JSON_EXTRACT(d.result,'$'))`;

export type CandidateState = "judging" | "ready" | "applied" | "discarded" | "reverted" | "stale";
export type CandidateSummary = {
  state: CandidateState;
  digest: string;
  counts: { total: number; judged: number; changed: number };
};

export function candidateConflict(code: string, candidate?: CandidateSummary) {
  return new ConflictException({ error: code, message: code, ...(candidate ? { candidate } : {}) });
}

type ScorePair = Pick<CandidateImage, "score" | "status">;

/** Private batch storage, judge routing and preview. No candidate is a submission or a submission history entry. */
export class ContestRejudgeCandidates implements ShadowSubmissionHandler {
  constructor(
    private readonly db: DataSource,
    private readonly judging: SubmissionJudgingService
  ) {
    this.judging.registerShadowHandler(prefix, this);
  }

  async capture(manager: EntityManager, batch: Batch, baseline: string) {
    const moved = await manager.query(
      `SELECT i.submissionId FROM contest_rejudge_item i LEFT JOIN submission s ON s.id=i.submissionId
      WHERE i.batchId=? AND (s.id IS NULL OR NOT (s.contestId <=> ?) OR i.problemId<>s.problemId OR i.submitterId<>s.submitterId
        OR (i.status='skipped')<>(s.status IN ('Fake','Hacked'))) LIMIT 1`,
      [batch.id, batch.contestId]
    );
    if (moved.length) throw candidateConflict("CANDIDATE_STALE");
    const unfinished = await manager.query(
      `SELECT i.submissionId FROM contest_rejudge_item i
      JOIN submission s ON s.id=i.submissionId LEFT JOIN submission_detail d ON d.submissionId=s.id
      WHERE i.batchId=? AND i.status='queued' AND (s.taskId IS NOT NULL OR s.status='Pending' OR d.submissionId IS NULL) LIMIT 1`,
      [batch.id]
    );
    if (unfinished.length) throw candidateConflict("CANDIDATE_INCOMPLETE");
    // Serialize the previous versions in the rollback image against file settlement.
    await manager.query(
      `SELECT DISTINCT d.uuid FROM (SELECT DISTINCT s.problemDataVersionId id
       FROM contest_rejudge_item i JOIN submission s ON s.id=i.submissionId
       WHERE i.batchId=? AND i.status='queued') prior
       JOIN problem_data_version v ON v.id=prior.id
       JOIN JSON_TABLE(v.testData,'$[*]' COLUMNS (uuid char(36) PATH '$.uuid')) f
       JOIN deferred_file_deletion d ON ${sqlIdEquals("d.uuid", "f.uuid")}
       ORDER BY d.uuid LOCK IN SHARE MODE`,
      [batch.id]
    );
    await manager.insert(Candidate, { batchId: batch.id, phase: "pending", baseline });
    await manager.query(
      `INSERT INTO contest_rejudge_candidate_result (batchId,submissionId,prior)
      SELECT i.batchId,s.id,${imageSql} FROM contest_rejudge_item i JOIN submission s ON s.id=i.submissionId
      JOIN submission_detail d ON d.submissionId=s.id WHERE i.batchId=? AND i.status='queued'`,
      [batch.id]
    );
  }

  async dispatch(manager: EntityManager, item: Item) {
    const taskId = item.taskId ?? shadowTaskId(prefix);
    const afterCommit = await this.judging.enqueueShadow(manager, item.submissionId, taskId, !!item.taskId);
    await manager.update(
      Item,
      { batchId: item.batchId, submissionId: item.submissionId },
      { taskId, status: "dispatched", reason: null, finishedAt: null }
    );
    return afterCommit;
  }

  async active() {
    const rows: { taskId: string; submissionId: number }[] = await this.db
      .query(`SELECT i.taskId,i.submissionId FROM contest_rejudge_item i
      JOIN contest_rejudge_candidate c ON c.batchId=i.batchId WHERE c.phase='pending' AND i.status='dispatched'`);
    return rows.map(({ taskId, submissionId }) => ({
      taskId,
      priority: makeSubmissionPriority(submissionId, 0, 0, 0, 0, JudgeTaskPriorityType.Low)
    }));
  }

  private async task(manager: EntityManager, taskId: string) {
    return await manager
      .createQueryBuilder(Item, "i")
      .innerJoin(Candidate, "c", "c.batchId=i.batchId AND c.phase='pending'")
      .where({ taskId, status: "dispatched" })
      .getOne();
  }

  async prepare(taskId: string, priority: number) {
    const item = await this.task(this.db.manager, taskId);
    if (!item) return null;
    const [submission, detail, problem] = await Promise.all([
      this.db.manager.findOneBy(SubmissionEntity, {
        id: item.submissionId,
        problemId: item.problemId,
        submitterId: item.submitterId
      }),
      this.db.manager.findOneBy(SubmissionDetailEntity, { submissionId: item.submissionId }),
      this.db.manager.findOneBy(ProblemEntity, { id: item.problemId })
    ]);
    if (!submission || !detail || !problem) return null;
    submission.problemDataVersionId = item.dataVersionId;
    return await this.judging.buildSubmissionTask(
      taskId,
      priority,
      detail,
      await this.judging.resolveJudgingData(submission, problem)
    );
  }

  async progress(taskId: string, progress: SubmissionProgress, completion?: JudgeTaskCompletion) {
    const item = await this.task(this.db.manager, taskId);
    if (!item) return false;
    if (progress.progressType !== SubmissionProgressType.Finished) return true;
    if (!completion) return false;
    return await this.db.transaction("READ COMMITTED", async manager => {
      const candidate = await manager.findOne(Candidate, {
        where: { batchId: item.batchId },
        lock: { mode: "pessimistic_write" }
      });
      if (candidate?.phase !== "pending" || !(await this.task(manager, taskId))) return false;
      const version = await manager.findOneBy(ProblemDataVersionEntity, {
        id: item.dataVersionId,
        problemId: item.problemId
      });
      if (!version || !(await completion.confirm(manager))) return false;
      const judged = {
        ...this.judging.finishedVerdict(version.problemType as ProblemType, taskId, progress, completion),
        problemDataVersionId: version.id
      };
      const key = { batchId: item.batchId, submissionId: item.submissionId };
      if ((await manager.update(Result, key, { judged })).affected !== 1)
        throw new Error("Candidate result disappeared during completion");
      await manager.update(Item, key, { status: "done", finishedAt: new Date() });
      return true;
    });
  }

  async summary(manager: EntityManager, batch: Batch, candidate: Candidate): Promise<CandidateSummary> {
    const hash = beginReviewDigest([batch.operationId, batch.selection, batch.pins, candidate.baseline]);
    const counts = { total: 0, judged: 0, changed: 0 };
    let after = 0;
    for (;;) {
      // eslint-disable-next-line no-await-in-loop -- Ordered digest input must also support interrupted historical batches.
      const page: { submissionId: number; fingerprint: string; changed: number }[] = await manager.query(
        `SELECT submissionId, SHA2(judged,256) fingerprint, IF(judged IS NOT NULL AND NOT (
        CAST(JSON_VALUE(prior,'$.status') AS BINARY) <=> CAST(JSON_VALUE(judged,'$.status') AS BINARY) AND
        CAST(JSON_VALUE(prior,'$.score') AS SIGNED) <=> CAST(JSON_VALUE(judged,'$.score') AS SIGNED)),1,0) changed
       FROM contest_rejudge_candidate_result WHERE batchId=? AND submissionId>? ORDER BY submissionId LIMIT 512`,
        [batch.id, after]
      );
      for (const row of page) {
        if (counts.total) hash.update(",");
        hash.update(canonicalJson(row));
        counts.total++;
        if (row.fingerprint) counts.judged++;
        counts.changed += Number(row.changed);
      }
      if (page.length < 512) break;
      after = page[page.length - 1].submissionId;
    }
    return {
      state: candidate.phase === "pending" ? (counts.judged === counts.total ? "ready" : "judging") : candidate.phase,
      digest: hash.update("]]").digest("hex"),
      counts
    };
  }

  async current(manager: EntityManager, batch: Batch, candidate: Candidate) {
    if ((await reviewBaseline(manager, batch.contestId)).baseline !== candidate.baseline) return false;
    return await this.authorized(manager, batch, await candidateOwnerIds(manager, batch.id), false);
  }

  async authorized(manager: EntityManager, batch: Batch, owners: number[], lock: boolean) {
    /* eslint-disable no-await-in-loop -- Stable lock order for problem versions and then participant access. */
    for (const pin of batch.pins)
      if (!(await this.judging.hasCurrentPin(manager, pin.problemId, pin.dataVersionId))) return false;
    /* eslint-enable no-await-in-loop */
    return await candidateOwnersAllowed(manager, batch.contestId, owners, lock);
  }

  async changes(manager: EntityManager, batchId: number, offset: number) {
    const rows: {
      submissionId: number;
      problemId: number;
      submitterId: number;
      submitterName: string;
      priorStatus: ScorePair["status"];
      priorScore: number | string | null;
      judgedStatus: ScorePair["status"];
      judgedScore: number | string | null;
    }[] = await manager.query(
      `SELECT * FROM (SELECT r.submissionId,i.problemId,i.submitterId,COALESCE(u.username,'') submitterName,
        JSON_VALUE(r.prior,'$.status') priorStatus,CAST(JSON_VALUE(r.prior,'$.score') AS SIGNED) priorScore,
        JSON_VALUE(r.judged,'$.status') judgedStatus,CAST(JSON_VALUE(r.judged,'$.score') AS SIGNED) judgedScore
       FROM contest_rejudge_candidate_result r JOIN contest_rejudge_item i USING(batchId,submissionId)
       LEFT JOIN user u ON u.id=i.submitterId WHERE r.batchId=? AND r.judged IS NOT NULL) grades
       WHERE NOT (CAST(priorStatus AS BINARY) <=> CAST(judgedStatus AS BINARY) AND priorScore <=> judgedScore)
       ORDER BY submissionId LIMIT 51 OFFSET ?`,
      [batchId, offset]
    );
    return rows.map(
      ({
        submissionId,
        problemId,
        submitterId,
        submitterName,
        priorStatus,
        priorScore,
        judgedStatus,
        judgedScore
      }) => ({
        submissionId,
        problemId,
        submitterId,
        submitterName,
        // CAST(... AS SIGNED) is a BIGINT, which the driver returns as a string
        before: { status: priorStatus, score: priorScore == null ? null : Number(priorScore) },
        after: { status: judgedStatus, score: judgedScore == null ? null : Number(judgedScore) }
      })
    );
  }
}
