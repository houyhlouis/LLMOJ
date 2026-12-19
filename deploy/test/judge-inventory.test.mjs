import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { judgeInventory, inventoryStatus, formatInventory } from '../judge-inventory.mjs';

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE problem(id INT, type TEXT);
    CREATE TABLE problem_judge_info(problemId INT, judgeInfo TEXT);
    CREATE TABLE problem_file(problemId INT, filename TEXT, type TEXT);
    CREATE TABLE submission(id INT, problemId INT, problemDataVersionId INT, status TEXT, taskId TEXT, submitTime TEXT, score INT);
    CREATE TABLE problem_data_version(id INT, problemId INT, judgeInfo TEXT, testData TEXT);
    CREATE TABLE submission_result_history(submissionId INT, problemDataVersionId INT, status TEXT);
    CREATE TABLE hack(id INT, submissionId INT, problemId INT, snapshot TEXT, taskId TEXT, targetFingerprint TEXT);
    CREATE TABLE hack_problem(problemId INT, referenceSubmissionId INT, standardContent TEXT);
    CREATE TABLE submission_detail(submissionId INT, content TEXT, result TEXT); CREATE TABLE file(uuid TEXT);`);
  const commands = [];
  const ds = { createQueryRunner: () => ({ connect: async () => {}, release: async () => {},
    query: async (sql, params = []) => {
      commands.push(sql);
      if (sql === 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ') return;
      if (sql === 'START TRANSACTION READ ONLY') return db.exec('PRAGMA query_only=ON; BEGIN');
      if (sql === 'ROLLBACK') return db.exec('ROLLBACK');
      assert.match(sql, /^SELECT /);
      return db.prepare(sql).all(...params);
    } }) };
  return { db, commands, ds };
}
test('empty read-only inventory has zero findings and exits cleanly', async t => {
  const f = fixture(t), result = await judgeInventory(f.ds);
  assert.equal(inventoryStatus(result), 0);
  assert.deepEqual(result.affectedProblemIds, []);
  assert.equal(f.commands[1], 'START TRANSACTION READ ONLY');
  assert.equal(f.commands.at(-1), 'ROLLBACK');
  const bad = spawnSync(process.execPath, ['deploy/judge-inventory.mjs', '--apply']);
  assert.equal(bad.status, 2);
});

test('inventory identifies affected current and historical records without exposing stored content or changing grades', async t => {
  const { db, ds } = fixture(t);
  const checker = { type: 'custom', interface: 'domjudge' };
  const info = { checker, subtasks: [{ points: 80, testcases: [{ points: 90 }] }] };
  const saved = JSON.stringify(info);
  db.prepare('INSERT INTO problem_judge_info VALUES(?,?)').run(1, saved);
  db.exec(`INSERT INTO problem VALUES(1,'Traditional'),(2,'Traditional'),(3,'Interaction');
    INSERT INTO problem_judge_info VALUES(2,'{}'),(3,'{}');
    INSERT INTO problem_file VALUES(2,'x.in','TestData'),(2,'x.out','TestData'),(2,'x.ans','TestData'),
      (3,'x.in','TestData'),(3,'x.out','TestData'),(3,'x.ans','TestData');
    INSERT INTO submission(id,problemId,problemDataVersionId,status,taskId) VALUES(5,1,NULL,'Accepted',NULL),(6,2,900,'Accepted',NULL),(7,2,10,'Accepted',NULL);
    INSERT INTO submission_detail(submissionId) VALUES(5),(6),(7);
    INSERT INTO submission_result_history VALUES(7,10,'JudgementFailed');
    INSERT INTO hack(id,submissionId,problemId,snapshot,taskId,targetFingerprint) VALUES(1,7,2,'{"target":"private-source-sentinel","testData":{"private-filename":"absent-uuid"}}','running-task','stale');
    INSERT INTO hack_problem VALUES(1,77,NULL);`);
  db.prepare('INSERT INTO problem_data_version VALUES(10,2,?,?)').run(saved, '[]');
  const result = await judgeInventory(ds);
  assert.deepEqual(result.counts, { configurations: 2, legacyNullPins: 1, danglingPins: 1, checkerFailures: 1, hackTargets: 2 });
  assert.deepEqual(result.configurations[0].issues.map(i => [i.reason, i.sum]), [['POINTS_UNDER', 80], ['POINTS_UNDER', 90]]);
  assert.deepEqual(result.configurations[1].issues, [{ reason: 'AMBIGUOUS_TESTCASE_FILES', sets: 1 }]);
  assert.deepEqual(result.affectedProblemIds, [1, 2]);
  assert.equal(result.checkerFailures[0].source, 'pinnedVersion');
  assert.deepEqual(result.hackTargets.map(r => r.issues), [['MISSING_TARGET'], ['STALE_TARGET_FINGERPRINT', 'MISSING_RETAINED_FILE']]);
  assert.equal(inventoryStatus(result), 1);
  assert.doesNotMatch(JSON.stringify(result) + formatInventory(result), /private-source|private-filename|absent-uuid/);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM submission WHERE status='Accepted'").get().n, 3);
});
