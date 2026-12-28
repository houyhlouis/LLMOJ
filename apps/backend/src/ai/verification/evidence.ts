import { aiContractDigest } from "@libreoj/judge-protocol";
import { In, type EntityManager } from "typeorm";

import { verifyOrigins } from "../ai-check-receipts";
import { executionReceipts } from "../ai-execution-receipts";
import { aiOperationKey } from "../ai-operation";
import { AiVerificationReceiptEntity } from "../ai-verification-receipt.entity";
import { AiError } from "../ai.types";

export const unproven = () =>
  new AiError("OPERATION_DEPENDENCY_CONFLICT", "Verification evidence is absent or incompatible");

// The MySQL client writes and hydrates DATETIME in the backend's local
// calendar. Pin those stored fields for publication, independent of the host
// that later restores them. Execution evidence still binds the instant.
export const receiptDigest = (row: AiVerificationReceiptEntity) =>
  aiContractDigest({
    ...row,
    createdAt: +row.createdAt - row.createdAt.getTimezoneOffset() * 60000,
    expiresAt: null
  });

export async function verifyPins(db: EntityManager, jobId: string, rows: { id: string; digest: string }[]) {
  for (let i = 0; i < rows.length; i += 250) {
    const batch = rows.slice(i, i + 250);
    // eslint-disable-next-line no-await-in-loop -- Bound the size of each read.
    const saved = await db.findBy(AiVerificationReceiptEntity, { jobId, id: In(batch.map(r => r.id)) });
    const known = new Map(saved.map(r => [r.id, r]));
    for (const expected of batch) {
      const row = known.get(expected.id);
      if (!row || (row.expiresAt && !(+row.expiresAt > Date.now())) || receiptDigest(row) !== expected.digest)
        throw unproven();
    }
  }
}

// Reconstruct the exact physical receipt set. Graph output is immutable, but a
// lost, expired or interrupted underlying observation must still block a seal.
export async function confirmedAttempt(
  db: EntityManager,
  request: Parameters<typeof executionReceipts>[0],
  result: Parameters<typeof executionReceipts>[2] & { operation: { key: string } }
) {
  const key = aiOperationKey(request.jobId, request);
  if (result?.operation?.key !== key) throw unproven();
  const rows = executionReceipts(request, key, result);
  const terminal = rows[rows.length - 1];
  if (
    terminal.kind !== "operation" ||
    !terminal.fresh ||
    terminal.outcome !== "pass" ||
    terminal.summary.kind !== "operation"
  )
    throw unproven();
  await verifyOrigins(db, rows);
  const pins = rows.map(row => ({ id: row.id, digest: receiptDigest(row) }));
  await verifyPins(db, request.jobId, pins);
  return {
    pins,
    jobId: request.jobId,
    id: terminal.id,
    attempt: terminal.attemptId,
    key,
    profile: terminal.profileHash,
    helpers: aiContractDigest(
      rows
        .flatMap(row => {
          const s = row.summary;
          if (s.kind !== "build" || s.item.selfEval || !["validator", "checker"].includes(s.item.role)) return [];
          return [
            aiContractDigest([
              s.item.role,
              s.subject.source,
              s.item.binary,
              s.subject.dependencies.testlib,
              s.subject.profile
            ])
          ];
        })
        .sort()
    ),
    runtime: terminal.runtimeHash
  };
}
