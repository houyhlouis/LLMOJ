import type { EntityManager } from "typeorm";

import { identity, lockRun, type JobRun } from "./job-lock";
import { AiOperationEntity } from "./operation.entity";

import { afterPrimary } from "../../database/primary-key";

import { AiError } from "../ai.types";
import { serial, uuid } from "../v2/schema";

export interface Lease extends JobRun {
  operationId: string;
  leaseOwner: string;
  fence: string;
}

export function leaseWhere(lease: Lease, manager: EntityManager) {
  return {
    ...afterPrimary(manager, identity(lease)),
    id: uuid.parse(lease.operationId),
    leaseOwner: uuid.parse(lease.leaseOwner),
    fence: serial.parse(lease.fence)
  };
}

export const LIVE =
  "CASE WHEN status IN ('claimed','running') AND leaseUntil > CURRENT_TIMESTAMP(3) THEN 1 ELSE 0 END = 1 AND deadline > CURRENT_TIMESTAMP(3)";

/** Only after locking and checking the run in the same transaction. */
export async function lockedOperation(manager: EntityManager, lease: Lease) {
  const row = await manager
    .createQueryBuilder(AiOperationEntity, "op")
    .where(leaseWhere(lease, manager))
    .andWhere(LIVE)
    .setLock("pessimistic_write")
    .getOne();
  if (!row) throw new AiError("OPERATION_LEASE_LOST");
  return row;
}

export async function lockLease(manager: EntityManager, lease: Lease) {
  const job = await lockRun(manager, lease);
  return { job, row: await lockedOperation(manager, lease) };
}
