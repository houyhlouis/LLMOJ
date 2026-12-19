import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { JOB_SESSION_STATE_SQL, validateJobSessionStateSchema } from '../job-session-state-schema.mjs';
import { SchemaCompatibilityError, validateQueries } from '../upgrade-schema.mjs';

test('the compiled job and session entities generate exactly the two additive MariaDB statements', async () => {
  const backend = createRequire(new URL('../../apps/backend/package.json', import.meta.url));
  backend('reflect-metadata');
  const { DataSource, Table } = backend('typeorm');
  const ds = new DataSource({ type: 'mariadb', database: 'llmoj_test_schema',
    entities: [fileURLToPath(new URL('../../apps/backend/dist/**/*.entity.js', import.meta.url))] });
  await ds.buildMetadatas();
  const runner = ds.createQueryRunner();
  const ddl = ['ai_job_action', 'session_revocation'].map(name =>
    runner.createTableSql(Table.create(ds.getMetadata(name), ds.driver), false));
  assert.deepEqual(validateQueries(ddl), JOB_SESSION_STATE_SQL);
  for (const bad of ['DROP TABLE `ai_job_action`', ddl[0].query.replace('char(36) NOT NULL', 'char(40) NOT NULL')])
    assert.throws(() => validateQueries([bad]), SchemaCompatibilityError);
});

test('interrupted creation resumes only the missing table and rejects changed columns, keys or storage engine', async () => {
  const table = { type: 'BASE TABLE', engine: 'InnoDB' };
  const fields = Object.entries({ userId: 'int(11)', sessionId: 'bigint(20)', requestedAt: 'datetime' })
    .map(([name, type]) => ({ name, type, nullable: 'NO', initial: null, extra: '', collation: null }));
  const keys = ['userId', 'sessionId'].map((col, i) => ({ name: 'PRIMARY', position: i + 1, col, nonUnique: 0,
    prefix: null, type: 'BTREE' }));
  const db = (exists, metadata = table, columns = fields, index = keys) => ({ query: async (sql, [name]) => {
    if (sql.includes('information_schema.TABLES')) return exists && name === 'session_revocation' ? [metadata] : [];
    if (sql.includes('information_schema.COLUMNS')) return columns;
    assert.match(sql, /information_schema.STATISTICS/);
    return index;
  } });
  await validateJobSessionStateSchema(db(false), JOB_SESSION_STATE_SQL);
  await validateJobSessionStateSchema(db(true), JOB_SESSION_STATE_SQL.slice(0, 1));
  await assert.rejects(validateJobSessionStateSchema(db(false), []), /addition/);
  await assert.rejects(validateJobSessionStateSchema(db(true), JOB_SESSION_STATE_SQL), /addition/);
  for (const fixture of [db(true, { ...table, engine: 'MyISAM' }), db(true, table, fields.slice(1)),
    db(true, table, fields, keys.map(k => ({ ...k, position: 3 - k.position })))])
    await assert.rejects(validateJobSessionStateSchema(fixture, JOB_SESSION_STATE_SQL.slice(0, 1)), /Unsupported/);
});
