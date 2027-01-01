import { In, type EntityManager } from "typeorm";

import { AiResponseCheckpointEntity } from "./ai-usage.entity";
import type { AiStageAttempt } from "./ai-workflow-state";
import type { AiJobEntity } from "./ai.entity";
import type { AiConfiguration, AiRetryFrom } from "./ai.types";
import type { AiProblemSnapshot } from "./ai-artifact-publisher.service";
import { planAttempt } from "./ai-task-plan";
import { priorFailure, programContext, challengePrompt, initialPrompt } from "./ai-authoring-prompts";
import { requiredCheckerTest } from "./ai-test-plan";
import { initialContract } from "./ai-initial-plan";
import { challengeContract } from "./ai-target-recovery";
import { SYSTEM } from "./graph/text-port";
import { renderedIdentity, promptVersionOf } from "./ai-model-policy";
import { PROGRAM_SYSTEM, independentTask, promptSource } from "./ai-prompt-projection";
import { resolveAiFileIo } from "./ai-file-io";
import { existingScoring } from "./ai-judging-contract";
import {
  pendingCorrection,
  recoveryEnabled,
  visibleValidation,
  retainedCorrections,
  disjointCoverage
} from "./ai-authoring-validation";
import { retainedFieldRepair } from "./ai-plan-schema";

/** Read only operation identities, never response handles or payloads. Prepared requests have not run yet. */
export async function retainedOperations(job: AiJobEntity, manager: EntityManager) {
  const stages: AiStageAttempt[] = job.state.workflow?.stages || [];
  const identity = job.input?.features?.dispatch === 1;
  const interrupted = job.error?.startsWith("RESPONSE_RECOVERY_INTERRUPTED");
  const repairs = [retainedFieldRepair(job.state), ...retainedCorrections(job.state)].filter(Boolean);
  if (!identity && !interrupted && !repairs.length) return [];
  const pending = stages.filter(
    stage => stage.generationId && (stage.status !== "completed" || repairs.includes(stage.generationId))
  );
  if (!pending.length) return undefined;
  const rows = await manager.find(AiResponseCheckpointEntity, {
    select: { stageId: true, generationId: true, requestHash: true, lifecycle: true },
    where: { ownerId: job.ownerId, jobId: job.id, stageId: In(pending.map(stage => stage.id)) }
  });
  return pending
    .filter(stage =>
      rows.some(
        row =>
          row.stageId === stage.id &&
          row.generationId === stage.generationId &&
          (!stage.operationKey || stage.operationKey === row.requestHash) &&
          (row.lifecycle === "pending" ||
            row.lifecycle === "dispatching" ||
            ((interrupted || repairs.includes(row.generationId)) && row.lifecycle !== "prepared"))
      )
    )
    .map(stage => stage.stage);
}

/** Compare only a request we can render locally without reading a secret, an attachment or a protected sample.
 * A changed model or prompt is not a guarantee of a better answer. No digest is sent to the browser. */
export function rejectedRequestMatch(job: AiJobEntity, snapshot?: AiProblemSnapshot) {
  const { input, state } = job;
  const issue = visibleValidation(state)?.history.slice(-1)[0];
  if (!issue || issue.stage === "preflight" || issue.stage === "target_selection") return undefined;
  const original = state.rejectedRequests?.[`${issue.role}.${issue.ordinal || 0}`];
  if (!snapshot || snapshot.type !== "Traditional" || input?.features?.prompts !== 1 || !original) return "unknown";
  const enabled = recoveryEnabled(input, state);
  const fileIo = resolveAiFileIo(snapshot.judgeInfo);
  const source = promptSource({ ...snapshot, judgeInfo: { ...snapshot.judgeInfo, fileIo } });
  let rendered: string;
  if (issue.stage === "initial_plan" && !state.plan) {
    if (pendingCorrection(state, "plan-repair")) return "correction";
    if (snapshot.submittable && !Array.isArray(snapshot.judgeInfo.subtasks)) return "unknown";
    const contract = enabled
      ? initialContract("Traditional", "run-twice", input.scoringPlanVersion, requiredCheckerTest(job, snapshot))
      : undefined;
    const prompt = initialPrompt(
      input.count,
      fileIo,
      existingScoring(snapshot.judgeInfo),
      true,
      contract,
      "",
      JSON.stringify(source),
      disjointCoverage(job)
    );
    rendered = renderedIdentity(promptVersionOf(job, "testdata.plan"), SYSTEM, prompt, undefined, contract?.output);
  } else if (issue.ordinal && state.qualityPlan && state.plan) {
    if (pendingCorrection(state, "challenge-repair") || pendingCorrection(state, "target-replacement"))
      return "correction";
    const target = state.qualityPlan.targets[issue.ordinal - 1];
    if (!target || state.qualityArtifacts?.challenges?.some(item => item?.id === target.id)) return undefined;
    const task = independentTask("challenge", source, state.plan, state.qualityPlan);
    const prompt = challengePrompt(target, programContext(task, priorFailure(state))) + challengeContract(enabled);
    rendered = renderedIdentity(promptVersionOf(job, "testdata.challenge"), PROGRAM_SYSTEM, prompt);
  } else return "unknown";
  // An exhausted correction goes back to the ordinary role. Compare both rejected requests.
  const base = state.rejectedRequests?.[`${issue.role.replace(/-repair$/, "")}.${issue.ordinal || 0}`];
  return rendered === original || rendered === base ? "identical" : "changed";
}

export type RetryEvidence = { factsDigest?: string; resumptions?: string[] };

export function describeAiRetry(
  job: AiJobEntity,
  state: AiJobEntity["state"],
  mode?: AiRetryFrom,
  snapshot?: AiProblemSnapshot,
  config?: AiConfiguration,
  snapshotHash?: string,
  evidence?: RetryEvidence
) {
  const { repeats, reuses, estimate } = planAttempt({
    action: job.action,
    input: job.input || {},
    job: { ...job, state },
    mode,
    snapshot,
    config,
    snapshotHash,
    ...evidence,
    repairKind: job.state.repair?.review?.kind
  });
  const requestMatch = estimate.maximum && rejectedRequestMatch({ ...job, state }, snapshot);
  return { repeats, reuses, newGenerations: estimate, ...(requestMatch && { requestMatch }) };
}
