import { randomInt } from "crypto";
import { setTimeout as delay } from "timers/promises";

import type { DataSource, EntityManager } from "typeorm";

type Failure = { code?: string; errno?: number };
function driverFailure(error: unknown) {
  const value = error as Failure & { driverError?: Failure };
  return value?.driverError ?? value;
}

/** MariaDB can reject a locking read after another writer commits while it waits.
 * TypeORM rolls back the transaction before rejecting its promise. */
export function isTransactionConflict(error: unknown) {
  const driver = driverFailure(error);
  return (
    driver?.errno === 1020 ||
    driver?.code === "ER_CHECKREAD" ||
    driver?.errno === 1205 ||
    driver?.code === "ER_LOCK_WAIT_TIMEOUT" ||
    driver?.errno === 1213 ||
    driver?.code === "ER_LOCK_DEADLOCK"
  );
}

export function isDuplicateEntry(error: unknown) {
  const driver = driverFailure(error);
  return driver?.errno === 1062 || driver?.code === "ER_DUP_ENTRY";
}

const places = new WeakMap<object, string>();

export function conflictPlace(error: unknown) {
  return places.get(error as object);
}

/** One atomic statement or a transaction whose rollback has finished. Never retry post-commit effects. */
export async function retryTransaction<T>(
  run: (attempt: number) => Promise<T>,
  retryable = isTransactionConflict
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      // eslint-disable-next-line no-await-in-loop -- Wait for rollback before taking locks again.
      return await run(attempt);
    } catch (error) {
      if (attempt >= 3 || !retryable(error)) {
        // The driver stack ends at its I/O callback. Capture our own async
        // caller here, never the database message, parameters or SQL.
        if (error instanceof Object && (isTransactionConflict(error) || isDuplicateEntry(error))) {
          const site = new Error().stack?.match(
            /\/(?:dist|src)\/((?!database\/transaction-retry)[\w./-]+\.[jt]s:\d+):\d+/
          );
          if (site) places.set(error, site[1]);
        }
        throw error;
      }
      // eslint-disable-next-line no-await-in-loop -- Desynchronize contenders after an InnoDB victim is chosen.
      await delay(randomInt(5, 26) * (attempt + 1));
    }
  }
}

/** Only for get-or-create transactions that re-read and verify the winning identity. */
export function identityTransaction<T>(
  db: DataSource,
  isolation: "READ COMMITTED" | undefined,
  work: (manager: EntityManager) => Promise<T>
) {
  return retryTransaction(
    () => (isolation ? db.transaction(isolation, work) : db.transaction(work)),
    error => isTransactionConflict(error) || isDuplicateEntry(error)
  );
}

/** Publish in-memory state only after the successful attempt commits. */
export type AfterCommit = (publish: () => void) => void;

/** Retry only complete database transactions. Keep uploads, model calls and
 * post-commit work outside, and acquire locks and permissions on every attempt. */
export async function transactionWithRetry<T>(
  db: DataSource | EntityManager,
  isolation: "READ COMMITTED" | "REPEATABLE READ" | "SERIALIZABLE" | undefined,
  work: (manager: EntityManager, afterCommit: AfterCommit) => Promise<T>
): Promise<T> {
  const { result, pending } = await retryTransaction(async () => {
    const callbacks: (() => void)[] = [];
    const execute = (manager: EntityManager) => work(manager, publish => callbacks.push(publish));
    const value = isolation ? await db.transaction(isolation, execute) : await db.transaction(execute);
    return { result: value, pending: callbacks };
  });
  for (const publish of pending) publish();
  return result;
}
