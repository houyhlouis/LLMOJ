import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "crypto";

import type { ModelOperation, SealedContinuation, Turn } from "./contracts";
import type { PendingCall, ObjectValue } from "./validation";

import { AiError } from "../ai.types";

export interface Continuation {
  history: ObjectValue[];
  pending: PendingCall[];
  units?: { length: number; summary: string; open: boolean }[];
  summaries?: string[];
}

const maximumBytes = 4 * 1024 * 1024;
export const maxContinuationMs = 10 * 60 * 1000;

function scope(turn: Turn, op: ModelOperation, expiresAt: string) {
  return Buffer.from(
    JSON.stringify([
      1,
      op.ownerId,
      op.jobId,
      op.sessionId,
      turn.binding,
      turn.model,
      turn.goal,
      turn.role,
      turn.mode,
      turn.reasoningBudget,
      expiresAt
    ])
  );
}

// Derive a separate key from the site's existing protected AI key.
function derive(key: Buffer) {
  if (key?.length !== 32) throw new AiError("CONTINUATION_UNAVAILABLE");
  return createHmac("sha256", key).update("llmoj/model-continuation/v1").digest();
}

export function sealContinuation(key: Buffer, turn: Turn, op: ModelOperation, state: Continuation): SealedContinuation {
  const expiresAt = new Date(Date.now() + turn.retention.continuationMs).toISOString();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", derive(key), iv);
  cipher.setAAD(scope(turn, op, expiresAt));
  const plain = Buffer.from(JSON.stringify({ version: 1, ...state }));
  try {
    if (plain.length > maximumBytes) throw new AiError("CONTINUATION_TOO_LARGE");
    const data = Buffer.concat([cipher.update(plain), cipher.final()]);
    return { expiresAt, ciphertext: Buffer.concat([iv, cipher.getAuthTag(), data]) };
  } finally {
    plain.fill(0);
  }
}

export function openContinuation(key: Buffer, turn: Turn, op: ModelOperation, value: SealedContinuation): Continuation {
  try {
    const { expiresAt, ciphertext } = value;
    const ttl = Date.parse(expiresAt) - Date.now();
    if (!(ttl > 0 && ttl <= turn.retention.continuationMs) || ciphertext.length > maximumBytes + 28) throw new Error();
    const decipher = createDecipheriv("aes-256-gcm", derive(key), ciphertext.subarray(0, 12));
    decipher.setAAD(scope(turn, op, expiresAt));
    decipher.setAuthTag(ciphertext.subarray(12, 28));
    const plain = Buffer.concat([decipher.update(ciphertext.subarray(28)), decipher.final()]);
    try {
      const state = JSON.parse(plain.toString("utf8"));
      if (state.version !== 1 || !Array.isArray(state.history) || !Array.isArray(state.pending)) throw new Error();
      return { history: state.history, pending: state.pending, units: state.units, summaries: state.summaries };
    } finally {
      plain.fill(0);
    }
  } catch {
    throw new AiError("CONTINUATION_UNAVAILABLE");
  }
}
