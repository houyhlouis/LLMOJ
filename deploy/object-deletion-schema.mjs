// Each CREATE is independently resumable after MariaDB autocommits it.
const tables = {
  object_deletion: {
    columns: {
      storage: 'varchar(32)', uuid: 'char(36)', objectName: 'varchar(1024)', expectedDigest: 'char(64) NULL',
      requestedAt: 'datetime(3)', nextEligibleAt: 'datetime(3)', attempt: 'int', leaseUntil: 'datetime(3) NULL',
      fence: 'bigint', errorCode: 'varchar(64) NULL', completedAt: 'datetime(3) NULL'
    },
    indexes: {
      IDX_object_deletion_lease: ['leaseUntil'],
      IDX_object_deletion_due: ['completedAt', 'nextEligibleAt'],
      PRIMARY: ['storage', 'uuid']
    }
  },
  file_pin: {
    columns: { uuid: 'char(36)', kind: 'varchar(32)', holderHash: 'char(64)', createdAt: 'datetime(3)', expiresAt: 'datetime(3) NULL' },
    indexes: {
      IDX_file_pin_expiry: ['expiresAt'],
      IDX_file_pin_holder: ['kind', 'holderHash'],
      PRIMARY: ['uuid', 'kind', 'holderHash']
    }
  }
};
const quoted = name => '`' + name + '`';
const ddl = table => {
  const { columns, indexes } = tables[table];
  const fields = Object.entries(columns).map(([name, type]) =>
    quoted(name) + ' ' + type + (type.endsWith(' NULL') ? '' : ' NOT NULL'));
  for (const [index, names] of Object.entries(indexes))
    fields.push((index === 'PRIMARY' ? 'PRIMARY KEY' : 'INDEX ' + quoted(index)) + ' (' + names.map(quoted).join(', ') + ')');
  return 'CREATE TABLE ' + quoted(table) + ' (' + fields.join(', ') + ') ENGINE=InnoDB';
};
export const OBJECT_DELETION_SQL = Object.freeze(Object.keys(tables).map(ddl));

export async function validateObjectDeletionSchema(db, queries, ErrorType = Error) {
  const sql = queries.map(q => typeof q === 'string' ? q : q.query);
  for (const [name, { columns, indexes }] of Object.entries(tables)) {
    const assert = ok => { if (!ok) throw new ErrorType('Unsupported storage schema for ' + name); };
    const read = query => db.query(query + ' WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?', [name]);
    const table = await read('SELECT TABLE_TYPE AS type, ENGINE AS engine, TABLE_COLLATION AS collation FROM information_schema.TABLES');
    assert(sql.filter(q => q === ddl(name)).length === Number(!table.length));
    if (!table.length) continue;
    assert(table.length === 1 && table[0].type === 'BASE TABLE' && table[0].engine === 'InnoDB' &&
      table[0].collation === 'utf8mb4_unicode_ci');
    const fields = await read('SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS initial, ' +
      'EXTRA AS extra, COLLATION_NAME AS collation, COLUMN_COMMENT AS comment FROM information_schema.COLUMNS');
    assert(fields.length === Object.keys(columns).length && new Set(fields.map(f => f.name)).size === fields.length &&
      fields.every(f => columns[f.name] === f.type.replace(/^(bigint|int)\(\d+\)$/, '$1') + (f.nullable === 'YES' ? ' NULL' : '') &&
        (f.initial === null || (f.nullable === 'YES' && f.initial === 'NULL')) && !f.extra && !f.comment &&
        f.collation === (/char/.test(f.type) ? 'utf8mb4_unicode_ci' : null)));
    const keys = await read('SELECT INDEX_NAME AS name, SEQ_IN_INDEX AS position, COLUMN_NAME AS col, NON_UNIQUE AS nonUnique, ' +
      'SUB_PART AS prefix, INDEX_TYPE AS type FROM information_schema.STATISTICS');
    assert(keys.length === Object.values(indexes).flat().length && new Set(keys.map(k => k.name + ':' + k.position)).size === keys.length &&
      keys.every(k => indexes[k.name]?.[k.position-1] === k.col && Number(k.nonUnique) === Number(k.name !== 'PRIMARY') &&
        k.prefix === null && k.type === 'BTREE'));
    const rules = await read('SELECT CONSTRAINT_TYPE AS kind FROM information_schema.TABLE_CONSTRAINTS');
    assert(rules.length === 1 && rules[0].kind === 'PRIMARY KEY');
  }
}
