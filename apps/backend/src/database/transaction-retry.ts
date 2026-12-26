import type { DataSource, EntityManager } from "typeorm";

/** MariaDB can reject a locking read after another writer commits while it waits.
 * TypeORM rolls back the transaction before rejecting its promise. */
export function isTransactionConflict(error: unknown) {
  type Failure = { code?: string; errno?: number };
  const value = error as Failure & { driverError?: Failure };
  const driver = value?.driverError ?? value;
  return (
    driver?.errno === 1020 ||
    driver?.code === "ER_CHECKREAD" ||
    driver?.errno === 1213 ||
    driver?.code === "ER_LOCK_DEADLOCK"
  );
}

/** Publish in-memory state only after the successful attempt commits. */
export type AfterCommit = (publish: () => void) => void;

/** Retry only complete database transactions. Keep uploads, model calls and
 * post-commit work outside, and acquire locks and permissions on every attempt. */
export async function transactionWithRetry<T>(
  db: DataSource | EntityManager,
  isolation: "READ COMMITTED" | "REPEATABLE READ" | "SERIALIZABLE",
  work: (manager: EntityManager, afterCommit: AfterCommit) => Promise<T>
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const pending: (() => void)[] = [];
    let result: T;
    try {
      // eslint-disable-next-line no-await-in-loop -- A new attempt must wait for rollback.
      result = await db.transaction(isolation, manager => work(manager, publish => pending.push(publish)));
    } catch (error) {
      if (attempt >= 3 || !isTransactionConflict(error)) throw error;
      continue;
    }
    for (const publish of pending) publish();
    return result;
  }
}
