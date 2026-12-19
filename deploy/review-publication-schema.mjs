// Frozen TypeORM/MariaDB definitions. No proposal derived from the running backend can extend this allowlist.
const int = 'int NOT NULL', date = 'datetime(3) NOT NULL', json = 'longtext NOT NULL';
const flag = 'tinyint NOT NULL', uuid = 'char(36) NOT NULL', hash = 'char(64) NOT NULL';
const id = 'int NOT NULL AUTO_INCREMENT';

const tables = {
  ai_testdata_manifest: {
    columns: { id: uuid, jobId: 'varchar(36) NOT NULL', problemId: int, state: 'varchar(12) NOT NULL',
      review: flag, installed: flag, invalidate: flag, base: hash, digest: hash, judgeInfo: json, evidence: json,
      createdAt: date, expiresAt: date },
    indexes: { IDX_ai_manifest_expiry: ['expiresAt'], IDX_ai_manifest_problem_installed: ['problemId', 'installed'],
      IDX_ai_manifest_job_created: ['jobId', 'createdAt'] },
    primary: ['id']
  },
  ai_manifest_file: {
    columns: { uuid, manifestId: uuid, type: 'varchar(16) NOT NULL', filename: 'varchar(256) NOT NULL',
      size: 'bigint NOT NULL', sha256: hash },
    indexes: { IDX_ai_manifest_file_owner: ['manifestId'] }, primary: ['uuid']
  },
  ai_candidate_score: {
    columns: { taskId: uuid, manifestId: uuid, submissionId: int, before: json, after: 'longtext NULL', active: flag },
    indexes: { IDX_ai_candidate_score_manifest: ['manifestId'] }, primary: ['taskId']
  },
  contest_rejudge_candidate: {
    columns: { batchId: int, phase: 'varchar(12) NOT NULL', baseline: hash, published: 'char(64) NULL',
      revision: 'int NULL' },
    primary: ['batchId'], foreign: { FK_candidate_batch: ['batchId', 'contest_rejudge_batch', 'id'] }
  },
  contest_rejudge_candidate_result: {
    columns: { batchId: int, submissionId: int, prior: json, judged: 'longtext NULL' }, primary: ['batchId', 'submissionId'],
    foreign: { FK_candidate_result_batch: ['batchId', 'contest_rejudge_candidate', 'batchId'] }
  },
  contest_clarification: {
    columns: { id, contestId: int, authorId: int, kind: 'varchar(12) NOT NULL', problemId: 'int NULL',
      contents: json, createdAt: date, publicSince: 'datetime(3) NULL', hidden: flag, revision: int, latestAnswerId: 'int NULL' },
    indexes: { IDX_clarification_quota: ['authorId', 'contestId', 'kind', 'createdAt'],
      IDX_clarification_published: ['contestId', 'hidden', 'publicSince', 'id'], IDX_clarification_contest: ['contestId', 'id'] },
    primary: ['id'], foreign: { FK_clarification_contest: ['contestId', 'contest', 'id'], FK_clarification_author: ['authorId', 'user', 'id'] }
  },
  contest_clarification_answer: {
    columns: { id, clarificationId: int, authorId: int, visibility: 'varchar(8) NOT NULL', contents: json, answeredAt: date },
    indexes: { IDX_clarification_juror: ['authorId'], IDX_clarification_timeline: ['clarificationId', 'answeredAt', 'id'] },
    primary: ['id'], foreign: { FK_clarification_answer: ['clarificationId', 'contest_clarification', 'id'],
      FK_clarification_juror: ['authorId', 'user', 'id'] }
  },
  contest_clarification_read: {
    columns: { clarificationId: int, userId: int, revision: int, answerId: int },
    indexes: { IDX_clarification_reader: ['userId'] }, primary: ['clarificationId', 'userId'],
    foreign: { FK_clarification_read: ['clarificationId', 'contest_clarification', 'id'], FK_clarification_reader: ['userId', 'user', 'id'] }
  }
};

const quote = name => '`' + name + '`';
const fields = columns => '(' + columns.map(quote).join(', ') + ')';
function statements(name, { columns, indexes = {}, primary, foreign = {} }) {
  const definitions = [
    ...Object.entries(columns).map(([col, type]) => quote(col) + ' ' + type),
    ...Object.entries(indexes).map(([key, parts]) => 'INDEX ' + quote(key) + ' ' + fields(parts)),
    'PRIMARY KEY ' + fields(primary)
  ];
  return [
    'CREATE TABLE ' + quote(name) + ' (' + definitions.join(', ') + ') ENGINE=InnoDB',
    ...Object.entries(foreign).map(([key, [col, target, referenced]]) => 'ALTER TABLE ' + quote(name) +
      ' ADD CONSTRAINT ' + quote(key) + ' FOREIGN KEY (' + quote(col) + ') REFERENCES ' + quote(target) +
      '(' + quote(referenced) + ') ON DELETE CASCADE ON UPDATE NO ACTION')
  ];
}

export const REVIEW_TABLES = Object.freeze(Object.keys(tables));
export const REVIEW_PUBLICATION_SQL = Object.freeze(Object.entries(tables).flatMap(([name, table]) => statements(name, table)));

export async function validateReviewPublicationSchema(db, queries, ErrorType = Error) {
  const proposed = queries.map(q => typeof q === 'string' ? q : q.query);
  for (const [name, table] of Object.entries(tables)) {
    const invalid = () => { throw new ErrorType('Unsupported existing ' + name + ' schema'); };
    const expect = (sql, missing) => {
      if (proposed.filter(q => q === sql).length !== Number(missing))
        throw new ErrorType('Review publication addition does not match existing ' + name);
    };
    const ddl = statements(name, table);
    const read = sql => db.query(sql, [name]);
    const catalog = await read('SELECT TABLE_TYPE AS type, ENGINE AS engine, TABLE_COLLATION AS collation ' +
      'FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?');
    expect(ddl[0], !catalog.length);
    if (!catalog.length) {
      for (const sql of ddl.slice(1)) expect(sql, true);
      continue;
    }
    if (catalog.length !== 1 || catalog[0].type !== 'BASE TABLE' || catalog[0].engine !== 'InnoDB' ||
      catalog[0].collation !== 'utf8mb4_unicode_ci') invalid();
    const columns = await read('SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, ' +
      'COLUMN_DEFAULT AS initial, EXTRA AS extra, COLLATION_NAME AS collation, COLUMN_COMMENT AS comment ' +
      'FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? ORDER BY ORDINAL_POSITION');
    const definitions = Object.entries(table.columns);
    if (columns.length !== definitions.length || columns.some((col, i) => {
      const [columnName, definition] = definitions[i], [type] = definition.split(' ');
      const nullable = definition.endsWith(' NULL') && !definition.includes('NOT NULL');
      const sqlType = col.type.replace(/^(bigint)\(20\)$|^(int)\(11\)$|^(tinyint)\(4\)$/, '$1$2$3');
      return col.name !== columnName || sqlType !== type || col.nullable !== (nullable ? 'YES' : 'NO') ||
        !(col.initial === null || (nullable && col.initial === 'NULL')) ||
        col.extra !== (definition.endsWith('AUTO_INCREMENT') ? 'auto_increment' : '') ||
        col.collation !== (/char|text/.test(type) ? 'utf8mb4_unicode_ci' : null) || col.comment !== '';
    })) invalid();

    const keys = await read('SELECT INDEX_NAME AS name, SEQ_IN_INDEX AS position, COLUMN_NAME AS col, ' +
      'NON_UNIQUE AS nonUnique, SUB_PART AS prefix, INDEX_TYPE AS type FROM information_schema.STATISTICS ' +
      'WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?');
    const expectedKeys = Object.entries({ ...table.indexes, PRIMARY: table.primary });
    if (keys.length !== expectedKeys.reduce((n, [, cols]) => n + cols.length, 0) ||
      expectedKeys.some(([key, cols]) => cols.some((col, i) => !keys.some(k =>
        k.name === key && k.col === col && Number(k.position) === i + 1 && Number(k.nonUnique) === Number(key !== 'PRIMARY') &&
        k.type === 'BTREE' && k.prefix === null)))) invalid();

    const foreign = await read('SELECT k.CONSTRAINT_NAME AS name, k.COLUMN_NAME AS col, k.REFERENCED_TABLE_NAME AS target, ' +
      'k.REFERENCED_COLUMN_NAME AS targetCol, k.REFERENCED_TABLE_SCHEMA=DATABASE() AS localTarget, r.DELETE_RULE AS onDelete, ' +
      'r.UPDATE_RULE AS onUpdate FROM information_schema.KEY_COLUMN_USAGE k JOIN information_schema.REFERENTIAL_CONSTRAINTS r ' +
      'ON r.CONSTRAINT_SCHEMA=k.CONSTRAINT_SCHEMA AND r.TABLE_NAME=k.TABLE_NAME AND r.CONSTRAINT_NAME=k.CONSTRAINT_NAME ' +
      'WHERE k.TABLE_SCHEMA=DATABASE() AND k.TABLE_NAME=?');
    for (const f of foreign) {
      const key = table.foreign?.[f.name];
      if (!key || key[0] !== f.col || key[1] !== f.target || key[2] !== f.targetCol || !Number(f.localTarget) ||
          f.onDelete !== 'CASCADE' || f.onUpdate !== 'NO ACTION' || foreign.filter(k => k.name === f.name).length !== 1) invalid();
    }
    Object.keys(table.foreign ?? {}).forEach((key, i) => expect(ddl[i + 1], !foreign.some(f => f.name === key)));
    const extra = await read('SELECT CONSTRAINT_NAME FROM information_schema.TABLE_CONSTRAINTS ' +
      "WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND CONSTRAINT_TYPE NOT IN ('PRIMARY KEY','UNIQUE','FOREIGN KEY')");
    if (extra.length) invalid();
  }
}
