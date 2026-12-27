// The real TypeORM projections, timeline, scoring and contest endpoints. Run with the repository's pinned Node.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { test } = require("node:test");
const ts = require("typescript");

require("reflect-metadata");
require.extensions[".ts"] = (module, filename) =>
  module._compile(ts.transpileModule(fs.readFileSync(filename, "utf8"), {
    compilerOptions: {
      target: ts.ScriptTarget.ES2019, module: ts.ModuleKind.CommonJS, esModuleInterop: true,
      experimentalDecorators: true, emitDecoratorMetadata: true
    }
  }).outputText, filename);
const main = require.resolve("../main.ts");
require.cache[main] = { id: main, filename: main, loaded: true, exports: { appGitRepoInfo: {} } };
String.prototype.format ||= function (...args) { return require("node:util").format(String(this), ...args); };

const { DataSource } = require("typeorm");
const { ContestScoreService } = require("./contest-score.service.ts");
const { ContestService } = require("./contest.service.ts");
const { ContestAccessService } = require("./contest-access.service.ts");
const { ContestController } = require("./contest.controller.ts");
const { applyContestElapsedCutoff } = require("./contest-virtual-timeline.ts");
const { scoreContest } = require("./contest-scoring.ts");
const { SubmissionEntity } = require("../submission/submission.entity.ts");
const { ContestScoreRevisionService } = require("../submission/contest-score-revision.service.ts");
const { StatisticsOutboxService } = require("../submission/statistics-outbox.service.ts");

const source = new DataSource({
  type: "mariadb", database: "virtual_scores_fixture", entities: [path.join(__dirname, "../**/*.entity.ts")]
});
const metadata = source.buildMetadatas();
const start = new Date("2026-01-11T10:20:00Z");
const at = (base, seconds) => new Date(+base + seconds * 1000);
const contest = { id: 6, rule: "ioi", startTime: start, endTime: at(start, 240) };
const virtualA = at(start, 600);
const virtualB = at(start, 1200);
const problems = [{ id: 4, weight: 2, title: "Four" }, { id: 5, weight: 1, title: "Five" }];

async function fixture(t) {
  await metadata;
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE user (id INTEGER PRIMARY KEY, username TEXT, isAdmin INTEGER DEFAULT 0);
    INSERT INTO user(id,username) VALUES (2,'u2'),(5,'u5'),(7,'u7'),(9,'u9');
    CREATE TABLE submission (id INTEGER PRIMARY KEY, contestId INTEGER, submitterId INTEGER, contestProblemId INTEGER,
      submitTime TEXT, status TEXT, score INTEGER, problemDataVersionId INTEGER);
    CREATE TABLE submission_detail (submissionId INTEGER PRIMARY KEY, result TEXT);
    CREATE TABLE contest_problem (id INTEGER PRIMARY KEY, contestId INTEGER);
    CREATE TABLE contest_score_revision (contestId INTEGER PRIMARY KEY, officialRevision INTEGER NOT NULL DEFAULT 0,
      virtualRevision INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE contest_score_change (id INTEGER PRIMARY KEY, contestId INTEGER NOT NULL, isVirtual INTEGER NOT NULL);
    INSERT INTO contest_problem VALUES (4,6), (5,6);
    CREATE TABLE contest_virtual_participation (id INTEGER PRIMARY KEY, contestId INTEGER, userId INTEGER, startTime TEXT, endTime TEXT);
    CREATE TABLE DUAL (dummy INTEGER);
    INSERT INTO DUAL VALUES (1);
  `);
  db.function("TIMESTAMPADD", (_unit, seconds, date) => at(new Date(date), seconds).toISOString());
  const runner = source.createQueryRunner();
  const queries = [];
  runner.query = async (sql, args) => {
    if (sql.startsWith("INSERT INTO `contest_score_change`")) return db.prepare(sql).run(...args);
    // Track the large scoring reads separately from the one-row revision lookup.
    if (sql.includes("`contest_score_revision`")) return db.prepare(sql).all(...args);
    queries.push(sql);
    // SQLite accepts a quoted function unit. Parameters and timestamps use the same sortable UTC representation.
    const converted = sql.replace(/TIMESTAMPADD\(SECOND,/ig, "TIMESTAMPADD('SECOND',");
    return { records: db.prepare(converted).all(...args.map(v => v instanceof Date ? v.toISOString() : v)) };
  };
  const counters = new Map();
  const revision = new ContestScoreRevisionService(runner.manager, {
    increment: async key => counters.set(key, (counters.get(key) || 0) + 1),
    cacheGet: async key => String(counters.get(key) || 0)
  });
  const scoringDb = {
    getRepository: entity => runner.manager.getRepository(entity),
    query: (sql, args) => runner.manager.query(sql, args),
    transaction: (isolation, read) => {
      assert.equal(isolation, "REPEATABLE READ");
      return read(runner.manager);
    }
  };
  const scores = Object.assign(new ContestScoreService(scoringDb), { scoreRevisions: revision });
  const outbox = Object.assign(Object.create(StatisticsOutboxService.prototype), { contestScores: revision });
  const insertRun = db.prepare("INSERT INTO contest_virtual_participation VALUES (NULL,?,?,?,?)");
  for (const [user, base] of [[7, virtualA], [9, virtualB]]) {
    insertRun.run(contest.id, user, base.toISOString(), at(base, 240).toISOString());
  }
  const insert = db.prepare("INSERT INTO submission VALUES (?,?,?,?,?,?,?,?)");
  const detail = db.prepare("INSERT INTO submission_detail VALUES (?,?)");
  function add(id, user, base, seconds, problemId, status, score, version = 1, subScores, contestId = contest.id) {
    const when = at(base, seconds);
    insert.run(id, contestId, user, problemId, when.toISOString(), status, score, version);
    const subtasks = subScores?.map(value => ({ fullScore: 50, score: value }));
    if (subtasks) detail.run(id, JSON.stringify({ subtasks }));
    return { id, submitterId: user, contestProblemId: problemId, submitTime: when, status, score, problemDataVersionId: version, subtasks };
  }
  const official = [
    add(1, 2, start, 0, 4, "WrongAnswer", 0),
    add(2, 2, start, 20, 4, "Accepted", 100, 1, [50, 50]),
    add(3, 5, start, 21, 4, "PartiallyCorrect", 50, 2, [0, 50]),
    add(4, 2, start, 239, 5, "Accepted", 100)
  ];
  // Expected scoring submissions for each virtual user live directly on the official timeline.
  function virtual(id, user, base, seconds, ...rest) {
    return { ...add(id, user, base, seconds, ...rest), submitTime: at(start, seconds) };
  }
  const replay = [
    virtual(5, 7, virtualA, 0, 4, "WrongAnswer", 0),
    virtual(6, 7, virtualA, 20, 4, "Accepted", 100, 1, [50, 50]),
    virtual(7, 7, virtualA, 23, 5, "WrongAnswer", 0),
    virtual(8, 9, virtualB, 19, 5, "PartiallyCorrect", 50, 1, [50, 0]),
    virtual(9, 9, virtualB, 20, 5, "PartiallyCorrect", 50, 2, [0, 50]),
    virtual(10, 9, virtualB, 22, 5, "PartiallyCorrect", 50, 2, [50, 0])
  ];
  // At the exclusive ends, before start, reserved for a different contest, or by a user with no run.
  add(11, 2, start, 240, 5, "Accepted", 100);
  add(12, 7, virtualA, 240, 5, "Accepted", 100);
  add(13, 7, virtualA, -1, 5, "Accepted", 100);
  add(14, 7, virtualA, 1, 5, "Accepted", 100, 1, null, 99);
  add(15, 8, virtualB, 0, 5, "Accepted", 100);
  return { db, scores, runner, revision, outbox, queries, official, replay };
}

function expectedScores(rule, official, replay, elapsed = Infinity) {
  return scoreContest(rule, start, problems, [...official, ...replay].filter(s => +s.submitTime <= +start + elapsed))
    .map(row => [7, 9].includes(row.userId) ? {
      ...row, virtual: true, virtualStartTime: row.userId === 7 ? virtualA : virtualB
    } : row);
}

test("merged ranking matches an independent official timeline for every rule, at exact cutoff instants", async t => {
  const { scores, official, replay } = await fixture(t);
  for (const rule of ["noi", "ioi", "acm", "strictioi"]) {
    const c = { ...contest, rule };
    for (const elapsed of [0, 19999, 20000, 20999, 21000, 22000, Infinity]) {
      const rows = await scores.virtualScores(c, problems, elapsed);
      assert.deepEqual(rows, expectedScores(rule, official, replay, elapsed), `${rule} at ${elapsed}ms`);
    }
  }
  const strict = await scores.virtualScores({ ...contest, rule: "strictioi" }, problems);
  const entry = strict.find(row => row.userId === 9).problems[5];
  assert.equal(entry.score, 100);
  assert.equal(entry.versions, 2);
  assert.deepEqual(entry.subtasks.map(s => s.submissionId), [10, 9]);
});

test("the contest submission query uses the same half-open windows and exact elapsed cutoff as the scores", async t => {
  const { runner } = await fixture(t);
  const idsAt = async elapsed => {
    const query = runner.manager.getRepository(SubmissionEntity).createQueryBuilder("s")
      .select("s.id").where("s.contestId = :id", { id: contest.id });
    const rows = await applyContestElapsedCutoff(query, contest, elapsed).orderBy("s.id").getMany();
    return rows.map(row => row.id);
  };
  assert.deepEqual(await idsAt(19999), [1, 5, 8]);
  assert.deepEqual(await idsAt(20000), [1, 2, 5, 6, 8, 9]);
  assert.deepEqual(await idsAt(999999), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
});

test("checkpoint transfer is exact and atomic across failure, retry and multiple contests", async t => {
  const { db, runner, revision } = await fixture(t);
  db.exec("INSERT INTO contest_score_revision VALUES (6,9007199254740993,2)");
  for (const [id, virtual] of [[9, true], [6, false], [6, true], [6, false]])
    await revision.noteChange(runner.manager, id, virtual);
  let interrupt = true;
  const run = runner.query;
  runner.query = async (sql, args) => {
    if (sql === "SET TRANSACTION ISOLATION LEVEL READ COMMITTED") return;
    if (sql === "START TRANSACTION") return db.exec("BEGIN");
    if (sql === "COMMIT" || sql === "ROLLBACK") return db.exec(sql);
    if (sql.startsWith("INSERT INTO `contest_score_revision`")) {
      // Expand the driver's bulk parameter and translate MariaDB's upsert syntax.
      const [values] = args;
      assert.deepEqual(values, [[6, 2, 1], [9, 0, 1]]);
      const statement = sql.replace("VALUES ?", "VALUES " + values.map(() => "(?,?,?)").join(","))
        .replace("ON DUPLICATE KEY UPDATE", "ON CONFLICT(contestId) DO UPDATE SET")
        .replace(/VALUES\((\w+)\)/g, "excluded.$1");
      // node:sqlite binds JS numbers as doubles. MariaDB receives integer literals in this query.
      return db.prepare(statement).run(...values.flat().map(BigInt));
    }
    if (sql.startsWith("DELETE FROM `contest_score_change`")) {
      const result = db.prepare(sql).run(...args);
      if (interrupt) throw new Error("interrupted before commit");
      return { records: [], affected: result.changes };
    }
    if (sql.includes("FROM `contest_score_change` `delta`")) {
      assert.match(sql, /LIMIT 5000 FOR UPDATE SKIP LOCKED$/);
      sql = sql.replace(" FOR UPDATE SKIP LOCKED", "");
    }
    return run(sql, args);
  };
  const pending = () => db.prepare("SELECT COUNT(*) n FROM contest_score_change").get().n;
  const check = async () => {
    assert.equal(await revision.revision(6, true), "9007199254740995:3");
    assert.equal(await revision.revision(9, true), "0:1");
  };
  await check();
  await assert.rejects(revision.compact(), /interrupted before commit/);
  assert.equal(pending(), 4);
  await check();
  interrupt = false;
  assert.equal(await revision.compact(), 4);
  assert.equal(pending(), 0);
  assert.equal(await revision.compact(), 0);
  await check();
});

test("each virtual score revision affects only the virtual cache; the exact prefix is shared", async t => {
  const { db, scores, runner, revision, outbox, queries, replay } = await fixture(t);
  const official = await scores.contestScores(contest, problems);
  const initialReads = queries.length;
  const [first, same] = await Promise.all([20000, 20500].map(elapsed => scores.virtualScores(contest, problems, elapsed)));
  assert.equal(first, same);
  assert.equal(queries.length, initialReads + 1, "one projected timeline for concurrent readers");
  const later = await scores.virtualScores(contest, problems, 21000);
  assert.notEqual(first, later);
  assert.equal(queries.length, initialReads + 1, "different elapsed times reuse the projected timeline");
  const virtualSubmission = { ...replay[1], contestId: contest.id, submitTime: at(virtualA, 20) };
  for (const status of ["Fake", "Pending", "Accepted"]) {
    db.prepare("UPDATE submission SET status=?, score=? WHERE id=6").run(status, status === "Accepted" ? 100 : 0);
    await outbox.record(runner.manager, virtualSubmission, { ...virtualSubmission, status });
    assert.equal(await revision.revision(contest.id), "0");
    assert.equal(await scores.contestScores(contest, problems), official);
    const refreshed = await scores.virtualScores(contest, problems, 20000);
    assert.equal(refreshed.find(row => row.userId === 7).score, status === "Accepted" ? 200 : 0);
  }
  // Official changes invalidate both scoreboards.
  await revision.noteChange(runner.manager, contest.id);
  assert.notEqual(await scores.contestScores(contest, problems), official);
  assert.notEqual(await scores.virtualScores(contest, problems, 20000), first);
});

test("personal virtual timelines isolate users and exact prefixes across moderation and rejudge", async t => {
  const { db, scores, runner, outbox, queries, replay } = await fixture(t);
  for (const status of ["PartiallyCorrect", "Fake", "Pending", "Accepted"]) {
    db.prepare("UPDATE submission SET status=?,score=? WHERE id=6").run(status, status === "Accepted" ? 100 : 30);
    const original = { ...replay[1], contestId: contest.id, submitTime: at(virtualA, 20) };
    await outbox.record(runner.manager, original, { ...original, status });
    for (const elapsed of [19999, 20000, 20500, Infinity]) {
      const full = await scores.virtualScores(contest, problems, elapsed);
      for (const user of [7, 9]) {
        const personal = await scores.virtualScores(contest, problems, elapsed, true, user);
        assert.deepEqual(personal.map(row => row.userId), [user]);
        assert.deepEqual(personal[0].problems, full.find(row => row.userId === user).problems);
      }
    }
  }
  assert(queries.some(sql => /WHERE.*`s`\.`submitterId` = \?/.test(sql)));
});

test("a finished virtual participant's overview reads the public and personal boards from one snapshot", async t => {
  const { scores, runner } = await fixture(t);
  const strict = { ...contest, rule: "strictioi" };
  const access = {
    board: async (actor, _id, snapshot) => ({ actor, view: { snapshot }, contest: strict, manager: false, now: +virtualB, wallNow: +virtualB, participation: {
      startTime: virtualA, endTime: at(virtualA, 240)
    } }),
    canSeeOwnResults: async () => true,
    scoreboard: async () => "allowed",
    canSubmit: async () => false,
    virtualStartReason: async () => "ALREADY_USED"
  };
  let snapshots = 0;
  const db = { transaction: (isolation, read) => {
    assert.equal(isolation, "REPEATABLE READ");
    snapshots++;
    return read(runner.manager);
  } };
  scores.db.transaction = () => assert.fail("opened a second scoring snapshot");
  const service = new ContestService(db, access, scores, { problemList: async (_id, view) => {
    assert.equal(view.snapshot, runner.manager);
    return problems;
  } });
  const page = await service.detail({ id: 7 }, contest.id);
  assert.equal(snapshots, 1);
  assert.equal(page.problemStats[4].attempted, 2);
  assert.equal(page.ownResults[4].score, 100);
  assert.equal(page.ownResults[4].submissionId, 6);
});

test("virtual cache bounds, expiry and a missing revision keep timelines fresh", async t => {
  const { scores, queries } = await fixture(t);
  for (const elapsed of [0, 19000, 20000, 21000, 22000, 23000, 239000]) {
    await scores.virtualScores(contest, problems, elapsed);
    await scores.virtualScores(contest, problems, elapsed, false);
  }
  const cache = scores.virtualCache.get(contest.id);
  assert.equal((await cache.scores).snapshots.size, 8);
  assert.equal(queries.length, 1);
  cache.at -= 61000;
  await scores.virtualScores(contest, problems);
  assert.equal(queries.length, 2);
  for (let id = 100; id < 110; id++) await scores.virtualScores({ ...contest, id }, problems);
  assert.equal(scores.virtualCache.size, 8);
  assert.equal(scores.virtualCache.has(contest.id), false);

  scores.scoreRevisions = { revision: async (_id, virtual) => {
    if (virtual) throw new Error("revision unavailable");
    return "0";
  } };
  const before = queries.length;
  await scores.virtualScores(contest, problems, 20000);
  await scores.virtualScores(contest, problems, 20000);
  assert.equal(queries.length, before + 2);
  assert.equal(scores.virtualCache.has(contest.id), false);
});

test("ranklist defaults are byte-stable; presence, opt-in, active clocks, CSV, and rule secrecy go through the endpoints", async t => {
  const { db, scores, official, replay } = await fixture(t);
  const access = Object.assign(Object.create(ContestAccessService.prototype), {
    privileges: { userHasPrivilege: async () => true }
  });
  const viewer = { id: 7 };
  const c = { ...contest };
  const ctx = { contest: c, manager: false, now: +virtualB, virtualRun: null };
  access.boardRows = async (tx, user) => ({ actor: await tx.findOne(require("../user/user.entity.ts").UserEntity, { where: { id: user.id }, select: { id: true, isAdmin: true } }), contest: c });
  access.open = async () => ctx;
  const service = Object.assign(Object.create(ContestService.prototype), {
    access, scores, contestProblems: { problemList: async () => problems },
    db: scores.db
  });
  const endpoint = new ContestController(service);
  const body = rows => JSON.stringify({ problems, rows: rows.map(row => ({ ...row, username: "u" + row.userId })) });
  const expected = body(scoreContest(c.rule, start, problems, official));
  const ranklist = (data = {}) => endpoint.ranklist(viewer, { id: contest.id, data });
  assert.equal(JSON.stringify(await ranklist()), expected);
  assert.equal(JSON.stringify(await ranklist({ virtual: "true" })), expected);
  assert.equal(JSON.stringify(await ranklist({ virtual: true })), body(expectedScores(c.rule, official, replay)));
  assert.equal(JSON.stringify(await ranklist({ virtual: false })), expected);
  assert.equal(await scores.hasVirtualParticipants(c), true);
  const csv = () => endpoint.export(viewer, { id: contest.id, data: { virtual: true } }).then(result => result.csv);
  const fullCsv = await csv();
  assert.doesNotMatch(fullCsv, /"u7"|"u9"/);
  assert.match(fullCsv, /"Time \(seconds\)"/);
  for (const row of JSON.parse(expected).rows) {
    assert(fullCsv.includes(`${row.rank},"u${row.userId}",${row.score},${row.penalty},`));
  }
  Object.assign(ctx, { now: +at(start, 20), virtualRun: { startTime: virtualA, endTime: at(virtualA, 240) } });
  assert.equal(JSON.stringify(await ranklist()), body(expectedScores(c.rule, official, replay, 20000)));
  const partial = await csv();
  assert.match(partial, /"u2"/);
  assert.doesNotMatch(partial, /"u5"|"u7"|"u9"/, "neither future official rows nor virtual rows in the export");
  for (const rule of ["strictioi", "noi"]) {
    c.rule = rule;
    await assert.rejects(ranklist({ virtual: true }), /Ranklist is hidden/);
    await assert.rejects(csv(), /Ranklist is hidden/);
  }
  db.exec("DELETE FROM submission WHERE submitterId IN (7,9);");
  assert.equal(await scores.hasVirtualParticipants(c), false, "an empty run has no ranked row");
});

test("both worker generations commit one exact grade for all scoring views and share legacy layouts", async t => {
  const { JudgeQueueService } = require("../judge/judge-queue.service.ts");
  const { SubmissionJudgingService } = require("../submission/submission-judging.service.ts");
  const { db, scores } = await fixture(t);
  db.exec("DELETE FROM submission; DELETE FROM submission_detail");
  const board = { ...contest, rule: "strictioi" };
  const judging = Object.assign(Object.create(SubmissionJudgingService.prototype), {
    problemTypeFactoryService: { type: () => ({ getTimeAndMemoryUsedFromFinishedSubmissionProgress: () => ({}) }) }
  });
  const insert = db.prepare("INSERT INTO submission VALUES (?,?,?,?,?,?,?,?)");
  const detail = db.prepare("INSERT INTO submission_detail VALUES (?,?)");
  const save = (id, user, result) => {
    insert.run(id, board.id, user, 5, at(start, id).toISOString(), result.status, result.score, 12);
    detail.run(id, JSON.stringify(result));
  };
  const queue = Object.assign(Object.create(JudgeQueueService.prototype), {
    connection: { query: async () => [{ state: "Leased", fence: 1, leaseOwner: "worker" }] },
    endLease: async () => true,
    taskServices: new Map([["Submission", {
      onTaskProgress: async (taskId, progress, completion) => {
        assert.ok(await completion.confirm({}));
        const grade = judging.finishedVerdict("Traditional", taskId, progress, completion);
        assert.equal(grade.result.score, grade.score);
        save(Number(taskId), Number(taskId), grade.result);
        return true;
      }
    }]])
  });
  const wire = (weights, cases, totals, score) => ({
    progressType: "Finished", totalOccupiedTime: 3, status: "PartiallyCorrect", score,
    subtasks: weights.map((fullScore, i) => ({
      fullScore, score: totals[i], testcases: cases[i].map(value => ({ testcaseHash: "case-" + value }))
    })),
    testcaseResult: Object.fromEntries(cases.flat().map(score => ["case-" + score, {
      score, status: score === 100 ? "Accepted" : "PartiallyCorrect"
    }]))
  });
  const report = async (id, subtasks, progress, problemType = "Traditional") => {
    const task = { type: "Submission", taskId: String(id), extraInfo: { problemType, judgeInfo: { subtasks } } };
    assert.ok(await queue.onTaskProgress(task, { fence: 1, connectionId: "worker" }, progress));
    return JSON.parse(db.prepare("SELECT result FROM submission_detail WHERE submissionId=?").get(id).result);
  };
  const oldWeights = [66.6, 100 - 66.6], newWeights = [66.6, 33.4];
  const historical = wire(oldWeights, [[100],[0]], [66.6,0], 67);
  save(1, 2, historical);
  const layout = [{points: 66.6, testcases: [{}]}, {testcases: [{}]}];
  const second = await report(2, layout, wire(newWeights, [[0],[100]], [0,33.4], 33));
  const previousWorker = await report(3, layout, wire(oldWeights, [[0],[100]], [0,oldWeights[1]], 33));
  assert.deepEqual(previousWorker.subtasks, second.subtasks);
  assert.deepEqual(previousWorker.completion.scoring, second.completion.scoring);
  assert.equal(second.completion.scoring.layout, oldWeights.join(","));
  save(4, 3, historical);
  const one = [{ testcases: [{ points: 100 }] }];
  const boundary = wire([100], [[14.5]], [14.5], 15);
  save(5, 5, boundary);
  assert.equal((await report(6, one, boundary)).score, 15);
  const oldWire = wire([100], [[48,92,50]], [52.49999999999999], 52);
  const corrected = await report(7, [{testcases:[1,6,93].map(points => ({points}))}], oldWire);
  assert.deepEqual([corrected.score,corrected.subtasks[0].score],[53,52.5]);
  assert.equal(oldWire.score, 52, "the acknowledged message stays byte-stable");
  const split = [0.0000001,99.9999999].map(points => ({points, testcases: [{}]}));
  const below = await report(8, split, wire(split.map(s => s.points), [[0.49999999999999994],[0.5]], [0,0.5], 1));
  assert.equal(below.score, 0, "exact sum is below a half despite projecting to a half");
  const chained = [
    {points:0, scoringType:"GroupMul", testcases:[{},{},{}]},
    {points:100, dependencies:[0], testcases:[{}]}
  ];
  const tiny = wire([0,100], [[1e-200,1e-200,100],[100]], [0,0], 0);
  const missing = structuredClone(tiny);
  missing.subtasks[0].testcases[2] = {};
  const fail = queue.fail;
  let failure;
  queue.fail = async (...args) => { failure = args; };
  const incomplete = { type: "Submission", taskId: "21", extraInfo: { judgeInfo: { subtasks: chained } } };
  assert.equal(await queue.onTaskProgress(incomplete, { fence: 1, connectionId: "worker" }, missing), false);
  assert.match(failure[1], /subtask 1, testcase 3/);
  queue.fail = fail;
  assert.equal(db.prepare("SELECT COUNT(*) n FROM submission WHERE id=21").get().n,0);
  assert.equal((await report(10, chained, tiny)).score,100);
  const skipped = wire([0,100], [[0,0,0],[0]], [0,0], 0);
  skipped.subtasks[0].testcases.splice(1,2,{},{});
  skipped.subtasks[1].testcases = [{}];
  assert.equal((await report(11, chained, skipped)).score,0);
  const near = wire([100], [[99.99999999999999]], [100], 100);
  assert.equal((await report(12, one, near)).score,100);
  const mixed = [{testcases: [{points: 0},{points: 1},{points: 6},{points: 93}]}];
  for (const [id, problemType, status] of [
    [13, "Traditional", "FileError"], [14, "Traditional", "JudgementFailed"],
    [15, "Interaction", "JudgementFailed"], [16, "Communication", "JudgementFailed"],
    [17, "SubmitAnswer", "FileError"], [18, "SubmitAnswer", "JudgementFailed"]
  ]) {
    const message = wire([100], [[0,48,92,50]], [52.49999999999999], 52);
    message.status = message.testcaseResult["case-0"].status = status;
    const result = await report(id, mixed, message, problemType);
    assert.deepEqual([result.status,result.score,result.subtasks[0].score], [status,53,52.5]);
    assert.equal(result.completion.scoring.subtasks[0].accepted, false);
  }
  const duplicate = [{testcases: [{},{}]}];
  for (const [id, status, score] of [[19, "Accepted", 100], [20, "TimeLimitExceeded", 0]]) {
    const message = wire([100], [[score,score]], [50], 50);
    message.status = "TimeLimitExceeded";
    message.testcaseResult["case-" + score].status = status;
    const result = await report(id, duplicate, message);
    assert.deepEqual([result.status, result.score, result.subtasks[0].score], [status,score,score]);
    assert.equal(result.completion.scoring.subtasks[0].accepted, score === 100);
  }
  const read = async rule => new Map((await scores.contestScores({ ...board, rule }, problems))
    .map(row => [row.userId, row.problems[5]]));
  for (const rule of ["noi","ioi","strictioi"]) {
    const rows = await read(rule);
    assert.deepEqual([6,7,8].map(id => rows.get(id).score),[15,53,0]);
    assert.deepEqual([13,14,15,16,17,18,19,20].map(id => rows.get(id).score), [53,53,53,53,53,53,100,0]);
  }
  const strict = await read("strictioi");
  assert.deepEqual([10,11,12].map(id => strict.get(id).score),[100,0,100]);
  assert.equal(strict.get(12).status, "PartiallyCorrect");
  for (const id of [2,3]) {
    const entry = strict.get(id);
    assert.deepEqual([entry.score,entry.status],[100,"Accepted"]);
    assert.deepEqual(entry.subtasks.map(s => s.submissionId), id === 2 ? [1,2] : [4,3]);
  }
  assert.equal(strict.get(5).score, 14, "the historical-only group keeps the previous normalization");
  assert.deepEqual(JSON.parse(db.prepare("SELECT result FROM submission_detail WHERE submissionId=1").get().result), historical);
  const merged = await scores.virtualScores(board, problems);
  assert.equal(merged.find(row => row.userId === 6).problems[5].score,15);
  assert.equal(merged.find(row => row.userId === 2).problems[5].score,100);
});
