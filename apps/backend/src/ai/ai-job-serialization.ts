import type { AiJobEntity } from "./ai.entity";
import { jobErrorCode } from "./ai-error-code";
import { safeRole, safePhase, safeKind, safeRepairResult } from "./ai-evidence-policy";
import { developmentProposal } from "./ai-plan-schema";
import {
  repairVisible,
  visibleExecution,
  visiblePlanRepair,
  visibleWorkflow,
  visibleQuality
} from "./ai-evidence-view";
import { AiError } from "./ai.types";
import type { AiJobUsage, AiUsageService } from "./ai-usage.service";
import type { AiEvidenceService, AiFailureSummary } from "./ai-evidence.service";
import type { AiWorkflowService } from "./ai-workflow.service";
import { AI_REPAIR_LIMITS, type AiRepairState } from "./ai-repair";
import type { AiPurpose, AiRunRecord, AiSpending } from "./ai-session";
import { tutorialBindingsOf, tutorialCorrectionRefusal, tutorialViews } from "./ai-tutorial-binding";
import { PublicationEvidence, unverifiedPublication } from "./ai-publication";

import type { UserEntity } from "../user/user.entity";

interface JobSerializationContext {
  workflow: Pick<AiWorkflowService, "retryOptions" | "repairRoles" | "publications" | "tutorialCodes">;
  usage?: Pick<AiUsageService, "jobTotals">;
  evidence?: Pick<AiEvidenceService, "summaries">;
}

/** Whether a job's tutorials can have their code replaced by its reference solution: "available", or why not. */
function tutorialCorrection(job: AiJobEntity, evidence: PublicationEvidence) {
  if (job.state.tutorialCorrection) return ["queued", "running"].includes(job.status) ? "pending" : undefined;
  if (job.status !== "completed") return undefined;
  const refusal = tutorialCorrectionRefusal(job.state, job.state.plan?.fileIo || null, evidence);
  return refusal === "NOTHING_TO_CORRECT" ? undefined : refusal || "available";
}

/** A job's repairs as its owner sees them. */
function repairView(job: AiJobEntity) {
  const repairs = job.state.repair as AiRepairState;
  if (!repairs?.revisions) return undefined;
  return {
    automatic: repairs.automatic,
    limits: { automatic: AI_REPAIR_LIMITS.automatic, total: AI_REPAIR_LIMITS.total },
    // Without the failures' signatures, which only the job compares, and with only the size of each change (its text
    // is read with repairChange)
    revisions: repairs.revisions.map(revision => ({
      round: revision.round,
      role: safeRole(revision.role),
      by: revision.by,
      observationId: revision.observationId,
      at: revision.at,
      test: revision.test,
      result: safeRepairResult(revision.result),
      rejected: revision.rejected,
      failure: revision.failure && {
        kind: safeKind(revision.failure.kind),
        phase: safePhase({ ...revision.failure, role: revision.role })
      },
      ...(repairVisible(revision, job.state)
        ? {
            diff: revision.diff && {
              added: revision.diff.added,
              removed: revision.diff.removed,
              truncated: revision.diff.truncated
            }
          }
        : { protected: true })
    })),
    review:
      job.status === "failed" && repairs.review
        ? {
            reason: repairs.review.reason,
            roles: repairs.review.roles.filter(safeRole),
            role: safeRole(repairs.review.role),
            observationId: repairs.review.observationId,
            kind: safeKind(repairs.review.kind),
            at: repairs.review.at,
            phase: safePhase({ phase: repairs.review.phase, role: repairs.review.role })
          }
        : undefined,
    pending: repairs.pending && { observationId: repairs.pending.observationId, role: safeRole(repairs.pending.role) }
  };
}

/** A job's runs and requests as its owner sees them; the totals are the recorded requests (see AiUsageService). */
function evidenceView(job: AiJobEntity, usage?: AiJobUsage) {
  const runs = (job.state.runs as AiRunRecord[]) || [];
  const spending = job.state.spending as Partial<Record<AiPurpose, AiSpending>>;
  if (!runs.length && !spending && !usage) return undefined;
  return { runs, spending: spending || {}, ...(usage ? { usage } : {}) };
}

export function serializeAiJob(
  job: AiJobEntity,
  workflow: JobSerializationContext["workflow"],
  observations?: { count: number; failure?: AiFailureSummary },
  usage?: AiJobUsage,
  evidence = unverifiedPublication(job.state),
  codes = new Map<number, string | null>()
) {
  const matches = tutorialBindingsOf(job.state).every(binding => codes.get(binding.discussionId) === binding.sha256);
  return {
    id: job.id,
    revision: job.revision || 1,
    problemId: job.problemId,
    action: job.action,
    status: job.status,
    progress: job.progress,
    step: job.step,
    error: jobErrorCode(job.error),
    retryOptions: workflow.retryOptions(job),
    // The programs the owner may have repaired (retry "repair")
    repairRoles: workflow.repairRoles(job),
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    result: {
      workflow: visibleWorkflow(job.state),
      planRepair: visiblePlanRepair(job.state),
      discussionId: job.state.discussionId,
      discussionIds: job.state.discussionIds,
      requestedCount: job.input.count,
      generatedCount: job.state.generated?.count ?? job.state.caseProgress?.generated,
      publication: evidence.publication,
      warnings: job.state.warnings || [],
      difficultyRationale: job.state.difficultyRationale,
      difficultyEvidence: job.state.difficultyEvidence,
      sourceEvidence: job.state.sourceEvidence,
      sourceSearch: job.state.sourceSearch,
      testdataQuality: visibleQuality(job.state),
      referenceSource: job.state.referenceSource
        ? {
            kind: job.state.referenceSource.kind,
            discussionId: job.state.referenceSource.discussionId,
            samplesPassed: job.state.referenceSource.samplesPassed || 0,
            validated: job.state.referenceSource.validated === true
          }
        : undefined,
      // Failed runs kept with their evidence (see failures), and the one that ended the latest run
      observationCount: observations?.count || 0,
      failure: observations?.failure,
      // How the published data awards points and runs its helpers (see ai-judging-contract.ts)
      scoring: job.state.generated?.scoring,
      helpers: job.state.generated?.helpers,
      // Expose counts only. The exact case commitments stay with the installation.
      execution: visibleExecution(job.state.generated?.execution),
      corpus: job.state.generated?.corpus && {
        cases: job.state.generated.corpus.cases,
        adversarial: job.state.generated.corpus.adversarial,
        protected: true
      },
      // Subtasks given more cases than their points' share, so that their targets get one built (W05)
      caseCapacity: job.state.caseAllocation?.capacity?.length ? job.state.caseAllocation.capacity : undefined,
      // The testing plan's rejected fields, while the job's latest proposal is rejected, and how many proposals
      // the job had rejected: a completed request whose answer broke the plan's rules (review Part IV, W01)
      planIssues: developmentProposal(job.state)?.issues,
      planRejections: job.state.planRejections || undefined,
      allocationReview: job.status === "failed" ? job.state.allocationReview : undefined,
      // A scoring change that waits for the owner's approval
      scoringReview: job.status === "failed" ? job.state.scoringReview : undefined,
      // The job's tutorials and what their code passed (review Part III, H08), and whether their code can be
      // replaced by the reference solution now (correctTutorial)
      tutorials: tutorialViews(job.state, evidence.tutorial ?? evidence, codes),
      tutorialCorrection: matches ? tutorialCorrection(job, evidence) : undefined,
      // The programs the job replaced, and why it stopped for its owner (review Part III, W04)
      repair: repairView(job),
      revision: job.state.generated?.revision && {
        repairs: Array.isArray(job.state.generated.revision.repairs)
          ? job.state.generated.revision.repairs.length
          : Number.isSafeInteger(job.state.generated.revision.repairs)
            ? job.state.generated.revision.repairs
            : undefined
      },
      // Its runs, and what its model requests were for and used (review Part III, §8.4)
      evidence: evidenceView(job, usage)
    }
  };
}

/** Allowlist the ordinary owner panels. New evidence fields must never become visible
 * through the legacy list or the corresponding panel embedded in job detail. */
export function withholdJobData(job: ReturnType<typeof serializeAiJob>) {
  const { discussionId, discussionIds, tutorials, requestedCount, generatedCount, publication, workflow } = job.result;
  return {
    ...job,
    testDataWithheld: true,
    retryOptions: [],
    repairRoles: [],
    result: {
      discussionId,
      discussionIds,
      tutorials: tutorials.map(({ discussionId: id, locale, status }) => ({ discussionId: id, locale, status })),
      requestedCount,
      generatedCount,
      publication,
      workflow: workflow && { compiled: workflow.compiled },
      warnings: []
    }
  };
}

/** Shared legacy panels for already loaded, owner-scoped jobs, including a single detail snapshot. */
export async function serializeAiJobs(
  user: UserEntity,
  jobs: AiJobEntity[],
  context: JobSerializationContext,
  totals?: Map<string, AiJobUsage>
) {
  if (!user || jobs.some(job => job.ownerId !== user.id)) throw new AiError("PERMISSION_DENIED");
  const observations = await context.evidence?.summaries(jobs);
  const usage =
    totals ||
    (await context.usage?.jobTotals(
      user.id,
      jobs.map(job => job.id),
      jobs.length ? jobs[jobs.length - 1].createdAt : undefined
    ));
  const publications = jobs.some(job => job.state?.testdataManifestId)
    ? await context.workflow.publications(jobs)
    : null;
  const codes = jobs.some(job => tutorialBindingsOf(job.state).length)
    ? await context.workflow.tutorialCodes(jobs)
    : null;
  return jobs.map(job =>
    serializeAiJob(
      job,
      context.workflow,
      observations?.get(job.id),
      usage?.get(job.id),
      publications?.get(job.id),
      codes?.get(job.id)
    )
  );
}
