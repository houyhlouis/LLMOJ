export const AI_MODEL_SQL = "CREATE TABLE `ai_model_budget` (`jobId` varchar(36) NOT NULL, `ownerId` int NOT NULL, " +
  "`ledger` longtext NOT NULL, PRIMARY KEY (`jobId`)) ENGINE=InnoDB";

export async function validateAiModelSchema(connection, queries, ErrorType = Error) {
  const inspect = (fields, source) => connection.query(
    "SELECT " + fields + " FROM information_schema." + source + " WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?",
    ["ai_model_budget"]
  );
  const check = ok => {
    if (!ok) throw new ErrorType("Unsupported AI model budget schema");
  };
  const tables = await inspect("TABLE_TYPE AS kind, ENGINE AS engine, TABLE_COLLATION AS collation", "TABLES");
  check(queries.filter(q => (typeof q === "string" ? q : q.query) === AI_MODEL_SQL).length === Number(!tables.length));
  if (!tables.length) return;
  check(tables.length === 1 && tables[0].kind === "BASE TABLE" && tables[0].engine === "InnoDB" &&
    tables[0].collation === "utf8mb4_unicode_ci");
  const fields = await inspect("COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, " +
    "COLUMN_DEFAULT AS initial, EXTRA AS extra, COLUMN_COMMENT AS comment, COLLATION_NAME AS collation", "COLUMNS");
  const types = new Map([["jobId","varchar(36)"],["ownerId","int"],["ledger","longtext"]]);
  check(fields.length === types.size && new Set(fields.map(f => f.name)).size === types.size &&
    fields.every(f => types.get(f.name) === f.type.replace(/^int\(\d+\)$/, "int") &&
      f.nullable === "NO" && f.initial === null && f.extra === "" && f.comment === "" &&
      f.collation === (f.name === "ownerId" ? null : "utf8mb4_unicode_ci")));
  const keys = await inspect("INDEX_NAME AS name, COLUMN_NAME AS col, NON_UNIQUE AS nonUnique, " +
    "INDEX_TYPE AS type, SUB_PART AS prefix, COLLATION AS direction", "STATISTICS");
  check(keys.length === 1 && keys[0].name === "PRIMARY" && keys[0].col === "jobId" &&
    Number(keys[0].nonUnique) === 0 && keys[0].type === "BTREE" && keys[0].prefix === null && keys[0].direction === "A");
  const constraints = await inspect("CONSTRAINT_TYPE AS kind", "TABLE_CONSTRAINTS");
  check(constraints.length === 1 && constraints[0].kind === "PRIMARY KEY");
}
