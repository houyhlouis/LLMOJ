// Durable ownership and expiry of ZIP uploads. An expired row is retained until its storage has been checked.
const table = 'problem_archive_upload';
export const PROBLEM_ARCHIVE_UPLOAD_SQL = Object.freeze([
  'CREATE TABLE `problem_archive_upload` (`uuid` char(36) NOT NULL, `ownerId` int NOT NULL, ' +
    '`problemId` int NOT NULL, `size` bigint NOT NULL, `expectedSha256` char(64) NULL, ' +
    '`sealedUuid` char(36) NULL, `state` varchar(10) NOT NULL, `createdAt` datetime(3) NOT NULL, ' +
    '`expiresAt` datetime(3) NOT NULL, INDEX `IDX_problem_archive_upload_expiry` (`expiresAt`), ' +
    'PRIMARY KEY (`uuid`)) ENGINE=InnoDB'
]);

const columns = {
  uuid: 'char(36)', ownerId: 'int', problemId: 'int', size: 'bigint', expectedSha256: 'char(64)',
  sealedUuid: 'char(36)', state: 'varchar(10)', createdAt: 'datetime(3)', expiresAt: 'datetime(3)'
};
const nullable = new Set(['sealedUuid', 'expectedSha256']);
const indexes = { PRIMARY: 'uuid', IDX_problem_archive_upload_expiry: 'expiresAt' };

export async function validateProblemArchiveUploadSchema(connection, queries, ErrorType = Error) {
  const statements = queries.map(q => typeof q === 'string' ? q : q.query);
  const info = (query, args = [table]) => connection.query(query, args);
  const found = await info('SELECT TABLE_TYPE AS type, ENGINE AS engine, TABLE_COLLATION AS collation FROM information_schema.TABLES ' +
    'WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?');
  if (statements.filter(q => q === PROBLEM_ARCHIVE_UPLOAD_SQL[0]).length !== Number(found.length === 0))
    throw new ErrorType('Archive upload addition does not match existing schema');
  if (!found.length) return;
  const invalid = () => { throw new ErrorType('Unsupported existing archive upload schema'); };
  if (found.length !== 1 || found[0].type !== 'BASE TABLE' || found[0].engine !== 'InnoDB' || found[0].collation !== 'utf8mb4_unicode_ci') invalid();
  const fields = await info('SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS initial, ' +
    'EXTRA AS extra, COLLATION_NAME AS collation, COLUMN_COMMENT AS comment FROM information_schema.COLUMNS ' +
    'WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?');
  if (fields.length !== Object.keys(columns).length || fields.some(f =>
    columns[f.name] !== f.type.replace(/^(int|bigint)\(\d+\)$/, '$1') ||
    f.nullable !== (nullable.has(f.name) ? 'YES' : 'NO') ||
    !(f.initial === null || nullable.has(f.name) && f.initial === 'NULL') ||
    f.extra !== '' || f.comment !== '' || f.collation !== (/char/.test(f.type) ? 'utf8mb4_unicode_ci' : null))) invalid();
  const keys = await info('SELECT INDEX_NAME AS name, SEQ_IN_INDEX AS position, COLUMN_NAME AS col, NON_UNIQUE AS nonUnique, ' +
    'SUB_PART AS prefix, INDEX_TYPE AS type FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?');
  if (keys.length !== 2 || keys.some(k => indexes[k.name] !== k.col || Number(k.position) !== 1 ||
    Number(k.nonUnique) !== Number(k.name !== 'PRIMARY') || k.prefix !== null || k.type !== 'BTREE')) invalid();
  const constraints = await info('SELECT CONSTRAINT_TYPE AS kind FROM information_schema.TABLE_CONSTRAINTS ' +
    'WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?');
  if (constraints.length !== 1 || constraints[0].kind !== 'PRIMARY KEY') invalid();
}
