import { In, type EntityManager } from "typeorm";

import { AiResponseCheckpointEntity } from "./ai-usage.entity";
import type { AiStageAttempt } from "./ai-workflow-state";
import type { AiJobEntity } from "./ai.entity";
import type { AiConfiguration, AiRetryFrom } from "./ai.types";
import type { AiProblemSnapshot } from "./ai-artifact-publisher.service";
import { planAttempt } from "./ai-task-plan";
import { retainedFieldRepair } from "./ai-plan-schema";

/** Read only operation identities, never response handles or payloads. Prepared requests have not run yet. */
export async function retainedOperations(job: AiJobEntity, manager: EntityManager) {
  const stages: AiStageAttempt[] = job.state.workflow?.stages || [];
  const identity = job.input?.features?.dispatch === 1;
  const interrupted = job.error?.startsWith("RESPONSE_RECOVERY_INTERRUPTED");
  const repair = retainedFieldRepair(job.state);
  if (!identity && !interrupted && !repair) return [];
  const pending = stages.filter(
    stage => stage.generationId && (stage.status !== "completed" || stage.generationId === repair)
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
            ((interrupted || row.generationId === repair) && row.lifecycle !== "prepared"))
      )
    )
    .map(stage => stage.stage);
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
  return { repeats, reuses, newGenerations: estimate };
}
