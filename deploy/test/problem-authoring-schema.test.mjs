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

test('active judging data has exact additive DDL and only the expected invalidation triggers', async () => {
  const { JUDGING_SQL, JUDGING_TRIGGERS, missingJudgingGuards, validateJudgingSchema } = await import('../judging-schema.mjs');
  const backend = createRequire(new URL('../../apps/backend/package.json', import.meta.url));
  backend('reflect-metadata');
  const { DataSource, Table, TableForeignKey } = backend('typeorm');
  const ds = new DataSource({type:'mariadb',database:'llmoj_test_authoring',
    entities:[fileURLToPath(new URL('../../apps/backend/dist/**/*.entity.js', import.meta.url))]});
  await ds.buildMetadatas();
  const meta = ds.getMetadata('problem_active_data'), runner=ds.createQueryRunner(), table=Table.create(meta,ds.driver);
  const ddl=[runner.createTableSql(table,false),...meta.foreignKeys.map(key =>
    runner.createForeignKeySql(table,TableForeignKey.create(key,ds.driver)))];
  const current = Table.create(ds.getMetadata('submission'),ds.driver);
  const old = current.clone();
  const names = ['judgePriority','judgePriorityTaskId'];
  for (const name of names) old.removeColumn(old.findColumnByName(name));
  runner.enableSqlMemory();
  for (const name of names) await runner.addColumn(old,current.findColumnByName(name));
  const jobs = Table.create(ds.getMetadata('judge_job'),ds.driver);
  const { JUDGE_JOB_CREATE_SQL } = await import('../judge-queue-schema.mjs');
  assert.equal(runner.createTableSql(jobs,false).query,JUDGE_JOB_CREATE_SQL);
  const legacy = jobs.clone();
  const requirements = jobs.findColumnByName('requirements');
  assert.ok(requirements);
  legacy.removeColumn(legacy.findColumnByName('requirements'));
  await runner.addColumn(legacy,requirements);
  ddl.push(...runner.getMemorySql().upQueries);
  const add = 'ALTER TABLE `judge_job` ADD `requirements` varchar(255) NULL';
  assert.equal(ddl.at(-1).query,add);
  const { classifySchemaQueries } = backend('./dist/database/schema-compatibility.js');
  assert.deepEqual(classifySchemaQueries(['ALTER TABLE `judge_job` DROP COLUMN `requirements`']),
    {missing:[], changed:[], extra:['column judge_job.requirements']});
  assert.deepEqual(classifySchemaQueries([add]), {missing:['column judge_job.requirements'], changed:[], extra:[]});
  assert.deepEqual(validateQueries([add]),[add + ', ALGORITHM=INSTANT']);
  for(const sql of [add.replace('255','128'),add.replace('NULL','NOT NULL'),add + ', ALGORITHM=COPY'])
    assert.throws(()=>validateQueries([sql]));
  assert.deepEqual(validateQueries(ddl),JUDGING_SQL);
  assert.deepEqual(validateQueries(JUDGING_TRIGGERS),JUDGING_TRIGGERS);
  for(const sql of [JUDGING_SQL[0].replace('bigint','int'),JUDGING_SQL[1].replace('CASCADE','RESTRICT'),
    JUDGING_TRIGGERS[0].replace('AFTER','BEFORE')])assert.throws(()=>validateQueries([sql]));
  const guards=JUDGING_TRIGGERS.map(sql=>{
    const [,name,evt,tbl,body]=sql.match(/^CREATE TRIGGER (\w+) AFTER (\w+) ON (\w+) FOR EACH ROW (.*)$/);
    return {name,evt,tbl,body,timing:'AFTER'};
  });
  assert.equal(guards.length,10);
  assert.deepEqual(await missingJudgingGuards({query:async()=>guards.slice(1)}),[JUDGING_TRIGGERS[0]]);
  for(const drift of [{body:'SELECT 1'},{timing:'BEFORE'},{name:'custom'},{evt:'DELETE'},{tbl:'submission'}])
    await assert.rejects(missingJudgingGuards({query:async()=>[{...guards[0],...drift}]}),/Unsupported/);
  const rights={logging:0,trusted:0,allowed:1,privileged:0};
  const empty={query:async sql=>sql.includes('USER_PRIVILEGES')?[rights]:[]};
  await validateJudgingSchema(empty,[...JUDGING_SQL,...JUDGING_TRIGGERS]);
  await assert.rejects(validateJudgingSchema(empty,JUDGING_SQL),/addition/);
  const column={name:'judgePriority',type:'double',nullable:'YES',initial:'NULL',extra:'',collation:null,idx:'',comment:''};
  const partial=(field,job)=>({query:async sql=>sql.includes("TABLE_NAME='judge_job'")?(job?[job]:[]):
    sql.includes('information_schema.COLUMNS')?[field]:empty.query(sql)});
  const plan=[JUDGING_SQL[0],JUDGING_SQL[1],JUDGING_SQL[3],...JUDGING_TRIGGERS];
  const job={...column,name:'requirements',type:'varchar(255)',collation:'utf8mb4_unicode_ci'};
  await validateJudgingSchema(partial(column,job),plan);
  await validateJudgingSchema(partial(column),[...plan,JUDGE_JOB_CREATE_SQL]);
  await assert.rejects(validateJudgingSchema(partial(column),plan),/addition/);
  await assert.rejects(validateJudgingSchema(partial(column,job),[...plan,JUDGING_SQL.at(-1)]),/addition/);
  plan.push(JUDGING_SQL.at(-1));
  await validateJudgingSchema(partial(column),plan);
  await assert.rejects(validateJudgingSchema(partial(column),[...plan,JUDGING_SQL.at(-1)]),/addition/);
  for(const drift of [{type:'varchar(32)'},{nullable:'NO'},{idx:'MUL'},{initial:'0'},{collation:'utf8mb4_bin'},{comment:'custom'}])
    await assert.rejects(validateJudgingSchema(partial(column,{...job,...drift}),plan),/Unsupported/);
  for(const drift of [{type:'float'},{nullable:'NO'},{idx:'MUL'},{initial:'0'},{name:'judgePriorityTaskId'}])
    await assert.rejects(validateJudgingSchema(partial({...column,...drift}),plan),/Unsupported/);
});

test('trigger preflight checks grants and logging before any DDL and permits an unguarded schema',async t=>{
  const {JUDGING_TRIGGERS, JUDGING_SQL, judgingGuardPlan, validateJudgingSchema}=await import('../judging-schema.mjs');
  const warning=t.mock.method(console,'error',()=>{});
  for(const [logging,trusted,privileged,allowed,enabled] of [
    [1,0,0,1,false],[1,1,0,1,true],[1,0,1,1,true],[0,0,0,1,true],[0,0,0,0,false]
  ]){
    const db={query:async sql=>{
      assert.match(sql,/^SELECT/);
      return sql.includes('USER_PRIVILEGES')?[{logging,trusted,privileged,allowed}]:[];
    }};
    const plan=await judgingGuardPlan(db);
    assert.deepEqual(plan.create,enabled?JUDGING_TRIGGERS:[]);
    if(!enabled)await validateJudgingSchema(db,JUDGING_SQL,Error,plan);
  }
  assert.match(warning.mock.calls[0].arguments[0],/1419.*log_bin_trust_function_creators/);
  assert.match(warning.mock.calls[1].arguments[0],/TRIGGER privilege/);
});
