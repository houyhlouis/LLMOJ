import { createHash } from "crypto";

import { DataSource, EntityManager } from "typeorm";

import { SubmissionSubtaskScoreEntity, SubtaskGrade } from "./contest-score-projection.entity";
import type { StoredSubmissionProgress } from "./submission-detail.entity";
import type { SubmissionEntity } from "./submission.entity";

export function subtaskGrade(result: StoredSubmissionProgress): SubtaskGrade {
  return {
    subtasks: result?.subtasks?.map(({ score, fullScore }) => ({ score, fullScore })),
    scoring: result?.completion?.scoring
  };
}

export function scoreProjection(
  submission: Pick<SubmissionEntity, "id" | "problemDataVersionId" | "status">,
  result: StoredSubmissionProgress
) {
  return {
    submissionId: submission.id,
    versionId: submission.problemDataVersionId ?? null,
    taskId: result?.completion?.taskId ?? null,
    fence: result?.completion?.fence ?? null,
    resultDigest: createHash("sha256")
      .update(JSON.stringify(result ?? null))
      .digest("hex"),
    status: submission.status,
    grade: subtaskGrade(result),
    updatedAt: new Date()
  };
}

export async function projectContestResult(
  manager: EntityManager,
  submission: Pick<SubmissionEntity, "id" | "problemDataVersionId" | "status">,
  result: StoredSubmissionProgress
) {
  await manager.upsert(SubmissionSubtaskScoreEntity, scoreProjection(submission, result), ["submissionId"]);
  // Only a writer holding the submission lock may attest to this exact image.
  // Never compare times. NULL is a distinct state even for same-tick updates.
  await manager.query("UPDATE submission_detail SET scoreInvalidatedAt=NULL WHERE submissionId=?", [submission.id]);
}

const BATCH = 32;

// Only visit the original range. New results are projected by their writer. The checkpoint
// and projections commit together. Lock the submission before reading the detail, just as
// a rejudge does. At most one potentially large legacy verdict is resident at a time.
export async function backfillContestScores(db: DataSource, startup = false): Promise<boolean | "resume"> {
  return await db.transaction("READ COMMITTED", async manager => {
    await manager.query(
      "INSERT INTO contest_score_backfill (id,lastId,throughId) SELECT 1,0,COALESCE(MAX(id),0) FROM submission " +
        "ON DUPLICATE KEY UPDATE id=1"
    );
    let [{ lastId, throughId }] = await manager.query(
      "SELECT lastId,throughId FROM contest_score_backfill WHERE id=1 FOR UPDATE"
    );
    // A rollback writer may have changed rows behind the checkpoint. Keep the
    // startup check armed through the interrupted tail, then verify once from zero.
    const resuming = startup && lastId > 0 && lastId < throughId;
    if (startup && lastId >= throughId) {
      [{ lastId, throughId }] = await manager.query("SELECT 0 lastId,COALESCE(MAX(id),0) throughId FROM submission");
      await manager.query("UPDATE contest_score_backfill SET lastId=0,throughId=? WHERE id=1", [throughId]);
    }
    if (lastId >= throughId) return false;
    const rows: Pick<SubmissionEntity, "id" | "contestId" | "status" | "problemDataVersionId">[] = await manager.query(
      "SELECT id,contestId,status,problemDataVersionId FROM submission WHERE id>? AND id<=? ORDER BY id LIMIT ? FOR UPDATE",
      [lastId, throughId, BATCH]
    );
    const eligible = rows.filter(row => row.contestId && row.status !== "Pending").map(row => row.id);
    const missing: { submissionId: number }[] = eligible.length
      ? await manager.query(
          "SELECT d.submissionId FROM submission_detail d JOIN submission s ON s.id=d.submissionId " +
            "LEFT JOIN submission_subtask_score p ON p.submissionId=d.submissionId " +
            "WHERE d.submissionId IN (?) AND (d.scoreInvalidatedAt IS NOT NULL OR p.submissionId IS NULL " +
            "OR p.status<>s.status OR NOT (p.versionId <=> s.problemDataVersionId))",
          [eligible]
        )
      : [];
    const repair = new Set(missing.map(row => row.submissionId));
    /* eslint-disable no-await-in-loop -- Never load a page of large legacy images. */
    for (const row of rows) {
      if (!repair.has(row.id)) continue;
      const [detail] = await manager.query("SELECT d.result FROM submission_detail d WHERE d.submissionId=?", [row.id]);
      if (detail) await projectContestResult(manager, row, detail.result == null ? null : JSON.parse(detail.result));
    }
    /* eslint-enable no-await-in-loop */
    const next = rows.length === BATCH ? rows[rows.length - 1].id : throughId;
    await manager.query("UPDATE contest_score_backfill SET lastId=? WHERE id=1", [next]);
    return resuming ? "resume" : next < throughId;
  });
}
