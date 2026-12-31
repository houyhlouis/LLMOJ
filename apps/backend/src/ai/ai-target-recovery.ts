import { aiContractDigest } from "@libreoj/judge-protocol";

import {
  AuthoringError,
  decodeProgram,
  type AuthoringIssue,
  pendingCorrection,
  recoveryEnabled,
  rejectAuthoring
} from "./ai-authoring-validation";
import { renderedIdentity, promptVersionOf } from "./ai-model-policy";
import { PROGRAM_SYSTEM, promptSource, planDomain } from "./ai-prompt-projection";
import { clearDependentEvidence } from "./ai-dependency-receipts";
import { acceptedPlanRevision, preparePlanProposal, qualityPlanSchema } from "./ai-plan-schema";
import { normalizeAiQualityPlan, type AiQualityPlan, type AiQualityTarget } from "./ai-testdata-quality";
import type { AiProblemSnapshot } from "./ai-artifact-publisher.service";
import type { AiJobEntity } from "./ai.entity";
import { AiError } from "./ai.types";

export const noveltyInstructions = [
  "Check each proposed algorithm by reasoning through EVERY visible sample before committing to the target.",
  "In reason, explain why it gives the required answer on each example and on ordinary small legal inputs in each listed subtask.",
  "In construction specify a reproducible, legal distinguishing family and explain why the answers differ.",
  "Prefer a natural, subtle implementation error in a viable solution, such as a rare boundary or tie, an unjustified uniqueness assumption, or insufficient numeric precision.",
  "A slow algorithm must finish all visible examples and all small checks comfortably. Estimate its work on the largest sample and on a legal full input. Reject infeasible exponential targets.",
  "Never special-case examples or invent a defect triggered by a particular seed or arbitrary constant."
].join(" ");

type Job = AiJobEntity;
const key = "target-replacement";
const basis = (job: Job) => aiContractDigest([job.state.testdataSnapshotHash, job.state.plan, job.state.qualityPlan]);
export function canReplace(job: Job) {
  return (
    recoveryEnabled(job.input, job.state) &&
    !!job.state.qualityPlan &&
    !job.state.authoringRepairs?.[key] &&
    !job.state.testdataManifestId &&
    !job.state.generated &&
    !job.state.protectedBaseline
  );
}

/** Collect sibling failures before consuming the single replacement round. Private samples never authorize a turn. */
export function flagTarget(job: Job, id: string, issue: AuthoringIssue) {
  if (!canReplace(job) || issue.next !== "replace") return;
  const { targets } = job.state.qualityPlan;
  if (targets[issue.ordinal - 1]?.id !== id) throw new AiError("INVALID_AI_QUALITY_PLAN");
  (job.state.unsuitableTargets ||= {})[id] = issue;
}
export function reserveReplacement(job: Job) {
  if (!canReplace(job)) return false;
  const { targets } = job.state.qualityPlan;
  const ids = targets
    .map(t => t.id)
    .filter(id => Object.prototype.hasOwnProperty.call(job.state.unsuitableTargets || {}, id));
  if (!ids.length) return false;
  (job.state.authoringRepairs ||= {})[key] = {
    status: "pending",
    issue: job.state.unsuitableTargets[ids[0]],
    targetIds: ids,
    basis: basis(job)
  };
  return true;
}
export function replacementRequest(job: Job, snapshot: AiProblemSnapshot) {
  const pending = pendingCorrection(job.state, key);
  const { plan, qualityPlan } = job.state;
  if (!pending || pending.basis !== basis(job) || job.state.protectedBaseline || !pending.targetIds?.length)
    throw new AiError("AI_NOVEL_TARGET_REQUIRED");
  const { targets } = qualityPlan;
  const replace = pending.targetIds.map(id => targets.find(t => t.id === id));
  if (replace.some(t => !t)) throw new AiError("AI_NOVEL_TARGET_REQUIRED");
  const shape = qualityPlanSchema(plan.subtasks).properties.targets;
  const schema = {
    type: "object",
    additionalProperties: false,
    required: ["targets"],
    properties: { targets: { ...shape, minItems: replace.length, maxItems: replace.length } }
  };
  const prompt = [
    "Select new challenge targets to replace ONLY the listed infeasible or non-novel methods. Preserve the order, kind, and exact subtask list of each slot.",
    "Choose distinct mechanisms and constructions. Keep the original task and judging rules unchanged. Do not return solutions or any other fields.",
    noveltyInstructions,
    `Return JSON matching ${JSON.stringify(schema)}`,
    `Problem: ${JSON.stringify(promptSource(snapshot))}`,
    `Domain: ${JSON.stringify(planDomain(plan, "quality"))}`,
    `Slots to replace: ${JSON.stringify(replace)}`,
    `Keep distinct from: ${JSON.stringify(targets.filter(t => !replace.includes(t)).map(t => t.algorithm))}`
  ].join("\n");
  return { prompt, output: { name: "challenge_targets_v1", schema } };
}

export function replacementPlan(job: Job, raw: unknown): AiQualityPlan {
  const pending = pendingCorrection(job.state, key);
  if (
    !pending ||
    pending.basis !== basis(job) ||
    !pending.targetIds?.length ||
    job.state.protectedBaseline ||
    !raw ||
    typeof raw !== "object" ||
    Object.keys(raw).length !== 1 ||
    !("targets" in raw) ||
    !Array.isArray(raw.targets) ||
    raw.targets.length !== pending.targetIds.length
  )
    throw new AiError("INVALID_AI_QUALITY_PLAN");
  const plan: AiQualityPlan = job.state.qualityPlan;
  const proposed = preparePlanProposal(raw) as { targets: AiQualityTarget[] };
  const targets = [...plan.targets];
  for (const [ordinal, id] of pending.targetIds.entries()) {
    const index = plan.targets.findIndex(t => t.id === id);
    const original = plan.targets[index];
    const target = proposed.targets[ordinal];
    if (
      !original ||
      target.kind !== original.kind ||
      aiContractDigest(target.subtasks || []) !== aiContractDigest(original.subtasks) ||
      typeof target.algorithm !== "string" ||
      plan.targets.some(t => t.algorithm.trim() === target.algorithm.trim()) ||
      typeof target.construction !== "string" ||
      target.construction.trim() === original.construction.trim()
    )
      throw new AiError("INVALID_AI_QUALITY_PLAN");
    // Stable across replay, including a crash between generation and saving the updated plan.
    targets[index] = {
      ...target,
      id: `t_${aiContractDigest([pending.basis, id, target.algorithm, target.construction]).slice(0, 32)}`
    };
  }
  if (new Set(targets.map(t => t.algorithm.trim())).size !== targets.length)
    throw new AiError("INVALID_AI_QUALITY_PLAN");
  return normalizeAiQualityPlan({ ...plan, targets }, job.state.plan.subtasks);
}

export function installReplacement(job: Job, plan: AiQualityPlan) {
  const { state } = job;
  const pending = pendingCorrection(state, key);
  if (!pending || pending.basis !== basis(job) || state.protectedBaseline)
    throw new AiError("AI_NOVEL_TARGET_REQUIRED");
  const artifacts = state.qualityArtifacts;
  const changed = ["make"];
  plan.targets.forEach((target, index) => {
    if (target.id !== state.qualityPlan.targets[index].id) changed.push(`quality-challenge-${index}`);
  });
  if (artifacts) {
    const old = artifacts.challenges;
    artifacts.challenges = plan.targets.map((t, i) => (old[i]?.id === t.id ? old[i] : undefined));
  }
  for (const role of changed) {
    if (state.graphLinks)
      for (const prefix of ["src.", "turn.", "compile.", "build."]) delete state.graphLinks[prefix + role];
    if (state.graphRejectedTurns) delete state.graphRejectedTurns[role];
  }
  // Preserve independent source text. Re-establish every build and qualification against the new plan.
  clearDependentEvidence(state, true);
  if (state.workflow) {
    state.workflow.candidates = [];
    state.workflow.compiled = {};
    delete state.workflow.receipts;
    delete state.workflow.blocking;
  }
  for (const field of [
    "makeCode",
    "caseAllocation",
    "allocationReview",
    "allocationApproval",
    "caseProgress",
    "generated",
    "qualityValidation",
    "graphShared",
    "graphSealed",
    "unsuitableTargets",
    "sharedQualificationOffset",
    "qualificationReceipts"
  ])
    delete state[field];
  state.qualityPlan = plan;
  if (state.planRepair) state.planRepair.acceptedRevision = acceptedPlanRevision(plan);
  pending.status = "accepted";
}
export function rejectReplacement(job: Job) {
  const pending = pendingCorrection(job.state, key);
  if (pending) pending.status = "exhausted";
  rejectAuthoring(job, {
    stage: "target_selection",
    role: "target-replacement",
    field: "target",
    reason: "replacement_invalid",
    next: "review"
  });
}

export function challengeContract(enabled: boolean) {
  const contract = enabled
    ? "\nTrace every public example. If the specified method cannot pass all examples and a legal small input for each listed subtask, respond with exactly TARGET_INFEASIBLE. Otherwise return a complete compilable program with main, without any explanation."
    : "";
  return contract;
}

/** Allocate a single formatting correction to one stable target slot. Do not send rejected text to the provider. */
export async function authorChallenge(
  job: Job,
  ordinal: number,
  target: AiQualityTarget,
  prompt: string,
  send: (role: "testdata.challenge" | "testdata.challenge-repair", prompt: string) => Promise<string>,
  reject: () => void,
  save: (role: string) => Promise<void>
) {
  const enabled = recoveryEnabled(job.input, job.state);
  if (job.state.qualityPlan.targets[ordinal]?.id !== target.id) throw new AiError("INVALID_AI_QUALITY_PLAN");
  const correctionRole = "challenge-repair";
  const contract = challengeContract(enabled);
  for (;;) {
    const pending = pendingCorrection(job.state, correctionRole);
    const correcting = pending?.issue.ordinal === ordinal + 1;
    if (correcting && (pending.targetIds?.[0] !== target.id || pending.basis !== basis(job)))
      throw new AiError("AI_TARGET_INFEASIBLE");
    const role = correcting ? "testdata.challenge-repair" : "testdata.challenge";
    const instruction = correcting
      ? `Your previous response was rejected (${
          pending.issue.reason
        }). Supply the entire C++17 executable including int main() in at most 262144 bytes, or the infeasible signal.\n`
      : "";
    // eslint-disable-next-line no-await-in-loop -- Only a definitive rejection permits the second request.
    const text = await send(role, instruction + prompt + contract);
    try {
      const result = decodeProgram(text, false, enabled);
      if (correcting) pending.status = "accepted";
      return result;
    } catch (error) {
      if (!(error instanceof AuthoringError)) throw error;
      reject();
      const infeasible = error.reason === "target_infeasible";
      const repair = enabled && !infeasible && !job.state.authoringRepairs?.[correctionRole];
      const next = repair ? "correct" : infeasible && canReplace(job) ? "replace" : "review";
      const issue = rejectAuthoring(
        job,
        {
          stage: "program",
          role: correcting ? correctionRole : "challenge",
          field: "program",
          ordinal: ordinal + 1,
          bytes: Buffer.byteLength(text || ""),
          limit: error.limit,
          reason: error.reason,
          next
        },
        job.input.features?.prompts === 1 && job.input.features?.dispatch === 1
          ? renderedIdentity(promptVersionOf(job, role), PROGRAM_SYSTEM, instruction + prompt + contract)
          : undefined
      );
      if (correcting) pending.status = "exhausted";
      if (repair)
        (job.state.authoringRepairs ||= {})[correctionRole] = {
          status: "pending",
          issue,
          targetIds: [target.id],
          basis: basis(job)
        };
      if (infeasible) flagTarget(job, target.id, issue);
      // eslint-disable-next-line no-await-in-loop -- The checkpoint also fences a cancelled or expired lease.
      await save(role);
      if (!repair) throw error;
    }
  }
}
