import { randomUUID } from "crypto";

import { aiContractDigest, storageCounts, STORAGE_LEGS, validStorage, type AiStorage } from "@libreoj/judge-protocol";
import type { EntityManager } from "typeorm";

import { reference } from "./ai-execution-receipts";
import { storageMeter } from "./ai-storage-meter";
import { AiVerificationReceiptEntity, type TransferSummary } from "./ai-verification-receipt.entity";
import { AiError } from "./ai.types";

import { retryTransaction } from "../database/transaction-retry";

type Binding = { jobId: string; operationKey: string; operation: string; taskId?: string };

/** Storage can precede completion, span claims and continue after the
 * immutable execution receipt. Append independently under its operation ID. */
export async function appendTransfers(
  manager: EntityManager,
  binding: Binding,
  phase: TransferSummary["phase"],
  counts: AiStorage,
  complete: boolean,
  attemptId = randomUUID() as string
) {
  if (!binding.operationKey || !STORAGE_LEGS.some(k => counts[k].requests)) return;
  if (!validStorage(counts)) throw new AiError("INVALID_SANDBOX_RESPONSE");
  const { jobId, operationKey, operation, taskId } = binding;
  const id = randomUUID();
  const policyHash = aiContractDigest({ version: 1, phase });
  const row: AiVerificationReceiptEntity = {
    id,
    jobId,
    operationId: reference({ jobId, operationKey }),
    kind: "storage",
    subjectDigest: operationKey,
    basisDigest: aiContractDigest({ id, attemptId }),
    attemptId,
    policyHash,
    runtimeHash: aiContractDigest({ taskId, phase }),
    profileHash: policyHash,
    fresh: 1,
    outcome: complete ? "pass" : "inconclusive",
    evidenceArtifactId: null,
    summary: { kind: "storage", version: 1, operationKey, operation, phase, ...(taskId && { taskId }), counts },
    createdAt: new Date(),
    expiresAt: null
  };
  const insert = () => manager.insert(AiVerificationReceiptEntity, [row]);
  // Worker progress is part of a fenced transaction. Only the enclosing transaction may retry it.
  if (manager.queryRunner?.isTransactionActive) await insert();
  else await retryTransaction(insert);
}

export async function withTransfers<T>(
  manager: EntityManager,
  binding: Binding,
  phase: TransferSummary["phase"],
  work: () => Promise<T>,
  counts = storageCounts()
) {
  let success = false;
  try {
    const result = await storageMeter.run(counts, work);
    success = true;
    return result;
  } finally {
    await appendTransfers(manager, binding, phase, counts, success);
  }
}

/** Persist only increments from the same delivery. A reassignment starts
 * at zero even if it is serving the very same task UUID. */
export function difference(current: AiStorage, previous?: AiStorage) {
  const counts = storageCounts();
  for (const kind of STORAGE_LEGS)
    for (const unit of ["requests", "bytes"] as const)
      counts[kind][unit] = current[kind][unit] - (previous?.[kind]?.[unit] || 0);
  return counts;
}
