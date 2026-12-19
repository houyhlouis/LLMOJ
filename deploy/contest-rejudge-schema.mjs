// The same two DDL statements per entity on fresh creation and on a resumable, additive upgrade.
const tables = [
  {
    name: 'contest_rejudge_batch',
    columns: {
      id: 'int NOT NULL AUTO_INCREMENT', operationId: 'char(36) NOT NULL', contestId: 'int NOT NULL',
      operatorId: 'int NOT NULL', operatorName: 'varchar(24) NOT NULL', actingOperatorId: 'int NOT NULL',
      selection: 'longtext NULL', pins: 'longtext NOT NULL', cutoff: 'int NOT NULL', state: 'varchar(12) NOT NULL', reason: 'varchar(40) NULL',
      createdAt: 'datetime(3) NOT NULL', finishedAt: 'datetime(3) NULL', workAfter: 'datetime(3) NULL',
      leaseToken: 'char(36) NULL'
    },
    indexes: [
      ['INDEX', 'IDX_rejudge_schedule', ['workAfter', 'id']], ['INDEX', 'IDX_rejudge_contest', ['contestId', 'id']],
      ['UNIQUE INDEX', 'IDX_rejudge_operation', ['operationId']], ['PRIMARY KEY', 'PRIMARY', ['id']]
    ],
    foreign: ['FK_rejudge_contest', 'contestId', 'contest']
  },
  {
    name: 'contest_rejudge_item',
    columns: {
      batchId: 'int NOT NULL', submissionId: 'int NOT NULL', submitterId: 'int NOT NULL', problemId: 'int NOT NULL',
      dataVersionId: 'int NULL', status: 'varchar(12) NOT NULL', reason: 'varchar(40) NULL', taskId: 'char(36) NULL',
      finishedAt: 'datetime(3) NULL'
    },
    indexes: [
      ['UNIQUE INDEX', 'IDX_rejudge_task', ['taskId']], ['INDEX', 'IDX_rejudge_pin', ['dataVersionId', 'status']],
      ['INDEX', 'IDX_rejudge_work', ['batchId', 'status', 'submissionId']], ['PRIMARY KEY', 'PRIMARY', ['batchId', 'submissionId']]
    ],
    foreign: ['FK_rejudge_item_batch', 'batchId', 'contest_rejudge_batch']
  }
];
const quote = name => '`' + name + '`';
const statements = ({ name, columns, indexes, foreign: [fk, column, target] }) => [
  'CREATE TABLE ' + quote(name) + ' (' + [
    ...Object.entries(columns).map(([field, definition]) => quote(field) + ' ' + definition),
    ...indexes.map(([type, key, parts]) =>
      type + (type === 'PRIMARY KEY' ? '' : ' ' + quote(key)) + ' (' + parts.map(quote).join(', ') + ')')
  ].join(', ') + ') ENGINE=InnoDB',
  'ALTER TABLE ' + quote(name) + ' ADD CONSTRAINT ' + quote(fk) + ' FOREIGN KEY (' + quote(column) +
    ') REFERENCES ' + quote(target) + '(`id`) ON DELETE CASCADE ON UPDATE NO ACTION'
];
export const CONTEST_REJUDGE_SQL = Object.freeze(tables.flatMap(statements));

export async function validateContestRejudgeSchema(db, queries, ErrorType = Error) {
  const sql = queries.map(q => typeof q === 'string' ? q : q.query);
  for (const table of tables) {
    const [create, constraint] = statements(table);
    const expect = (statement, missing) => {
      if (sql.filter(q => q === statement).length !== Number(missing))
        throw new ErrorType('Rejudge addition does not match existing ' + table.name);
    };
    const invalid = () => { throw new ErrorType('Unsupported existing ' + table.name + ' schema'); };
    const data = await db.query('SELECT TABLE_TYPE AS type, ENGINE AS engine, TABLE_COLLATION AS collation ' +
      'FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?', [table.name]);
    expect(create, !data.length);
    if (!data.length) {
      expect(constraint, true);
      continue;
    }
    if (data.length !== 1 || data[0].type !== 'BASE TABLE' || data[0].engine !== 'InnoDB' ||
        data[0].collation !== 'utf8mb4_unicode_ci') invalid();
    const fields = await db.query('SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, ' +
      'COLUMN_DEFAULT AS initial, EXTRA AS extra, COLLATION_NAME AS collation, COLUMN_COMMENT AS comment ' +
      'FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? ORDER BY ORDINAL_POSITION', [table.name]);
    if (fields.length !== Object.keys(table.columns).length || fields.some((f, i) => {
      const [name, definition] = Object.entries(table.columns)[i];
      const [type] = definition.split(' ');
      const nullable = !definition.includes('NOT NULL');
      return f.name !== name || type !== f.type.replace(/^int\(11\)$/, 'int') || f.nullable !== (nullable ? 'YES' : 'NO') ||
        !(f.initial === null || (nullable && f.initial === 'NULL')) || f.extra !== (definition.includes('AUTO_INCREMENT') ? 'auto_increment' : '') ||
        f.collation !== (/char|text/.test(type) ? 'utf8mb4_unicode_ci' : null) || f.comment !== '';
    })) invalid();
    const keys = await db.query('SELECT INDEX_NAME AS name, SEQ_IN_INDEX AS position, COLUMN_NAME AS col, ' +
      'NON_UNIQUE AS nonUnique, SUB_PART AS prefix, INDEX_TYPE AS type FROM information_schema.STATISTICS ' +
      'WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?', [table.name]);
    if (keys.length !== table.indexes.reduce((sum, [, , parts]) => sum + parts.length, 0) ||
        table.indexes.some(([type, key, parts]) => parts.some((part, i) => !keys.some(k =>
          k.name === key && Number(k.position) === i + 1 && k.col === part && Number(k.nonUnique) === Number(type === 'INDEX') &&
          k.prefix === null && k.type === 'BTREE')))) invalid();
    const foreign = await db.query('SELECT k.CONSTRAINT_NAME AS name, k.COLUMN_NAME AS col, k.REFERENCED_TABLE_NAME AS target, ' +
      'k.REFERENCED_COLUMN_NAME AS targetCol, k.REFERENCED_TABLE_SCHEMA=DATABASE() AS localTarget, r.DELETE_RULE AS onDelete, ' +
      'r.UPDATE_RULE AS onUpdate FROM information_schema.KEY_COLUMN_USAGE k JOIN information_schema.REFERENTIAL_CONSTRAINTS r ' +
      'ON r.CONSTRAINT_SCHEMA=k.CONSTRAINT_SCHEMA AND r.TABLE_NAME=k.TABLE_NAME AND r.CONSTRAINT_NAME=k.CONSTRAINT_NAME ' +
      'WHERE k.TABLE_SCHEMA=DATABASE() AND k.TABLE_NAME=?', [table.name]);
    if (foreign.length > 1 || foreign.some(f => f.name !== table.foreign[0] || f.col !== table.foreign[1] ||
        f.target !== table.foreign[2] || f.targetCol !== 'id' || !Number(f.localTarget) ||
        f.onDelete !== 'CASCADE' || f.onUpdate !== 'NO ACTION')) invalid();
    const extra = await db.query('SELECT CONSTRAINT_NAME FROM information_schema.TABLE_CONSTRAINTS ' +
      "WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND CONSTRAINT_TYPE NOT IN ('PRIMARY KEY','UNIQUE','FOREIGN KEY')", [table.name]);
    if (extra.length) invalid();
    expect(constraint, !foreign.length);
  }
}
