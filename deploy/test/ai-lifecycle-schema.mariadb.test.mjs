// Real TypeORM proposals, never the contract's own strings fed back as a fake schema builder.
// LLMOJ_SCHEMA_TEST_DB_CONFIG supplies the disposable server; its user may create only owned upgrade databases.
// LLMOJ_AI_LIFECYCLE_TEST_SCHEMA optionally supplies an external schema-only pre-Part-38 dump.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { auditSchema, applySchema } from '../upgrade-schema.mjs';
import { AI_LIFECYCLE_COLUMNS, AI_LIFECYCLE_SQL, validateAiLifecycleSchema } from '../ai-lifecycle-schema.mjs';

import { CONTEST_VIRTUAL_SQL } from '../contest-virtual-schema.mjs';

import { JOB_SESSION_STATE_SQL } from '../job-session-state-schema.mjs';
import { CONTEST_REJUDGE_SQL } from '../contest-rejudge-schema.mjs';
import { PROBLEM_ARCHIVE_PLAN_SQL } from '../problem-archive-plan-schema.mjs';
import { AI_WORKSPACE_SQL } from '../ai-operation-schema.mjs';
import { AI_MODEL_SQL } from '../ai-model-schema.mjs';
import { AI_RECEIPT_SQL } from '../ai-execution-schema.mjs';
import { AI_MEASUREMENTS_SQL } from '../ai-measurements-schema.mjs';
import { JUDGING_SQL, JUDGING_TRIGGERS, REQUIREMENTS_ADD, REQUIREMENTS_SQL } from '../judging-schema.mjs';
import { PROBLEM_AUTHORING_SQL } from '../problem-authoring-schema.mjs';
import { PROBLEM_ARCHIVE_UPLOAD_SQL } from '../problem-archive-upload-schema.mjs';
import { REVIEW_PUBLICATION_SQL, REVIEW_TABLES } from '../review-publication-schema.mjs';
import { SITE_PROJECTION_SQL } from '../site-projection-schema.mjs';
import { OBJECT_DELETION_SQL } from '../object-deletion-schema.mjs';
import { ATTEMPT_ADD, ATTEMPT_SQL, CONTEST_SCORE_SQL } from '../contest-score-schema.mjs';
import { SUBMISSION_INTEGRITY_SQL } from '../submission-integrity-schema.mjs';
const expectedPlan = [...SITE_PROJECTION_SQL, ...OBJECT_DELETION_SQL, ...AI_LIFECYCLE_SQL, ...CONTEST_VIRTUAL_SQL, ...JOB_SESSION_STATE_SQL,
  ...CONTEST_REJUDGE_SQL, ...PROBLEM_ARCHIVE_PLAN_SQL, ...PROBLEM_ARCHIVE_UPLOAD_SQL, ...REVIEW_PUBLICATION_SQL,
  ...AI_MEASUREMENTS_SQL, AI_MODEL_SQL, ...AI_RECEIPT_SQL, ...AI_WORKSPACE_SQL, ...SUBMISSION_INTEGRITY_SQL, ...CONTEST_SCORE_SQL, ATTEMPT_SQL, ...PROBLEM_AUTHORING_SQL, ...JUDGING_SQL, ...JUDGING_TRIGGERS];
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const require = createRequire(path.join(root, 'apps/backend/package.json'));
const configPath = process.env.LLMOJ_SCHEMA_TEST_DB_CONFIG;
const schemaPath = process.env.LLMOJ_AI_LIFECYCLE_TEST_SCHEMA;

async function prepareLegacySchema(ds) {
  assert.match(ds.options.database, /^libreoj_upgrade_[0-9a-f]{16}$/);
  await ds.synchronize(false);
  assert.deepEqual((await ds.driver.createSchemaBuilder().log()).upQueries, []);
  await ds.query('DROP TABLE `active_task_file`, `site_operation`, `file_pin`, `object_deletion`');
  await ds.query('DROP TABLE `problem_active_data`, `problem_statement_revision`, `ai_generated_file`');
  await ds.query('ALTER TABLE `problem` DROP COLUMN `privateTestData`');
  await ds.query('ALTER TABLE `judge_job` DROP COLUMN `requirements`');
  await ds.query('ALTER TABLE `submission_detail` DROP COLUMN `scoreInvalidatedAt`');
  await ds.query('ALTER TABLE `submission` DROP COLUMN `judgePriority`, DROP COLUMN `judgePriorityTaskId`');
  await ds.query('DROP TABLE `submission_subtask_score`, `contest_score_backfill`, `contest_grade_generation`, `contest_grade_delta`, `contest_grade_release`');
  await ds.query('DROP TABLE `contest_score_revision`, `contest_score_change`, `problem_cleanup`, `submission_operation`');
  await ds.query('ALTER TABLE `problem` DROP COLUMN `isArchived`');
  await ds.query('DROP TABLE `ai_operation_dependency`, `ai_operation`, `ai_artifact`, `ai_session`, `ai_model_budget`');
  await ds.query('ALTER TABLE `ai_job` DROP INDEX `UQ_ai_job_owner_operation`, DROP COLUMN `requestDigest`, DROP COLUMN `clientOperationId`');
  await ds.query('DROP TABLE `ai_job_event`, `ai_verification_receipt`, `ai_dataset_seed`');
  await ds.query('DROP INDEX `IDX_ai_usage_owner_job_created` ON `ai_usage`');
  await ds.query('ALTER TABLE `ai_usage` DROP COLUMN `accounting`');
  for (const table of [...REVIEW_TABLES].reverse()) await ds.query('DROP TABLE `' + table + '`');
  await ds.query('DROP TABLE `contest_rejudge_item`');
  await ds.query('DROP TABLE `contest_rejudge_batch`, `problem_archive_plan`, `problem_archive_upload`');
  await ds.query('DROP TABLE `session_revocation`, `ai_job_action`, `contest_virtual_participation`');
  await ds.query('DROP INDEX `IDX_ai_job_owner_status_created` ON `ai_job`');
  for (const [table, column] of AI_LIFECYCLE_COLUMNS)
    await ds.query(`ALTER TABLE \`${table}\` DROP COLUMN \`${column}\``);
}

function serverConfig() {
  const config = require('js-yaml').load(fs.readFileSync(configPath, 'utf8')).services.database;
  assert.equal(typeof config.host, 'string');
  assert(Number.isInteger(Number(config.port)) && Number(config.port) > 0 && Number(config.port) <= 65535);
  return config;
}

async function loadSchemaOnly(ds, filename, reverse = false) {
  assert.match(ds.options.database, /^libreoj_upgrade_[0-9a-f]{16}$/);
  let sql;
  if (filename) sql = fs.readFileSync(filename, 'utf8');
  else {
    // CI has no private production dump. Export an empty, generated pre-Part-38 schema and restore it.
    await prepareLegacySchema(ds);
    const names = (await ds.query('SHOW TABLES')).map(row => Object.values(row)[0]);
    assert(names.every(name => /^[a-z][a-z0-9_]*$/.test(name)));
    const definitions = [];
    for (const name of names) definitions.push((await ds.query(`SHOW CREATE TABLE \`${name}\``))[0]['Create Table'] + ';');
    sql = definitions.join('\n');
    const runner = ds.createQueryRunner();
    await runner.connect();
    try {
      await runner.query('SET FOREIGN_KEY_CHECKS=0');
      for (const name of names) await runner.query(`DROP TABLE \`${name}\``);
    } finally { await runner.query('SET FOREIGN_KEY_CHECKS=1'); await runner.release(); }
  }
  assert.doesNotMatch(sql, /^\s*(INSERT|REPLACE|UPDATE|DELETE|LOAD DATA)\b/im, 'Only a structure-only fixture is accepted');
  // Import only table definitions into our new database; never execute the dump's DROP/USE/session commands.
  const tables = [...sql.matchAll(/^CREATE TABLE `([a-z][a-z0-9_]*)` \([\s\S]*?^\) ENGINE=InnoDB[^;]*;/gm)];
  assert.equal(tables.length, 65, 'The supplied pre-Part-38 fixture contains all 65 tables');
  assert.equal(new Set(tables.map(table => table[1])).size, 65);
  if (reverse) tables.reverse();
  const runner = ds.createQueryRunner();
  await runner.connect();
  try {
    await runner.query('SET FOREIGN_KEY_CHECKS=0');
    for (const table of tables) await runner.query(table[0]);
  } finally {
    await runner.query('SET FOREIGN_KEY_CHECKS=1');
    await runner.release();
  }
  return tables.map(table => table[1]);
}

for (const external of [false, true]) {
  test(`real TypeORM Part 38 audit/apply/no-op: ${external ? '65-table schema-only restore' : 'generated pre-Part-38 schema'}`, {
    skip: !configPath && 'needs LLMOJ_SCHEMA_TEST_DB_CONFIG',
    timeout: 120000
  }, async t => {
    assert.ok(fs.existsSync(path.join(root, 'apps/backend/dist/ai/ai.entity.js')), 'Build the backend first');
    require('reflect-metadata');
    const { DataSource } = require('typeorm');
    const mysql = require('mysql2/promise');
    const config = serverConfig();
    const database = `libreoj_upgrade_${randomBytes(8).toString('hex')}`;
    assert.match(database, /^libreoj_upgrade_[0-9a-f]{16}$/);
    const control = await mysql.createConnection({ host: config.host, port: Number(config.port), user: config.username, password: config.password });
    const ds = new DataSource({ type: 'mariadb', host: config.host, port: Number(config.port),
      username: config.username, password: config.password, database, charset: 'utf8mb4',
      entities: [path.join(root, 'apps/backend/dist/**/*.entity.js')], synchronize: false, migrationsRun: false, logging: false });
    let owned = false;
    try {
      // A collision must fail without ever dropping or changing someone else's database.
      await control.query(`CREATE DATABASE \`${database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
      owned = true;
      await ds.initialize();
      assert.equal((await ds.query('SHOW TABLES')).length, 0);
      assert.equal(AI_LIFECYCLE_COLUMNS.length, 19);
      assert.equal(AI_LIFECYCLE_SQL.length, 20);
      assert.equal(new Set(AI_LIFECYCLE_SQL).size, 20);
      let tables;
      if (external) {
        tables = await loadSchemaOnly(ds, schemaPath);
      } else {
        // A portable fixture for CI: retain all earlier entities, remove the additions made since the pre-Part-38 schema.
        await prepareLegacySchema(ds);
        tables = (await ds.query('SHOW TABLES')).map(row => Object.values(row)[0]);
      }
      assert.equal((await ds.query('SHOW TABLES')).length, 65);
      for (const table of tables)
        assert.equal(Number((await ds.query(`SELECT COUNT(*) AS count FROM \`${table}\``))[0].count), 0, 'The fixture has no data');

      const proposed = (await ds.driver.createSchemaBuilder().log()).upQueries;
      assert.equal(proposed.length, expectedPlan.length - JUDGING_TRIGGERS.length);
      // Only these exact additions are promoted to instant ALTERs.
      assert.equal(proposed.filter(q => q.query === REQUIREMENTS_ADD).length, 1);
      assert.equal(proposed.filter(q => q.query === ATTEMPT_ADD).length, 1);
      const planned = proposed.map(q => q.query === REQUIREMENTS_ADD ? REQUIREMENTS_SQL : q.query === ATTEMPT_ADD ? ATTEMPT_SQL : q.query);
      assert.deepEqual([...planned, ...JUDGING_TRIGGERS].sort(), [...expectedPlan].sort());
      assert(proposed.every(query => !query.parameters?.length));
      const audit = await auditSchema(ds);
      assert.equal(audit.compatible, true);
      assert.equal(audit.queries.length, expectedPlan.length);
      assert.deepEqual(audit.queries, [...planned, ...JUDGING_TRIGGERS]);
      await validateAiLifecycleSchema(ds, proposed);

      const applied = await applySchema(ds);
      assert.equal(applied.compatible, true);
      assert.deepEqual(applied.queries, audit.queries);
      const after = await auditSchema(ds);
      assert.equal(after.compatible, true);
      assert.deepEqual(after.queries, []);
      assert.deepEqual((await ds.driver.createSchemaBuilder().log()).upQueries, []);
      await validateAiLifecycleSchema(ds, []);
      assert.deepEqual((await applySchema(ds)).queries, []);

      // Correct DDL quoting must not relax the existing-column checks after installation.
      for (const [table, column, expected] of [
        ['ai_response_checkpoint', 'requestAttempts', 0], ['ai_job', 'revision', 1], ['ai_job', 'attempt', 0]
      ]) {
        await ds.query(`ALTER TABLE \`${table}\` ALTER COLUMN \`${column}\` SET DEFAULT '7'`);
        await assert.rejects(validateAiLifecycleSchema(ds, []), /Unsupported existing/);
        await assert.rejects(auditSchema(ds), /Unsupported|outside.*compatibility/);
        assert.equal(Number((await ds.query(`SELECT COLUMN_DEFAULT AS value FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND COLUMN_NAME=?`, [table, column]))[0].value), 7);
        await ds.query(`ALTER TABLE \`${table}\` ALTER COLUMN \`${column}\` SET DEFAULT '${expected}'`);
      }
      assert.deepEqual((await auditSchema(ds)).queries, []);
      t.diagnostic(`Verified ${tables.length} empty tables, all 19 lifecycle columns, the index and the virtual participation DDL, then an empty re-audit`);
    } finally {
      try { if (ds.isInitialized) await ds.destroy(); }
      finally {
        try {
          if (owned) {
            await control.query(`DROP DATABASE \`${database}\``);
            const [rows] = await control.query('SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME=?', [database]);
            assert.equal(rows.length, 0, 'Owned disposable database was removed');
          }
        } finally { await control.end(); }
      }
    }
  });
}


test('live/restored audit multisets agree across metadata order and each database applies its own TypeORM order', {
  skip: !configPath && 'needs LLMOJ_SCHEMA_TEST_DB_CONFIG',
  timeout: 120000
}, async t => {
  require('reflect-metadata');
  const { DataSource } = require('typeorm');
  const mysql = require('mysql2/promise');
  const config = serverConfig();
  const control = await mysql.createConnection({ host: config.host, port: Number(config.port), user: config.username, password: config.password });
  const databases = [];
  try {
    for (const reverse of [false, true]) {
      const database = `libreoj_upgrade_${randomBytes(8).toString('hex')}`;
      assert.match(database, /^libreoj_upgrade_[0-9a-f]{16}$/);
      const ds = new DataSource({ type: 'mariadb', host: config.host, port: Number(config.port),
        username: config.username, password: config.password, database, charset: 'utf8mb4',
        entities: [path.join(root, 'apps/backend/dist/**/*.entity.js')], synchronize: false, migrationsRun: false, logging: false });
      await control.query(`CREATE DATABASE \`${database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
      const item = { database, ds };
      databases.push(item);
      await ds.initialize();
      const tableOrder = await loadSchemaOnly(ds, schemaPath, reverse);
      // Table creation alone may leave a stable catalog order on this host. Explicitly model both
      // enumeration orders at TypeORM's metadata boundary; its real builder still produces all SQL.
      const position = new Map(tableOrder.map((table, index) => [table, index]));
      ds.entityMetadatas.sort((a, b) => (position.get(a.tableName) ?? tableOrder.length) - (position.get(b.tableName) ?? tableOrder.length));
      item.audit = await auditSchema(ds);
      assert.equal(item.audit.compatible, true);
      assert.equal(item.audit.queries.length, expectedPlan.length);
      assert.deepEqual([...item.audit.queries].sort(), [...expectedPlan].sort());
    }
    const [restored, live] = databases.map(item => item.audit);
    assert.notDeepEqual(restored.queries, live.queries, 'The two real TypeORM plans must differ in order');
    const acceptance = spawnSync('python3', ['-B', '-c', `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location('upgrade_tests', sys.argv[1])
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
audits = json.load(sys.stdin)
fixture = module.SchemaActivationFixture(audits['restored'], audits['live'])
fixture.run()
print(json.dumps({'status': fixture.manifest['status'], 'restored': fixture.manifest['schemaQueries'], 'live': fixture.live_applied_queries}))
`, path.join(root, 'deploy/test/upgrade.test.py')], { input: JSON.stringify({ restored, live }), encoding: 'utf8', timeout: 30000 });
    assert.equal(acceptance.status, 0, acceptance.stderr);
    const accepted = JSON.parse(acceptance.stdout);
    assert.equal(accepted.status, 'complete');
    assert.deepEqual(accepted.restored, restored.queries);
    assert.deepEqual(accepted.live, live.queries);
    for (const { ds, audit } of databases) {
      const query = ds.query.bind(ds);
      const executed = [];
      ds.query = async (...args) => {
        if (expectedPlan.includes(args[0])) executed.push(args[0]);
        return await query(...args);
      };
      const applied = await applySchema(ds);
      assert.deepEqual(applied.queries, audit.queries);
      assert.deepEqual(executed, audit.queries, 'Execute TypeORM order, never the clone order or a sorted plan');
      assert.deepEqual((await auditSchema(ds)).queries, []);
    }
    t.diagnostic(`Two different ${expectedPlan.length}-statement TypeORM plans passed activate(); both applied in their original order`);
  } finally {
    const failures = [];
    for (const { database, ds } of databases.reverse()) {
      try {
        try { if (ds.isInitialized) await ds.destroy(); }
        finally {
          await control.query(`DROP DATABASE \`${database}\``);
          const [remaining] = await control.query('SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME=?', [database]);
          assert.equal(remaining.length, 0);
        }
      } catch (error) { failures.push(error); }
    }
    await control.end();
    if (failures.length) throw new AggregateError(failures, 'Owned upgrade database cleanup failed');
  }
});
