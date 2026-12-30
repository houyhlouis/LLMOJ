import type { EntityManager } from "typeorm";

import { ProblemEntity } from "./problem.entity";

/**
 * Lock existing problem rows first (ascending ID for several), before the actor,
 * team/permission checks and dependent work. In particular, never hold a user's
 * quota lock while waiting for a problem a manager may be deleting. Redis locks
 * use the same problem-before-user order and do not replace these SQL locks.
 */
export function lockProblemRow(
  manager: EntityManager,
  id: number,
  mode: "pessimistic_read" | "pessimistic_write" = "pessimistic_read"
) {
  return manager.findOne(ProblemEntity, { where: { id }, lock: { mode } });
}
