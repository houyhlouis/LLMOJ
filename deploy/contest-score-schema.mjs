// A completed grade owns one projection. Its array indexes and exact fractions are lossless.
export const SCORE_OWNER_SQL = 'ALTER TABLE `contest_score_change` ADD `submitterId` int NULL';
export const ATTEMPT_ADD = 'ALTER TABLE `submission_detail` ADD `scoreInvalidatedAt` datetime(3) NULL ' +
  'DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)';
export const ATTEMPT_SQL = ATTEMPT_ADD + ', ALGORITHM=INSTANT';
const definitions = [
  ['submission_subtask_score', {
    submissionId: 'int', versionId: 'int NULL', taskId: 'varchar(36) NULL', fence: 'int NULL',
    resultDigest: 'char(64)', status: 'varchar(32)', grade: 'longtext', updatedAt: 'datetime(3)'
  }, ['submissionId'], ['FK_subtask_score_submission', 'submissionId', 'submission', 'id']],
  ['contest_score_backfill', { id: 'int', lastId: 'int', throughId: 'int' }, ['id']],
  ['contest_grade_generation', { contestId: 'int', token: 'char(36)' }, ['contestId'],
    ['FK_grade_generation_contest','contestId','contest','id']],
  ['contest_grade_delta', {
    batchId: 'int', submissionId: 'int', originalHash: 'char(64)', judgedHash: 'char(64)', prior: 'longtext', judged: 'longtext'
  }, ['batchId','submissionId'], ['FK_grade_delta_candidate','batchId','contest_rejudge_candidate','batchId']],
  ['contest_grade_release', {
    contestId: 'int', batchId: 'int', actorId: 'int', action: 'varchar(6)', activatedAt: 'datetime(3)', lastId: 'int'
  }, ['contestId'], ['FK_grade_release_contest','contestId','contest','id']]
];

const quote = name => '`' + name + '`';
const create = ([name, columns, primary]) => 'CREATE TABLE ' + quote(name) + ' (' +
  Object.entries(columns).map(([key, type]) => quote(key) + ' ' + type + (type.endsWith(' NULL') ? '' : ' NOT NULL')).join(', ') +
  ', PRIMARY KEY (' + primary.map(quote).join(', ') + ')) ENGINE=InnoDB';
const foreign = ([name, , , [key, column, target, ref]]) => 'ALTER TABLE ' + quote(name) + ' ADD CONSTRAINT ' +
  quote(key) + ' FOREIGN KEY (' + quote(column) + ') REFERENCES ' + quote(target) + '(' + quote(ref) +
  ') ON DELETE CASCADE ON UPDATE NO ACTION';

export const CONTEST_SCORE_SQL = Object.freeze([
  ...definitions.map(create), ...definitions.filter(row => row[3]).map(foreign)
]);

// MariaDB commits DDL independently. Permit an interrupted create before its FK,
// and require the exact remaining statements, including for a fully applied plan.
export async function validateContestScoreSchema(db, queries, ErrorType = Error) {
  const sql = queries.map(query => typeof query === 'string' ? query : query.query);
  const marker = await db.query('SELECT COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS initial, ' +
    'EXTRA AS extra, COLUMN_COMMENT AS comment FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() ' +
    "AND TABLE_NAME='submission_detail' AND COLUMN_NAME='scoreInvalidatedAt'");
  if (sql.filter(q => q === ATTEMPT_SQL).length !== Number(!marker.length) || marker.length > 1 ||
      marker.some(row => row.type !== 'datetime(3)' || row.nullable !== 'YES' || row.comment !== '' ||
        row.initial?.toLowerCase() !== 'current_timestamp(3)' || row.extra?.toLowerCase() !== 'on update current_timestamp(3)'))
    throw new ErrorType('Unsupported existing contest score schema for submission_detail');
  for (const def of definitions) {
    const [name, columns, primary, fk] = def;
    const check = ok => { if (!ok) throw new ErrorType('Unsupported existing contest score schema for ' + name); };
    const info = query => db.query(query + ' WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?', [name]);
    const table = await info('SELECT TABLE_TYPE AS type, ENGINE AS engine, TABLE_COLLATION AS collation FROM information_schema.TABLES');
    check(sql.filter(q => q === create(def)).length === Number(!table.length));
    let added = false;
    if (table.length) {
      check(table.length === 1 && table[0].type === 'BASE TABLE' && table[0].engine === 'InnoDB' &&
        table[0].collation === 'utf8mb4_unicode_ci');
      const fields = await info('SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS initial, ' +
        'EXTRA AS extra, COLLATION_NAME AS collation, COLUMN_COMMENT AS comment FROM information_schema.COLUMNS');
      check(fields.length === Object.keys(columns).length && fields.every(f =>
        columns[f.name] === f.type.replace(/^int\(\d+\)/, 'int') + (f.nullable === 'YES' ? ' NULL' : '') &&
        (f.initial === null || (f.nullable === 'YES' && f.initial === 'NULL')) &&
        f.extra === '' && f.comment === '' && f.collation === (/char|text/.test(f.type) ? 'utf8mb4_unicode_ci' : null)));
      const keys = await info('SELECT INDEX_NAME AS name, SEQ_IN_INDEX AS position, COLUMN_NAME AS col, NON_UNIQUE AS nonUnique, ' +
        'SUB_PART AS prefix, INDEX_TYPE AS type FROM information_schema.STATISTICS');
      check(keys.length === primary.length && keys.every(k => k.name === 'PRIMARY' && primary[Number(k.position)-1] === k.col &&
        Number(k.nonUnique) === 0 && k.prefix === null && k.type === 'BTREE'));
      const constraints = await info('SELECT CONSTRAINT_NAME AS name, CONSTRAINT_TYPE AS kind FROM information_schema.TABLE_CONSTRAINTS');
      added = !!fk && constraints.some(k => k.name === fk[0] && k.kind === 'FOREIGN KEY');
      check(constraints.length === 1 + Number(added) && constraints.some(k => k.kind === 'PRIMARY KEY'));
      if (added) {
        const refs = await db.query('SELECT k.CONSTRAINT_NAME AS name,k.COLUMN_NAME AS col,k.REFERENCED_TABLE_NAME AS target,' +
          'k.REFERENCED_COLUMN_NAME AS ref,k.REFERENCED_TABLE_SCHEMA=DATABASE() AS localTarget,r.DELETE_RULE AS onDelete,r.UPDATE_RULE AS onUpdate ' +
          'FROM information_schema.KEY_COLUMN_USAGE k JOIN information_schema.REFERENTIAL_CONSTRAINTS r ' +
          'ON r.CONSTRAINT_SCHEMA=k.CONSTRAINT_SCHEMA AND r.TABLE_NAME=k.TABLE_NAME AND r.CONSTRAINT_NAME=k.CONSTRAINT_NAME ' +
          'WHERE k.TABLE_SCHEMA=DATABASE() AND k.TABLE_NAME=?', [name]);
        const row = refs[0];
        check(refs.length === 1 && row.name === fk[0] && row.col === fk[1] && row.target === fk[2] && row.ref === fk[3] &&
          Number(row.localTarget) === 1 && row.onDelete === 'CASCADE' && row.onUpdate === 'NO ACTION');
      }
    }
    if (fk) check(sql.filter(q => q === foreign(def)).length === Number(!added));
  }
}
