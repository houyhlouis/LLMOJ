import { ConflictException } from "@nestjs/common";

import { EntityManager, SelectQueryBuilder } from "typeorm";

import { ContestGradeReleaseEntity, PreparedVerdict } from "./contest-publication.entity";
import type { CandidateImage } from "./contest-rejudge-candidate.entity";

import type { SubmissionEntity } from "../submission/submission.entity";
import type { SubmissionDetailEntity } from "../submission/submission-detail.entity";
import type { SubmissionResultHistoryEntity } from "../submission/submission-result-history.entity";

const source = (alias: string) => `CASE WHEN active.action='apply' THEN ${alias}.judged ELSE ${alias}.prior END`;

export function joinPublishedScore(query: SelectQueryBuilder<SubmissionEntity>, details = false) {
  return query
    .leftJoin("contest_grade_release", "active", "active.contestId=s.contestId AND active.lastId<s.id")
    .leftJoin(
      details ? "contest_rejudge_candidate_result" : "contest_grade_delta",
      "published",
      "published.batchId=active.batchId AND published.submissionId=s.id"
    )
    .addSelect(source("published"), "effective");
}

export function applyPublishedGrade(submission: SubmissionEntity, value: string, detail?: SubmissionDetailEntity) {
  const image: CandidateImage | PreparedVerdict = JSON.parse(value);
  const { status, score, problemDataVersionId, judgeRuntimeId, timeUsed, memoryUsed, totalOccupiedTime } = image;
  Object.assign(submission, {
    status,
    score,
    problemDataVersionId,
    judgeRuntimeId,
    timeUsed,
    memoryUsed,
    totalOccupiedTime
  });
  if (detail && "result" in image) detail.result = image.result;
}

// Only a published, not-yet-copied entry may shadow an ordinary grade. No private
// candidate content crosses this boundary unless the caller requested details.
export async function publishedGrades(
  manager: EntityManager,
  rows: SubmissionEntity[],
  detail?: SubmissionDetailEntity,
  history?: SubmissionResultHistoryEntity[]
) {
  const submissions = new Map(rows.filter(s => s?.contestId).map(s => [s.id, s]));
  if (!submissions.size || !manager.connection?.hasMetadata(ContestGradeReleaseEntity)) return;
  const table = detail ? "contest_rejudge_candidate_result" : "contest_grade_delta";
  const images = await manager.query(
    `SELECT s.id,active.activatedAt,${source("published")} effective FROM submission s
      JOIN contest_grade_release active ON active.contestId=s.contestId AND active.lastId<s.id
      JOIN ${table} published ON published.batchId=active.batchId AND published.submissionId=s.id
      WHERE s.id IN (?)`,
    [[...submissions.keys()]]
  );
  for (const image of images) {
    const submission = submissions.get(image.id);
    if (history) {
      const { status, score, timeUsed, memoryUsed, problemDataVersionId, judgeRuntimeId } = submission;
      history.unshift({
        status,
        score,
        timeUsed,
        memoryUsed,
        problemDataVersionId,
        judgeRuntimeId,
        replacedAt: image.activatedAt
      } as SubmissionResultHistoryEntity);
      if (history.length > 5) history.length = 5;
    }
    applyPublishedGrade(submission, image.effective, detail);
  }
}

// A concurrent mutation of an uncopied verdict would otherwise retain the wrong
// history or silently overwrite a reviewed grade. The writer already holds s.id.
export async function requireMaterialized(manager: EntityManager, contestId: number, id: number) {
  if (!contestId || !manager.connection?.hasMetadata(ContestGradeReleaseEntity)) return;
  if (!id) throw new Error("Missing submission ID for contest publication check");
  const rows = await manager.query(
    "SELECT 1 FROM contest_grade_release a JOIN contest_grade_delta g ON g.batchId=a.batchId " +
      "WHERE a.contestId=? AND a.lastId<? AND g.submissionId=? LOCK IN SHARE MODE",
    [contestId, id, id]
  );
  if (rows.length) throw new ConflictException("Contest results are being published. Retry this change.");
}
