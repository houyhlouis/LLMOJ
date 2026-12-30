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
    CREATE TABLE contest (id INTEGER PRIMARY KEY);
    INSERT INTO contest VALUES (6);
    CREATE TABLE contest_grade_generation (contestId INTEGER PRIMARY KEY,token TEXT);
    INSERT INTO user(id,username) VALUES (2,'u2'),(5,'u5'),(7,'u7'),(9,'u9');
    CREATE TABLE submission (id INTEGER PRIMARY KEY, contestId INTEGER, submitterId INTEGER, contestProblemId INTEGER,
      submitTime TEXT, status TEXT, score INTEGER, problemDataVersionId INTEGER);
    CREATE TABLE submission_detail (submissionId INTEGER PRIMARY KEY, result TEXT, scoreInvalidatedAt TEXT DEFAULT CURRENT_TIMESTAMP);
    CREATE TRIGGER changed AFTER UPDATE OF result ON submission_detail
      BEGIN UPDATE submission_detail SET scoreInvalidatedAt=CURRENT_TIMESTAMP WHERE submissionId=NEW.submissionId; END;
    CREATE TABLE contest_grade_release (contestId INTEGER PRIMARY KEY,batchId INTEGER,actorId INTEGER,action TEXT,lastId INTEGER,activatedAt TEXT);
    CREATE TABLE contest_grade_delta (batchId INTEGER,submissionId INTEGER,prior TEXT,judged TEXT,originalHash TEXT,judgedHash TEXT,PRIMARY KEY(batchId,submissionId));
    CREATE TABLE contest_problem (id INTEGER PRIMARY KEY, contestId INTEGER);
    CREATE TABLE contest_score_revision (contestId INTEGER PRIMARY KEY, officialRevision INTEGER NOT NULL DEFAULT 0,
      virtualRevision INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE contest_score_change (id INTEGER PRIMARY KEY, contestId INTEGER NOT NULL, isVirtual INTEGER NOT NULL, submitterId INTEGER);
    CREATE TABLE submission_subtask_score (submissionId INTEGER PRIMARY KEY, versionId INTEGER, status TEXT, grade TEXT, taskId TEXT, fence INTEGER, resultDigest TEXT, updatedAt TEXT);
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
    if (sql.endsWith(" LOCK IN SHARE MODE")) return db.prepare(sql.replace(" LOCK IN SHARE MODE","")).all(...args);
    if (sql.startsWith("DELETE FROM `submission_subtask_score`") || sql.startsWith("DELETE FROM contest_grade_generation")) return db.prepare(sql).run(...args);
    if (sql.startsWith("SELECT id,username FROM user") || sql.startsWith("SELECT submitterId,isVirtual") || sql.includes("`contest_score_revision`")) return db.prepare(sql).all(...args);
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
  const detail = db.prepare("INSERT INTO submission_detail(submissionId,result) VALUES (?,?)");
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

test("only pageSize opts into ranklist paging, including on a board larger than 200", async t => {
  const { validateSync } = require("class-validator");
  const { ContestRequestDto } = require("./contest-request.dto.ts");
  const { db, scores } = await fixture(t);
  db.exec("DELETE FROM submission");
  const insert = db.prepare("INSERT INTO submission VALUES (?,6,?,4,?,'Accepted',100,1)");
  for (let id = 1; id <= 201; id++) insert.run(id, id, start.toISOString());
  const access = {
    board: async (actor, id, snapshot) => ({ actor, contest, now: +virtualB, view: { snapshot } }),
    scoreboard: async () => "allowed"
  };
  const endpoint = new ContestController(new ContestService(scores.db, access, scores, { problemList: async () => problems }));
  const request = fields => Object.assign(new ContestRequestDto(), { id: contest.id }, fields);
  const ranklist = fields => {
    const dto = request(fields);
    assert.deepEqual(validateSync(dto), []);
    return endpoint.ranklist(null, dto);
  };
  const full = await ranklist({});
  assert.deepEqual(Object.keys(full), ["problems", "rows"]);
  assert.equal(full.rows.length, 201);
  assert.deepEqual(await ranklist({ page: 1 }), full);
  assert.deepEqual(await ranklist({ page: 2 }), full);
  const first = await ranklist({ page: 1, pageSize: 200 });
  const last = await ranklist({ page: 2, pageSize: 200 });
  assert.deepEqual(await ranklist({ pageSize: 200 }), first);
  assert.deepEqual([first.page, first.pageSize, first.total, first.rows.length, last.rows.length], [1, 200, 201, 200, 1]);
  assert.deepEqual([...first.rows, ...last.rows], full.rows);
  for (const pageSize of [0, 201, 1.5]) assert.equal(validateSync(request({ pageSize }))[0].property, "pageSize");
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
  assert.equal(JSON.stringify(await endpoint.ranklist(viewer, { id: contest.id, page: 1, data: { virtual: true } })), body(expectedScores(c.rule, official, replay)));
  assert.equal(JSON.stringify(await ranklist({ virtual: false })), expected);
  assert.equal(await scores.hasVirtualParticipants(c), true);
  const csv = () => endpoint.export(viewer, { id: contest.id, data: { virtual: true } }).then(result => result.csv);
  const firstPage = await endpoint.ranklist(viewer,{id:contest.id,page:1,pageSize:1});
  const secondPage = await endpoint.ranklist(viewer,{id:contest.id,page:2,pageSize:1});
  assert.deepEqual([firstPage.page,firstPage.pageSize,firstPage.total],[1,1,2]);
  assert.deepEqual([...firstPage.rows,...secondPage.rows],(await ranklist()).rows);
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
  const detail = db.prepare("INSERT INTO submission_detail(submissionId,result) VALUES (?,?)");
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

test("paged projection and changed-owner refresh match full scoring under late commits, new pins and reversals", async t => {
  const { scoreProjection } = require("../submission/contest-score-projection.ts");
  const { db, scores, runner, queries, revision } = await fixture(t);
  db.exec("DELETE FROM submission;DELETE FROM submission_detail;");
  const put = db.prepare("INSERT OR REPLACE INTO submission VALUES(?,?,?,?,?,?,?,?)");
  const putGrade = db.prepare("INSERT OR REPLACE INTO submission_subtask_score VALUES(?,?,?,?,?,?,?,?)");
  const putDetail = db.prepare("INSERT OR REPLACE INTO submission_detail VALUES(?,?,NULL)");
  let state = 341;
  const pick = n => ((state = (Math.imul(1664525, state) + 1013904223) >>> 0) % n);
  const statuses = ["Fake","Pending","Hacked","Accepted","WrongAnswer","FileError","PartiallyCorrect"];
  const history = new Map();
  function change(id) {
    const submitterId = id%47 + 1;
    const instant = history.get(id)?.submitTime ?? at(start, pick(240));
    const status = statuses[pick(statuses.length)];
    const origin = submitterId === 7 ? virtualA : submitterId === 9 ? virtualB : start;
    const row = {
      id,submitterId,contestProblemId:4+id%3,submitTime:instant,status,score:status==="Accepted"?100:pick(90),
      problemDataVersionId:pick(4)||null
    };
    const result = {subtasks:[0,1].map(()=>({score:pick(51),fullScore:50,testcases:["not projected"]})),
      completion:{taskId:"task-"+state,fence:pick(8)},systemMessage:"not projected"};
    const projected = scoreProjection(row,result);
    assert.equal(projected.fence,result.completion.fence);
    assert.equal(projected.taskId,result.completion.taskId);
    assert.equal(projected.versionId,row.problemDataVersionId);
    assert.doesNotMatch(JSON.stringify(projected.grade),/not projected/);
    put.run(id,contest.id,submitterId,row.contestProblemId,new Date(+origin+(+instant-+start)).toISOString(),status,row.score,row.problemDataVersionId);
    putGrade.run(id,projected.versionId,status,JSON.stringify(projected.grade),projected.taskId,projected.fence,projected.resultDigest,+projected.updatedAt);
    putDetail.run(id,JSON.stringify(result));
    history.set(id,{...row,...projected.grade});
    return submitterId;
  }
  for(let id=1;id<=620;id++) change(id);
  for (const rule of ["acm","noi","ioi","strictioi"]) {
    const c = {...contest,rule};
    for (let turn=0;turn<15;turn++) {
      if (turn) {
        const id = turn%5===0 ? 6 : 1+pick(620);
        const owner = change(id);
        await revision.noteChange(runner.manager,c.id,[7,9].includes(owner),owner);
      }
      const all = [...history.values()];
      const official = all.filter(r=>![7,9].includes(r.submitterId));
      const replay = all.filter(r=>[7,9].includes(r.submitterId));
      const elapsed = turn%2===0 ? pick(240)*1000 : Infinity;
      assert.deepEqual(await scores.contestScores(c,problems),scoreContest(rule,start,problems,official));
      assert.deepEqual(await scores.virtualScores(c,problems,elapsed),expectedScores(rule,official,replay,elapsed));
      assert.deepEqual(await scores.virtualScores(c,problems,elapsed,false),expectedScores(rule,official,[],elapsed));
    }
    assert.deepEqual(await scores.contestScores(c,[]),[]);
  }
  assert.ok(queries.some(q=>q.includes("LIMIT 512") && q.includes("ORDER BY")));
  assert.ok(queries.some(q=>q.includes("submitterId` IN")), "an update must select affected owners only");
  // The indexed attempt check may read the invalidation bit. No result or source leaves SQL.
  assert.ok(queries.some(q=>q.includes("scoreInvalidatedAt")));
  assert.equal(queries.some(q=>q.includes("FROM `submission_detail`") || /`(content|result)`/.test(q)), false);
  const { changedOwners, boundCache } = require("./contest-score-cache.ts");
  const late = {revision:"5:1",lastChange:"10"};
  const read = {query:async()=>[{submitterId:3,isVirtual:0}]};
  assert.deepEqual(await changedOwners(read,6,late,"6:1"),new Set([3]));
  assert.equal(await changedOwners(read,6,late,"7:1"),undefined,"late low ID or compacted change");
  assert.equal(await changedOwners(read,6,late,"5:2"),undefined,"wrong scope");
  for (const virtual of [false,true]) {
    const cache = new Map([[1,{bytes:40*1024*1024}]]);
    boundCache(cache,virtual);
    assert.equal(cache.size,0);
  }
});

test("an older writer replacing the same total and version invalidates only that attempt before backfill", async t => {
  const { db, runner, scores } = await fixture(t);
  const problem={...problems[0],weight:1};
  const strict={...contest,rule:"strictioi"};
  const result=(taskId,a,b)=>({completion:{taskId},subtasks:[{score:a,fullScore:50},{score:b,fullScore:50}]});
  db.exec("DELETE FROM submission;DELETE FROM submission_detail");
  for (const id of [1,2]) {
    db.prepare("INSERT INTO submission VALUES(?,?,?,?,?,?,?,?)").run(id,6,2,4,start.toISOString(),"PartiallyCorrect",50,1);
    const old=result("old"+id,50,0);
    db.prepare("INSERT INTO submission_detail VALUES(?,?,NULL)").run(id,JSON.stringify(old));
    db.prepare("INSERT INTO submission_subtask_score(submissionId,versionId,status,grade) VALUES(?,1,'PartiallyCorrect',?)")
      .run(id,JSON.stringify({subtasks:old.subtasks}));
  }
  assert.equal((await scores.contestScores(strict,[problem]))[0].score,50);
  for (const [a,b] of [[0,50],[50,0],[0,50]]) {
    db.prepare("UPDATE submission_detail SET result=? WHERE submissionId=2").run(JSON.stringify(result("changed",a,b)));
    const restarted = new ContestScoreService({transaction:(_level,read)=>read(runner.manager)});
    assert.equal((await restarted.contestScores(strict,[problem]))[0].score,50+b);
    assert.equal((await restarted.virtualScores(strict,[problem]))[0].score,50+b);
  }
});

test("backfill rolls back with its page and rechecks a visited attempt after resuming", async t => {
  const { backfillContestScores } = require("../submission/contest-score-projection.ts");
  const { ContestScoreRevisionService } = require("../submission/contest-score-revision.service.ts");
  const rows = Array.from({length:36},(_,i)=>({id:i+1,contestId:1,status:"Accepted",problemDataVersionId:1}));
  let cursor=0;
  let fail=true;
  let saved = new Map();
  let dirty, fetched=0;
  const pages=[];
  const source = {transaction:async(isolation,work)=>{
    assert.equal(isolation,"READ COMMITTED");
    const pending = new Map(saved);
    let next = cursor;
    const more = await work({
      query: async (sql, args) => {
        if (sql.startsWith("INSERT INTO contest_score_backfill")) return;
        if (sql.startsWith("SELECT lastId")) return [{lastId:cursor,throughId:36}];
        if (sql.startsWith("SELECT 0 lastId")) return [{lastId:0,throughId:36}];
        if (sql.startsWith("UPDATE contest_score_backfill SET lastId=0")) {next=0;return;}
        if (sql.startsWith("SELECT id,")) {
          assert.match(sql,/ORDER BY id LIMIT \? FOR UPDATE/);
          assert.equal(args[2],32);
          pages.push(args[0]);
          return rows.slice(args[0], args[0]+args[2]);
        }
        if (sql.startsWith("SELECT d.submissionId")) {
          assert.match(sql,/d.scoreInvalidatedAt IS NOT NULL/);
          return args[0].filter(id=>!pending.has(id)||id===dirty).map(submissionId=>({submissionId}));
        }
        if (sql.startsWith("SELECT d.result")) {
          fetched++;
          return [{result:JSON.stringify({completion:{taskId:args[0]===dirty?"replacement":"task"+args[0]},subtasks:[]})}];
        }
        if (sql.startsWith("UPDATE submission_detail")) {
          assert.match(sql,/scoreInvalidatedAt=NULL/);
          assert.ok(pending.has(args[0]));
          return;
        }
        assert.match(sql,/UPDATE contest_score_backfill/);
        next=args[0];
        if (fail) throw new Error("lost transaction");
      },
      upsert:async (_entity,row)=>pending.set(row.submissionId,row)
    });
    saved=pending;cursor=next;
    return more;
  }};
  await assert.rejects(backfillContestScores(source),/lost transaction/);
  assert.equal(saved.size,0);
  assert.equal(cursor,0);
  fail=false;
  assert.equal(await backfillContestScores(source),true);
  assert.equal(cursor,32);
  // A rollback writer updates a row behind the durable cursor before upgrade.
  dirty=3;fetched=0;pages.length=0;
  saved.set(35,{taskId:"newer"});
  t.mock.timers.enable({apis:["setTimeout"]});
  const worker=new ContestScoreRevisionService({...source,subscribers:[],hasMetadata:()=>true});
  worker.onModuleInit();
  try {
    for (const delay of [1000,100,100,100]) {
      t.mock.timers.tick(delay);
      await worker.filling;
    }
  } finally {await worker.onModuleDestroy();}
  assert.deepEqual(pages,[32,0,32]);
  assert.equal(fetched,4);
  assert.equal(saved.get(3).taskId,"replacement");
  assert.equal(saved.get(35).taskId,"newer");
  assert.equal(saved.get(36).taskId,"task36");
  assert.equal(await backfillContestScores(source),false);
  assert.equal(saved.size,36);
  dirty=4;fetched=0;
  assert.equal(await backfillContestScores(source,true),true);
  assert.equal(await backfillContestScores(source),false);
  assert.equal(fetched,1);
  assert.equal(saved.get(4).taskId,"replacement");
  assert.equal(saved.get(35).taskId,"newer");
});

test("an activated release exposes the entire board across copy checkpoints and across a reverted tail",async t=>{
  const {db,scores}=await fixture(t);
  const { activateGrades }=require("./contest-candidate-publication.ts");
  const { publishedGrades }=require("./contest-publication.ts");
  db.exec(`CREATE TABLE contest_rejudge_candidate_result(batchId INTEGER,submissionId INTEGER,prior TEXT,judged TEXT);
    DELETE FROM submission;DELETE FROM submission_detail;`);
  const insert=db.prepare("INSERT INTO submission VALUES(?,?,?,?,?,?,?,?)");
  const pending=db.prepare("INSERT INTO contest_grade_delta VALUES(1,?,?,?,NULL,NULL)");
  const ready=db.prepare("INSERT INTO contest_rejudge_candidate_result VALUES(1,?,?,?)");
  for(let i=1;i<=35;i++) {
    insert.run(i,contest.id,100+i,5,start.toISOString(),"WrongAnswer",0,1);
    const before={status:"WrongAnswer",score:0,problemDataVersionId:1};
    const after={status:"Accepted",score:100,problemDataVersionId:2};
    pending.run(i,JSON.stringify({...before,grade:{}}),JSON.stringify({...after,grade:{}}));
    ready.run(i,JSON.stringify({...before,result:{score:0}}),JSON.stringify({...after,result:{score:100}}));
  }
  const manager={
    connection:{hasMetadata:()=>true},
    query:async(sql,args)=>sql.startsWith("SELECT")?db.prepare(sql).all(...args.flat()):db.prepare(sql).run(...args),
    insert:async(_,row)=>db.prepare("INSERT INTO contest_grade_release VALUES(?,?,?,?,?,?)")
      .run(row.contestId,row.batchId,row.actorId,row.action,row.lastId,row.activatedAt.toISOString())
  };
  const assertBoard=async expected=>{
    scores.scoreCache?.clear();
    const rows=await scores.contestScores(contest,problems);
    assert.equal(rows.length,35);
    assert.ok(rows.every(row=>row.score===expected && row.rank===1));
  };
  await assertBoard(0);
  for(const action of ["apply","revert"]){
    const expected=action==="apply"?100:0;
    await activateGrades(manager,contest.id,1,5,action);
    for(const lastId of [0,16,32]){
      db.prepare("UPDATE submission SET status=?,score=?,problemDataVersionId=? WHERE id<=?").run(
        expected?"Accepted":"WrongAnswer",expected,expected?2:1,lastId);
      db.prepare("UPDATE contest_grade_release SET lastId=?").run(lastId);
      await assertBoard(expected);
      const row={id:35,contestId:contest.id,score:100-expected};
      const detail={};
      const history=[];
      await publishedGrades(manager,[row],detail,history);
      assert.deepEqual([row.score,detail.result.score,history[0].score],[expected,expected,100-expected]);
    }
    db.prepare("UPDATE submission SET status=?,score=?,problemDataVersionId=?").run(expected?"Accepted":"WrongAnswer",expected,expected?2:1);
    db.exec("DELETE FROM contest_grade_release");
    await assertBoard(expected);
  }
});
