// A plan binds an immutable sealed archive and the setter's revision to its atomic apply receipt.
const table = 'problem_archive_plan';
const create = 'CREATE TABLE `problem_archive_plan` (`id` char(36) NOT NULL, `problemId` int NOT NULL, ' +
  '`ownerId` int NOT NULL, `uploadSessionId` char(36) NOT NULL, `archiveUuid` char(36) NOT NULL, ' +
  '`archiveSha256` char(64) NOT NULL, `baseRevision` varchar(256) NOT NULL, `digest` char(64) NOT NULL, ' +
  '`replaceExisting` tinyint NOT NULL, `expiresAt` datetime(3) NOT NULL, `receipt` longtext NULL, ' +
  'INDEX `IDX_archive_plan_expiry` (`expiresAt`), INDEX `IDX_archive_plan_upload` (`uploadSessionId`, `expiresAt`), ' +
  'PRIMARY KEY (`id`)) ENGINE=InnoDB';
export const PROBLEM_ARCHIVE_PLAN_SQL = Object.freeze([create]);
const columns = { id: 'char(36)', problemId: 'int', ownerId: 'int', uploadSessionId: 'char(36)',
  archiveUuid: 'char(36)', archiveSha256: 'char(64)', baseRevision: 'varchar(256)', digest: 'char(64)',
  replaceExisting: 'tinyint', expiresAt: 'datetime(3)', receipt: 'longtext' };
const indexes = { PRIMARY: ['id'], IDX_archive_plan_expiry: ['expiresAt'], IDX_archive_plan_upload: ['uploadSessionId', 'expiresAt'] };

export async function validateProblemArchivePlanSchema(db, queries, ErrorType = Error) {
  const tables = await db.query('SELECT TABLE_TYPE AS type, ENGINE AS engine, TABLE_COLLATION AS collation FROM information_schema.TABLES ' +
    'WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?', [table]);
  const count = queries.filter(q => (typeof q === 'string' ? q : q.query) === create).length;
  if (count !== Number(tables.length === 0)) throw new ErrorType('Archive plan addition does not match the existing table');
  if (!tables.length) return;
  const invalid = () => { throw new ErrorType('Unsupported existing archive plan schema'); };
  if (tables.length !== 1 || tables[0].type !== 'BASE TABLE' || tables[0].engine !== 'InnoDB' ||
      tables[0].collation !== 'utf8mb4_unicode_ci') invalid();
  const fields = await db.query('SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, ' +
    'COLUMN_DEFAULT AS initial, EXTRA AS extra, COLLATION_NAME AS collation FROM information_schema.COLUMNS ' +
    'WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? ORDER BY ORDINAL_POSITION', [table]);
  if (fields.length !== Object.keys(columns).length || fields.some((f, i) => f.name !== Object.keys(columns)[i] ||
    columns[f.name] !== f.type.replace(/^(tinyint|int)\(\d+\)$/, '$1') || f.nullable !== (f.name === 'receipt' ? 'YES' : 'NO') ||
    !(f.initial === null || (f.name === 'receipt' && f.initial === 'NULL')) || f.extra !== '' ||
    f.collation !== (/char|text/.test(f.type) ? 'utf8mb4_unicode_ci' : null))) invalid();
  const keys = await db.query('SELECT INDEX_NAME AS name, SEQ_IN_INDEX AS position, COLUMN_NAME AS col, ' +
    'NON_UNIQUE AS nonUnique, SUB_PART AS prefix, INDEX_TYPE AS type FROM information_schema.STATISTICS ' +
    'WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?', [table]);
  if (keys.length !== Object.values(indexes).flat().length || keys.some(k =>
    indexes[k.name]?.[Number(k.position) - 1] !== k.col || Number(k.nonUnique) !== Number(k.name !== 'PRIMARY') ||
    k.prefix !== null || k.type !== 'BTREE')) invalid();
  const extra = await db.query('SELECT CONSTRAINT_NAME FROM information_schema.TABLE_CONSTRAINTS ' +
    "WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND CONSTRAINT_TYPE <> 'PRIMARY KEY'", [table]);
  if (extra.length) invalid();
}
