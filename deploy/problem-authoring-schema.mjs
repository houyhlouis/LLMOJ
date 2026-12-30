// MariaDB autocommits each DDL statement. Check the existing table and the
// constraint independently so an interrupted migration can resume safely.
const revision = [
  'CREATE TABLE `problem_statement_revision` (`problemId` int NOT NULL, `revision` bigint NOT NULL, ' +
    '`digest` char(64) NOT NULL, `updatedAt` datetime(3) NOT NULL, PRIMARY KEY (`problemId`)) ENGINE=InnoDB',
  'ALTER TABLE `problem_statement_revision` ADD CONSTRAINT `FK_problem_statement_revision_problem` ' +
    'FOREIGN KEY (`problemId`) REFERENCES `problem`(`id`) ON DELETE CASCADE ON UPDATE NO ACTION'
];
const privateData = 'ALTER TABLE `problem` ADD `privateTestData` tinyint NULL';
const generated = [
  'CREATE TABLE `ai_generated_file` (`problemId` int NOT NULL, `sha256` char(64) NOT NULL, ' +
    'PRIMARY KEY (`problemId`, `sha256`)) ENGINE=InnoDB',
  'ALTER TABLE `ai_generated_file` ADD CONSTRAINT `FK_ai_generated_file_problem` ' +
    'FOREIGN KEY (`problemId`) REFERENCES `problem`(`id`) ON DELETE CASCADE ON UPDATE NO ACTION'
];
export const PROBLEM_AUTHORING_SQL = Object.freeze([...revision, privateData, ...generated]);

export async function backfillGeneratedFiles(db) {
  // Earlier replacements could already have released the object ledger. Recover both sides of
  // retained execution receipts as well as any manifest objects still registered under another name.
  await db.query(`INSERT INTO ai_generated_file (problemId,sha256)
    SELECT DISTINCT problemId,sha256 FROM (
      SELECT p.id AS problemId,BINARY f.sha256 AS sha256 FROM ai_manifest_file f
        JOIN ai_testdata_manifest m ON m.id=f.manifestId JOIN problem p ON p.id=m.problemId WHERE f.type='TestData'
      UNION ALL
      SELECT p.id,BINARY f.sha256 FROM problem_file pf JOIN problem p ON p.id=pf.problemId JOIN file f ON f.uuid=pf.uuid
        WHERE pf.type='TestData' AND f.uuid LIKE 'a1f1____-____-8___-%'
      UNION ALL
      SELECT v.problemId,COALESCE(BINARY s.sha256,BINARY f.sha256) FROM problem_data_version v
        JOIN JSON_TABLE(v.testData,'$[*]' COLUMNS (uuid CHAR(36) PATH '$.uuid',
          sha256 VARCHAR(65) PATH '$.sha256')) AS s ON TRUE
        LEFT JOIN file f ON f.uuid=BINARY s.uuid WHERE s.uuid LIKE 'a1f1____-____-8___-%'
      UNION ALL
      SELECT p.id,BINARY s.sha256 FROM ai_job j JOIN problem p ON p.id=j.problemId
        JOIN JSON_TABLE(j.state,'$.technical.finalCorpus[*].*.sha256'
          COLUMNS (sha256 VARCHAR(65) PATH '$')) AS s ON TRUE
    ) AS known WHERE sha256 REGEXP '^[0-9a-f]{64}$'
    ON DUPLICATE KEY UPDATE sha256=VALUES(sha256)`);
}

// Existing problems predate the durable classification. Resolve historical imports and installations
// while the writers are stopped, never by inspecting model payloads on submission or progress reads.
export async function backfillPrivateTestData(db) {
  // Copies need not have an AI job of their own. Repair older copies even if an
  // earlier run classified them as public. Never clear a private classification.
  await db.query(`UPDATE problem p SET privateTestData = 1
    WHERE (p.privateTestData IS NULL OR p.privateTestData = 0) AND (
      EXISTS (SELECT 1 FROM problem_file f WHERE f.problemId=p.id AND f.type='TestData'
        AND LOWER(f.filename) REGEXP '(^|__)((sample|ai)-managed-|original-[0-9a-f-]{36}[.]zip$)')
      OR EXISTS (SELECT 1 FROM problem_data_version v WHERE v.problemId=p.id
        AND LOWER(JSON_EXTRACT(v.testData,'$[*].filename')) REGEXP '("|__)((sample|ai)-managed-|original-[0-9a-f-]{36}[.]zip")')
    )`);
  await db.query(`UPDATE problem p SET privateTestData =
    EXISTS (SELECT 1 FROM ai_testdata_manifest m WHERE m.problemId=p.id AND m.state='approved') OR
    EXISTS (SELECT 1 FROM ai_job j WHERE j.problemId=p.id AND (
      (j.action='import' AND JSON_EXTRACT(j.input,'$.attachmentToken') IS NOT NULL)
      OR JSON_EXTRACT(j.state,'$.generated') IS NOT NULL
      OR JSON_EXTRACT(j.state,'$.attachmentOriginalDone') IS NOT NULL
    )) WHERE p.privateTestData IS NULL`);
}

async function validatePrivateData(db, expect, ErrorType) {
  const [table] = await db.query('SELECT TABLE_TYPE AS type, ENGINE AS engine FROM information_schema.TABLES ' +
    'WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?', ['problem']);
  const columns = await db.query('SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, ' +
    'COLUMN_DEFAULT AS initial, EXTRA AS extra, COLLATION_NAME AS collation, COLUMN_COMMENT AS comment ' +
    "FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND COLUMN_NAME='privateTestData'",
    ['problem']);
  if (table?.type !== 'BASE TABLE' || table.engine !== 'InnoDB' || columns.length > 1 ||
      columns.some(c => c.name !== 'privateTestData' || !/^tinyint(?:\([14]\))?$/.test(c.type) ||
        c.nullable !== 'YES' || (c.initial !== null && c.initial !== 'NULL') || c.extra !== '' ||
        c.comment !== '' || c.collation !== null))
    throw new ErrorType('Unsupported existing problem test data classification');
  expect(privateData, !columns.length);
}

export async function validateProblemTable(db, expect, ErrorType, statements, tableName, expected) {
  const query = sql => db.query(sql, [tableName]);
  const tables = await query('SELECT TABLE_TYPE AS type, ENGINE AS engine, TABLE_COLLATION AS collation ' +
    'FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?');
  expect(statements[0], tables.length === 0);
  if (!tables.length) return expect(statements[1], true);
  const invalid = () => { throw new ErrorType('Unsupported existing ' + tableName + ' schema'); };
  if (tables.length !== 1 || tables[0].type !== 'BASE TABLE' || tables[0].engine !== 'InnoDB' ||
    tables[0].collation !== 'utf8mb4_unicode_ci') invalid();
  const columns = await query('SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, ' +
    'COLUMN_DEFAULT AS initial, EXTRA AS extra, COLLATION_NAME AS collation, COLUMN_COMMENT AS comment ' +
    'FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? ORDER BY ORDINAL_POSITION');
  if (columns.length !== expected.length || columns.some((column, i) =>
    column.name !== expected[i][0] || column.type.replace(/^(int|bigint)\(\d+\)$/, '$1') !== expected[i][1] ||
    column.nullable !== 'NO' || column.initial !== null || column.extra !== '' || column.comment !== '' ||
    column.collation !== (column.type === 'char(64)' ? 'utf8mb4_unicode_ci' : null))) invalid();
  const keys = await query('SELECT INDEX_NAME AS name, COLUMN_NAME AS col, NON_UNIQUE AS nonUnique, ' +
    'SUB_PART AS prefix, INDEX_TYPE AS type FROM information_schema.STATISTICS ' +
    'WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? ORDER BY SEQ_IN_INDEX');
  const primary = tableName === 'ai_generated_file' ? ['problemId','sha256'] : ['problemId'];
  if (keys.length !== primary.length || keys.some((key,i) => key.name !== 'PRIMARY' || key.col !== primary[i] ||
    Number(key.nonUnique) !== 0 || key.type !== 'BTREE' || key.prefix !== null)) invalid();
  const constraints = await query('SELECT CONSTRAINT_TYPE AS kind FROM information_schema.TABLE_CONSTRAINTS ' +
    'WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?');
  const foreign = await query('SELECT k.CONSTRAINT_NAME AS name, k.COLUMN_NAME AS col, k.REFERENCED_TABLE_NAME AS target, ' +
    'k.REFERENCED_TABLE_SCHEMA=DATABASE() AS localTarget, k.REFERENCED_COLUMN_NAME AS targetColumn, ' +
    'r.DELETE_RULE AS onDelete, r.UPDATE_RULE AS onUpdate FROM information_schema.KEY_COLUMN_USAGE k ' +
    'JOIN information_schema.REFERENTIAL_CONSTRAINTS r ON r.CONSTRAINT_SCHEMA=k.CONSTRAINT_SCHEMA ' +
    'AND r.TABLE_NAME=k.TABLE_NAME AND r.CONSTRAINT_NAME=k.CONSTRAINT_NAME ' +
    'WHERE k.TABLE_SCHEMA=DATABASE() AND k.TABLE_NAME=?');
  if (foreign.length > 1 || foreign.some(key => key.name !== 'FK_' + tableName + '_problem' ||
    key.col !== 'problemId' || key.target !== 'problem' || Number(key.localTarget) !== 1 ||
    key.targetColumn !== 'id' || key.onDelete !== 'CASCADE' || key.onUpdate !== 'NO ACTION') ||
    constraints.map(c => c.kind).sort().join() !== (foreign.length ? 'FOREIGN KEY,PRIMARY KEY' : 'PRIMARY KEY')) invalid();
  expect(statements[1], !foreign.length);
}

export async function validateProblemAuthoringSchema(db, queries, ErrorType = Error) {
  const statements = queries.map(q => typeof q === 'string' ? q : q.query);
  const expect = (sql, required) => {
    if (statements.filter(q => q === sql).length !== Number(required))
      throw new ErrorType('Problem authoring addition does not match existing schema');
  };
  await validateProblemTable(db, expect, ErrorType, revision, 'problem_statement_revision',
    [['problemId','int'], ['revision','bigint'], ['digest','char(64)'], ['updatedAt','datetime(3)']]);
  await validateProblemTable(db, expect, ErrorType, generated, 'ai_generated_file',
    [['problemId','int'], ['sha256','char(64)']]);
  await validatePrivateData(db, expect, ErrorType);
}
