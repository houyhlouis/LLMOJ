import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { REVIEW_PUBLICATION_SQL, REVIEW_TABLES, validateReviewPublicationSchema } from '../review-publication-schema.mjs';
import { validateQueries } from '../upgrade-schema.mjs';

async function entities() {
  const require = createRequire(new URL('../../apps/backend/package.json', import.meta.url));
  require('reflect-metadata');
  const { DataSource, Table, TableForeignKey } = require('typeorm');
  const source = new DataSource({ type: 'mariadb', database: 'llmoj_test_schema',
    entities: [fileURLToPath(new URL('../../apps/backend/dist/**/*.entity.js', import.meta.url))] });
  await source.buildMetadatas();
  const runner = source.createQueryRunner(), ddl = [], tables = {};
  for (const name of REVIEW_TABLES) {
    const meta = source.getMetadata(name), table = Table.create(meta, source.driver);
    ddl.push(runner.createTableSql(table, false), ...meta.foreignKeys.map(fk =>
      runner.createForeignKeySql(table, TableForeignKey.create(fk, source.driver))));
    tables[name] = {
      TABLES: [{ type: 'BASE TABLE', engine: 'InnoDB', collation: 'utf8mb4_unicode_ci' }],
      COLUMNS: table.columns.map(c => ({ name: c.name,
        type: ({ int: 'int(11)', bigint: 'bigint(20)', tinyint: 'tinyint(4)' })[c.type] ??
          c.type + (c.length ? '(' + c.length + ')' : c.precision ? '(' + c.precision + ')' : ''),
        nullable: c.isNullable ? 'YES' : 'NO', initial: c.isNullable ? 'NULL' : null,
        extra: c.isGenerated ? 'auto_increment' : '', collation: /char|text/.test(c.type) ? 'utf8mb4_unicode_ci' : null, comment: '' })),
      STATISTICS: [...table.indices, { name: 'PRIMARY', isUnique: true, columnNames: table.primaryColumns.map(c => c.name) }]
        .flatMap(k => k.columnNames.map((col, i) => ({ name: k.name, position: i + 1, col, nonUnique: Number(!k.isUnique), prefix: null, type: 'BTREE' }))),
      KEY_COLUMN_USAGE: meta.foreignKeys.map(f => ({ name: f.name, col: f.columnNames[0], target: f.referencedTablePath,
        targetCol: f.referencedColumnNames[0], localTarget: 1, onDelete: f.onDelete, onUpdate: f.onUpdate })),
      TABLE_CONSTRAINTS: []
    };
  }
  return { ddl, tables, db: { query: async (sql, [name]) => tables[name]?.[sql.match(/FROM information_schema\.(\w+)/)[1]] ?? [] } };
}

test('compiled review entities produce exactly the frozen SQL for new installations and upgrades', async () => {
  const { ddl, db } = await entities();
  assert.deepEqual(validateQueries(ddl).sort(), [...REVIEW_PUBLICATION_SQL].sort());
  for (const change of [ddl[0].query.replace('varchar(12)', 'varchar(15)'),
    ddl.find(q => q.query.includes('ON DELETE CASCADE')).query.replace('CASCADE', 'SET NULL')])
    assert.throws(() => validateQueries([change]), /compatibility contract/);
  await validateReviewPublicationSchema(db, []);
});

test('interrupted migrations can resume at every table and foreign key, while duplicate or missing DDL is refused', async () => {
  const { tables, ddl, db } = await entities();
  const remaining = [];
  for (const q of ddl.reverse()) {
    const [, kind, name] = /^(CREATE|ALTER) TABLE `(\w+)`/.exec(q.query);
    if (kind === 'CREATE') delete tables[name];
    else {
      const fk = /ADD CONSTRAINT `(\w+)`/.exec(q.query)[1];
      tables[name].KEY_COLUMN_USAGE = tables[name].KEY_COLUMN_USAGE.filter(row => row.name !== fk);
    }
    remaining.push(q);
    await validateReviewPublicationSchema(db, remaining);
    await assert.rejects(validateReviewPublicationSchema(db, [...remaining, q]), /addition/);
    await assert.rejects(validateReviewPublicationSchema(db, remaining.slice(0, -1)), /addition/);
  }
});

test('full metadata, including existing keys, even without proposed DDL, is checked', async () => {
  const { db, tables } = await entities();
  for (const name of REVIEW_TABLES) {
    const original = tables[name];
    for (const corrupt of [
      t => t.TABLES[0].engine = 'MyISAM', t => t.COLUMNS[0].initial = '0', t => t.COLUMNS.pop(),
      t => t.STATISTICS[0].prefix = 1, t => t.KEY_COLUMN_USAGE.push({ name: 'unexpected' }),
      t => t.TABLE_CONSTRAINTS.push({ CONSTRAINT_NAME: 'unexpected' })
    ]) {
      tables[name] = structuredClone(original);
      corrupt(tables[name]);
      await assert.rejects(validateReviewPublicationSchema(db, []), /Unsupported existing/);
    }
    tables[name] = original;
    for (const fk of original.KEY_COLUMN_USAGE) {
      const target = fk.targetCol;
      fk.targetCol = 'unrelatedColumn';
      await assert.rejects(validateReviewPublicationSchema(db, []), /Unsupported existing/);
      fk.targetCol = target;
    }
  }
});
