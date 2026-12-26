import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { PROBLEM_AUTHORING_SQL, validateProblemAuthoringSchema } from '../problem-authoring-schema.mjs';
import { validateQueries } from '../upgrade-schema.mjs';

test('the compiled statement revision entity produces the frozen MariaDB DDL without connecting', async () => {
  const backend = createRequire(new URL('../../apps/backend/package.json', import.meta.url));
  backend('reflect-metadata');
  const { DataSource, Table, TableForeignKey } = backend('typeorm');
  const ds = new DataSource({ type: 'mariadb', database: 'llmoj_test_authoring',
    entities: [fileURLToPath(new URL('../../apps/backend/dist/**/*.entity.js', import.meta.url))] });
  await ds.buildMetadatas();
  const meta = ds.getMetadata('problem_statement_revision');
  const runner = ds.createQueryRunner();
  const table = Table.create(meta, ds.driver);
  const ddl = [runner.createTableSql(table, false), ...meta.foreignKeys.map(key =>
    runner.createForeignKeySql(table, TableForeignKey.create(key, ds.driver)))];
  const problem = Table.create(ds.getMetadata('problem'), ds.driver);
  const historical = problem.clone();
  historical.removeColumn(historical.findColumnByName('privateTestData'));
  runner.enableSqlMemory();
  await runner.addColumn(historical, problem.findColumnByName('privateTestData'));
  ddl.push(...runner.getMemorySql().upQueries);
  const generated = ds.getMetadata('ai_generated_file');
  const stored = Table.create(generated, ds.driver);
  ddl.push(runner.createTableSql(stored, false), ...generated.foreignKeys.map(key =>
    runner.createForeignKeySql(stored, TableForeignKey.create(key, ds.driver))));
  assert.deepEqual(validateQueries(ddl), PROBLEM_AUTHORING_SQL);
  assert.throws(() => validateQueries([ddl[3].query.replace('char(64)', 'char(32)')]), /compatibility contract/);
  assert.throws(() => validateQueries([ddl[2].query.replace('tinyint', 'int')]), /compatibility contract/);
  assert.throws(() => validateQueries([ddl[0].query.replace('bigint', 'int')]), /compatibility contract/);
  assert.throws(() => validateQueries([ddl[1].query.replace('ON DELETE CASCADE', 'ON DELETE SET NULL')]), /compatibility contract/);
});

const table = {type: 'BASE TABLE', engine: 'InnoDB', collation: 'utf8mb4_unicode_ci'};
const columns = [['problemId','int(11)'], ['revision','bigint(20)'], ['digest','char(64)'], ['updatedAt','datetime(3)']]
  .map(([name,type])=>({name,type,nullable:'NO',initial:null,extra:'',comment:'',collation:name==='digest'?table.collation:null}));
const primary = {name:'PRIMARY', col:'problemId',nonUnique:0,type:'BTREE',prefix:null};
const fk = {name:'FK_problem_statement_revision_problem',col:'problemId',target:'problem',localTarget:1,
  targetColumn:'id',onDelete:'CASCADE',onUpdate:'NO ACTION'};
const classification = {name:'privateTestData',type:'tinyint(4)',nullable:'YES',initial:'NULL',extra:'',comment:'',collation:null};
function fixture({tables=[table], fields=columns, keys=[primary], foreign=[fk], extra=[], flag=[classification], generated={}}={}) {
  return { query: async (sql,args)=>{
    if (args[0] === 'problem') return sql.includes('information_schema.TABLES ') ? [table] : flag;
    if (args[0] === 'ai_generated_file') {
      if (sql.includes('information_schema.TABLES ')) return generated.tables || [table];
      if (sql.includes('information_schema.COLUMNS ')) return generated.fields || [columns[0],{...columns[2],name:'sha256'}];
      if (sql.includes('information_schema.STATISTICS ')) return generated.keys || [primary,{...primary,col:'sha256'}];
      const fkRows = generated.foreign || [{...fk,name:'FK_ai_generated_file_problem'}];
      if (sql.includes('information_schema.TABLE_CONSTRAINTS ')) return [{kind:'PRIMARY KEY'},...fkRows.map(()=>({kind:'FOREIGN KEY'}))];
      assert.match(sql,/REFERENTIAL_CONSTRAINTS/);
      return fkRows;
    }
    assert.deepEqual(args,['problem_statement_revision']);
    if(sql.includes('information_schema.TABLES ')) return tables;
    if(sql.includes('information_schema.COLUMNS ')) return fields;
    if(sql.includes('information_schema.STATISTICS ')) return keys;
    if(sql.includes('information_schema.TABLE_CONSTRAINTS ')) return [{kind:'PRIMARY KEY'},...foreign.map(()=>({kind:'FOREIGN KEY'})),...extra];
    assert.match(sql,/REFERENTIAL_CONSTRAINTS/);
    return foreign;
  }};
}

test('statement upgrade can resume after CREATE and is a no-op after ADD CONSTRAINT',async()=>{
  await validateProblemAuthoringSchema(fixture({tables:[],flag:[],generated:{tables:[]}}),PROBLEM_AUTHORING_SQL);
  await validateProblemAuthoringSchema(fixture({tables:[]}),PROBLEM_AUTHORING_SQL.slice(0,2));
  await validateProblemAuthoringSchema(fixture({flag:[]}),PROBLEM_AUTHORING_SQL.slice(2,3));
  await assert.rejects(validateProblemAuthoringSchema(fixture({flag:[]}),[]),/addition/);
  await validateProblemAuthoringSchema(fixture({foreign:[]}),[{query:PROBLEM_AUTHORING_SQL[1]}]);
  await validateProblemAuthoringSchema(fixture(),[]);
  for(const sql of [[],PROBLEM_AUTHORING_SQL.slice(0,1),[...PROBLEM_AUTHORING_SQL,PROBLEM_AUTHORING_SQL[1]]])
    await assert.rejects(validateProblemAuthoringSchema(fixture({tables:[]}),sql),/addition/);
  await assert.rejects(validateProblemAuthoringSchema(fixture(),PROBLEM_AUTHORING_SQL),/addition/);
});

test('generated content history requires the exact primary key and resumes after the table alone',async()=>{
  await validateProblemAuthoringSchema(fixture({generated:{tables:[]}}),PROBLEM_AUTHORING_SQL.slice(3));
  await validateProblemAuthoringSchema(fixture({generated:{foreign:[]}}),PROBLEM_AUTHORING_SQL.slice(4));
  for(const generated of [{tables:[]},{foreign:[]}])
    await assert.rejects(validateProblemAuthoringSchema(fixture({generated}),[]),/addition/);
  for(const generated of [{fields:columns},{keys:[primary]},{keys:[{...primary,col:'sha256'},primary]},{foreign:[fk]}])
    await assert.rejects(validateProblemAuthoringSchema(fixture({generated}),[]),/Unsupported/);
});

test('statement upgrade refuses drift in the table, columns, primary key or relationship',async()=>{
  for (const drift of [{type:'int'}, {initial:'0'}, {nullable:'NO'}, {extra:'VIRTUAL GENERATED'}, {name:'privatetestdata'}])
    await assert.rejects(validateProblemAuthoringSchema(fixture({flag:[{...classification,...drift}]}),[]),/Unsupported/);
  for(const input of [{tables:[{...table,engine:'MyISAM'}]},{fields:columns.slice(1)},
    {fields:columns.map(c=>({...c,initial:'0'}))},{keys:[{...primary,prefix:1}]},{extra:[{kind:'CHECK'}]},
    {foreign:[{...fk,onDelete:'RESTRICT'}]},{foreign:[{...fk,localTarget:0}]},{foreign:[{...fk,targetColumn:'other'}]}])
    await assert.rejects(validateProblemAuthoringSchema(fixture(input),[]),/Unsupported/);
});
