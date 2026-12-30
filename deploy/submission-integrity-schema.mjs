import { SCORE_OWNER_SQL } from "./contest-score-schema.mjs";

// Each addition commits independently. A partially applied plan can resume with the remaining statements.
export const SUBMISSION_INTEGRITY_SQL = Object.freeze([
  "CREATE TABLE `contest_score_revision` (`contestId` int NOT NULL, " +
    "`officialRevision` bigint UNSIGNED NOT NULL DEFAULT '0', `virtualRevision` bigint UNSIGNED NOT NULL DEFAULT '0', " +
    "PRIMARY KEY (`contestId`)) ENGINE=InnoDB",
  'CREATE TABLE `contest_score_change` (`id` bigint UNSIGNED NOT NULL AUTO_INCREMENT, ' +
    '`contestId` int NOT NULL, `isVirtual` tinyint NOT NULL, `submitterId` int NULL, ' +
    'INDEX `IDX_contest_score_change_scope` (`contestId`, `isVirtual`), PRIMARY KEY (`id`)) ENGINE=InnoDB',
  "ALTER TABLE `problem` ADD `isArchived` tinyint NOT NULL DEFAULT 0",
  'CREATE TABLE `problem_cleanup` (`kind` varchar(8) NOT NULL, `uuid` char(36) NOT NULL, ' +
    '`availableAt` datetime(3) NOT NULL, INDEX `IDX_problem_cleanup_due` (`availableAt`), ' +
    'PRIMARY KEY (`kind`, `uuid`)) ENGINE=InnoDB',
  'CREATE TABLE `submission_operation` (`ownerId` int NOT NULL, `operationId` char(36) NOT NULL, ' +
    '`resource` varchar(64) NOT NULL, `digest` char(64) NOT NULL, `acceptedAt` datetime(3) NOT NULL, ' +
    '`submissionId` int NOT NULL, INDEX `IDX_submission_operation_age` (`acceptedAt`), ' +
    'PRIMARY KEY (`ownerId`, `operationId`, `resource`)) ENGINE=InnoDB'
]);

const tables = [
  ['contest_score_revision', { contestId: 'int', officialRevision: 'bigint unsigned', virtualRevision: 'bigint unsigned' },
    { PRIMARY: ['contestId'] }],
  ['contest_score_change', { id: 'bigint unsigned', contestId: 'int', isVirtual: 'tinyint' },
    { PRIMARY: ['id'], IDX_contest_score_change_scope: ['contestId', 'isVirtual'] }],
  ['problem', { isArchived: 'tinyint' }],
  ['problem_cleanup', { kind: 'varchar(8)', uuid: 'char(36)', availableAt: 'datetime(3)' },
    { PRIMARY: ['kind', 'uuid'], IDX_problem_cleanup_due: ['availableAt'] }],
  ['submission_operation', { ownerId: 'int', operationId: 'char(36)', resource: 'varchar(64)', digest: 'char(64)',
    acceptedAt: 'datetime(3)', submissionId: 'int' },
    { PRIMARY: ['ownerId', 'operationId', 'resource'], IDX_submission_operation_age: ['acceptedAt'] }]
];

export async function validateSubmissionIntegritySchema(connection, queries, ErrorType = Error) {
  const sql = queries.map(q => typeof q === 'string' ? q : q.query);
  for (const [i, [table, columns, indexes]] of tables.entries()) {
    const check = ok => { if (!ok) throw new ErrorType('Unsupported existing submission integrity schema for ' + table); };
    const info = query => connection.query(query + ' WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?', [table]);
    const found = await info('SELECT TABLE_TYPE AS type, ENGINE AS engine, TABLE_COLLATION AS collation FROM information_schema.TABLES');
    const fields = found.length ? await connection.query(
      'SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS initial, ' +
      'EXTRA AS extra, COLLATION_NAME AS collation, COLUMN_COMMENT AS comment FROM information_schema.COLUMNS ' +
      'WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?' + (indexes ? '' : " AND COLUMN_NAME='isArchived'"), [table]) : [];
    check(sql.filter(q => q === SUBMISSION_INTEGRITY_SQL[i]).length === Number(indexes ? !found.length : !fields.length));
    if (table === 'contest_score_change') {
      const owner = fields.find(f => f.name === 'submitterId');
      check(sql.filter(q => q === SCORE_OWNER_SQL).length === Number(!!found.length && !owner));
      if (owner) {
        check(owner.type.replace(/^int\(\d+\)/, 'int') === 'int' && owner.nullable === 'YES' &&
          [null, 'NULL'].includes(owner.initial) && owner.extra === '' && owner.comment === '' && owner.collation === null);
        fields.splice(fields.indexOf(owner), 1);
      }
    }
    if (indexes && !found.length) continue;
    check(found.length === 1 && found[0].type === 'BASE TABLE' && found[0].engine === 'InnoDB' &&
      found[0].collation === 'utf8mb4_unicode_ci');
    if (!indexes && !fields.length) continue;
    check(fields.length === Object.keys(columns).length && fields.every(f =>
      columns[f.name] === f.type.replace(/^(int|tinyint|bigint)\(\d+\)/, '$1') &&
      f.nullable === 'NO' && f.extra === (table === 'contest_score_change' && f.name === 'id' ? 'auto_increment' : '') &&
      f.comment === '' &&
      (['isArchived', 'officialRevision', 'virtualRevision'].includes(f.name)
        ? ['0', "'0'"].includes(f.initial) : f.initial === null) &&
      f.collation === (/char/.test(f.type) ? 'utf8mb4_unicode_ci' : null)));
    if (!indexes) continue;
    const keys = await info('SELECT INDEX_NAME AS name, SEQ_IN_INDEX AS position, COLUMN_NAME AS col, NON_UNIQUE AS nonUnique, ' +
      'SUB_PART AS prefix, INDEX_TYPE AS type FROM information_schema.STATISTICS');
    check(keys.length === Object.values(indexes).flat().length && keys.every(k =>
      indexes[k.name]?.[Number(k.position) - 1] === k.col && Number(k.nonUnique) === Number(k.name !== 'PRIMARY') &&
      k.prefix === null && k.type === 'BTREE'));
    const constraints = await info('SELECT CONSTRAINT_TYPE AS kind FROM information_schema.TABLE_CONSTRAINTS');
    check(constraints.length === 1 && constraints[0].kind === 'PRIMARY KEY');
  }
}
