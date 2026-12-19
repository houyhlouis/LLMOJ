import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { PROBLEM_ARCHIVE_UPLOAD_SQL, validateProblemArchiveUploadSchema } from '../problem-archive-upload-schema.mjs';
import { SchemaCompatibilityError, validateQueries } from '../upgrade-schema.mjs';

test('the built archive session entity has exactly the reviewed additive MariaDB DDL', async () => {
  const backend = createRequire(new URL('../../apps/backend/package.json', import.meta.url));
  backend('reflect-metadata');
  const { DataSource, Table } = backend('typeorm');
  const ds = new DataSource({ type: 'mariadb', database: 'llmoj_test_schema',
    entities: [fileURLToPath(new URL('../../apps/backend/dist/**/*.entity.js', import.meta.url))] });
  await ds.buildMetadatas();
  const ddl = ds.createQueryRunner().createTableSql(Table.create(ds.getMetadata('problem_archive_upload'), ds.driver), false);
  assert.deepEqual(validateQueries([ddl]), PROBLEM_ARCHIVE_UPLOAD_SQL);
  assert.throws(() => validateQueries([ddl.query.replace('char(64)', 'varchar(64)')]), SchemaCompatibilityError);
});

test('the upload upgrade resumes an absent table, leaves its exact metadata alone, refuses drift', async () => {
  const table = [{ type: 'BASE TABLE', engine: 'InnoDB', collation: 'utf8mb4_unicode_ci' }];
  const columns = Object.entries({ uuid: 'char(36)', ownerId: 'int(11)', problemId: 'int(11)', size: 'bigint(20)',
    expectedSha256: 'char(64)', sealedUuid: 'char(36)', state: 'varchar(10)', createdAt: 'datetime(3)', expiresAt: 'datetime(3)' })
    .map(([name,type]) => ({ name, type, extra:'', comment:'', initial:null, nullable: ['expectedSha256','sealedUuid'].includes(name) ? 'YES' : 'NO',
      collation:/char/.test(type) ? 'utf8mb4_unicode_ci' : null }));
  const keys = ['PRIMARY', 'IDX_problem_archive_upload_expiry'].map((name,i) => ({
    name, col:i ? 'expiresAt' : 'uuid', nonUnique:i, position:1, type:'BTREE', prefix:null
  }));
  const constraints = [{kind:'PRIMARY KEY'}];
  const db = (tables = table, fields = columns, indexes = keys, rules = constraints) => ({ query: async (sql,[name]) => {
    assert.equal(name, 'problem_archive_upload');
    if (sql.includes('information_schema.TABLES ')) return tables;
    if (sql.includes('information_schema.COLUMNS')) return fields;
    if (sql.includes('information_schema.STATISTICS')) return indexes;
    assert.match(sql, /TABLE_CONSTRAINTS/);
    return rules;
  } });
  await validateProblemArchiveUploadSchema(db([]), PROBLEM_ARCHIVE_UPLOAD_SQL);
  await validateProblemArchiveUploadSchema(db(), []);
  await assert.rejects(validateProblemArchiveUploadSchema(db([]), []), /addition/);
  await assert.rejects(validateProblemArchiveUploadSchema(db(), PROBLEM_ARCHIVE_UPLOAD_SQL), /addition/);
  for (const fixture of [db([{...table[0], engine:'MyISAM'}]), db(table, columns.slice(1)), db(table, columns.map(x => ({...x,initial:'1'}))),
    db(table, columns, keys.slice(1)), db(table, columns, keys, [...constraints,{kind:'FOREIGN KEY'}])])
    await assert.rejects(validateProblemArchiveUploadSchema(fixture, []), /Unsupported/);
});
