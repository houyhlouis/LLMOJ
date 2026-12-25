import { createHash } from "crypto";

import { ConflictException } from "@nestjs/common";

import { DataSource, EntityManager } from "typeorm";

import { ContestRejudgeBatchEntity as Batch, ContestRejudgeItemEntity as Item } from "./contest-rejudge.entity";
import {
  CandidateImage,
  ContestRejudgeCandidateEntity as Candidate,
  ContestRejudgeCandidateResultEntity as Result
} from "./contest-rejudge-candidate.entity";
import { ContestEntity } from "./contest.entity";
import { ContestProblemEntity } from "./contest-problem.entity";
import { ContestVirtualParticipationEntity } from "./contest-virtual-participation.entity";

import { SubmissionEntity } from "../submission/submission.entity";
import { SubmissionDetailEntity } from "../submission/submission-detail.entity";
import { SubmissionProgress, SubmissionProgressType } from "../submission/submission-progress.interface";
import { SubmissionJudgingService } from "../submission/submission-judging.service";
import { contestScoreRevision } from "../submission/contest-score-revision.service";
import { ShadowSubmissionHandler, shadowTaskId } from "../submission/shadow-submission";
import { makeSubmissionPriority } from "../submission/submission-priority";
import { JudgeTaskPriorityType } from "../judge/judge-queue.service";
import { JudgeTaskCompletion } from "../judge/judge-task-service.interface";
import { canonicalJson } from "../problem/canonical-json";
import { ProblemEntity, ProblemType } from "../problem/problem.entity";
import { ProblemDataVersionEntity } from "../problem/problem-data-version.entity";
import { teamResourceAccess } from "../team/team-access";
import { UserEntity } from "../user/user.entity";

const prefix = "ca5e4a11";
const hash = (value: unknown) => createHash("sha256").update(canonicalJson(value)).digest("hex");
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

  // A reviewed rank depends on other submissions too. Only fixed-size hashes leave SQL, even for very large outputs.
  // Lock current rows when capturing/publishing; contest admission takes the opposing contest lock before inserting.
  async baseline(manager: EntityManager, contestId: number, lock: boolean) {
    const contest = await manager.findOneByOrFail(ContestEntity, { id: contestId });
    const slots = await manager.find(ContestProblemEntity, {
      where: { contestId },
      order: { id: "ASC" },
      select: ["id", "problemId", "position", "weight", "inputFilename", "outputFilename", "subtaskAllOrNothing"]
    });
    const runs = await manager.find(ContestVirtualParticipationEntity, { where: { contestId }, order: { id: "ASC" } });
    const [{ revision }] = await manager.query(
      "SELECT MAX(c.revision) revision FROM contest_rejudge_candidate c JOIN contest_rejudge_batch b ON b.id=c.batchId WHERE b.contestId=?",
      [contestId]
    );
    const rows: { signature: string }[] = await manager.query(
      `SELECT SHA2(JSON_ARRAY(s.id,s.problemId,s.contestProblemId,s.submitterId,s.submitTime,s.taskId,
        s.contestInputFilename,s.contestOutputFilename,s.contestSubtaskAllOrNothing,s.status,s.score,s.timeUsed,s.memoryUsed,
        s.totalOccupiedTime,s.judgeRuntimeId,s.problemDataVersionId,SHA2(d.content,256),d.fileUuid,SHA2(d.result,256)),256) signature
       FROM submission s LEFT JOIN submission_detail d ON d.submissionId=s.id
       WHERE s.contestId=? ORDER BY s.id${lock ? " FOR UPDATE" : ""}`,
      [contestId]
    );
    // On publication, read after locking the submissions. A concurrent rejudge may have
    // restored the same values while we waited. Preserve existing reviews until the first change.
    const grades = await contestScoreRevision(manager, contestId);
    const digest = hash([
      revision,
      ...(grades ? [grades] : []),
      contest.rule,
      contest.ruleOptions,
      +contest.startTime,
      +contest.endTime,
      slots,
      runs.map(run => [run.userId, +run.startTime, +run.endTime]),
      rows.map(row => row.signature)
    ]);
    // Keep a zero-revision baseline byte-compatible. The tag lets rollback recognize
    // live reviews that require revision-aware comparisons. Both forms contain all 256 bits.
    return grades ? `v2:contest-revisions:${Buffer.from(digest, "hex").toString("base64url")}` : digest;
  }

  async capture(manager: EntityManager, batch: Batch) {
    const baseline = await this.baseline(manager, batch.contestId, true);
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
    const rows: { submissionId: number; fingerprint: string; changed: number }[] = await manager.query(
      `SELECT submissionId, SHA2(judged,256) fingerprint, IF(judged IS NOT NULL AND NOT (
        CAST(JSON_VALUE(prior,'$.status') AS BINARY) <=> CAST(JSON_VALUE(judged,'$.status') AS BINARY) AND
        CAST(JSON_VALUE(prior,'$.score') AS SIGNED) <=> CAST(JSON_VALUE(judged,'$.score') AS SIGNED)),1,0) changed
       FROM contest_rejudge_candidate_result WHERE batchId=? ORDER BY submissionId`,
      [batch.id]
    );
    const judged = rows.filter(row => row.fingerprint).length;
    return {
      state: candidate.phase === "pending" ? (judged === rows.length ? "ready" : "judging") : candidate.phase,
      digest: hash([batch.operationId, batch.selection, batch.pins, candidate.baseline, rows]),
      counts: { total: rows.length, judged, changed: rows.reduce((n, row) => n + Number(row.changed), 0) }
    };
  }

  async current(manager: EntityManager, batch: Batch, candidate: Candidate, lock: boolean) {
    const baseline = candidate.phase === "applied" ? candidate.published : candidate.baseline;
    if ((await this.baseline(manager, batch.contestId, lock)) !== baseline) return false;
    if (candidate.phase === "applied") return true;
    /* eslint-disable no-await-in-loop -- Stable lock order for problem versions and then participant access. */
    for (const pin of batch.pins)
      if (!(await this.judging.hasCurrentPin(manager, pin.problemId, pin.dataVersionId))) return false;
    const owners: { id: number }[] = await manager.query(
      `SELECT DISTINCT i.submitterId id FROM contest_rejudge_candidate_result r
      JOIN contest_rejudge_item i ON i.batchId=r.batchId AND i.submissionId=r.submissionId WHERE r.batchId=? ORDER BY i.submitterId`,
      [batch.id]
    );
    for (const { id } of owners) {
      const user = await manager.findOneBy(UserEntity, { id });
      if (!user || (await teamResourceAccess(manager, user, "contest", batch.contestId)) === false) return false;
    }
    /* eslint-enable no-await-in-loop */
    return true;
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

  async publish(manager: EntityManager, batchId: number, actorId: number, action: "apply" | "revert") {
    // Read one submission image at a time: a single output can be large. All writes share the publication transaction.
    const ids = await manager.find(Result, {
      where: { batchId },
      select: ["submissionId"],
      order: { submissionId: "ASC" }
    });
    /* eslint-disable no-await-in-loop -- Ordered publication retains the previous result and its latest five histories. */
    for (const { submissionId } of ids) {
      const [submission, row] = await Promise.all([
        manager.findOneByOrFail(SubmissionEntity, { id: submissionId }),
        manager.findOneByOrFail(Result, { batchId, submissionId })
      ]);
      await this.judging.publishContestResult(
        manager,
        submission,
        action === "apply" ? row.judged : row.prior,
        actorId
      );
    }
    /* eslint-enable no-await-in-loop */
  }
}
