const assert = require("node:assert/strict");
const test = require("node:test");
require("../redis/register-typescript.cjs");
const main = require.resolve("../main.ts");
require.cache[main] = { id: main, filename: main, loaded: true, exports: { appGitRepoInfo: {} } };
const { ProblemService } = require("./problem.service.ts");
const { ProblemEntity } = require("./problem.entity.ts");
const { ProblemAccessService } = require("./problem-access.service.ts");
const { ProblemController } = require("./problem.controller.ts");
const { ProblemLifecycleService } = require("./problem-lifecycle.service.ts");
const { problemDependencies } = require("./problem-dependencies.ts");
const { ProblemCleanupService } = require("./problem-cleanup.service.ts");
const { StudyListService } = require("../study-list/study-list.service.ts");

test("a new dependency or a revoked grant under the write lock prevents the cascade", async () => {
  const user = { id: 21 };
  const problem = { id: 72, isArchived: false };
  let locked = false, allowed = true, dependency = false;
  const log = [];
  const manager = {
    findOne: async entity => entity === ProblemEntity ? problem : user,
    update: async (_entity, _id, changes) => Object.assign(problem, changes),
    createQueryBuilder() {
      return { select() { return this; }, where() { return this; },
        setLock(mode) { assert.equal(mode, "pessimistic_write"); assert.ok(locked); },
        getMany: async () => dependency ? [{ id: 4, contestId: 9, attachments: [{ uuid: "kept" }] }] : [] };
    },
    async query(sql, params) {
      assert.equal(params.length, sql.match(/\?/g).length);
      assert.ok(params.every(id => id === problem.id));
      if (sql.includes("study_list")) return [{ practice: 0, retained: 0, keptVersions: 0, teams: 0, studyLists: 0, aiJobs: 0, hacks: 0, selfEvals: 0, selfEvalSets: 0 }];
      return [];
    }
  };
  const db = { transaction: (_level, run) => run(manager) };
  const lifecycle = new ProblemLifecycleService(db, { findProblemById: async () => problem }, null,
    { userHasPermission: async (_u, _p, _type, _grant, tx) => !tx || allowed },
    { userHasPrivilege: async () => true },
    { lockProblemById: async (_id, mode, run) => {
      locked = mode === "Write";
      if (locked) dependency = true;
      try { return await run(problem); } finally { locked = false; }
    } }, null, null, null, { logInTransaction: async (_tx, _actor, action, _details, target) => log.push([action, target.id]) });
  const api = Object.assign(Object.create(ProblemController.prototype), { lifecycle });
  const request = { problemId: 72 };
  assert.equal((await api.getProblemDeletionSummary(user, request)).summary.canDelete, true);
  const blocked = await api.deleteProblem(user, request);
  assert.equal(blocked.error, "PROBLEM_IN_USE");
  assert.equal(blocked.summary.contests, 1);
  assert.equal(blocked.summary.files, 1);
  assert.equal(blocked.summary.canDelete, false);
  assert.equal(problem.isArchived, false);
  assert.deepEqual(log, []);
  for (const operation of ["archiveProblem", "archiveProblem", "restoreProblem", "restoreProblem"])
    assert.deepEqual(await api[operation](user, request), {});
  assert.deepEqual(log, [["problem.archive", 72], ["problem.restore", 72]]);
  allowed = false;
  for (const operation of ["archiveProblem", "restoreProblem", "deleteProblem", "getProblemDeletionSummary"])
    assert.deepEqual(await api[operation](user, request), { error: "PERMISSION_DENIED" });
});

test("private and absent problems are refused before locks, versions, uploads and jobs", async () => {
  const { SubmissionController } = require("../submission/submission.controller.ts");
  const { AiJobCoordinator } = require("../ai/ai-job-coordinator.service.ts");
  const user = { id: 9 }, problem = { id: 1, isPublic: false };
  let canView = false;
  const problemService = { findProblemById: async id => id === problem.id ? problem : null };
  const problemAccess = { userHasPermission: async () => canView };
  const problemLocks = { lockProblemById: async () => assert.fail("locked an inaccessible ID") };
  const lifecycle = new ProblemLifecycleService(null, problemService, null, problemAccess, null, problemLocks);
  const deps = { problemService, problemAccess, problemLocks };
  const api = Object.assign(Object.create(ProblemController.prototype), { ...deps, lifecycle });
  const submissions = Object.assign(Object.create(SubmissionController.prototype), {
    ...deps, operations: { admit: (_user, _target, _payload, _request, run) => run() }
  });
  const jobs = Object.assign(Object.create(AiJobCoordinator.prototype), { problems: problemService, problemAccess });
  const denied = { error: "PERMISSION_DENIED" };
  for (const [problemId, error] of [[1, "PERMISSION_DENIED"], [2, "NO_SUCH_PROBLEM"]]) {
    const request = { problemId, id: problemId };
    for (const operation of ["archiveProblem","restoreProblem","deleteProblem","getProblemDeletionSummary",
      "setTestDataKept","getProblem","setProblemPermissions"])
      assert.equal((await api[operation](user, request)).error, error, operation);
    assert.deepEqual(await submissions.prepareFileUpload(user, request), { error });
    assert.deepEqual(await submissions.submit(user, request, {}), { error });
    await assert.rejects(jobs.editable(user, problemId), new RegExp(error));
  }
  canView = true;
  problemLocks.lockProblemById = (_id, _mode, run) => { canView = false; return run(problem); };
  assert.deepEqual(await submissions.prepareFileUpload(user, {problemId:1}), denied);
  canView = true;
  assert.deepEqual(await api.setProblemPermissions(user, {problemId:1}), denied);
  canView = true;
  jobs.db = { transaction: (_level, run) => run({
    findOne: async entity => {
      if (entity === ProblemEntity) { canView = false; return problem; }
      return user;
    }
  }) };
  assert.equal(await jobs.editable(user,1), problem);
  await assert.rejects(jobs.enqueue(user,{problemId:1, action:"metadata"}), /PERMISSION_DENIED/);
});

test("permission edits serialize on the problem before refreshing the actor and permissions", async () => {
  const problem = { id: 72 }, editor = { id: 13, isAdmin: true };
  const events = [];
  let allowed = false;
  const manager = {
    findOne: async (entity, options) => {
      events.push([entity.name, options.where.id, options.lock.mode]);
      return entity === ProblemEntity ? problem : { id: editor.id, isAdmin: allowed };
    }
  };
  const problemAccess = Object.assign(Object.create(ProblemAccessService.prototype), {
    userPrivilegeService: { userHasPrivilege: async () => true },
    userHasPermission: async (actor, row, permission, _cached, tx) => {
      assert.equal(tx, manager);
      assert.equal(row, problem);
      assert.equal(permission, "ManagePermission");
      return actor.isAdmin;
    }
  });
  const service = Object.assign(Object.create(ProblemService.prototype), {
    connection: { transaction: (_level, run) => run(manager) }, problemAccess,
    permissionService: { replaceUsersAndGroupsPermissionForObject: async (...args) => {
      assert.equal(args.at(-1), manager);
      events.push("changed");
    } }
  });
  const order = [["ProblemEntity", 72, "pessimistic_write"], ["UserEntity", 13, "pessimistic_read"]];
  assert.equal(await service.setProblemPermissions(problem, editor, [], []), false);
  assert.deepEqual(events, order);
  events.length = 0;
  allowed = true;
  assert.equal(await service.setProblemPermissions(problem, editor, [], []), true);
  assert.deepEqual(events, [...order, "changed"]);
});

test("dependency inventory normalizes every text union and cross-table ID comparison", async () => {
  const normalized = /CONVERT\([\w.]+ USING utf8mb4\) COLLATE utf8mb4_bin/g;
  let pending = 1;
  const manager = {
    createQueryBuilder() { return this; }, select() { return this; }, where() { return this; },
    setLock(mode) { assert.equal(mode, "pessimistic_write"); return this; },
    getMany: async () => [],
    async query(sql) {
      if (sql.includes("study_list")) return [{ retained: 0, keptVersions: 1 }];
      if (!sql.includes("UNION") || !/taskId|uuid/i.test(sql)) return [];
      for (const branch of sql.split(/UNION(?: ALL)?/)) {
        const text = branch.replace(normalized, "normalized");
        assert.match(text, /^\s*SELECT (?:normalized|NULL)\b/, branch);
        if (/JOIN ai_/.test(text)) assert.match(text, / ON \w+\.\w+ = CAST\(\w+\.id AS BINARY\)/, branch);
      }
      if (sql.includes("ai_execution")) return [{ taskId: "old", pending: 0 }, { taskId: "live", pending }];
      return sql.includes("problem_file") ? [{ uuid: "owned" }, { uuid: "owned" }] : [{ uuid: "reserved" }];
    }
  };
  const { tasks, files, summary } = await problemDependencies(manager, { id: 1 }, false);
  assert.deepEqual(tasks, ["old"]);
  assert.deepEqual(files, ["owned"]);
  assert.equal(summary.files, 2);
  assert.equal(summary.pendingWork, 1);
  assert.equal(summary.keptVersions, 1);
  pending = 0;
  assert.equal((await problemDependencies(manager, { id: 1 }, true)).summary.canDelete, false);
});

test("search by internal ID and display ID respects archiving and the owner filter", async () => {
  const problem = { id: 3, ownerId: 8, displayId: 56, locales: ["en_US"], isArchived: true };
  const user = { id: 5 };
  const service = Object.assign(Object.create(ProblemService.prototype), {
    queryProblemsAndCount: async () => [[], 0], findProblemById: async () => problem, findProblemByDisplayId: async () => problem,
    getProblemLocalizedTitles: async items => items.map(() => "Kept")
  });
  const api = Object.assign(Object.create(ProblemController.prototype), {
    configService: { config: { queryLimit: { problemSet: 10 } } },
    problemAccess: { userHasPermission: async () => true }, problemService: service,
    userPrivilegeService: { permissionDecision: async () => false, userHasPrivilege: async () => false },
    userService: { findUserById: async id => ({ id }) }, problemTags: { getProblemTagsLocalized: async () => [] }
  });
  for (const keyword of ["P3", "56"]) {
    const query = { locale: "en_US", titleOnly: true, keyword, keywordMatchesId: true, takeCount: 10, skipCount: 0 };
    assert.deepEqual((await api.queryProblemSet(user, query)).result, []);
    assert.equal((await api.queryProblemSet(user, { ...query, archived: true })).error, "PERMISSION_DENIED");
    const own = { ...query, archived: true, ownerId: user.id };
    assert.deepEqual((await api.queryProblemSet(user, own)).result, []);
    const found = await api.queryProblemSet({ id: 8 }, { ...own, ownerId: 8 });
    assert.equal(found.result[0].meta.isArchived, true);
    assert.equal(found.result[0].title, "Kept");
  }
});

test("archived study items reveal no problem data or grades and keep their private notes", async () => {
  const item = { problemId: 71, note: "Personal note", section: "A" };
  const service = new StudyListService({}, {
    findProblemsByExistingIds: async () => [{ id: 71, isArchived: true }],
    getProblemLocalizedTitles: async items => { assert.deepEqual(items, []); return []; }
  }, null, { getUserLatestSubmissionByProblems: async (_user, items) => { assert.deepEqual(items, []); return new Map(); } });
  const list = { items: [item] };
  const view = await service.describeItems({ id: 3 }, list);
  assert.deepEqual(view, []);
  assert.equal(list.items[0].note, "Personal note");
});

test("file and judge cleanup resume after successful work loses its acknowledgement", async () => {
  const work = [{ kind: "file", uuid: "one" }, { kind: "task", uuid: "two" }];
  const effects = new Set();
  const manager = {
    createQueryBuilder() { return { where() { return this; }, orderBy() { return this; }, take() { return this; },
      setLock() { return this; }, getMany: async () => [...work] }; },
    update: async () => {}
  };
  const db = { transaction: (_level, run) => run(manager), getRepository: () => ({
    delete: async ({ kind }) => work.splice(work.findIndex(row => row.kind === kind), 1)
  }) };
  let fail = true;
  const cleanup = new ProblemCleanupService(db, { discardUnregisteredObjects: async ids => {
    for (const id of ids) effects.add(id);
    if (fail) throw new Error("storage reply");
  } }, { cancelTask: async (id, strict) => {
    assert.equal(strict, true);
    effects.add(id);
    if (fail) throw new Error("queue reply");
  } });
  await assert.rejects(cleanup.sweep(), /reply/);
  assert.equal(work.length, 2);
  assert.deepEqual([...effects].sort(), ["one", "two"]);
  fail = false;
  await cleanup.sweep();
  assert.deepEqual([...effects].sort(), ["one", "two"]);
  assert.equal(work.length, 0);
  assert.equal(await cleanup.sweep(), 0);
});

test("the count queries discard exactly the covered records and rebuild from surviving practice attempts", async t => {
  const { DatabaseSync } = require("node:sqlite");
  const { DataSource } = require("typeorm");
  const { applicationEntities } = require("../database/disposable-database.cjs");
  const { StatisticsOutboxService } = require("../submission/statistics-outbox.service.ts");
  const db = new DataSource({ type: "mariadb", database: "practice", entities: applicationEntities() });
  await db.buildMetadatas();
  const runner = db.createQueryRunner();
  const rows = new DatabaseSync(":memory:");
  t.after(() => rows.close());
  rows.exec(`
    PRAGMA foreign_keys=ON;
    CREATE TABLE user (id INTEGER PRIMARY KEY, submissionCount INTEGER, acceptedProblemCount INTEGER);
    CREATE TABLE problem (id INTEGER PRIMARY KEY);
    CREATE TABLE submission (id INTEGER PRIMARY KEY, submitterId INTEGER, problemId INTEGER REFERENCES problem(id) ON DELETE CASCADE,
      contestId INTEGER, status TEXT);
    CREATE TABLE statistics_outbox (id INTEGER PRIMARY KEY, kind TEXT, targetId INTEGER, submissions INTEGER, accepted INTEGER, createdAt TEXT);
    INSERT INTO user VALUES (1,20,5), (2,8,9), (3,31,27);
    INSERT INTO problem VALUES (41),(42),(43);
    INSERT INTO submission VALUES (1,1,41,NULL,'Accepted'),(2,1,41,NULL,'Accepted'),(3,2,41,NULL,'WrongAnswer'),
      (4,1,42,NULL,'Accepted'),(5,1,42,NULL,'Accepted'),(6,1,43,NULL,'WrongAnswer'),(7,1,43,11,'Accepted'),(8,2,43,11,'Accepted');
    INSERT INTO statistics_outbox VALUES (1,'User',1,1,1,NULL),(2,'User',2,1,0,NULL),(3,'Problem',41,1,1,NULL),
      (4,'Problem',42,1,1,NULL),(5,'User',3,1,1,NULL);
    BEGIN;
  `);
  // Exercise the real MariaDB query generation. The separate database suite verifies lock behavior.
  runner.isTransactionActive = true;
  runner.query = async (sql, params = []) => {
    const statement = rows.prepare(sql.replace(/ FOR UPDATE$/, ""));
    if (sql.startsWith("SELECT")) return { records: statement.all(...params) };
    return { raw: [], affected: statement.run(...params).changes };
  };
  const stats = new StatisticsOutboxService(db);
  await stats.removeProblem(runner.manager, 41, () => runner.manager.delete(ProblemEntity, { id: 41 }));
  rows.exec("COMMIT");
  assert.deepEqual(rows.prepare("SELECT * FROM user ORDER BY id").all().map(row => Object.values(row)), [[1, 3, 1], [2, 0, 0], [3, 31, 27]]);
  assert.deepEqual(rows.prepare("SELECT id FROM statistics_outbox ORDER BY id").all().map(row => row.id), [4, 5]);
  assert.equal(rows.prepare("SELECT COUNT(*) n FROM submission WHERE contestId IS NOT NULL").get().n, 2);
});
