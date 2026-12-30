import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { SUBMISSION_INTEGRITY_SQL as ddl, validateSubmissionIntegritySchema as validate } from '../submission-integrity-schema.mjs';
import { SchemaCompatibilityError, validateQueries } from '../upgrade-schema.mjs';

const backend = createRequire(new URL('../../apps/backend/package.json', import.meta.url));
backend('reflect-metadata');
const { DataSource, Table } = backend('typeorm');
const ds = new DataSource({ type: 'mariadb', database: 'llmoj_test_schema',
  entities: [fileURLToPath(new URL('../../apps/backend/dist/**/*.entity.js', import.meta.url))] });
await ds.buildMetadatas();
const runner = ds.createQueryRunner();
const tables = ddl.map(sql => Table.create(ds.getMetadata(sql.split('`')[1]), ds.driver));

test('the exact additive statements match compiled MariaDB metadata', async () => {
  const generated = [];
  for (const table of tables) {
    if (table.name === 'problem') {
      runner.enableSqlMemory();
      await runner.addColumn(withoutArchive(table),
        table.findColumnByName('isArchived'));
      generated.push(...runner.getMemorySql().upQueries);
    } else generated.push(runner.createTableSql(table, false));
  }
  assert.deepEqual(generated.map(q => q.query), ddl);
  assert.deepEqual(validateQueries(generated), ddl);
  for (const sql of ddl) assert.throws(() => validateQueries([sql.replace('NOT NULL', 'NULL')]), SchemaCompatibilityError);
});

function withoutArchive(table) {
  const old = table.clone();
  old.removeColumn(old.findColumnByName('isArchived'));
  return old;
}

function metadata(absent = [], drift = () => {}) {
  return { query: async (sql, [name]) => {
    const table = tables.find(t => t.name === name);
    assert.ok(table, name);
    if (absent.includes(name) && !(name === 'problem' && sql.includes('.TABLES '))) return [];
    let rows;
    if (sql.includes('.TABLES ')) rows = [{ type: 'BASE TABLE', engine: 'InnoDB', collation: 'utf8mb4_unicode_ci' }];
    else if (sql.includes('.COLUMNS ')) rows = table.columns.filter(c => name !== 'problem' || c.name === 'isArchived').map(c => ({
      name: c.name, nullable: c.isNullable ? 'YES' : 'NO', initial: c.default ?? null, extra: c.isGenerated ? 'auto_increment' : '', comment: '',
      collation: c.type.includes('char') ? 'utf8mb4_unicode_ci' : null,
      type: c.type + (c.length ? '(' + c.length + ')' : c.precision ? '(' + c.precision + ')' : '') + (c.unsigned ? ' unsigned' : '')
    }));
    else if (sql.includes('.STATISTICS ')) rows = [{ name: 'PRIMARY', columnNames: table.primaryColumns.map(c => c.name) }, ...table.indices]
      .flatMap(index => index.columnNames.map((col, i) => ({ col, name: index.name, nonUnique: Number(index.name !== 'PRIMARY'),
        position: i + 1, type: 'BTREE', prefix: null })));
    else {
      assert.match(sql, /TABLE_CONSTRAINTS/);
      rows = [{ kind: 'PRIMARY KEY' }];
    }
    drift(name, sql, rows);
    return rows;
  }};
}

test('all partial upgrades resume with exactly the missing statements, drift fails closed', async () => {
  for (let mask = 0; mask < 2 ** ddl.length; mask++) {
    const missing = ddl.filter((_, i) => mask & (1 << i));
    const db = metadata(missing.map(sql => sql.split('`')[1]));
    await validate(db, missing);
    await assert.rejects(validate(db, [...missing, ddl[0]]), /Unsupported/);
    if (missing.length) await assert.rejects(validate(db, missing.slice(1)), /Unsupported/);
  }
  await assert.rejects(validate(metadata([], (name, sql, rows) => {
    if (name === 'contest_score_change' && sql.includes('.COLUMNS ')) rows.find(c => c.name === 'id').extra = '';
  }), []), /Unsupported/);
  for (const { name } of tables) {
    for (const [section, change] of [['TABLES', { engine: 'MyISAM' }], ['COLUMNS', { initial: '1' }],
      ['COLUMNS', { nullable: 'YES' }], ['COLUMNS', { type: 'blob' }], ['STATISTICS', { nonUnique: 1 }],
      ['TABLE_CONSTRAINTS', { kind: 'FOREIGN KEY' }]]) {
      if (name === 'problem' && !['TABLES', 'COLUMNS'].includes(section)) continue;
      await assert.rejects(validate(metadata([], (current, sql, rows) => {
        if (current === name && sql.includes('.' + section + ' ')) Object.assign(rows[0], change);
      }), []), /Unsupported/);
    }
  }
});

test('an existing contest change log adds only the optional owner', async () => {
  const { SCORE_OWNER_SQL } = await import('../contest-score-schema.mjs');
  const before = metadata([], (name, sql, rows) => {
    if (name === 'contest_score_change' && sql.includes('.COLUMNS ')) rows.splice(rows.findIndex(f => f.name === 'submitterId'), 1);
  });
  await validate(before, [SCORE_OWNER_SQL]);
  await assert.rejects(validate(before, []), /Unsupported/);
  assert.deepEqual(validateQueries([SCORE_OWNER_SQL]), [SCORE_OWNER_SQL]);
});
