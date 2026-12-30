import { createHash } from "crypto";
import { setTimeout as delay } from "timers/promises";

import { BadRequestException, ForbiddenException } from "@nestjs/common";

import { isUUID } from "class-validator";
import { DataSource, EntityManager, LessThanOrEqual } from "typeorm";

import { SubmitResponseError } from "./dto/submit-response.dto";
import { SubmissionOperationEntity } from "./submission-operation.entity";

import { operationOwnerChanged } from "../common/operation-owner";
import { canonicalJson } from "../problem/canonical-json";
import { LockLeaseLostError } from "../redis/lock-lease";
import { LockContentionError, LockService } from "../redis/lock.service";
import type { UserEntity } from "../user/user.entity";

const RETENTION = 30 * 86400000;
export type OperationRequest = { expectedOwnerId?: number; operationId?: string };
export type Operation = Omit<SubmissionOperationEntity, "acceptedAt" | "recordId">;
export type Receipt = { id: number; operationId: string; acceptedAt: Date; replayed: boolean };
export type OperationScope =
  ["problem-create"] | ["practice" | "hack" | "hack-retry", number] | ["contest" | "self-eval", number, number];

interface Recovery<T> {
  scope: OperationScope;
  /** Authorize access to the original record under current grants before returning its receipt. */
  replay: (receipt: Receipt) => Promise<T>;
}

function identity(user: UserEntity, [action, ...ids]: OperationScope, operationId: string) {
  if (!user) throw new ForbiddenException();
  if (!isUUID(operationId) || ids.some(id => !Number.isSafeInteger(id) || id < 1)) throw new BadRequestException();
  return { ownerId: user.id, operationId: operationId.toLowerCase(), resource: [action, ...ids].join(":") };
}

export function operationDigest(payload: unknown) {
  return createHash("sha256").update(canonicalJson(payload)).digest("hex");
}

/** The key and expected owner are transport fields, not part of a Hack or evaluation. */
export function requestDigest(request: OperationRequest) {
  const payload = { ...request };
  delete payload.operationId;
  delete payload.expectedOwnerId;
  return operationDigest(payload);
}

export async function saveOperation(
  manager: EntityManager,
  operation: Operation | undefined,
  recordId: number,
  acceptedAt: Date
) {
  if (operation) await manager.insert(SubmissionOperationEntity, { ...operation, recordId, acceptedAt });
}

export function receiptFields(operation: Operation | undefined, acceptedAt: Date) {
  return operation ? { operationId: operation.operationId, acceptedAt, replayed: false } : {};
}

export async function expireOperations(db: DataSource) {
  await db.query("DELETE FROM submission_operation WHERE acceptedAt <= ? ORDER BY acceptedAt LIMIT 5000", [
    new Date(Date.now() - RETENTION)
  ]);
}

async function readReceipt<T>(
  db: DataSource,
  key: ReturnType<typeof identity>,
  replay: Recovery<T>["replay"],
  digest?: string
) {
  const repository = db.getRepository(SubmissionOperationEntity);
  const receipt = await repository.findOneBy(key);
  if (!receipt) return null;
  const cutoff = new Date(Date.now() - RETENTION);
  if (receipt.acceptedAt <= cutoff) {
    // Lookup remains read-only. A new admission need not wait for the expiry worker.
    if (digest != null) await repository.delete({ ...key, acceptedAt: LessThanOrEqual(cutoff) });
    return null;
  }
  const { recordId: id, operationId, acceptedAt } = receipt;
  const result = await replay({ id, operationId, acceptedAt, replayed: true });
  if (digest != null && receipt.digest !== digest) return { error: SubmitResponseError.OPERATION_CONFLICT } as const;
  return result;
}

export async function lookupOperation<T>(
  db: DataSource,
  user: UserEntity,
  request: OperationRequest,
  options: Recovery<T>
) {
  if (operationOwnerChanged(user, request.expectedOwnerId))
    return { error: SubmitResponseError.OPERATION_OWNER_CHANGED } as const;
  return await readReceipt(db, identity(user, options.scope, request.operationId), options.replay);
}

/** Serialize before consuming a challenge, sealing a file or taking quota. SQL uniqueness also fences lost locks. */
export async function admitOperation<T, R>(
  db: DataSource,
  locks: LockService,
  user: UserEntity,
  request: OperationRequest,
  options: Recovery<R> & {
    digest: () => string;
    create: (operation?: Operation) => Promise<T>;
    socket?: { destroyed: boolean };
  }
) {
  if (operationOwnerChanged(user, request.expectedOwnerId))
    return { error: SubmitResponseError.OPERATION_OWNER_CHANGED } as const;
  if (request.operationId == null) return await options.create();
  const key = identity(user, options.scope, request.operationId);
  const digest = options.digest();
  const read = () => readReceipt(db, key, options.replay, digest);
  const existing = await read();
  if (existing) return existing;
  const lock = `SubmissionOperation_${user.id}_${key.operationId}_${key.resource}`;
  try {
    return await locks.lock(lock, async () => {
      const previous = await read();
      if (previous) return previous;
      return await options.create({ ...key, digest });
    });
  } catch (error) {
    if (error instanceof LockLeaseLostError) throw error;
    if (error instanceof LockContentionError && error.resource === lock) {
      // Sealing a large upload can outlast lock acquisition. Wait only for the receipt,
      // without attempting admission or consuming another challenge.
      /* eslint-disable no-await-in-loop -- Poll the owner and receipt in sequence until the reply is no longer needed. */
      while (!options.socket?.destroyed && (await locks.isLocked(lock))) {
        const committed = await read();
        if (committed) return committed;
        await delay(1000);
      }
      /* eslint-enable no-await-in-loop */
    }
    // A commit acknowledgement or post-commit notification may have been lost.
    const saved = await read();
    if (saved) return saved;
    throw error;
  }
}
