const table = "ai_job_event";
export const AI_MEASUREMENTS_SQL = Object.freeze([
  "CREATE TABLE `ai_job_event` (`id` bigint NOT NULL AUTO_INCREMENT, `jobId` varchar(36) NOT NULL, " +
    "`kind` varchar(24) NOT NULL, `payload` longtext NOT NULL, `createdAt` datetime(3) NOT NULL, " +
    "`expiresAt` datetime(3) NOT NULL, INDEX `IDX_ai_job_event_job` (`jobId`, `id`), " +
    "INDEX `IDX_ai_job_event_expiry` (`expiresAt`), PRIMARY KEY (`id`)) ENGINE=InnoDB",
  "ALTER TABLE `ai_usage` ADD `accounting` longtext NULL",
  "CREATE INDEX `IDX_ai_usage_owner_job_created` ON `ai_usage` (`ownerId`, `jobId`, `createdAt`, `id`)"
]);

const columns = {
  id: "bigint",
  jobId: "varchar(36)",
  kind: "varchar(24)",
  payload: "longtext",
  createdAt: "datetime(3)",
  expiresAt: "datetime(3)"
};
const indexes = { PRIMARY: ["id"], IDX_ai_job_event_job: ["jobId", "id"], IDX_ai_job_event_expiry: ["expiresAt"] };

export async function validateAiMeasurementsSchema(connection, queries, ErrorType = Error) {
  const statements = queries.map(q => (typeof q === "string" ? q : q.query));
  const check = (valid, label) => {
    if (!valid) throw new ErrorType("Unsupported AI measurement schema: " + label);
  };
  const matches = (index, absent) =>
    check(statements.filter(q => q === AI_MEASUREMENTS_SQL[index]).length === Number(absent), "DDL");
  const info = sql => connection.query(sql, [table]);
  const inspect =
    "SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS initial, " +
    "EXTRA AS extra, COLLATION_NAME AS collation, COLUMN_COMMENT AS comment FROM information_schema.COLUMNS " +
    "WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?";
  const accounting = await connection.query(inspect + " AND COLUMN_NAME='accounting'", ["ai_usage"]);
  matches(1, !accounting.length);
  const a = accounting[0];
  if (a)
    check(
      accounting.length === 1 &&
        a.name === "accounting" &&
        a.type === "longtext" &&
        a.nullable === "YES" &&
        (a.initial === null || a.initial === "NULL") &&
        a.extra === "" &&
        !a.comment &&
        a.collation === "utf8mb4_unicode_ci",
      "accounting"
    );
  const usageKeys = await connection.query(
    "SELECT INDEX_NAME AS name, SEQ_IN_INDEX AS position, COLUMN_NAME AS col, NON_UNIQUE AS nonUnique, " +
      "SUB_PART AS prefix, INDEX_TYPE AS type, COLLATION AS direction FROM information_schema.STATISTICS " +
      "WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND INDEX_NAME='IDX_ai_usage_owner_job_created' ORDER BY SEQ_IN_INDEX",
    ["ai_usage"]
  );
  matches(2, !usageKeys.length);
  if (usageKeys.length)
    check(
      usageKeys.length === 4 &&
        usageKeys.every(
          (part, i) =>
            part.name === "IDX_ai_usage_owner_job_created" &&
            Number(part.position) === i + 1 &&
            part.col === ["ownerId", "jobId", "createdAt", "id"][i] &&
            Number(part.nonUnique) === 1 &&
            part.prefix === null &&
            part.type === "BTREE" &&
            part.direction === "A"
        ),
      "usage index"
    );
  const tables = await info(
    "SELECT TABLE_TYPE AS type, ENGINE AS engine, TABLE_COLLATION AS collation FROM information_schema.TABLES " +
      "WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?"
  );
  matches(0, !tables.length);
  if (!tables.length) return;
  check(
    tables.length === 1 &&
      tables[0].type === "BASE TABLE" &&
      tables[0].engine === "InnoDB" &&
      tables[0].collation === "utf8mb4_unicode_ci",
    "table"
  );
  const fields = await info(inspect);
  check(
    fields.length === Object.keys(columns).length &&
      new Set(fields.map(f => f.name)).size === fields.length &&
      fields.every(
        f =>
          columns[f.name] === f.type.replace(/^bigint\(\d+\)$/, "bigint") &&
          f.nullable === "NO" &&
          f.initial === null &&
          f.extra === (f.name === "id" ? "auto_increment" : "") &&
          f.comment === "" &&
          f.collation === (/varchar|longtext/.test(f.type) ? "utf8mb4_unicode_ci" : null)
      ),
    "columns"
  );
  const keys = await info(
    "SELECT INDEX_NAME AS name, SEQ_IN_INDEX AS position, COLUMN_NAME AS col, NON_UNIQUE AS nonUnique, " +
      "SUB_PART AS prefix, INDEX_TYPE AS type FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?"
  );
  check(
    keys.length === 4 &&
      new Set(keys.map(k => k.name + "/" + k.position)).size === keys.length &&
      keys.every(
        k =>
          indexes[k.name]?.[Number(k.position) - 1] === k.col &&
          Number(k.nonUnique) === Number(k.name !== "PRIMARY") &&
          k.prefix === null &&
          k.type === "BTREE"
      ),
    "indexes"
  );
  const rules = await info(
    "SELECT CONSTRAINT_TYPE AS kind FROM information_schema.TABLE_CONSTRAINTS " +
      "WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?"
  );
  check(rules.length === 1 && rules[0].kind === "PRIMARY KEY", "constraints");
}
