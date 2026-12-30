// Exact, additive schema of AI runs on judge machines: the runs an AI job sends to the judge queue instead of the
// local AI runner. A table created by an upgrade comes with the columns of its logical operation
// (ai-operation-schema.mjs). Imported only by the offline upgrader.
export const AI_EXECUTION_CREATE_SQL = "CREATE TABLE `ai_execution` (`taskId` char(36) NOT NULL, " +
  "`jobId` varchar(36) NOT NULL, `state` varchar(10) NOT NULL, `sampleFiles` longtext NOT NULL, " +
  "`progress` longtext NULL, `result` longtext NULL, `uploads` longtext NULL, `createdAt` datetime(3) NOT NULL, " +
  "`finishedAt` datetime(3) NULL, `operationKey` char(64) NULL, `operation` varchar(20) NULL, " +
  "`collectedAt` datetime(3) NULL, INDEX `IDX_f406176b1abd93cce8909f3e8c` (`state`, `createdAt`), " +
  "INDEX `IDX_b1cb845eda11bbedb12e38812c` (`jobId`), PRIMARY KEY (`taskId`)) ENGINE=InnoDB";
const receipt = {
  name: "ai_verification_receipt",
  columns: {
    id: "varchar(36)", jobId: "varchar(36)", operationId: "varchar(36)", kind: "varchar(32)",
    subjectDigest: "char(64)", basisDigest: "char(64)", policyHash: "char(64)", runtimeHash: "char(64)",
    profileHash: "char(64)", attemptId: "varchar(36)", fresh: "tinyint", outcome: "varchar(24)",
    evidenceArtifactId: "varchar(36)", summary: "longtext", createdAt: "datetime(3)", expiresAt: "datetime(3)"
  },
  nullable: ["evidenceArtifactId", "expiresAt"],
  indexes: {
    UQ_ai_receipt_attempt: ["operationId", "attemptId", "kind", "subjectDigest", "basisDigest"],
    IDX_ai_receipt_job: ["jobId", "kind", "outcome"],
    IDX_ai_receipt_subject: ["subjectDigest", "policyHash", "runtimeHash"],
    IDX_ai_receipt_expiry: ["expiresAt"],
    PRIMARY: ["id"]
  }
};

const unique = name => name === "PRIMARY" || name.startsWith("UQ_");
const quote = name => "`" + name + "`";
export function createTable(table) {
  const columns = Object.entries(table.columns).map(([name, type]) =>
    quote(name) + " " + type + (table.nullable.includes(name) ? " NULL" : " NOT NULL")
  );
  const indexes = Object.entries(table.indexes).map(([name, parts]) =>
    (name === "PRIMARY" ? "PRIMARY KEY" : (unique(name) ? "UNIQUE INDEX " : "INDEX ") + quote(name)) +
      " (" + parts.map(quote).join(", ") + ")"
  );
  return "CREATE TABLE " + quote(table.name) + " (" + [...columns, ...indexes].join(", ") + ") ENGINE=InnoDB";
}

const dataset = {
  name: "ai_dataset_seed",
  columns: {
    id: "varchar(36)", jobId: "varchar(36)", ownerId: "int", datasetRevision: "int", policyVersion: "int",
    keyVersion: "int", ciphertext: "varbinary(128)", createdAt: "datetime(3)", expiresAt: "datetime(3)", retiredAt: "datetime(3)"
  },
  nullable: ["ciphertext", "expiresAt", "retiredAt"],
  indexes: {
    UQ_ai_seed_revision: ["jobId", "datasetRevision"],
    IDX_ai_seed_owner: ["ownerId", "jobId"],
    IDX_ai_seed_expiry: ["expiresAt"],
    PRIMARY: ["id"]
  }
};
const additions = [receipt, dataset];
export const AI_RECEIPT_SQL = Object.freeze(additions.map(createTable));
export const AI_EXECUTION_TABLES = Object.freeze(["ai_execution", ...additions.map(table => table.name)]);
export const AI_EXECUTION_SQL = Object.freeze([AI_EXECUTION_CREATE_SQL, ...AI_RECEIPT_SQL]);
const sqlOf = value => (typeof value === "string" ? value : value.query);

// The table is created exactly once, and only when it is absent. TypeORM proposes any other change to an existing
// table, which the general contract refuses.
export async function validateAiExecutionSchema(ds, queries, ErrorType = Error) {
  const rows = await ds.query(`SELECT COUNT(*) AS count FROM information_schema.TABLES
    WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='ai_execution'`);
  const pending = Number(!Number(rows[0]?.count));
  if (queries.filter(query => sqlOf(query) === AI_EXECUTION_CREATE_SQL).length !== pending)
    throw new ErrorType("AI execution table addition does not match the existing schema");
  for (const table of additions) await verifyTable(ds, table, queries, ErrorType);
}

export async function verifyTable(ds, table, queries, ErrorType) {
  const read = sql => ds.query(sql + " WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?", [table.name]);
  const check = ok => {
    if (!ok) throw new ErrorType("Unsupported AI execution table schema for " + table.name);
  };
  const tables = await read("SELECT TABLE_TYPE AS type, ENGINE AS engine, TABLE_COLLATION AS collation FROM information_schema.TABLES");
  const ddl = createTable(table);
  check(queries.filter(query => sqlOf(query) === ddl).length === Number(!tables.length));
  if (!tables.length) return;
  check(tables.length === 1 && tables[0].type === "BASE TABLE" && tables[0].engine === "InnoDB" &&
    tables[0].collation === "utf8mb4_unicode_ci");
  const columns = await read("SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, " +
    "COLUMN_DEFAULT AS initial, EXTRA AS extra, COLLATION_NAME AS collation, COLUMN_COMMENT AS comment, " +
    "ORDINAL_POSITION AS position FROM information_schema.COLUMNS");
  const fields = Object.keys(table.columns);
  check(columns.length === fields.length && new Set(columns.map(row => row.name)).size === fields.length);
  for (const column of columns) {
    const nullable = table.nullable.includes(column.name);
    check(column.name === fields[Number(column.position) - 1] &&
      column.type.replace(/^(int|tinyint|bigint)\(\d+\)$/, "$1") === table.columns[column.name] &&
      column.nullable === (nullable ? "YES" : "NO") &&
      (column.initial === null || (nullable && column.initial === "NULL")) &&
      column.extra === "" && column.comment === "" &&
      column.collation === (/^(?:varchar|char|longtext)/.test(column.type) ? "utf8mb4_unicode_ci" : null));
  }
  const keys = await read("SELECT INDEX_NAME AS name, SEQ_IN_INDEX AS position, COLUMN_NAME AS col, " +
    "NON_UNIQUE AS nonUnique, SUB_PART AS prefix, INDEX_TYPE AS type, COLLATION AS direction FROM information_schema.STATISTICS");
  const expected = new Map(Object.entries(table.indexes).flatMap(([name, parts]) =>
    parts.map((col, i) => [name + ":" + (i + 1), col])));
  for (const key of keys) {
    const id = key.name + ":" + key.position;
    check(expected.get(id) === key.col && expected.delete(id) && Number(key.nonUnique) === Number(!unique(key.name)) &&
      key.prefix === null && key.type === "BTREE" && key.direction === "A");
  }
  check(!expected.size);
  const constraints = await read("SELECT CONSTRAINT_NAME AS name, CONSTRAINT_TYPE AS kind FROM information_schema.TABLE_CONSTRAINTS");
  const required = Object.keys(table.indexes).filter(unique).sort();
  check(constraints.length === required.length && constraints.every(key => key.kind === (key.name === "PRIMARY" ? "PRIMARY KEY" : "UNIQUE")) &&
    constraints.map(key => key.name).sort().join() === required.join());
}
