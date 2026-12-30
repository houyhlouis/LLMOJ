import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { ATTEMPT_ADD, ATTEMPT_SQL, CONTEST_SCORE_SQL as ddl, validateContestScoreSchema as validate } from '../contest-score-schema.mjs';
import { validateQueries } from '../upgrade-schema.mjs';

const backend = createRequire(new URL('../../apps/backend/package.json', import.meta.url));
backend('reflect-metadata');
const { DataSource, Table, TableForeignKey } = backend('typeorm');
const ds = new DataSource({ type: 'mariadb', database: 'llmoj_test_schema',
  entities: [fileURLToPath(new URL('../../apps/backend/dist/**/*.entity.js', import.meta.url))] });
await ds.buildMetadatas();
const runner = ds.createQueryRunner();
const tables = ddl.filter(q => q.startsWith('CREATE')).map(sql => Table.create(ds.getMetadata(sql.split('`')[1]), ds.driver));
const generated = tables.map(table => runner.createTableSql(table, false));
for (const table of tables) {
  for (const key of ds.getMetadata(table.name).foreignKeys)
    generated.push(runner.createForeignKeySql(table, TableForeignKey.create(key, ds.driver)));
}

test('the exact projection DDL matches TypeORM, including cascading removal', () => {
  assert.deepEqual(generated.map(q => q.query), ddl);
  assert.deepEqual(validateQueries(generated), ddl);
  for (const sql of ddl)
    assert.throws(() => validateQueries([sql.replace('NOT NULL', 'NULL').replace('CASCADE', 'RESTRICT')]), /compatibility contract/);
});

const marker = { type:'datetime(3)', nullable:'YES', initial:'current_timestamp(3)', extra:'on update current_timestamp(3)', comment:'' };
function metadata(applied, drift, fields = [marker]) {
  return { query: async (sql, [name] = []) => {
    if(sql.includes("TABLE_NAME='submission_detail'")) return fields;
    const table = tables.find(t => t.name === name);
    if (!applied.some(q => q.startsWith('CREATE TABLE `' + name + '`'))) return [];
    const references = ds.getMetadata(table.name).foreignKeys.map(k => TableForeignKey.create(k, ds.driver)).filter(k => applied.some(q => q.includes(k.name)));
    let rows;
    if (sql.includes('.TABLES ')) rows = [{type:'BASE TABLE',engine:'InnoDB',collation:'utf8mb4_unicode_ci'}];
    else if (sql.includes('.COLUMNS ')) rows = table.columns.map(c => ({
      name:c.name,nullable:c.isNullable?'YES':'NO',initial:null,extra:'',comment:'',
      collation:/char|text/.test(c.type)?'utf8mb4_unicode_ci':null,
      type:c.type + (c.length ? '('+c.length+')' : c.precision ? '('+c.precision+')' : '')
    }));
    else if (sql.includes('.STATISTICS ')) rows = table.primaryColumns.map((c,i)=>({
      name:'PRIMARY',col:c.name,position:i+1,nonUnique:0,prefix:null,type:'BTREE'
    }));
    else if (sql.includes('.TABLE_CONSTRAINTS ')) rows = [{kind:'PRIMARY KEY'},...references.map(k=>({name:k.name,kind:'FOREIGN KEY'}))];
    else {
      assert.match(sql,/REFERENTIAL_CONSTRAINTS/);
      rows=references.map(k=>({name:k.name,col:k.columnNames[0],target:k.referencedTableName,ref:k.referencedColumnNames[0],
        localTarget:1,onDelete:'CASCADE',onUpdate:'NO ACTION'}));
    }
    drift?.(sql,rows);
    return rows;
  }};
}

test('the attempt marker invalidates on old inserts and updates, with instant DDL and no implicit repairs', async () => {
  const table = Table.create(ds.getMetadata('submission_detail'), ds.driver);
  const addition = 'ALTER TABLE `submission_detail` ADD ' + runner.buildCreateColumnSql(table.findColumnByName('scoreInvalidatedAt'),false,false);
  assert.equal(addition,ATTEMPT_ADD);
  assert.deepEqual(validateQueries([addition]),[ATTEMPT_SQL]);
  await validate(metadata(ddl,null,[]),[ATTEMPT_SQL]);
  await assert.rejects(validate(metadata(ddl,null,[]),[]),/submission_detail/);
  for (const change of [{nullable:'NO'},{extra:''},{initial:null},{type:'datetime'}]) {
    await assert.rejects(validate(metadata(ddl,null,[{...marker,...change}]),[]),/submission_detail/);
  }
});

test('every interrupted prefix resumes and unknown metadata fails closed', async () => {
  for (let i=0;i<=ddl.length;i++) {
    const db = metadata(ddl.slice(0,i));
    await validate(db,ddl.slice(i));
    await assert.rejects(validate(db,[...ddl.slice(i),ddl[0]]),/Unsupported/);
    if (i<ddl.length) await assert.rejects(validate(db,ddl.slice(i+1)),/Unsupported/);
  }
  for (const [section, change] of [['TABLES',{engine:'MyISAM'}],['COLUMNS',{type:'blob'}],
    ['STATISTICS',{prefix:2}],['REFERENTIAL_CONSTRAINTS',{onDelete:'RESTRICT'}]]) {
    await assert.rejects(validate(metadata(ddl,(sql,rows)=>{
      if (sql.includes(section)) Object.assign(rows[0],change);
    }), []),/Unsupported/);
  }
});
