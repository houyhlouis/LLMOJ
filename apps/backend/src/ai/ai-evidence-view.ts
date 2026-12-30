import { AI_FAILURE_KINDS, parseAiReceiptCounts } from "@libreoj/judge-protocol";

import type { AiExecutionProvenance } from "./ai-operation";
import type { AiJobEntity } from "./ai.entity";
import type { AiWorkflowState, AiBlockingReason } from "./ai-workflow-state";
import { developmentProposal, type AiPlanRepair } from "./ai-plan-schema";
import type { AiPlanProposal } from "./ai-testdata-quality";
import type { AiRepairRevision } from "./ai-repair";
import { protectedOrigin, safeRole } from "./ai-evidence-policy";

export const repairVisible = (revision: AiRepairRevision, state: AiJobEntity["state"]) =>
  !protectedOrigin(revision.caseOrigin) &&
  !!safeRole(revision.role) &&
  (revision.caseOrigin !== "author_validation" || revision.validationChecked === true) &&
  (!["checker", "grader", "manager", "interactor"].includes(revision.role) ||
    (Array.isArray(state.problemHelpers) && !state.problemHelpers.includes(revision.role)));

/** Operation keys commit to the full request, including private helper bytes. */
export function visibleExecution(record?: AiExecutionProvenance) {
  if (!record) return undefined;
  const {
    contract,
    qualityPolicy,
    receiptVersion,
    origin,
    task,
    judgeRuntimeId,
    result,
    attempt,
    runtime,
    startedAt,
    finishedAt,
    reuse
  } = record;
  const receipts = parseAiReceiptCounts(record.receipts);
  return {
    contract,
    qualityPolicy,
    receiptVersion,
    operation: "withheld",
    origin,
    task,
    judgeRuntimeId,
    result,
    attempt,
    runtime,
    startedAt,
    finishedAt,
    reuse,
    ...(receipts && { receipts })
  };
}

export function visiblePlanRepair(state: AiJobEntity["state"]) {
  const repair = state.planRepair as AiPlanRepair;
  if (!repair || developmentProposal(state)) return repair;
  const result = { ...repair };
  delete result.proposalHash;
  delete result.acceptedRevision;
  return result;
}

function visibleBlocking(blocking?: AiBlockingReason, proposal?: AiPlanProposal): AiBlockingReason | undefined {
  switch (blocking?.kind) {
    case "qualification_failed":
      return {
        kind: blocking.kind,
        role: safeRole(blocking.role),
        ...(["Qualification baseline failed", "Validator exploration reached its bound"].includes(blocking.subject) && {
          subject: blocking.subject
        }),
        failureKind: AI_FAILURE_KINDS.find(kind => kind === blocking.failureKind) || "unclassified",
        observationId: blocking.observationId,
        replay: ["passed", "failed", "untested", "unstable"].includes(blocking.replay) ? blocking.replay : "pending"
      };
    case "interface_mismatch":
      return {
        kind: blocking.kind,
        role: safeRole(blocking.role),
        expected: blocking.expected,
        proposed: blocking.proposed
      };
    case "candidate_baseline": {
      const unverified = blocking.corpus === "author_validation" && !blocking.validationChecked;
      return {
        kind: blocking.kind,
        candidate: blocking.candidate,
        corpus: unverified ? "protected_holdout" : blocking.corpus,
        reason: ["WA", "TLE", "MLE", "RE", "OLE"].includes(blocking.reason) ? blocking.reason : "Baseline rejected"
      };
    }
    case "plan_schema":
      return proposal && blocking.hash === proposal.hash
        ? blocking
        : { kind: blocking.kind, issues: [], hash: "", remaining: blocking.remaining, status: blocking.status };
    case "plan_feasibility":
      return { kind: blocking.kind, issues: proposal?.issues || [] };
    case "needs_configuration":
    case "provenance_policy":
      return blocking;
    default:
      return undefined;
  }
}

export function visibleWorkflow(state: AiJobEntity["state"]) {
  const flow = state.workflow as AiWorkflowState;
  if (!flow) return undefined;
  return {
    version: flow.version,
    option: flow.option,
    provenance: flow.provenance,
    ...(flow.contract && {
      contract: {
        status: flow.contract.status,
        value: flow.contract.value,
        available: flow.contract.available,
        checkedAt: flow.contract.checkedAt
      }
    }),
    stages: flow.stages?.map(stage => {
      const copy = { ...stage };
      delete copy.operationKey;
      delete copy.renderedDigest;
      if (!/repair|compiler-fix/.test(stage.stage)) return copy;
      delete copy.promptBytes;
      delete copy.outputBytes;
      return copy;
    }),
    ...(flow.receipts && { receipts: parseAiReceiptCounts(flow.receipts) }),
    compiled: Object.fromEntries(
      Object.entries(flow.compiled || {})
        .filter(([role, record]) => safeRole(role) && record)
        .map(([role, record]) => [
          role,
          {
            status: "compiled",
            ...(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(record.at) && { at: record.at })
          }
        ])
    ),
    ...(flow.blocking && { blocking: visibleBlocking(flow.blocking, developmentProposal(state)) }),
    candidates: flow.candidates?.map(({ id, role, status, claim, reason }) => ({
      id,
      role,
      ...(status && { status }),
      ...(claim && { claim }),
      ...(reason && { reason })
    })),
    regressions: flow.regressions?.map(({ observationId, role, kind, replay }) => ({
      observationId,
      ...(safeRole(role) && { role }),
      ...(kind && { kind }),
      replay
    })),
    corpus: flow.corpus?.map((entry, index) => {
      if (entry.class === "public_example" || (entry.class === "author_validation" && entry.validationChecked))
        return {
          class: entry.class,
          modelAccess: entry.modelAccess,
          id: `${entry.class === "public_example" ? "public" : "author"}-${index + 1}`
        };
      return { id: `final-${index + 1}`, class: "sealed_final", modelAccess: "private", protected: true };
    })
  };
}

/** Only the counters, outcomes and plan target IDs belong on the coverage panel. */
export function visibleQuality(state: AiJobEntity["state"]) {
  const quality = state.generated?.qualityValidation || state.qualityValidation;
  if (!quality) return undefined;
  const count = (value: unknown) => (Number.isSafeInteger(value) && Number(value) >= 0 ? Number(value) : undefined);
  const ids = new Set<string>((state.qualityPlan?.targets || []).map((target: { id: string }) => target.id));
  const results: Record<string, unknown>[] = Array.isArray(quality.challengeResults) ? quality.challengeResults : [];
  const replacements: Record<string, unknown>[] = Array.isArray(quality.replacements) ? quality.replacements : [];
  const targets = (value: unknown) => (Array.isArray(value) ? value.filter(id => ids.has(id)) : []);
  return {
    version: quality.version === 1 ? 1 : undefined,
    fuzzPassed: count(quality.fuzzPassed),
    fuzzDistinct: count(quality.fuzzDistinct),
    alternativeCount: count(quality.alternativeCount),
    alternativesPassed: count(quality.alternativesPassed),
    challengeCount: count(quality.challengeCount),
    challengesKilled: count(quality.challengesKilled),
    challengeResults: results.map((item, index) => ({
      id: typeof item.id === "string" && ids.has(item.id) ? item.id : `challenge-${index + 1}`,
      kind: item.kind === "wrong" || item.kind === "slow" ? item.kind : undefined,
      killedBy: count(item.killedBy),
      tested: count(item.tested),
      kills: count(item.kills),
      verdict: ["WA", "RE", "TLE", "MLE"].find(verdict => verdict === item.verdict)
    })),
    extraAttemptsUsed: count(quality.extraAttemptsUsed),
    search: quality.search && {
      attempts: count(quality.search.attempts),
      budget: count(quality.search.budget),
      found: count(quality.search.found),
      unplaced: count(quality.search.unplaced),
      promoted: count(quality.search.promoted)
    },
    matrix: Array.isArray(quality.matrix)
      ? quality.matrix.map((row: Record<string, unknown>) => ({
          case: count(row.case),
          killed: targets(row.killed),
          passed: targets(row.passed)
        }))
      : undefined,
    replacements: replacements.map(item => ({
      case: count(item.case),
      source: item.source === "search" ? "search" : "small_counterexample",
      kills: targets(item.kills),
      moved: targets(item.moved)
    }))
  };
}
