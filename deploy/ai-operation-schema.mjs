import { createTable, verifyTable } from "./ai-execution-schema.mjs";

// Exact, additive schema of logical AI operations (review Part III, W03): each AI run on a judge machine records the
// operation it's an attempt of and when its job took its result, so that a job attaches to its runs again after a
// restart and collects a completed one until it acknowledges it. Imported only by the offline upgrader.
export const AI_EXECUTION_OPERATION_KEY_SQL = "ALTER TABLE `ai_execution` ADD `operationKey` char(64) NULL";
export const AI_EXECUTION_OPERATION_SQL = "ALTER TABLE `ai_execution` ADD `operation` varchar(20) NULL";
export const AI_EXECUTION_COLLECTED_AT_SQL = "ALTER TABLE `ai_execution` ADD `collectedAt` datetime(3) NULL";
// [column, accepted column types, SQL adding it]
const COLUMNS = Object.freeze([
  ["operationKey", ["char(64)"], AI_EXECUTION_OPERATION_KEY_SQL],
  ["operation", ["varchar(20)"], AI_EXECUTION_OPERATION_SQL],
  ["collectedAt", ["datetime(3)"], AI_EXECUTION_COLLECTED_AT_SQL]
]);
export const AI_OPERATION_COLUMNS = Object.freeze(COLUMNS.map(([column]) => column));
export const AI_OPERATION_SQL = Object.freeze(COLUMNS.map(([, , sql]) => sql));
const sqlOf = value => (typeof value === "string" ? value : value.query);
const count = (queries, sql) => queries.filter(query => sqlOf(query) === sql).length;

// Each column is added exactly once, and only when absent. A table this upgrade creates (from a release before AI runs
// on judge machines) comes with them. An existing column must be exactly the one this release adds.
export async function validateAiOperationSchema(ds, queries, ErrorType = Error) {
  const tables = await ds.query(`SELECT COUNT(*) AS count FROM information_schema.TABLES
    WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='ai_execution'`);
  const table = Number(tables[0]?.count) > 0;
  const rows = await ds.query(`SELECT COLUMN_NAME AS columnName, COLUMN_TYPE AS columnType, IS_NULLABLE AS isNullable,
    COLUMN_DEFAULT AS defaultValue, EXTRA AS extra, COLUMN_COMMENT AS comment FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='ai_execution'
    AND COLUMN_NAME IN ('operationKey','operation','collectedAt')`);
  for (const [column, types, sql] of COLUMNS) {
    const existing = rows.filter(row => row.columnName === column);
    const [row] = existing;
    if (row && (existing.length !== 1 || !types.includes(row.columnType) || row.isNullable !== "YES" ||
        ![null, "NULL"].includes(row.defaultValue) || row.extra !== "" || row.comment !== ""))
      throw new ErrorType(`Unsupported existing ai_execution ${column} column`);
    if (count(queries, sql) !== Number(table && !row))
      throw new ErrorType(`The ai_execution ${column} column addition does not match the existing schema`);
  }
}

const uuid = "varchar(36)", digest = "char(64)", time = "datetime(3)";
const tables = [
  {
    name: "ai_session",
    columns: {
      id: uuid, jobId: uuid, ownerId: "int", role: "varchar(32)", ordinal: "int", bindingHash: digest,
      capabilitiesHash: digest, model: "varchar(200)", policyHash: digest, contextArtifactId: uuid,
      continuationArtifactId: uuid, budget: "longtext", spent: "longtext", status: "varchar(24)",
      revision: "int", createdAt: time, updatedAt: time, expiresAt: time
    },
    nullable: ["contextArtifactId", "continuationArtifactId"],
    indexes: {
      UQ_ai_session_role: ["jobId", "role", "ordinal"],
      IDX_ai_session_owner: ["ownerId", "status", "updatedAt"],
      IDX_ai_session_expiry: ["expiresAt"],
      PRIMARY: ["id"]
    }
  },
  {
    name: "ai_artifact",
    columns: {
      id: uuid, ownerId: "int", jobId: uuid, sessionId: uuid, role: "varchar(32)", nameHash: digest,
      revision: "int", digest, size: "bigint", visibility: "varchar(24)", origin: "varchar(32)",
      parentIds: "longtext", objectUuid: uuid, operationId: uuid, createdAt: time, expiresAt: time
    },
    nullable: ["sessionId", "operationId", "expiresAt"],
    indexes: {
      UQ_ai_artifact_revision: ["jobId", "role", "nameHash", "revision"],
      IDX_ai_artifact_digest: ["ownerId", "digest"],
      IDX_ai_artifact_object: ["objectUuid"],
      IDX_ai_artifact_operation: ["operationId"],
      IDX_ai_artifact_expiry: ["expiresAt"],
      PRIMARY: ["id"]
    }
  },
  {
    name: "ai_operation",
    columns: {
      id: uuid, jobId: uuid, ownerId: "int", sessionId: uuid, logicalKey: digest, kind: "varchar(32)",
      status: "varchar(24)", inputArtifactId: uuid, outputArtifactId: uuid, policyHash: digest,
      workspaceHead: digest, budget: "longtext", nextEligibleAt: time, deadline: time, leaseOwner: uuid,
      leaseUntil: time, fence: "bigint", attempt: "int", executionId: uuid, generationId: uuid,
      outcome: "varchar(48)", createdAt: time, updatedAt: time, expiresAt: time
    },
    nullable: ["sessionId","inputArtifactId","outputArtifactId","leaseOwner","leaseUntil","executionId","generationId","outcome","expiresAt"],
    indexes: {
      UQ_ai_operation_logical: ["jobId", "logicalKey"],
      IDX_ai_operation_ready: ["status", "nextEligibleAt", "id"],
      IDX_ai_operation_lease: ["status", "leaseUntil"],
      IDX_ai_operation_owner: ["ownerId", "status", "createdAt"],
      IDX_ai_operation_job: ["jobId", "status"],
      IDX_ai_operation_expiry: ["expiresAt"],
      PRIMARY: ["id"]
    }
  },
  {
    name: "ai_operation_dependency",
    columns: {
      operationId: uuid, ordinal: "int", upstreamId: uuid, artifactId: uuid,
      requiredDigest: digest, purpose: "varchar(32)", compatibilityHash: digest
    },
    nullable: ["upstreamId","artifactId"],
    indexes: {
      IDX_ai_dependency_upstream: ["upstreamId", "operationId"],
      IDX_ai_dependency_artifact: ["artifactId", "operationId"],
      PRIMARY: ["operationId", "ordinal"]
    }
  }
];
const jobColumns = { clientOperationId: uuid, requestDigest: digest };
const jobIndex = "CREATE UNIQUE INDEX `UQ_ai_job_owner_operation` ON `ai_job` (`ownerId`, `clientOperationId`)";
const addJobColumn = name => "ALTER TABLE `ai_job` ADD `" + name + "` " + jobColumns[name] + " NULL";
export const AI_WORKSPACE_SQL = Object.freeze([
  ...tables.map(createTable), ...Object.keys(jobColumns).map(addJobColumn), jobIndex
]);

export async function validateAiWorkspaceSchema(ds, queries, ErrorType = Error) {
  for (const table of tables) await verifyTable(ds, table, queries, ErrorType);
  const check = ok => {
    if (!ok) throw new ErrorType("Unsupported AI job admission schema");
  };
  const columns = await ds.query("SELECT COLUMN_NAME AS name,COLUMN_TYPE AS type,IS_NULLABLE AS nullable," +
    "COLUMN_DEFAULT AS initial,EXTRA AS extra,COLLATION_NAME AS collation,COLUMN_COMMENT AS comment" +
    " FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='ai_job'" +
    " AND COLUMN_NAME IN ('clientOperationId','requestDigest')");
  const found = new Set();
  for (const row of columns) {
    check(!found.has(row.name) && Object.hasOwn(jobColumns, row.name) && row.type === jobColumns[row.name] &&
      row.nullable === "YES" && [null, "NULL"].includes(row.initial) && !row.extra && !row.comment &&
      row.collation === "utf8mb4_unicode_ci");
    found.add(row.name);
  }
  for (const name of Object.keys(jobColumns))
    check(count(queries, addJobColumn(name)) === Number(!found.has(name)));
  const keys = await ds.query("SELECT COLUMN_NAME AS name,SEQ_IN_INDEX AS position,NON_UNIQUE AS nonUnique," +
    "SUB_PART AS prefix, INDEX_TYPE AS type, COLLATION AS direction FROM information_schema.STATISTICS " +
    "WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='ai_job' AND INDEX_NAME='UQ_ai_job_owner_operation' ORDER BY SEQ_IN_INDEX");
  check(count(queries, jobIndex) === Number(!keys.length));
  if (keys.length) check(found.has("clientOperationId") && keys.length === 2 && keys.every((row, i) =>
    row.name === ["ownerId","clientOperationId"][i] && Number(row.position) === i + 1 &&
    Number(row.nonUnique) === 0 && row.prefix === null && row.type === "BTREE" && row.direction === "A"));
}
