import { createHash } from "crypto";

import { SubmissionStatus } from "@libreoj/judge-protocol";

import type { AiJobEntity } from "./ai.entity";
import type { AiComparisonWaiverDto } from "./ai.dto";
import type {
  AiCandidateScoreEntity,
  AiTestdataManifestEntity,
  ComparisonOutcome,
  ComparisonRequest,
  ComparisonWaiver
} from "./ai-testdata-manifest.entity";

import type { SubmissionEntity } from "../submission/submission.entity";
import type { SubmissionDetailEntity } from "../submission/submission-detail.entity";

type Selection = { candidatePreview?: boolean; candidateSubmissionIds?: number[] };

export function needsReview(input: Selection, siteDefault = false) {
  return !!input.candidateSubmissionIds?.length || (input.candidatePreview ?? siteDefault);
}

/** An explicit retry may add a review gate, never remove one or change an already sealed candidate. */
export function reviewBeforeInstall(job: Pick<AiJobEntity, "input" | "state">) {
  return job.state?.reviewBeforeInstall === true || needsReview(job.input || {});
}
export function mayAddReview(job: AiJobEntity) {
  return (
    job.input?.authoring === 1 &&
    job.input.engine === "legacy" &&
    !job.input.protocol &&
    !job.input.verification &&
    ["import", "testdata", "all"].includes(job.action) &&
    !!job.problemId &&
    !["metadata_only", "draft_only"].includes(job.input.workflow) &&
    !job.state?.completed?.includes("testdata") &&
    !job.state?.generated &&
    !job.state?.testdataManifestId &&
    !reviewBeforeInstall(job)
  );
}

export function sameSelection(saved: Selection, input: Selection, review: boolean) {
  if (!!saved.candidatePreview !== review) return false;
  const ids = (selection: Selection) =>
    selection.candidateSubmissionIds
      ?.slice()
      .sort((a, b) => a - b)
      .join(",");
  return ids(saved) === ids(input);
}

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export const comparable = [
  SubmissionStatus.Accepted,
  SubmissionStatus.WrongAnswer,
  SubmissionStatus.PartiallyCorrect,
  SubmissionStatus.RuntimeError,
  SubmissionStatus.TimeLimitExceeded,
  SubmissionStatus.MemoryLimitExceeded,
  SubmissionStatus.OutputLimitExceeded,
  SubmissionStatus.FileError,
  SubmissionStatus.CompilationError
];

type Grade = AiCandidateScoreEntity["before"];

export function usableGrade(grade: Grade) {
  return (
    comparable.includes(grade?.status as SubmissionStatus) &&
    Number.isInteger(grade.score) &&
    grade.score >= 0 &&
    grade.score <= 100
  );
}

// A new official run can have the very same grade. Bind its inputs and receipt as well.
export function submissionDigest(s: SubmissionEntity, detail: SubmissionDetailEntity) {
  return digest([
    s.id,
    s.problemId,
    s.submitterId,
    s.submitTime,
    s.status,
    s.score,
    s.problemDataVersionId,
    s.judgeRuntimeId,
    s.contestId,
    s.contestProblemId,
    s.contestInputFilename,
    s.contestOutputFilename,
    s.contestSubtaskAllOrNothing,
    detail.fileUuid,
    detail.content,
    detail.result?.completion?.taskId,
    detail.result?.completion?.judgedAt
  ]);
}

// Older manifests have no proof that selection finished. Account for their known tasks and
// explicit requests, even when every task row has disappeared. Never infer success from them.
export function comparisonRequests(
  manifest: AiTestdataManifestEntity,
  selected: number[],
  scores: AiCandidateScoreEntity[]
) {
  const plan = manifest.evidence.comparisons;
  const requests: ComparisonRequest[] = plan?.version === 1 ? [...plan.requests] : [];
  const proven = plan?.version === 1;
  for (const score of scores) {
    if (!requests.some(r => r.taskId === score.taskId && r.submissionId === score.submissionId))
      requests.push({ submissionId: score.submissionId, taskId: score.taskId });
  }
  for (const submissionId of selected ?? []) {
    if (!requests.some(r => r.submissionId === submissionId)) requests.push({ submissionId, taskId: null });
  }
  return { requests, proven: proven && requests.length === plan.requests.length };
}

type ComparisonStatus = "none" | "running" | "complete" | "incomplete" | "waived";

export function comparisonSummary(
  manifest: AiTestdataManifestEntity,
  plan: ReturnType<typeof comparisonRequests>,
  scores: AiCandidateScoreEntity[],
  manage: boolean
) {
  const rows: { submissionId: number; before: Grade; after: Grade }[] = [];
  const counts = {
    requested: plan.requests.length,
    authorized: 0,
    completed: 0,
    failed: 0,
    skipped: 0,
    revoked: 0,
    running: 0
  };
  const outcomes: ComparisonOutcome[] = [];
  const identities = plan.requests.map(({ taskId, submissionId, submissionDigest: identity }) => {
    const score = scores.find(s => s.taskId === taskId && s.submissionId === submissionId);
    let outcome: ComparisonOutcome;
    let grades: { before: Grade; after: Grade };
    if (!taskId) outcome = "skipped";
    else {
      counts.authorized++;
      if (score?.active) outcome = "running";
      else if (score?.after?.outcome === "revoked") outcome = "revoked";
      else if (
        plan.proven &&
        identity &&
        score?.after?.outcome === "completed" &&
        usableGrade(score.before) &&
        usableGrade(score.after)
      ) {
        outcome = "completed";
        const before = { status: score.before.status, score: score.before.score };
        const after = { status: score.after.status, score: score.after.score };
        grades = { before, after };
        if (before.status !== after.status || before.score !== after.score) rows.push({ submissionId, before, after });
      } else outcome = "failed";
    }
    counts[outcome]++;
    outcomes.push(outcome);
    return [taskId, submissionId, identity, outcome, grades];
  });
  const scope = digest([manifest.id, manifest.jobId, manifest.problemId, manifest.digest, plan.proven, identities]);
  const { waiver } = manifest.evidence;
  let status: ComparisonStatus;
  if (counts.running) status = "running";
  else if (waiver && manifest.state === "approved" && waiver.manifestId === manifest.id && waiver.digest === scope)
    status = "waived";
  else if (waiver || !plan.proven || counts.completed !== counts.requested) status = "incomplete";
  else status = counts.requested ? "complete" : "none";

  return {
    comparisons: {
      ...counts,
      status,
      digest: scope,
      canWaive: manage && manifest.state === "pending" && status === "incomplete"
    },
    scoreChanges: {
      inspected: counts.completed,
      changed: rows.length,
      rows: rows.sort((a, b) => a.submissionId - b.submissionId)
    },
    outcomes
  };
}

export function decideComparisons(
  manifest: AiTestdataManifestEntity,
  review: ReturnType<typeof comparisonSummary>,
  actorId: number,
  manage: boolean,
  waiver?: AiComparisonWaiverDto
): { error?: string; receipt?: ComparisonWaiver } {
  const { comparisons, outcomes } = review;
  if (waiver === undefined) {
    if (manifest.state === "approved" || comparisons.status === "none" || comparisons.status === "complete") return {};
    return { error: "CANDIDATE_INCOMPLETE" };
  }
  if (!manage) return { error: "PERMISSION_DENIED" };
  const reason = typeof waiver?.reason === "string" && waiver.reason.trim();
  if (
    !reason ||
    [...reason].length > 500 ||
    typeof waiver.digest !== "string" ||
    !/^[a-f0-9]{64}$/.test(waiver.digest) ||
    Object.keys(waiver).some(key => key !== "digest" && key !== "reason")
  )
    return { error: "INVALID_COMPARISON_WAIVER" };
  if (waiver.digest !== comparisons.digest) return { error: "CANDIDATE_COMPARISONS_CHANGED" };
  if (comparisons.running) return { error: "CANDIDATE_INCOMPLETE" };
  const saved = manifest.evidence.waiver;
  if (manifest.state === "approved") {
    if (saved && saved.digest !== waiver.digest) return { error: "CANDIDATE_COMPARISONS_CHANGED" };
    if (comparisons.status === "waived" && saved.actorId === actorId && saved.reason === reason) return {};
    return { error: "INVALID_COMPARISON_WAIVER" };
  }
  if (!comparisons.canWaive || saved) return { error: "INVALID_COMPARISON_WAIVER" };
  return {
    receipt: {
      actorId,
      manifestId: manifest.id,
      time: new Date().toISOString(),
      reason,
      digest: comparisons.digest,
      outcomes
    }
  };
}
