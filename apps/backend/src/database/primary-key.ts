import { FindOperator, Raw, type DataSource, type EntityManager } from "typeorm";

/**
 * For an InnoDB point write only the primary key should drive the search. Even
 * a unique id can lose to a tiny secondary range. Locking the secondary entry
 * before PRIMARY deadlocks with a transaction already holding PRIMARY.
 * Keep the compare-and-swap predicates in the statement, as residual tests.
 */
export function afterPrimary<const T extends object>(db: DataSource | EntityManager, guards: T) {
  const dialect = (db as EntityManager)?.connection?.options?.type ?? (db as DataSource)?.options?.type;
  if (dialect !== "mariadb" && dialect !== "mysql") return guards;
  const result = { ...guards };
  for (const [field, value] of Object.entries(guards)) {
    const op = value instanceof FindOperator ? value.type : "equal";
    const param = `guard_${field}`;
    const compare =
      op === "equal"
        ? `= :${param}`
        : op === "in"
          ? `IN (:...${param})`
          : op === "lessThanOrEqual"
            ? `<= :${param}`
            : null;
    if (!compare) throw new Error("Unsupported primary-key guard");
    Object.assign(result, {
      [field]: Raw(column => `CASE WHEN ${column} ${compare} THEN 1 ELSE 0 END = 1`, {
        [param]: value instanceof FindOperator ? value.value : value
      })
    });
  }
  return result;
}
