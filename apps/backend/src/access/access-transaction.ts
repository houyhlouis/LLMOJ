import type { EntityManager } from "typeorm";

/** Mutations use current, locking reads. A read-only view must use consistent reads throughout. */
export type AccessTransaction = EntityManager | { snapshot: EntityManager };

export function accessManager(transaction?: AccessTransaction) {
  if (!transaction) return undefined;
  return "snapshot" in transaction ? transaction.snapshot : transaction;
}

export function accessLock(transaction?: AccessTransaction) {
  return transaction && !("snapshot" in transaction) ? { lock: { mode: "pessimistic_read" as const } } : {};
}
