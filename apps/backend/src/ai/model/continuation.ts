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

// A restore must authenticate private state without reconstructing an earlier provider request.
// The authenticated header is also compared to the current turn on every resume.
const envelope = Buffer.from("LLMOJ-C1");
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
  const aad = scope(turn, op, expiresAt);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(aad.length);
  cipher.setAAD(aad);
  const plain = Buffer.from(JSON.stringify({ version: 1, ...state }));
  try {
    if (plain.length > maximumBytes) throw new AiError("CONTINUATION_TOO_LARGE");
    const data = Buffer.concat([cipher.update(plain), cipher.final()]);
    return { expiresAt, ciphertext: Buffer.concat([envelope, length, aad, iv, cipher.getAuthTag(), data]) };
  } finally {
    plain.fill(0);
  }
}

export function openContinuation(key: Buffer, turn: Turn, op: ModelOperation, value: SealedContinuation): Continuation {
  try {
    const { expiresAt } = value;
    const aad = scope(turn, op, expiresAt);
    let { ciphertext } = value;
    if (ciphertext.subarray(0, envelope.length).equals(envelope)) {
      const start = envelope.length + 4;
      if (
        ciphertext.readUInt32BE(envelope.length) !== aad.length ||
        !ciphertext.subarray(start, start + aad.length).equals(aad)
      )
        throw new Error();
      ciphertext = ciphertext.subarray(start + aad.length);
    }
    const ttl = Date.parse(expiresAt) - Date.now();
    if (!(ttl > 0 && ttl <= turn.retention.continuationMs) || ciphertext.length > maximumBytes + 28) throw new Error();
    const decipher = createDecipheriv("aes-256-gcm", derive(key), ciphertext.subarray(0, 12));
    decipher.setAAD(aad);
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
