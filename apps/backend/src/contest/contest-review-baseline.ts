import { createHash } from "crypto";

import type { EntityManager } from "typeorm";

import { ContestEntity } from "./contest.entity";
import { ContestProblemEntity } from "./contest-problem.entity";
import { ContestVirtualParticipationEntity } from "./contest-virtual-participation.entity";
import { virtualSubmissionJoin } from "./contest-virtual-timeline";
import { INLINE_GRADES } from "./contest-candidate-publication";

import { canonicalJson } from "../problem/canonical-json";
import { contestScoreRevision } from "../submission/contest-score-revision.service";

type Revisions = Awaited<ReturnType<typeof contestScoreRevision>>;
type Publication = { batchId: number; total: number };
const tag = "v2:contest-revisions:";

// Only the audit ID is unknown during preparation. Bind it to the fixed-size
// fingerprint and the exact post-publication revisions when recording the decision.
function published(image: string, auditId: number, revisions: Revisions) {
  return (
    tag +
    createHash("sha256")
      .update(canonicalJson([auditId, revisions, image]))
      .digest("base64url")
  );
}

async function appliedRevisions(manager: EntityManager, apply: Publication, before: Revisions) {
  if (!apply.total) return before;
  let official = 1;
  let virtual = 1;
  if (apply.total <= INLINE_GRADES) {
    const [counts] = await manager.query(
      `SELECT COUNT(virtualRun.id) runs FROM contest_rejudge_candidate_result r
         JOIN submission s ON s.id=r.submissionId
         LEFT JOIN contest_virtual_participation virtualRun ON ${virtualSubmissionJoin}
         WHERE r.batchId=?`,
      [apply.batchId]
    );
    virtual = Number(counts.runs);
    official = apply.total - virtual;
  }
  return {
    official: String(BigInt(before?.official ?? 0) + BigInt(official)),
    virtual: String(BigInt(before?.virtual ?? 0) + BigInt(virtual))
  };
}

const fields = [
  "status",
  "score",
  "timeUsed",
  "memoryUsed",
  "totalOccupiedTime",
  "judgeRuntimeId",
  "problemDataVersionId"
];
function signature(apply: boolean) {
  const field = (name: string) => {
    if (!apply) return `s.${name}`;
    const value = `JSON_VALUE(g.judged,'$.${name}')`;
    return `IF(g.submissionId IS NULL,s.${name},${name === "status" ? value : `CAST(${value} AS SIGNED)`})`;
  };
  const result = apply
    ? "IF(g.submissionId IS NULL,SHA2(d.result,256),JSON_VALUE(g.judged,'$.resultDigest'))"
    : "SHA2(d.result,256)";
  return `SHA2(JSON_ARRAY(s.id,s.problemId,s.contestProblemId,s.submitterId,s.submitTime,s.taskId,
    s.contestInputFilename,s.contestOutputFilename,s.contestSubtaskAllOrNothing,${fields.map(field).join(",")},
    SHA2(d.content,256),d.fileUuid,${result}),256)`;
}

// Hash the last array incrementally while preserving the canonical JSON bytes.
export function beginReviewDigest(input: unknown[]) {
  return createHash("sha256").update(`${canonicalJson(input).slice(0, -1)},[`);
}

// Call inside one nonlocking repeatable-read snapshot. Preserve the original
// canonical byte stream for existing reviews. Stream both images in primary-key
// order so even a large contest needs only one page of signatures in memory.
export async function reviewBaseline(manager: EntityManager, contestId: number, apply?: Publication) {
  const contest = await manager.findOneByOrFail(ContestEntity, { id: contestId });
  const slots = await manager.find(ContestProblemEntity, {
    where: { contestId },
    order: { id: "ASC" },
    select: ["id", "problemId", "position", "weight", "inputFilename", "outputFilename", "subtaskAllOrNothing"]
  });
  const runs = await manager.find(ContestVirtualParticipationEntity, {
    where: { contestId },
    order: { id: "ASC" },
    select: ["userId", "startTime", "endTime"]
  });
  const [{ revision }] = await manager.query(
    "SELECT MAX(c.revision) revision FROM contest_rejudge_candidate c JOIN contest_rejudge_batch b ON b.id=c.batchId WHERE b.contestId=?",
    [contestId]
  );
  const grades = await contestScoreRevision(manager, contestId);
  const settings = [
    contest.rule,
    contest.ruleOptions,
    +contest.startTime,
    +contest.endTime,
    slots,
    runs.map(run => [run.userId, +run.startTime, +run.endTime])
  ];
  const legacy = beginReviewDigest([revision, ...(grades ? [grades] : []), ...settings]);
  const current = beginReviewDigest(settings);
  const target = apply && current.copy();
  const proposed = apply ? `,${signature(true)} applied` : "";
  let after = 0;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop -- Every page uses the same MVCC snapshot.
    const rows: { id: number; signature: string; applied?: string }[] = await manager.query(
      `SELECT s.id,${signature(false)} signature${proposed}
        FROM submission s LEFT JOIN submission_detail d ON d.submissionId=s.id
        ${apply ? "LEFT JOIN contest_grade_delta g ON g.batchId=? AND g.submissionId=s.id" : ""}
        WHERE s.contestId=? AND s.id>? ORDER BY s.id LIMIT 512`,
      [...(apply ? [apply.batchId] : []), contestId, after]
    );
    for (const row of rows) {
      const separator = after ? "," : "";
      const value = separator + canonicalJson(row.signature);
      legacy.update(value);
      current.update(value);
      target?.update(separator + canonicalJson(row.applied));
      after = row.id;
    }
    if (rows.length < 512) break;
  }
  const old = legacy.update("]]").digest();
  const image = target?.update("]]").digest("hex");
  const next = apply && (await appliedRevisions(manager, apply, grades));
  return {
    baseline: grades ? tag + old.toString("base64url") : old.toString("hex"),
    published: published(current.update("]]").digest("hex"), revision, grades),
    after: apply && ((auditId: number) => published(image, auditId, next))
  };
}
