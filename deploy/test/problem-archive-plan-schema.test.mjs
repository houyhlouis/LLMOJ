import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { PROBLEM_ARCHIVE_PLAN_SQL, validateProblemArchivePlanSchema } from '../problem-archive-plan-schema.mjs';

test('compiled ZIP plan entity matches its exact additive MariaDB DDL', async () => {
  const backend = createRequire(new URL('../../apps/backend/package.json', import.meta.url));
  backend('reflect-metadata');
  const { DataSource, Table } = backend('typeorm');
  const { ProblemArchivePlanEntity } = backend('./dist/problem/problem-archive-plan.entity');
  const ds = new DataSource({ type: 'mariadb', database: 'llmoj_test_schema', entities: [ProblemArchivePlanEntity] });
  await ds.buildMetadatas();
  const runner = ds.createQueryRunner();
  const table = Table.create(ds.getMetadata(ProblemArchivePlanEntity), ds.driver);
  assert.deepEqual([runner.createTableSql(table, false).query], PROBLEM_ARCHIVE_PLAN_SQL);
});

test('ZIP plan DDL is repeatable and refuses unexpected keys, column types, engine or extra constraints', async () => {
  const table = { type: 'BASE TABLE', engine: 'InnoDB', collation: 'utf8mb4_unicode_ci' };
  const fields = Object.entries({ id: 'char(36)', problemId: 'int(11)', ownerId: 'int(11)', uploadSessionId: 'char(36)',
    archiveUuid: 'char(36)', archiveSha256: 'char(64)', baseRevision: 'varchar(256)', digest: 'char(64)',
    replaceExisting: 'tinyint(4)', expiresAt: 'datetime(3)', receipt: 'longtext' }).map(([name, type]) =>
    ({ name, type, nullable: name === 'receipt' ? 'YES' : 'NO', initial: name === 'receipt' ? 'NULL' : null,
      extra: '', collation: /char|text/.test(type) ? 'utf8mb4_unicode_ci' : null }));
  const keys = Object.entries({ PRIMARY: ['id'], IDX_archive_plan_expiry: ['expiresAt'],
    IDX_archive_plan_upload: ['uploadSessionId', 'expiresAt'] }).flatMap(([name, columns]) => columns.map((col, i) =>
    ({ name, col, position: i + 1, nonUnique: Number(name !== 'PRIMARY'), prefix: null, type: 'BTREE' })));
  const db = (tables = [table], columns = fields, indexes = keys, extra = []) => ({
    async query(sql, [name]) {
      assert.equal(name, 'problem_archive_plan');
      if (sql.includes('information_schema.TABLES ')) return tables;
      if (sql.includes('information_schema.COLUMNS ')) return columns;
      if (sql.includes('information_schema.STATISTICS ')) return indexes;
      assert.match(sql, /information_schema.TABLE_CONSTRAINTS/);
      return extra;
    }
  });
  await validateProblemArchivePlanSchema(db([]), PROBLEM_ARCHIVE_PLAN_SQL);
  await validateProblemArchivePlanSchema(db(), []);
  await assert.rejects(validateProblemArchivePlanSchema(db(), PROBLEM_ARCHIVE_PLAN_SQL), /addition/);
  await assert.rejects(validateProblemArchivePlanSchema(db([]), []), /addition/);
  for (const changed of [db([{ ...table, engine: 'MyISAM' }]), db([table], fields.slice(1)),
    db([table], fields, keys.map(k => ({ ...k, nonUnique: 0 }))), db([table], fields, keys, ['foreign_key'])])
    await assert.rejects(validateProblemArchivePlanSchema(changed, []), /Unsupported/);
});
