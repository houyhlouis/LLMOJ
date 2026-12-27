import { ConflictException } from "@nestjs/common";

import { DataSource, EntityManager } from "typeorm";

import {
  ContestGradeDeltaEntity as Delta,
  ContestGradeReleaseEntity as Release,
  PreparedVerdict
} from "./contest-publication.entity";
import { CandidateImage, ContestRejudgeCandidateResultEntity as Result } from "./contest-rejudge-candidate.entity";

import { announceScoreChange } from "../submission/contest-score-revision.service";
import { scoreProjection } from "../submission/contest-score-projection";
import { SubmissionEntity } from "../submission/submission.entity";
import type { SubmissionJudgingService } from "../submission/submission-judging.service";

export const INLINE_GRADES = 16;
const PAGE = INLINE_GRADES;

function compact(id: number, image: CandidateImage): PreparedVerdict {
  const { result, ...fields } = image;
  const { grade, resultDigest, taskId, fence } = scoreProjection({ id, ...fields }, result);
  return { ...fields, grade, resultDigest, taskId, fence };
}

// Completed images are private and immutable. Each prepared row is its own
// restart checkpoint. Verify both source hashes in the preparation snapshot.
export async function prepareDeltas(db: DataSource, batchId: number) {
  let after = 0;
  /* eslint-disable no-await-in-loop -- One large pair at a time, then one small write per page. */
  for (;;) {
    const keys: { submissionId: number }[] = await db.query(
      "SELECT r.submissionId FROM contest_rejudge_candidate_result r LEFT JOIN contest_grade_delta g " +
        "ON g.batchId=r.batchId AND g.submissionId=r.submissionId WHERE r.batchId=? AND r.submissionId>? " +
        "AND r.judged IS NOT NULL AND g.submissionId IS NULL ORDER BY r.submissionId LIMIT ?",
      [batchId, after, PAGE]
    );
    if (!keys.length) return;
    const values: Partial<Delta>[] = [];
    for (const { submissionId } of keys) {
      const [image] = await db.query(
        "SELECT prior,judged,SHA2(prior,256) originalHash,SHA2(judged,256) judgedHash " +
          "FROM contest_rejudge_candidate_result WHERE batchId=? AND submissionId=?",
        [batchId, submissionId]
      );
      if (!image?.judged) return;
      values.push({
        batchId,
        submissionId,
        originalHash: image.originalHash,
        judgedHash: image.judgedHash,
        prior: compact(submissionId, JSON.parse(image.prior)),
        judged: compact(submissionId, JSON.parse(image.judged))
      });
      after = submissionId;
    }
    await db.transaction("READ COMMITTED", manager => manager.upsert(Delta, values, ["batchId", "submissionId"]));
    if (keys.length < PAGE) return;
  }
  /* eslint-enable no-await-in-loop */
}

export async function verifiedDeltas(manager: EntityManager, batchId: number) {
  const bad = await manager.query(
    "SELECT r.submissionId FROM contest_rejudge_candidate_result r LEFT JOIN contest_grade_delta g " +
      "ON g.batchId=r.batchId AND g.submissionId=r.submissionId WHERE r.batchId=? AND " +
      "(g.submissionId IS NULL OR r.judged IS NULL OR g.originalHash<>SHA2(r.prior,256) OR g.judgedHash<>SHA2(r.judged,256)) LIMIT 1",
    [batchId]
  );
  return !bad.length;
}

export async function activateGrades(
  manager: EntityManager,
  contestId: number,
  batchId: number,
  actorId: number,
  action: Release["action"]
) {
  await manager.insert(Release, {
    contestId,
    batchId,
    actorId,
    action,
    activatedAt: new Date(Math.floor(Date.now() / 1000) * 1000),
    lastId: 0
  });
  // A null owner invalidates the entire scope. Checkpoint compaction may run
  // before or during copying without changing the effective revision.
  await manager.query(
    "INSERT INTO contest_score_change (contestId,isVirtual,submitterId) VALUES (?,0,NULL),(?,1,NULL)",
    [contestId, contestId]
  );
  announceScoreChange(manager, contestId, false);
  announceScoreChange(manager, contestId, true);
}

export async function copyReviewedGrades(
  manager: EntityManager,
  judging: SubmissionJudgingService,
  batchId: number,
  actorId: number,
  action: Release["action"],
  release?: Release
) {
  const ids: { submissionId: number }[] = await manager.query(
    "SELECT submissionId FROM contest_rejudge_candidate_result WHERE batchId=? AND submissionId>? ORDER BY submissionId LIMIT ?",
    [batchId, release?.lastId ?? 0, PAGE]
  );
  /* eslint-disable no-await-in-loop -- Keep only one pair of large images in memory. */
  for (const { submissionId } of ids) {
    const s = await manager.findOne(SubmissionEntity, {
      where: { id: submissionId, ...(release && { contestId: release.contestId }) },
      lock: { mode: "pessimistic_write" }
    });
    if (!s) {
      // A legacy deletion leaves its private image behind. Advance past it only
      // for a committed release. An inline decision must still apply every row.
      if (release) continue;
      throw new ConflictException("Submission disappeared before publication");
    }
    const item = await manager.findOneByOrFail(Result, { batchId, submissionId });
    await judging.publishContestResult(
      manager,
      s,
      action === "apply" ? item.judged : item.prior,
      actorId,
      release?.activatedAt
    );
  }
  /* eslint-enable no-await-in-loop */
  if (release) {
    if (ids.length < PAGE) await manager.delete(Release, release.contestId);
    else await manager.update(Release, release.contestId, { lastId: ids[ids.length - 1].submissionId });
  }
  return ids.length === PAGE;
}

export async function publishGrades(
  manager: EntityManager,
  judging: SubmissionJudgingService,
  contestId: number,
  batchId: number,
  actorId: number,
  action: Release["action"],
  total: number
) {
  if (total > PAGE) {
    await activateGrades(manager, contestId, batchId, actorId, action);
    return true;
  }
  await copyReviewedGrades(manager, judging, batchId, actorId, action);
  return false;
}
