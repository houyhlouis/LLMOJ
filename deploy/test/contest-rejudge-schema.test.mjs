import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { CONTEST_REJUDGE_SQL, validateContestRejudgeSchema } from '../contest-rejudge-schema.mjs';
import { validateQueries } from '../upgrade-schema.mjs';

async function fixture() {
  const backend = createRequire(new URL('../../apps/backend/package.json', import.meta.url));
  backend('reflect-metadata');
  const { DataSource, Table, TableForeignKey } = backend('typeorm');
  const ds = new DataSource({ type: 'mariadb', database: 'llmoj_test_schema',
    entities: [fileURLToPath(new URL('../../apps/backend/dist/**/*.entity.js', import.meta.url))] });
  await ds.buildMetadatas();
  const runner = ds.createQueryRunner(), tables = {}, ddl = [];
  for (const name of ['contest_rejudge_batch', 'contest_rejudge_item']) {
    const meta = ds.getMetadata(name), table = Table.create(meta, ds.driver);
    ddl.push(runner.createTableSql(table, false), ...meta.foreignKeys.map(fk =>
      runner.createForeignKeySql(table, TableForeignKey.create(fk, ds.driver))));
    tables[name] = {
      TABLES: [{ type: 'BASE TABLE', engine: 'InnoDB', collation: 'utf8mb4_unicode_ci' }],
      COLUMNS: table.columns.map(c => ({name: c.name, type: c.type === 'int' ? 'int(11)' :
        c.type + (c.length ? '(' + c.length + ')' : c.precision ? '(' + c.precision + ')' : ''),
        nullable: c.isNullable ? 'YES' : 'NO', initial: c.isNullable ? 'NULL' : null, extra: c.isGenerated ? 'auto_increment' : '',
        collation: /char|text/.test(c.type) ? 'utf8mb4_unicode_ci' : null, comment: ''})),
      STATISTICS: [...table.indices, {name:'PRIMARY', isUnique:true, columnNames:table.primaryColumns.map(c => c.name)}]
        .flatMap(k => k.columnNames.map((col,i) => ({name:k.name, position:i+1, col, nonUnique:Number(!k.isUnique), prefix:null, type:'BTREE'}))),
      KEY_COLUMN_USAGE: meta.foreignKeys.map(f => ({name:f.name, col:f.columnNames[0], target:f.referencedTablePath,
        targetCol:'id', localTarget:1, onDelete:'CASCADE', onUpdate:'NO ACTION'}))
    };
  }
  const db = {query: async (sql, [name]) => tables[name]?.[sql.match(/FROM information_schema\.(\w+)/)[1]] ?? []};
  return { ddl, tables, db };
}

test('compiled rejudge entities generate only the reviewed additive SQL, including cascading foreign keys', async () => {
  const { ddl } = await fixture();
  assert.deepEqual(validateQueries(ddl), CONTEST_REJUDGE_SQL);
  for (const bad of [ddl[0].query.replace('UNIQUE INDEX', 'INDEX'), ddl[1].query.replace('CASCADE', 'RESTRICT')])
    assert.throws(() => validateQueries([bad]), /compatibility contract/);
});

test('empty, partially migrated and complete rejudge schemas accept only outstanding DDL', async () => {
  const { db,tables } = await fixture();
  await validateContestRejudgeSchema(db, []);
  const [batch,fk,item,itemFk] = CONTEST_REJUDGE_SQL;
  tables.contest_rejudge_batch.KEY_COLUMN_USAGE = [];
  delete tables.contest_rejudge_item;
  await validateContestRejudgeSchema(db, [fk,item,itemFk]);
  await assert.rejects(validateContestRejudgeSchema(db, [item,itemFk]), /addition/);
  delete tables.contest_rejudge_batch;
  await validateContestRejudgeSchema(db, [batch,fk,item,itemFk]);
  await assert.rejects(validateContestRejudgeSchema(db, [...CONTEST_REJUDGE_SQL,fk]), /addition/);
});

test('unexpected existing rejudge storage, column, index and foreign key metadata is refused', async () => {
  const { db,tables } = await fixture(), original = tables.contest_rejudge_item;
  for (const change of [t => t.TABLES[0].engine = 'MyISAM', t => t.COLUMNS[1].type = 'bigint(20)',
    t => t.TABLE_CONSTRAINTS = [{CONSTRAINT_NAME: 'unknown_check'}], t => t.COLUMNS[1].initial = '2', t => t.STATISTICS[0].nonUnique = 1, t => t.KEY_COLUMN_USAGE[0].onDelete = 'SET NULL']) {
    tables.contest_rejudge_item = structuredClone(original);
    change(tables.contest_rejudge_item);
    await assert.rejects(validateContestRejudgeSchema(db, []), /Unsupported existing contest_rejudge_item/);
  }
});
