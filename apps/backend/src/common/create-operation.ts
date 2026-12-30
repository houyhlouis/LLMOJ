import { createHash } from "crypto";

import { BadRequestException, ConflictException, ForbiddenException } from "@nestjs/common";

import { isUUID } from "class-validator";
import { EntityManager } from "typeorm";

import { CreateOperationEntity } from "./create-operation.entity";
import { operationOwnerChanged } from "./operation-owner";

import { canonicalJson } from "../problem/canonical-json";
import { UserEntity } from "../user/user.entity";

export interface CreateRequest {
  operationId?: string;
  expectedOwnerId?: number;
}

type Action = "discussion" | "reply" | "team" | "contest" | "ai";
export const CREATE_RECEIPT_AGE = 30 * 86400000;

// Call inside the business transaction. The owner lock orders concurrent first writes,
// including on separate servers. A replay must still authorize the returned resource.
export async function beginCreate(
  manager: EntityManager,
  user: UserEntity,
  action: Action,
  request: CreateRequest = {}
) {
  const { operationId, expectedOwnerId, ...data } = request;
  if (operationOwnerChanged(user, expectedOwnerId)) throw new ConflictException({ error: "OPERATION_OWNER_CHANGED" });
  if (request.operationId == null) return null;
  if (!isUUID(request.operationId)) throw new BadRequestException();
  const actor = await manager.findOne(UserEntity, { where: { id: user.id }, lock: { mode: "pessimistic_write" } });
  if (!actor) throw new ForbiddenException();
  const key = { ownerId: user.id, action, operationId: operationId.toLowerCase() };
  const digest = createHash("sha256").update(canonicalJson(data)).digest("hex");
  const receipt = await manager.findOne(CreateOperationEntity, { where: key, lock: { mode: "pessimistic_write" } });
  if (receipt && +receipt.acceptedAt <= Date.now() - CREATE_RECEIPT_AGE)
    await manager.delete(CreateOperationEntity, key);
  else if (receipt && receipt.digest !== digest) throw new ConflictException({ error: "OPERATION_CONFLICT" });
  else if (receipt) return { actor, operationId: key.operationId, digest, recordId: receipt.recordId, save: null };
  return {
    actor,
    operationId: key.operationId,
    digest,
    recordId: null,
    save: async (id: number | string) => {
      await manager.insert(CreateOperationEntity, { ...key, digest, recordId: String(id), acceptedAt: new Date() });
    }
  };
}
