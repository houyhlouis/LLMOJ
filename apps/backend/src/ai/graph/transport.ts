import type { EntityManager } from "typeorm";

import { currentNode } from "./context";

import { AiError } from "../ai.types";
import { currentAiRuntime, databaseConflictCode, withAiRuntime, type AiRequestMetadata } from "../ai-runtime";
import { AiResponseCheckpointEntity } from "../ai-usage.entity";
import { lockLease, leaseWhere } from "../operation/lease";
import { identity } from "../operation/job-lock";
import { AiOperationEntity } from "../operation/operation.entity";

/** Prepared means there cannot have been a POST. The transaction reserving its cost changes it to dispatching. */
export async function dispatchIntent(manager: EntityManager, metadata: AiRequestMetadata) {
  if (!metadata?.generationId) throw new AiError("PROVIDER_ACKNOWLEDGEMENT_UNKNOWN");
  const { lease, operation } = currentNode();
  const { row } = await lockLease(manager, lease);
  if (row.sessionId && row.generationId !== metadata.generationId) throw new AiError("TURN_IDENTITY_CONFLICT");
  const scope = identity(lease);
  const updated = await manager.update(
    AiResponseCheckpointEntity,
    {
      ...scope,
      requestHash: operation.logicalKey,
      lifecycle: "prepared",
      generationId: metadata.generationId
    },
    {
      lifecycle: "dispatching",
      ...(metadata.model &&
        metadata.price !== undefined && { pricing: { model: metadata.model, price: metadata.price } })
    }
  );
  if (updated.affected !== 1) throw new AiError("PROVIDER_ACKNOWLEDGEMENT_UNKNOWN");
  await manager.update(AiOperationEntity, leaseWhere(lease, manager), { generationId: metadata.generationId });
}

export function journalText<T>(work: () => Promise<T>) {
  const context = currentAiRuntime();
  const node = currentNode();
  if (!node) return work();
  if (!context?.claimResponse || !context.admit) throw new AiError("AI_TASK_NEEDS_CONFIGURATION");
  const key = node.operation.logicalKey;
  return withAiRuntime(
    {
      ...context,
      loadResponse: () => context.loadResponse(key),
      claimResponse: (_, value) => context.claimResponse(key, { ...value, lifecycle: "prepared" }),
      nextResponseAttempt: () => context.nextResponseAttempt(key),
      record: (record, reservation) =>
        context.record(record.backgroundRequestHash ? { ...record, backgroundRequestHash: key } : record, reservation),
      saveResponse: (_, value) =>
        value.lifecycle === "dispatching" ? Promise.resolve() : context.saveResponse(key, value)
    },
    work
  ).catch(async error => {
    if (error instanceof AiError && error.code === "DATABASE_CONFLICT_UNCERTAIN") throw error;
    const saved = await context.loadResponse?.(key);
    if (saved?.lifecycle === "dispatching" && !saved.responseId)
      throw new AiError(databaseConflictCode(error, true) ?? "PROVIDER_ACKNOWLEDGEMENT_UNKNOWN");
    throw error;
  });
}
