// Imported only by the opt-in, socket-guarded migration rehearsal. A release
// checkout can have different commit IDs for an identical imported tree.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { auditSchema, applySchema, SchemaCompatibilityError } from '../upgrade-schema.mjs';
import { OBJECT_DELETION_SQL } from '../object-deletion-schema.mjs';
import { SITE_PROJECTION_SQL } from '../site-projection-schema.mjs';
import { JOB_SESSION_STATE_SQL } from '../job-session-state-schema.mjs';
import { CONTEST_REJUDGE_SQL } from '../contest-rejudge-schema.mjs';
import { PROBLEM_ARCHIVE_PLAN_SQL } from '../problem-archive-plan-schema.mjs';
import { AI_WORKSPACE_SQL } from '../ai-operation-schema.mjs';
import { AI_RECEIPT_SQL } from '../ai-execution-schema.mjs';
import { AI_MEASUREMENTS_SQL } from '../ai-measurements-schema.mjs';
import { AI_MODEL_SQL } from '../ai-model-schema.mjs';
import { JUDGING_SQL, JUDGING_TRIGGERS } from '../judging-schema.mjs';
import { PROBLEM_AUTHORING_SQL } from '../problem-authoring-schema.mjs';
import { PROBLEM_ARCHIVE_UPLOAD_SQL } from '../problem-archive-upload-schema.mjs';
import { ATTEMPT_SQL, CONTEST_SCORE_SQL } from '../contest-score-schema.mjs';
import { SUBMISSION_INTEGRITY_SQL } from '../submission-integrity-schema.mjs';
import { REVIEW_PUBLICATION_SQL } from '../review-publication-schema.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const backend = createRequire(path.join(root, 'apps/backend/package.json'));
const release = process.env.UPGRADE_TEST_BASE_COMMIT === '965f1b4';
const original = release ? '965f1b4b9be505b62c450ca609b7f5faa8a0dfe6' : 'efd20690c1b68b8207629aca13a087bb8b9b067f';
const tree = release ? '7b5a063f873291227b0bed72aa5fc05b75a3e9fe' : 'cb8d5281d72d8cbb27813f8eb1d23e42c124e440';
const adjacent = [...JOB_SESSION_STATE_SQL, ...CONTEST_REJUDGE_SQL, ...PROBLEM_ARCHIVE_PLAN_SQL, ...PROBLEM_ARCHIVE_UPLOAD_SQL];
const required = ['ALTER TABLE `ai_response_checkpoint` ADD `pricing` longtext NULL', ...(release ? [] : [...adjacent, ...REVIEW_PUBLICATION_SQL]), ...SITE_PROJECTION_SQL, ...OBJECT_DELETION_SQL, ...AI_MEASUREMENTS_SQL, AI_MODEL_SQL, ...AI_RECEIPT_SQL, ...AI_WORKSPACE_SQL, ...SUBMISSION_INTEGRITY_SQL, ...CONTEST_SCORE_SQL, ATTEMPT_SQL, ...PROBLEM_AUTHORING_SQL, ...JUDGING_SQL, ...JUDGING_TRIGGERS];
const tables = required.flatMap(sql => /^CREATE TABLE /.test(sql) ? [sql.split('\x60')[1]] : []);
const sha = text => createHash('sha256').update(text).digest('hex');

export async function withAuditedTree(run) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'llmoj-audited-'));
  try {
    const git = (...args) => execFileSync('git', ['--no-optional-locks', '--no-replace-objects', '-C', root, ...args],
      { timeout: 60000, stdio: ['ignore', 'pipe', 'inherit'] });
    assert.equal(git('rev-parse', '--verify', tree + '^{tree}').toString().trim(), tree);
    const packages = ['packages/judge-protocol', 'apps/backend'];
    const archive = path.join(work, 'audited.tar');
    git('archive', '--format=tar', '--output=' + archive, tree, ...packages.flatMap(name =>
      [name + '/src', name + '/tsconfig.json', name + '/package.json']));
    execFileSync('tar', ['-xf', archive, '-C', work], { stdio: 'inherit', timeout: 30000 });
    for (const name of packages) {
      const dir = path.join(work, name);
      const modules = path.join(dir, 'node_modules');
      fs.mkdirSync(modules);
      for (const dep of fs.readdirSync(path.join(root, name, 'node_modules'))) {
        if (dep === '@libreoj' || dep.startsWith('.')) continue;
        fs.symlinkSync(path.join(root, name, 'node_modules', dep), path.join(modules, dep));
      }
      if (name === 'apps/backend') {
        fs.mkdirSync(path.join(modules, '@libreoj'));
        fs.symlinkSync(path.join(work, packages[0]), path.join(modules, '@libreoj/judge-protocol'));
      }
      // Emit the audited decorators without running any historical install scripts.
      execFileSync(process.execPath, [backend.resolve('typescript/bin/tsc'), '--noCheck', '--rootDir', 'src', '-p', 'tsconfig.json'],
        { cwd: dir, stdio: 'inherit', timeout: 180000 });
    }
    backend('reflect-metadata');
    const { DataSource } = backend('typeorm');
    const metadata = async directory => {
      const ds = new DataSource({ type: 'mariadb', database: 'metadata_only',
        entities: [path.join(directory, 'apps/backend/dist/**/*.entity.js')] });
      await ds.buildMetadatas();
      if (directory === work) {
        // Check the synthetic rows against the actual historical metadata even
        // in the service-free preflight. Nothing connects or synchronizes.
        await seed({ async synchronize() {}, async query(sql) {
          const [, table, columns] = /^INSERT INTO (\w+) \(([^)]+)\) VALUES/.exec(sql);
          const names = columns.split(',').map(name => name.trim());
          const fields = ds.getMetadata(table).columns;
          for (const name of names) assert.ok(fields.some(c => c.databaseName === name), table + '.' + name);
          for (const column of fields)
            if (!column.isNullable && !column.isGenerated && column.default === undefined)
              assert.ok(names.includes(column.databaseName), 'Required field ' + table + '.' + column.databaseName);
        } });
      }
      return ds.entityMetadatas.map(entity => entity.tableName).sort();
    };
    const historical = await metadata(work);
    assert.ok(historical.includes('submission_result_history') && historical.includes('problem_data_version'));
    assert.deepEqual(await metadata(root), [...historical, ...tables].sort());
    return await run(work, historical.length);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

function historicalWorker(work, db) {
  const previous = createRequire(path.join(work,'apps/backend/package.json'));
  const { AiJobCoordinator } = previous('./dist/ai/ai-job-coordinator.service.js');
  return Object.assign(Object.create(AiJobCoordinator.prototype), {db});
}

async function finishPriorJob(ds, priorJob) {
  const { AiJobCoordinator } = backend('./dist/ai/ai-job-coordinator.service.js');
  const { AiJobEntity } = backend('./dist/ai/ai.entity.js');
  const jobs = ds.getRepository(AiJobEntity);
  const before = await jobs.findOneByOrFail({id:priorJob});
  assert.equal(before.status,'queued');
  assert.equal(before.input.engine,undefined);
  const token = randomUUID();
  const claim = await jobs.update({id:priorJob,status:'queued'},{status:'running',runToken:token,attempt:1});
  assert.equal(claim.affected,1);
  const seen = [];
  // Run the new worker with a local, deterministic provider stand-in and the actual SQL status fence.
  const worker = Object.assign(Object.create(AiJobCoordinator.prototype), {
    db:ds,jobs,recordAiAudit:async()=>{},assertJob:async()=>{},
    withRuntime:async(_owner,_job,execute)=>execute(),
    workflow:{execute:async job=>{
      seen.push([job.id,job.input.engine ?? 'legacy']);
      job.state.completed = ['metadata'];
    }}
  });
  await worker.runClaimed(await jobs.findOneByOrFail({id:priorJob}));
  assert.deepEqual(seen,[[priorJob,'legacy']]);
  const after = await jobs.findOneByOrFail({id:priorJob});
  assert.equal(after.status,'completed');
  assert.deepEqual(after.state.completed,['metadata']);
  assert.equal((await jobs.update({id:priorJob,status:'queued'},{status:'running'})).affected,0);
}

async function seed(ds) {
  await ds.synchronize();
  await ds.query("INSERT INTO user (id, username, email, nickname, bio, avatarInfo, isAdmin, acceptedProblemCount, submissionCount, rating, publicEmail) VALUES (1, 'fixture', 'fixture@example.invalid', '', '', '', 0, 1, 1, 1500, 0)");
  await ds.query("INSERT INTO problem (id,type,isPublic,ownerId,locales,submissionCount,acceptedSubmissionCount) VALUES (1,'Traditional',0,1,'[\"en_US\"]',1,1)");
  await ds.query("INSERT INTO contest (id,title,subtitle,description,rule,startTime,endTime,ownerId,adminIds,languages,createdAt) VALUES (1,'Fixture','','','ioi','2026-01-01','2026-01-02',1,'[]','[]','2025-12-31')");
  for (const version of [1, 2]) {
    const uuid = version === 1 ? 'a1f10000-0000-8000-8000-000000000001' : randomUUID();
    const files = JSON.stringify([{ filename: '1.in', uuid, sha256: sha(String(version)) }]);
    await ds.query("INSERT INTO problem_data_version (id,problemId,version,digest,problemType,judgeInfo,testData,createdAt) VALUES (?,1,?,?,'Traditional','{}',?,NOW())",
      [version, version, sha(files), files]);
  }
  await ds.query("INSERT INTO submission (id,contestId,problemId,submitterId,isPublic,codeLanguage,status,score,submitTime,problemDataVersionId) VALUES (1,1,1,1,0,'cpp','Accepted',100,'2026-01-01 01:00:00',2)");
  await ds.query("INSERT INTO submission_detail (submissionId,content,result) VALUES (1,?,?)",
    [JSON.stringify({ code: 'int main(){}' }), JSON.stringify({ status: 'Accepted', score: 100 })]);
  await ds.query("INSERT INTO submission_result_history (submissionId,problemDataVersionId,status,score,result,replacedAt) VALUES (1,1,'WrongAnswer',0,?,NOW())",
    [JSON.stringify({ status: 'WrongAnswer', score: 0 })]);
}

async function fingerprints(ds) {
  const data = {};
  for (const table of ['submission', 'submission_detail', 'submission_result_history', 'problem_data_version', 'contest']) {
    const rows = await ds.query('SELECT * FROM ' + table + ' ORDER BY 1');
    if (table === 'submission_detail' && 'scoreInvalidatedAt' in rows[0]) {
      assert.ok(rows[0].scoreInvalidatedAt);
      delete rows[0].scoreInvalidatedAt;
    }
    assert.equal(rows.length, table === 'problem_data_version' ? 2 : 1);
    if (table === 'submission') for (const row of rows) {
      assert.equal(row.judgePriority ?? null, null);
      assert.equal(row.judgePriorityTaskId ?? null, null);
      delete row.judgePriority;
      delete row.judgePriorityTaskId;
    }
    data[table] = sha(JSON.stringify(rows));
  }
  const [row] = await ds.query('SELECT s.score, v.version, h.score AS oldScore, priorPin.version AS oldVersion FROM submission s ' +
    'JOIN submission_result_history h ON h.submissionId=s.id JOIN problem_data_version v ON v.id=s.problemDataVersionId ' +
    'JOIN problem_data_version priorPin ON priorPin.id=h.problemDataVersionId');
  assert.deepEqual([row.score, row.version, row.oldScore, row.oldVersion], [100, 2, 0, 1]);
  return data;
}

// Exercise the upgrader's actual capability probes against the private clone.
// Its production database name is only a literal in information_schema filters.
const guardScript = [
  'import sys, subprocess, pathlib, upgrade',
  'up = object.__new__(upgrade.Upgrade)',
  'up.root = pathlib.Path(sys.argv[1])',
  'probe = sys.argv.pop(2)',
  'up.backup, up.manifest, up.role = up.root/"absent", {}, "web"',
  'def sql(query, database=None):',
  '    assert query.startswith("SELECT ") and database in (None, "libreoj")',
  '    query = query.replace("TABLE_SCHEMA=\'libreoj\'", "TABLE_SCHEMA=DATABASE()")',
  '    return subprocess.check_output(["mariadb", *sys.argv[2:], "-BN", "-e", query], text=True).strip()',
  'up.sql = sql',
  'try: up.assert_drained() if probe=="drain" else up.assert_safe_downgrade()',
  'except upgrade.UpgradeError as error: print(str(error))',
  'else: print("drained")'
].join('\n');

async function guardCases(ds, work, mysql, priorJob) {
  const name = ds.options.database;
  assert.match(name, /^libreoj_upgrade_[a-f0-9]{16}$/);
  const check = (probe='rollback') => execFileSync('python3', ['-B', '-c', guardScript, work, probe, ...mysql, name],
    { cwd: path.join(root, 'deploy'), encoding: 'utf8', timeout: 30000 }).trim();
  const batch = "INSERT INTO contest_rejudge_batch (id,operationId,contestId,operatorId,operatorName,actingOperatorId,pins,cutoff,state,createdAt) VALUES (1,UUID(),1,1,'fixture',1,'[]',1,?,NOW())";
  const storageCases = [
    ['object_deletion', "INSERT INTO object_deletion (storage,uuid,objectName,requestedAt,nextEligibleAt,attempt,fence) VALUES ('minio',UUID(),'old',NOW(),NOW(),0,0)", /object deletion/],
    ['ai_model_budget', "INSERT INTO ai_model_budget (jobId,ownerId,ledger) VALUES (UUID(),1,'{}')", /ai_model_budget/],
    ['file_pin', "INSERT INTO file_pin (uuid,kind,holderHash,createdAt) VALUES (UUID(),'review',REPEAT('a',64),NOW())", /file pins/]
  ];
  const cases = release ? storageCases : [
    ...storageCases,
    ['problem_cleanup', "INSERT INTO problem_cleanup VALUES ('file',UUID(),NOW())", /problem cleanup/],
    ['site_operation', "INSERT INTO site_operation VALUES (1,UUID(),'team',REPEAT('a',64),'1',NOW())", /creation receipts/],
    ['submission_operation', "INSERT INTO submission_operation VALUES (1,UUID(),'practice:1',REPEAT('a',64),NOW(),1)", /submission receipts/],
    ['session_revocation', 'INSERT INTO session_revocation VALUES (1,1,NOW())', /session revocations/],
    ['ai_job_action', "INSERT INTO ai_job_action VALUES (UUID(),1,'replay',UUID(),NOW()+INTERVAL 1 HOUR)", /AI job actions/],
    ['problem_archive_upload', "INSERT INTO problem_archive_upload VALUES (UUID(),1,1,16,NULL,NULL,'uploading',NOW(),NOW()+INTERVAL 1 HOUR)", /archive uploads/],
    ['contest_grade_release', "INSERT INTO contest_grade_release VALUES (1,1,1,'revert',NOW(3),0)", /contest grade publication/],
    ['contest_rejudge_batch', batch.replace('?', "'running'"), /contest rejudge batches/],
    ['ai_testdata_manifest', "INSERT INTO ai_testdata_manifest VALUES (UUID(),UUID(),1,'pending',1,0,0,REPEAT('a',64),REPEAT('b',64),'{}','{}',NOW(),NOW()+INTERVAL 1 DAY)", /AI data manifests/],
    ['contest_rejudge_candidate', "INSERT INTO contest_rejudge_candidate VALUES (1,'pending',REPEAT('a',64),NULL,NULL)", /candidate rejudges/]
  ];
  if (release) {
    assert.match(check('drain'),/Active or queued judge/);
    await finishPriorJob(ds, priorJob);
    assert.equal(check('drain'),'drained');
  }
  assert.equal(check(), 'drained');
  const ledger = confirmed => JSON.stringify({version:1,entries:[{confirmed,reportedTokens:42}]});
  const jobId = randomUUID();
  await ds.query("INSERT INTO ai_model_budget (jobId,ownerId,ledger) VALUES (?,1,?)",[jobId, ledger(false)]);
  assert.match(check(),/ai_model_budget/);
  await ds.query("UPDATE ai_model_budget SET ledger=? WHERE jobId=?", [ledger(true),jobId]);
  assert.equal(check(),"drained");
  assert.equal((await ds.query("SELECT ledger FROM ai_model_budget WHERE jobId=?",[jobId]))[0].ledger,ledger(true));
  await ds.query("DELETE FROM ai_model_budget WHERE jobId=?",[jobId]);
  for (const [table, insert, reason] of cases) {
    if (table === 'contest_rejudge_candidate') await ds.query(batch, ['completed']);
    await ds.query(insert);
    assert.match(check(), reason);
    assert.equal(Number((await ds.query('SELECT COUNT(*) n FROM ' + table))[0].n), 1);
    if (table === 'object_deletion') {
      await ds.query('UPDATE object_deletion SET leaseUntil=NOW(3)+INTERVAL 1 HOUR');
      assert.match(check('drain'), /Active work in object_deletion/);
      await ds.query('UPDATE object_deletion SET leaseUntil=NULL');
      assert.equal(check('drain'), 'drained');
      assert.match(check(), /object deletion/);
      await ds.query('UPDATE object_deletion SET completedAt=NOW(3)');
      assert.equal(check(), 'drained');
    }
    await ds.query('DELETE FROM ' + table);
  }
  assert.equal(check(), 'drained');
  if (release) return cases.length;
  for (const field of ['protocol', 'verification']) {
    await ds.query("INSERT INTO ai_job (id,ownerId,action,status,input,state,createdAt,updatedAt) " +
      "VALUES (UUID(),1,'testdata','failed',?, '{}',NOW(),NOW())", [JSON.stringify({[field]: {version:1}})]);
    assert.match(check(), new RegExp('AI ' + field));
    await ds.query("UPDATE ai_job SET status='cancelled'");
    assert.equal(check(), 'drained');
    await ds.query('DELETE FROM ai_job');
  }
  // A failed job can still be retried by an older worker. A finished
  // attachment checkpoint, cancellation or an absent upload is safe.
  await ds.query("INSERT INTO ai_job (id,ownerId,action,status,input,state,createdAt,updatedAt) " +
    "VALUES (UUID(),1,'import','queued',?, '{}',NOW(),NOW())", [JSON.stringify({attachmentToken:'fixture'})]);
  for (const status of ['queued', 'running', 'failed']) {
    await ds.query('UPDATE ai_job SET status=?', [status]);
    assert.match(check(), /finish or cancel .*imports with attachments/);
  }
  await ds.query('UPDATE ai_job SET state=?', [JSON.stringify({attachmentInstalled:true})]);
  assert.equal(check(), 'drained');
  await ds.query("UPDATE ai_job SET state='{}', status='cancelled'");
  assert.equal(check(), 'drained');
  await ds.query("UPDATE ai_job SET input='{}', status='queued'");
  assert.equal(check(), 'drained');
  await ds.query('DELETE FROM ai_job');
  // All operations use the same receipt table. Only live keys need a compatible reader.
  await ds.query("INSERT INTO submission_operation VALUES (1,UUID(),'hack:1',REPEAT('a',64),NOW(),1)");
  assert.match(check(), /Hack and Self Eval/);
  await ds.query('UPDATE submission_operation SET acceptedAt=NOW()-INTERVAL 31 DAY');
  assert.equal(check(), 'drained');
  await ds.query('DELETE FROM submission_operation');
  await ds.query('UPDATE problem SET isArchived=1 WHERE id=1');
  assert.match(check(), /archived problems/);
  await ds.query('UPDATE problem SET isArchived=0 WHERE id=1');
  assert.equal(check(), 'drained');
  return cases.length + 5;
}

async function seededCounts(ds) {
  const roots = ['user','problem','contest','problem_data_version','submission','submission_detail','submission_result_history'];
  if (release) roots.push('ai_job');
  const [counts] = await ds.query('SELECT '+roots.map(table =>
    '(SELECT COUNT(*) FROM `'+table+'`) AS `'+table+'`').join(','));
  return counts;
}

export async function rehearseAuditedUpgrade({ clone, caseRun, mysql }) {
  return withAuditedTree(async (work, oldTables) => clone(async source => {
    await seed(source);
    const priorJob = release ? (await historicalWorker(work,source).enqueue({id:1},{action:'metadata',problemId:1,count:1})).id : null;
    const before = await fingerprints(source);
    const accepted = await seededCounts(source);
    const dump = execFileSync('mariadb-dump', [...mysql, '--single-transaction', '--skip-comments', '--hex-blob',
      source.options.database], { maxBuffer: 16 * 1024 * 1024, timeout: 60000 });
    for (const [name, initial] of release ? [['965f1b4', []]] : [['audited', []], ['adjacent', adjacent]]) {
      const restoredAt = Date.now();
      await caseRun(name + '-clone-audit-apply-repeat', () => clone(async ds => {
        assert.notEqual(source.options.database, ds.options.database);
        for (const sql of initial) await ds.query(sql);
        const job = '00000000-0000-4000-8000-000000000032';
        const enqueue = "INSERT INTO judge_job(taskId,type,priority,state,createdAt,availableAt,fence,unfinishedLeases,preparationFailures) " +
          "VALUES (?,'Submission',1,'Queued',NOW(3),NOW(3),0,0,0)";
        await ds.query(enqueue, [job]);
        const expected = required.filter(sql => !initial.includes(sql)).sort();
        const plan = await auditSchema(ds);
        assert.deepEqual([...plan.queries].sort(), expected);
        assert.deepEqual(await fingerprints(ds), before);
        const applied = await applySchema(ds);
        assert.deepEqual([...applied.queries].sort(), expected);
        assert.deepEqual((await applySchema(ds)).queries, []);
        assert.deepEqual((await auditSchema(ds)).queries, []);
        assert.deepEqual(await ds.query('SELECT * FROM ai_verification_receipt'), []);
        assert.deepEqual(await ds.query('SELECT * FROM ai_dataset_seed'), []);
        assert(plan.queries.includes('ALTER TABLE `judge_job` ADD `requirements` varchar(255) NULL, ALGORITHM=INSTANT'));
        assert.deepEqual(await ds.query('SELECT state,requirements FROM judge_job WHERE taskId=?', [job]),
          [{state:'Queued', requirements:null}]);
        await ds.query("UPDATE judge_job SET requirements='32' WHERE taskId=?", [job]);
        // The previous backend supplies explicit column lists on both insert and update.
        const other = '00000000-0000-4000-8000-000000000064';
        await ds.query(enqueue, [other]);
        await ds.query("UPDATE judge_job SET fence=fence+1 WHERE taskId=?", [job]);
        assert.deepEqual(await ds.query('SELECT requirements FROM judge_job WHERE taskId IN (?,?) ORDER BY taskId', [job,other]),
          [{requirements:'32'}, {requirements:null}]);
        await ds.query('DELETE FROM judge_job WHERE taskId IN (?,?)', [job,other]);
        assert.deepEqual(await ds.query('SELECT * FROM problem_active_data'), []);
        assert.deepEqual(await ds.query('SELECT judgePriority,judgePriorityTaskId FROM submission'),
          [{judgePriority:null,judgePriorityTaskId:null}]);
        assert.deepEqual(await ds.query('SELECT * FROM problem_statement_revision'), []);
        assert.equal(Number((await ds.query('SELECT privateTestData FROM problem WHERE id=1'))[0].privateTestData), 0);
        await ds.query("INSERT INTO problem_active_data VALUES (1,2,REPEAT('a',64),REPEAT('b',64),1)");
        await ds.query("INSERT INTO problem_file (problemId,type,filename,uuid) VALUES (1,'TestData','legacy-input',UUID())");
        assert.deepEqual(await ds.query("SELECT revision FROM problem_active_data"), [{revision:''}]);
        await ds.query("DELETE FROM problem_file WHERE problemId=1 AND filename='legacy-input'");
        // A logical dump carries the row but no source-account definer.
        for (const sql of JUDGING_TRIGGERS) await ds.query('DROP TRIGGER ' + sql.split(' ')[2]);
        await ds.query("UPDATE problem_active_data SET revision=REPEAT('b',64)");
        assert.deepEqual((await applySchema(ds)).queries, JUDGING_TRIGGERS);
        assert.deepEqual(await ds.query("SELECT revision FROM problem_active_data"), [{revision:''}]);
        const rebound = await ds.query('SELECT DEFINER=CURRENT_USER() AS localOwner FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE()');
        assert.equal(rebound.length,JUDGING_TRIGGERS.length);
        assert.ok(rebound.every(row => Number(row.localOwner) === 1));
        assert.deepEqual((await auditSchema(ds)).installedJudgingGuards, JUDGING_TRIGGERS);
        // A copy can retain managed files without any local job or manifest.
        for (const [initialValue, filename] of [[null, 'sample-managed-id-original.zip'], [0, 'set__AI-managed-case.in']]) {
          await ds.query('UPDATE problem SET privateTestData=? WHERE id=1', [initialValue]);
          await ds.query("INSERT INTO problem_file (problemId,type,filename,uuid) VALUES (1,'TestData',?,UUID())", [filename]);
          assert.deepEqual((await applySchema(ds)).queries, []);
          assert.equal(Number((await ds.query('SELECT privateTestData FROM problem WHERE id=1'))[0].privateTestData), 1);
          await ds.query('DELETE FROM problem_file WHERE problemId=1 AND filename=?', [filename]);
          assert.deepEqual((await applySchema(ds)).queries, []);
          assert.equal(Number((await ds.query('SELECT privateTestData FROM problem WHERE id=1'))[0].privateTestData), 1);
        }
        await ds.query("INSERT INTO ai_testdata_manifest VALUES (UUID(),UUID(),1,'approved',1,0,0,REPEAT('a',64),REPEAT('b',64),'{}','{}',NOW(),NOW()+INTERVAL 1 DAY)");
        await ds.query("INSERT INTO ai_manifest_file SELECT UUID(),id,'TestData','renamed',1,REPEAT('d',64) FROM ai_testdata_manifest WHERE problemId=1 AND state='approved'");
        await ds.query("INSERT INTO ai_job (id,ownerId,problemId,action,status,input,state) VALUES (UUID(),1,1,'testdata','completed','{}',?)",
          [JSON.stringify({technical:{finalCorpus:[{input:{sha256:'e'.repeat(64)},output:{sha256:'f'.repeat(64)}}]}})]);
        await ds.query('UPDATE problem SET privateTestData=NULL WHERE id=1');
        assert.deepEqual((await applySchema(ds)).queries, []);
        assert.equal(Number((await ds.query('SELECT privateTestData FROM problem WHERE id=1'))[0].privateTestData), 1);
        const protectedFiles = () => ds.query("SELECT sha256 FROM ai_generated_file WHERE problemId=1 ORDER BY sha256");
        const expectedFiles = [sha('1'), ...['d','e','f'].map(c=>c.repeat(64))].sort().map(sha256=>({sha256}));
        assert.deepEqual(await protectedFiles(), expectedFiles);
        await ds.query("DELETE FROM ai_manifest_file WHERE filename='renamed'");
        await ds.query("DELETE FROM ai_job WHERE problemId=1 AND action='testdata' AND status='completed'");
        await ds.query("DELETE FROM ai_testdata_manifest WHERE problemId=1 AND state='approved'");
        await ds.query("INSERT INTO problem_statement_revision VALUES (1,1,REPEAT('a',64),NOW(3))");
        assert.deepEqual((await applySchema(ds)).queries, []);
        assert.equal((await ds.query('SELECT * FROM problem_statement_revision')).length, 1);
        assert.deepEqual(await protectedFiles(),expectedFiles);
        assert.deepEqual(await fingerprints(ds), before);
        const refused = initial.length ? 0 : await guardCases(ds, work, mysql, priorJob);
        assert.deepEqual(await fingerprints(ds), before);
        const restored = await seededCounts(ds);
        const lostRows = Object.keys(accepted).reduce((sum,key)=>sum+Math.max(0,Number(accepted[key])-Number(restored[key])),0);
        const recovery = {restoreMigrationAndDrainMs:Date.now()-restoredAt, lostRows, resumedLegacyJobs:Number(release)};
        console.log(JSON.stringify(recovery));
        assert.equal(lostRows,0);
        return { ...recovery, original, tree, oldTables, ddl: expected.length, dumpBytes: dump.length, history: before, refused };
      }, dump));
    }
    if (release) await caseRun('resumes-after-first-storage-table', () => clone(async ds => {
      await ds.query(OBJECT_DELETION_SQL[0]);
      const pending = (await auditSchema(ds)).queries;
      assert(!pending.includes(OBJECT_DELETION_SQL[0]));
      assert(pending.includes(OBJECT_DELETION_SQL[1]));
      assert.deepEqual((await applySchema(ds)).queries, pending);
      assert.deepEqual((await applySchema(ds)).queries, []);
      assert.deepEqual(await fingerprints(ds), before);
      return { unchangedHistory: true, resumed: true };
    }, dump));
    await caseRun('unexpected-schema-refuses-before-first-write', () => clone(async ds => {
      await ds.query('ALTER TABLE submission ADD releaseFixtureUnknown int NULL');
      // SELECT * now includes the added column, so compare with the state just before the refusal
      const altered = await fingerprints(ds);
      await assert.rejects(applySchema(ds), SchemaCompatibilityError);
      assert.deepEqual(await fingerprints(ds), altered);
      assert.equal((await ds.query("SHOW COLUMNS FROM submission LIKE 'releaseFixtureUnknown'")).length, 1);
      const after = (await ds.query('SHOW TABLES')).map(row => Object.values(row)[0]);
      assert.equal(after.length, oldTables);
      assert.ok(!tables.some(name => after.includes(name)));
      return { noMigrationWrites: true };
    }, dump));
    await caseRun('interrupted-ddl-resumes-with-original-data', () => clone(async ds => {
      const [first] = (await auditSchema(ds)).queries;
      const query = ds.query.bind(ds);
      ds.query = async (...args) => {
        const result = await query(...args);
        if (args[0] === first) throw new Error('injected interruption after committed DDL');
        return result;
      };
      try { await assert.rejects(applySchema(ds), /injected interruption/); }
      finally { ds.query = query; }
      assert.deepEqual(await fingerprints(ds), before);
      const rest = await applySchema(ds);
      assert.deepEqual([...rest.queries, first].sort(), [...required].sort());
      assert.deepEqual((await auditSchema(ds)).queries, []);
      assert.deepEqual(await fingerprints(ds), before);
      assert.deepEqual(await fingerprints(source), before);
      assert.equal((await source.query('SHOW TABLES')).length, oldTables);
      return { resumed: true, unchangedSource: true };
    }, dump));
  }, Buffer.alloc(0), work));
}

if (import.meta.main) {
  assert.deepEqual(process.argv.slice(2), ['--metadata-only']);
  await withAuditedTree(async (work, oldTables) => {
    if (release) {
      assert.equal(typeof historicalWorker(work,null).enqueue,'function');
      assert.equal(typeof backend('./dist/ai/ai-job-coordinator.service.js').AiJobCoordinator.prototype.runClaimed,'function');
    }
    console.log(JSON.stringify({ original, tree, oldTables,newTables: tables, ddlStatements: required.length, connected: false }));
  });
}
