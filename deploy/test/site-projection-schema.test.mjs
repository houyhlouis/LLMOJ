import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { OBJECT_DELETION_SQL, validateObjectDeletionSchema } from '../object-deletion-schema.mjs';
import { SITE_PROJECTION_SQL, validateSiteProjectionSchema } from '../site-projection-schema.mjs';
import { SchemaCompatibilityError, validateQueries } from '../upgrade-schema.mjs';

test('the built active task file entity has exactly the reviewed additive MariaDB DDL', async () => {
  const backend = createRequire(new URL('../../apps/backend/package.json', import.meta.url));
  backend('reflect-metadata');
  const { DataSource, Table } = backend('typeorm');
  const ds = new DataSource({ type: 'mariadb', database: 'llmoj_test_schema',
    entities: [fileURLToPath(new URL('../../apps/backend/dist/**/*.entity.js', import.meta.url))] });
  await ds.buildMetadatas();
  const inventory = JSON.parse(readFileSync(new URL('../backup-inventory.json', import.meta.url)));
  assert.deepEqual(Object.values(inventory.tables).flat().sort(), ds.entityMetadatas.map(t => t.tableName).sort());
  assert.ok(inventory.roots.every(row => ['restore','disposable'].includes(row.policy)));
  const ddl = ['active_task_file','site_operation'].map(table=>ds.createQueryRunner().createTableSql(Table.create(ds.getMetadata(table),ds.driver),false));
  assert.deepEqual(validateQueries(ddl), SITE_PROJECTION_SQL);
  const objects = ['object_deletion','file_pin'].map(name=>ds.createQueryRunner().createTableSql(Table.create(ds.getMetadata(name),ds.driver),false));
  assert.deepEqual(objects.map(q => q.query), OBJECT_DELETION_SQL);
  assert.deepEqual(validateQueries(objects), OBJECT_DELETION_SQL);
  for (const item of objects) assert.throws(() => validateQueries([item.query.replace('char(36)', 'varchar(36)')]), SchemaCompatibilityError);
  const empty = {query:async () => []};
  await validateObjectDeletionSchema(empty, objects);
  await assert.rejects(validateObjectDeletionSchema(empty, objects.slice(1)), /storage schema/);
  await assert.rejects(validateObjectDeletionSchema({query:async () => [{engine:'MyISAM'}]}, []), /storage schema/);
  for (const item of ddl) assert.throws(() => validateQueries([item.query.replace('char(36)', 'varchar(36)')]), SchemaCompatibilityError);
});

test('the task file upgrade resumes an absent table, leaves its exact metadata alone, refuses drift', async () => {
  const table = [{ type: 'BASE TABLE', engine: 'InnoDB', collation: 'utf8mb4_unicode_ci' }];
  const columns = ['uuid','taskId'].map(name=>({name,type:'char(36)',extra:'',comment:'',initial:null,nullable:'NO',collation:'utf8mb4_unicode_ci'}));
  const keys = ['PRIMARY','PRIMARY','IDX_active_task_file_task'].map((name,i)=>({
    name,col:i?'taskId':'uuid',nonUnique:Number(i===2),position:i===1?2:1,type:'BTREE',prefix:null
  }));
  const constraints = [{kind:'PRIMARY KEY'}];
  const db = (tables = table, fields = columns, indexes = keys, rules = constraints) => ({ query: async (sql,[name]) => {
    if (name==='site_operation') {
      if (sql.includes('information_schema.TABLES ')) return table;
      if (sql.includes('information_schema.COLUMNS')) return Object.entries({ownerId:'int(11)',operationId:'char(36)',action:'varchar(16)',digest:'char(64)',recordId:'varchar(36)',acceptedAt:'datetime(3)'}).map(([name,type])=>({...columns[0],name,type,collation:/char/.test(type)?'utf8mb4_unicode_ci':null}));
      if (sql.includes('information_schema.STATISTICS')) return ['ownerId','operationId','action','acceptedAt'].map((col,i)=>({...keys[0],col,name:i===3?'IDX_site_operation_age':'PRIMARY',position:i===3?1:i+1,nonUnique:Number(i===3)}));
      return constraints;
    }
    assert.equal(name, 'active_task_file');
    if (sql.includes('information_schema.TABLES ')) return tables;
    if (sql.includes('information_schema.COLUMNS')) return fields;
    if (sql.includes('information_schema.STATISTICS')) return indexes;
    assert.match(sql, /TABLE_CONSTRAINTS/);
    return rules;
  } });
  await validateSiteProjectionSchema({query:async()=>[]}, SITE_PROJECTION_SQL);
  await validateSiteProjectionSchema(db([]), [SITE_PROJECTION_SQL[0]]);
  await assert.rejects(validateSiteProjectionSchema(db(),[SITE_PROJECTION_SQL[1]]),/addition/);
  await validateSiteProjectionSchema(db(), []);
  await assert.rejects(validateSiteProjectionSchema(db([]), []), /addition/);
  await assert.rejects(validateSiteProjectionSchema(db(), SITE_PROJECTION_SQL), /addition/);
  for (const fixture of [db([{...table[0], engine:'MyISAM'}]), db(table, columns.slice(1)), db(table, columns.map(x => ({...x,initial:'1'}))),
    db(table, columns, keys.slice(1)), db(table, columns, keys, [...constraints,{kind:'FOREIGN KEY'}])])
    await assert.rejects(validateSiteProjectionSchema(fixture, []), /Unsupported/);
});
