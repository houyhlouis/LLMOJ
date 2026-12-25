import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { judgeInventory, inventoryStatus, formatInventory } from '../judge-inventory.mjs';
import { scoreInventory } from '../score-inventory.mjs';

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

function grades(t) {
  const f = fixture(t);
  const { db } = f;
  db.exec(`ALTER TABLE submission ADD COLUMN contestId INT;
    ALTER TABLE submission ADD COLUMN contestSubtaskAllOrNothing INT DEFAULT 0;
    ALTER TABLE submission_result_history ADD COLUMN id INT;
    ALTER TABLE submission_result_history ADD COLUMN result TEXT;
    ALTER TABLE submission_result_history ADD COLUMN score INT;`);
  db.exec('ALTER TABLE problem_data_version ADD COLUMN samples TEXT');
  const pin = (id, subtasks, options = {}, samples = []) => db.prepare('INSERT INTO problem_data_version VALUES(?,1,?,?,?)')
    .run(id, JSON.stringify({subtasks, ...options}), '[]', JSON.stringify(samples));
  const save = (id, version, result, contest = null, allOrNothing = 0, override = null) => {
    db.prepare('INSERT INTO submission(id,problemId,problemDataVersionId,contestId,contestSubtaskAllOrNothing,status,score) VALUES(?,1,?,?,?,?,?)')
      .run(id, version, contest, allOrNothing, override || result.status, override ? 0 : result.score);
    db.prepare('INSERT INTO submission_detail(submissionId,result) VALUES(?,?)').run(id, JSON.stringify(result));
  };
  const result = (score, groups) => {
    const testcaseResult = {};
    const subtasks = groups.map(([earned, fullScore, values], i) => ({
      score: earned, fullScore,
      testcases: values.map((value, j) => {
        if (value === null) return {};
        const testcaseHash = `private-case-${i}-${j}`;
        testcaseResult[testcaseHash] = { score: value, status: value === 100 ? 'Accepted' : 'PartiallyCorrect',
          checkerMessage: 'private-diagnostic' };
        return { testcaseHash };
      })
    }));
    return { score, status: score === 100 ? 'Accepted' : 'PartiallyCorrect', subtasks, testcaseResult };
  };
  return { ...f, pin, save, result };
}

test('score inventory detects changed and exact half totals and subtasks in current and retained results', async t => {
  const { ds, db, commands, pin, save, result } = grades(t);
  pin(1, [{ testcases: [1, 6, 93].map(points => ({ points })) }]);
  pin(2, [{ testcases: [{}] }, { testcases: [{}] }]);
  save(1, 1, result(52, [[52.49999999999999, 100, [48, 92, 50]]]), 9);
  save(2, 1, result(53, [[52.5, 100, [48, 92, 50]]]));
  save(3, 2, result(1, [[0.5, 50, [1]], [0.5, 50, [1]]]));
  save(4, 2, result(100, [[50, 50, [100]], [50, 50, [100]]]), 7, 0, 'Hacked');
  const old = result(20, [[10.000000000000002, 50, [20]], [10, 50, [20]]]);
  db.prepare("INSERT INTO submission_result_history VALUES(1,2,'PartiallyCorrect',22,?,20)").run(JSON.stringify(old));
  const rows = [];
  const counts = await scoreInventory(ds, row => rows.push(row));
  assert.deepEqual(counts, { scanned: 5, flagged: 4, unknown: 0 });
  assert.deepEqual(rows.map(r => [r.submissionId, r.contestId, r.historyId, r.stored, r.recomputed, r.half]),
    [[1, 9, null, 52, 53, true], [2, null, null, 53, 53, true], [3, null, null, 1, 1, false], [1, 9, 22, 20, 20, false]]);
  assert.deepEqual(rows[0].subtasks, [{ subtask: 1, stored: 52.49999999999999, recomputed: 52.5, half: true }]);
  assert.deepEqual(rows[3].subtasks, [{ subtask: 1, stored: 10.000000000000002, recomputed: 10, half: false }]);
  assert.doesNotMatch(JSON.stringify(rows), /private-/);
  assert.equal(commands[1], 'START TRANSACTION READ ONLY');
  assert.equal(commands.at(-1), 'ROLLBACK');
  assert.equal(db.prepare('SELECT score FROM submission WHERE id=1').get().score, 52);
  assert.equal(db.prepare('SELECT result FROM submission_result_history WHERE id=22').get().result, JSON.stringify(old));
  assert.equal(spawnSync(process.execPath, ['deploy/score-inventory.mjs', '--apply']).status, 2);
});

test('score scan pages through contest overrides, skipped groups and samples and identifies unavailable inputs', async t => {
  const { db, ds, pin, save, result } = grades(t);
  const groups = [{ testcases: [{}, {}] }, { testcases: [{}], dependencies: [0] }];
  pin(1, groups);
  pin(2, groups, { runSamples: true, hiddenSamples: [{inputFile:'hidden.in',outputFile:'hidden.out'}] },
    [{ inputData: ' ' }, { outputData: 'answer' }]);
  for (let id = 1; id <= 17; id++)
    save(id, 1, result(0, [[0, 50, [95, null]], [0, 50, [null]]]), 4, 1);
  const failed = result(0, [[0, 50, [null, null]], [0, 50, [null]]]);
  failed.samples = [{ testcaseHash: 'sample' }, {}];
  failed.testcaseResult.sample = { score: 0, status: 'WrongAnswer' };
  save(18, 2, failed);
  save(19, null, result(0, []));
  save(20, 1, result(25, [[25, 50, [100, null]], [0, 50, [0]]]));
  const full = result(100, [[50, 50, [100, 100]], [50, 50, [100]]]);
  save(21, 2, full);
  save(22, 2, full);
  db.prepare('UPDATE submission_detail SET content=? WHERE submissionId=22').run(JSON.stringify({skipSamples:true}));
  const rows = [];
  const counts = await scoreInventory(ds, row => rows.push(row));
  assert.deepEqual(counts, { scanned: 22, flagged: 0, unknown: 3 });
  assert.deepEqual(rows.map(r => [r.submissionId, r.unknown]), [
    [19, 'MISSING_PINNED_SETTINGS'], [20, 'INVALID_OR_INCOMPLETE_RESULT'], [21, 'INVALID_OR_INCOMPLETE_RESULT']
  ]);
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
