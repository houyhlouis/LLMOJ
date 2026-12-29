const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { tmpdir } = require("node:os");
const execFile = require("node:util").promisify(require("node:child_process").execFile);
const config = process.env.LLMOJ_AI_WORKSPACE_TEST_DB_CONFIG;
const deploy = path.resolve(__dirname, "../../../../deploy");

// Exercise the production SQL, including the aliases and bind parameters. The
// dedicated empty schema also lets unprefixed maintenance queries run unchanged.
test(
  "MariaDB queries on the application schema",
  { skip: !config && "needs LLMOJ_AI_WORKSPACE_TEST_DB_CONFIG" },
  async t => {
    require("../auth/registration-test-helpers.cjs");
    const { disposableDatabase, createUser } = require("../database/disposable-database.cjs");
    const db = await disposableDatabase(t, config, "ai_workspace");
    const admin = await createUser(db, "monitor", true);
    const dir = fs.mkdtempSync(path.join(tmpdir(), "sql-jobs-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    // Each new pool connection must see the same strict grouping and client collation.
    const create = db.createQueryRunner.bind(db);
    const configured = new WeakSet();
    db.createQueryRunner = (...args) => {
      const runner = create(...args);
      const connect = runner.connect.bind(runner);
      runner.connect = async () => {
        const conn = await connect();
        if (!configured.has(conn)) {
          configured.add(conn);
          await conn.promise().query("SET SESSION sql_mode=CONCAT_WS(',',NULLIF(@@sql_mode,''),'ONLY_FULL_GROUP_BY')");
          await conn.promise().query("SET NAMES utf8mb4 COLLATE utf8mb4_general_ci");
        }
        return conn;
      };
      return runner;
    };
    await t.test("rollout/monitor.ts samples first leases and queued submissions using indexed history", async t => {
      const { AiRolloutMonitor } = require("./rollout/monitor.ts");
      const { AiRolloutService } = require("./rollout/rollout.service.ts");
      const settings = new AiRolloutService(db);
      const statements = [];
      const runner = db.createQueryRunner();
      await runner.connect();
      t.after(async () => {
        await runner.query("SET SESSION time_zone=DEFAULT");
        await runner.release();
      });
      await runner.query("SET SESSION time_zone='+05:30'");
      const monitor = new AiRolloutMonitor({
        manager: db.manager,
        transaction: db.transaction.bind(db),
        query: (sql, params) => {
          statements.push([sql, params]);
          return runner.query(sql, params);
        }
      });
      await runner.query(
        "INSERT INTO ai_job(id,ownerId,action,status,input,state) SELECT UUID(),1+MOD(seq,16),'testdata','completed','{}','{}' FROM seq_1_to_10000"
      );
      await runner.query(
        "INSERT INTO judge_job(taskId,type,priority,state,createdAt,availableAt,fence,unfinishedLeases,preparationFailures) SELECT UUID(),'Submission',1,'Finished',NOW()-INTERVAL 1 DAY,NOW()-INTERVAL 1 DAY,1,0,0 FROM seq_1_to_10000"
      );
      await runner.query(
        "INSERT INTO judge_job_attempt(taskId,fence,leaseOwner,startedAt) SELECT taskId,1,'history',createdAt FROM judge_job"
      );
      await monitor.sample();
      assert.equal(statements.length, 1);
      assert(!statements[0][0].includes("judge_job"));
      const id = randomUUID();
      await db.getRepository("ai_job").insert({
        id,
        ownerId: admin.id,
        action: "testdata",
        status: "running",
        input: { engine: "graph", settings: { agent: false } },
        state: {}
      });
      async function submissions(age, fast, late, queued) {
        const ids = Array.from({ length: fast + late + queued }, () => randomUUID());
        await runner.query(
          "INSERT INTO judge_job(taskId,type,priority,state,createdAt,availableAt,fence,unfinishedLeases,preparationFailures) VALUES " +
            ids
              .map(
                (_, i) =>
                  "(?, 'Submission', 1, " +
                  (i < fast + late ? "'Finished'" : "'Queued'") +
                  ", NOW(3)-INTERVAL ? SECOND, NOW(3)-INTERVAL ? SECOND, ?,0,0)"
              )
              .join(","),
          ids.flatMap((id, i) => [id, age, age, Number(i < fast + late)])
        );
        for (const [group, wait] of [
          [ids.slice(0, fast), 30],
          [ids.slice(fast, fast + late), 31]
        ])
          if (group.length)
            await runner.query(
              "INSERT INTO judge_job_attempt(taskId,fence,leaseOwner,startedAt) SELECT taskId,1,'worker',createdAt+INTERVAL ? SECOND FROM judge_job WHERE taskId IN (?)",
              [wait, group]
            );
        return ids;
      }
      const [first] = await submissions(360, 14, 5, 0);
      await runner.query(
        "INSERT INTO judge_job_attempt(taskId,fence,leaseOwner,startedAt) VALUES (?,2,'other',NOW(3))",
        [first]
      );
      const signal = view => view.signals.find(s => s.reason === "submissions" && s.target === "graph");
      await monitor.sample();
      const below = await settings.get(admin);
      assert.equal(signal(below).total, 19);
      assert.equal(signal(below).count, 5);
      assert.deepEqual(below.stops, []);
      await submissions(360, 0, 0, 1);
      await runner.query("ANALYZE TABLE ai_job,judge_job,judge_job_attempt");
      await monitor.sample();
      const stopped = await settings.get(admin);
      assert.equal(signal(stopped).total, 20);
      assert.equal(signal(stopped).count, 6);
      assert.deepEqual(
        stopped.stops.map(({ target, reason }) => [target, reason]),
        [["graph", "submissions"]]
      );
      await monitor.sample();
      assert.equal((await settings.get(admin)).revision, stopped.revision);

      // Straddle a resume within one minute, including a submission just one millisecond too early.
      const resumeTime = Math.floor(Date.now() / 60000) * 60000 - 180000 + 5005;
      const clock = t.mock.method(Date, "now", () => resumeTime);
      const resumed = await settings.update(admin, { ...stopped, stopGraph: false }, "127.0.0.1");
      clock.mock.restore();
      await monitor.sample();
      assert.equal((await settings.get(admin)).revision, resumed.revision);
      assert.equal((await settings.get(admin)).stopGraph, false);
      const [early, ...late] = await submissions(80, 0, 0, 21);
      await runner.query("UPDATE judge_job SET createdAt=FROM_UNIXTIME(? / 1000) WHERE taskId=?", [
        resumeTime - 1,
        early
      ]);
      await runner.query("UPDATE judge_job SET createdAt=FROM_UNIXTIME(? / 1000) WHERE taskId IN (?)", [
        resumeTime + 5000,
        late
      ]);
      await monitor.sample();
      const fresh = await settings.get(admin);
      assert.equal(signal(fresh).total, 20);
      assert.equal(signal(fresh).count, 20);
      assert.equal(fresh.stopGraph, true);
      assert.equal(fresh.stopAgent, false);
      const secondResume = t.mock.method(Date, "now", () => resumeTime + 10000);
      await settings.update(admin, { ...fresh, stopGraph: false }, "127.0.0.1");
      secondResume.mock.restore();
      await submissions(80, 15, 5, 0);
      await monitor.sample();
      const threshold = await settings.get(admin);
      assert.equal(signal(threshold).total, 20);
      assert.equal(signal(threshold).count, 5);
      assert.equal(threshold.stopGraph, true);
      const plan = async ([sql, params]) => {
        const rows = await runner.query("EXPLAIN " + sql, params);
        t.diagnostic(rows.map(r => [r.table, r.type, r.key, r.rows, r.Extra].join(" ")).join(" | "));
        return rows;
      };
      const idle = await plan(statements[0]);
      assert(idle.some(r => r.table === "ai_job" && r.key && /Using index/.test(r.Extra)));
      assert(idle.some(r => r.table === "j" && r.key && r.type === "ref"));
      const queue = await plan(statements[2]);
      for (const [table, types] of [
        ["a", ["range"]],
        ["j", ["eq_ref"]],
        ["judge_job", ["ref", "range"]]
      ])
        assert(
          queue.some(r => r.table === table && r.key && types.includes(r.type)),
          table + " index"
        );
      await db.getRepository("ai_job").clear();
    });
    await t.test("job views, accounting, retained data and execution cleanup", async () => jobQueries(db, admin, dir));
    await t.test("ai-dataset.ts resolves missing draws by the input digest in receipt JSON", async t => {
      const { admitDataset, drawValues, verifyDrawInputs } = require("./ai-dataset.ts");
      const { caseCoordinate, caseStdin } = require("@libreoj/judge-protocol");
      t.mock.method(require("../common/service-key.ts"), "loadServiceKey", async () => Buffer.alloc(32, 1));
      const job = {
        id: randomUUID(),
        ownerId: admin.id,
        runToken: randomUUID(),
        action: "testdata",
        status: "running",
        input: { count: 1, features: { datasetSeeds: 1 } },
        state: { workflow: { contract: { available: [{ datasetSeeds: 1 }] } } }
      };
      await db.getRepository("ai_job").insert(job);
      await admitDataset(db, job, async () => admin);
      const request = {
        jobId: job.id,
        dataset: job.state.dataset,
        cases: [{ subtask: 1, seed: 1 }],
        confirmedDraws: ["a".repeat(64)]
      };
      const { caseValues } = await drawValues(db.manager, request);
      const data = caseStdin(1, 1, caseValues[caseCoordinate("final", 1, 1)][1], 1);
      const input = require("node:crypto").createHash("sha256").update(data).digest("hex");
      const check = {
        draw: { purpose: "final", ordinal: 1 },
        role: "make",
        phase: "holdout",
        args: ["1", "1"],
        input,
        size: Buffer.byteLength(data)
      };
      const find = db.manager.find.bind(db.manager);
      let read = false;
      t.mock.method(db.manager, "find", async (entity, options) => {
        const result = await find(entity, options);
        if (options?.where?.summary) read = true;
        return result;
      });
      await assert.rejects(verifyDrawInputs(db.manager, request, [check], true), /INVALID_SANDBOX_RESPONSE/);
      assert(read);
    });
    await t.test("capacity, files, permissions, submissions and score projections", async () => siteQueries(db, admin));
    await t.test("operator queries against the same schema", async () => maintenanceQueries(db));
  }
);

async function jobQueries(db, user, dir) {
  const { AiJobCoordinator } = require("./ai-job-coordinator.service.ts");
  const { AiJobViewService } = require("./ai-job-view.service.ts");
  const { AiJobReader } = require("./v2/read.ts");
  const { unchangedLegacy } = require("./v2/access.ts");
  const { AiJobActions } = require("./v2/actions.ts");
  const { AiUsageService } = require("./ai-usage.service.ts");
  const { AiExecutionService } = require("./ai-execution.service.ts");
  const { AiWorkflowService } = require("./ai-workflow.service.ts");
  const { AiAdmissionService } = require("./ai-admission.service.ts");
  const { sweepDatasets } = require("./ai-dataset.ts");
  const { loadExclusions } = require("./ai-holdout.ts");
  const { copyProtectedFiles } = require("./ai-sample-provenance.ts");
  const { jobAccount } = require("./graph/accounting.ts");
  const { retryAllowance } = require("./configuration/budget.ts");
  const { recoveryFits } = require("./tools/development.ts");
  const id = randomUUID(),
    ownerId = user.id,
    scope = { ownerId, jobId: id };
  const repo = name => db.getRepository(name);
  const jobs = repo("ai_job");
  const input = {
    count: 1,
    engine: "graph",
    workflow: "metadata_only",
    task: { budget: { modelTurns: 8, wallMs: 60000, outputTokens: 64 } }
  };
  await jobs.insert({ id, ownerId, action: "import", status: "running", attempt: 1, input, state: {} });
  const job = await jobs.findOneByOrFail({ id });
  const privileges = { userHasPrivilege: async () => true, permissionDecision: async () => true };
  const coordinator = new AiJobCoordinator(db, jobs, privileges);
  const usage = new AiUsageService(db, repo("ai_usage"), repo("ai_response_checkpoint"));
  const reader = new AiJobReader(db, coordinator, {}, usage);
  const service = new AiJobViewService(db, coordinator, {}, usage);
  for (const section of ["active", "attention", "history"]) await service.summaries(user, { section });
  await service.observationSummary(id, false);
  await unchangedLegacy(db, coordinator, user, id, job.revision);
  await reader.read(user, id);
  await reader.stopReceipt(user, id);
  await reader.verification(user, id);
  await new AiJobActions(db, reader, coordinator).replay(id, { previewDigest: "a".repeat(64) });
  const admission = new AiAdmissionService(db);
  assert.equal(await admission.reservedRequests(db.manager, ownerId, id), 0);
  await admission.usage(ownerId);
  await usage.report(ownerId);
  await usage.stageTotals(ownerId, id);
  await usage.generationCounts(ownerId, id);
  assert.equal((await jobAccount(db.manager, scope)).artifacts, 0);
  await retryAllowance(db.manager, job, 1);
  await loadExclusions(db.manager, { ...job, problemId: 1 });
  await copyProtectedFiles(db.manager, 1, 2);
  await db.transaction(async manager => {
    // A settled original call is needed to reach the quota aggregate.
    const call = randomUUID();
    const budget = {
      node: "build",
      development: { settled: { usage: { cpuMs: 1, cases: 1, bytes: 1 } }, transfer: 1, limits: { cases: 1 } }
    };
    await manager.insert("ai_operation", {
      id: call,
      ...scope,
      logicalKey: "1".repeat(64),
      kind: "judge",
      status: "completed",
      policyHash: "2".repeat(64),
      workspaceHead: "3".repeat(64),
      budget,
      attempt: 1,
      fence: "1",
      createdAt: new Date(),
      updatedAt: new Date(),
      deadline: new Date(),
      nextEligibleAt: new Date()
    });
    job.input.task.budget = { tools: 5, artifacts: 100, networkBytes: 1000, cases: 100, cpuMs: 1000 };
    const mandatory = {
      tools: 1,
      artifacts: 1,
      storedBytes: 0,
      quota: 1000000000,
      cases: 1,
      cpuMs: 1,
      networkBytes: 10
    };
    assert(await recoveryFits(manager, { job, mandatory }, call, 0));
  });
  const seed = randomUUID();
  await repo("ai_dataset_seed").insert({
    id: seed,
    jobId: randomUUID(),
    ownerId,
    datasetRevision: 1,
    policyVersion: 1,
    keyVersion: 1,
    ciphertext: Buffer.alloc(16),
    createdAt: new Date(),
    expiresAt: new Date(0)
  });
  await sweepDatasets(db);
  assert((await repo("ai_dataset_seed").findOneByOrFail({ id: seed })).retiredAt);
  const execution = new AiExecutionService(db, { listTemporaryObjects: async () => [] });
  await execution.sweep();
  fs.mkdirSync(path.join(dir, id));
  const old = process.env.HYHOJ_AI_GENERATED_DIR;
  try {
    process.env.HYHOJ_AI_GENERATED_DIR = dir;
    await execution.sweepLocalOutputs();
  } finally {
    if (old === undefined) delete process.env.HYHOJ_AI_GENERATED_DIR;
    else process.env.HYHOJ_AI_GENERATED_DIR = old;
  }
  const problem = await repo("problem").save({
    ownerId,
    isPublic: false,
    privateTestData: false,
    type: "Traditional",
    locales: ["en_US"],
    acceptedSubmissionCount: 0,
    submissionCount: 0
  });
  const discussion = await repo("discussion").save({
    publisherId: ownerId,
    title: "Solution",
    type: "Solution",
    publishTime: new Date(),
    sortTime: new Date(),
    isPublic: false,
    problemId: problem.id,
    replyCount: 0
  });
  const workflow = Object.assign(Object.create(AiWorkflowService.prototype), {
    db,
    discussions: { userHasPermission: async () => true }
  });
  assert.equal(await workflow.tutorialStatus(user, discussion.id), null);
  await workflow.tutorialCodes([{ ...job, state: { tutorialBindings: [{ discussionId: discussion.id }] } }]);

  const { collect, receiptTotals } = require(path.join(deploy, "benchmark/ai/collect.mjs"));
  fs.writeFileSync(path.join(dir, "observations.ndjson"), JSON.stringify({ jobId: id, taskId: randomUUID() }));
  const stack = { dir, query: db.query.bind(db) };
  assert.equal((await collect(stack, id, "judges", 0)).attempts, 1);
  await receiptTotals(stack, id);
}

async function siteQueries(db, user) {
  const { createUser, createContest } = require("../database/disposable-database.cjs");
  const { CapacityService } = require("../health/capacity.service.ts");
  const { JudgeQueueService } = require("../judge/judge-queue.service.ts");
  const { FileService } = require("../file/file.service.ts");
  const { requestDeletion } = require("../file/object-deletion.ts");
  const { readGuardSignature } = require("../problem/problem-active-data.ts");
  const { problemDependencies } = require("../problem/problem-dependencies.ts");
  const { TestDataRetentionService } = require("../problem/test-data-retention.service.ts");
  const { restoreSnapshotPins } = require("../problem/active-task-file.ts");
  const { PermissionService } = require("../permission/permission.service.ts");
  const { hackTargetVisibility } = require("../hack/hack-visibility.ts");
  const { TeamService } = require("../team/team.service.ts");
  const { UserService } = require("../user/user.service.ts");
  const { SubmissionService } = require("../submission/submission.service.ts");
  const { SubmissionOccupancyService } = require("../submission/submission-occupancy.service.ts");
  const { SubmissionOperationService } = require("../submission/submission-operation.service.ts");
  const { pendingSnapshots } = require("../submission/submission-progress-snapshot.ts");
  const { progressRows } = require("../submission/submission-progress-reader.ts");
  const { SelfEvalService } = require("../self-eval/self-eval.service.ts");
  const { readProblemForAccess } = require("../problem/problem-access-read.ts");
  const { backfillContestScores } = require("../submission/contest-score-projection.ts");
  const { slotsWithRevision } = require("../submission/contest-score-revision.service.ts");
  const { ContestAccessService } = require("../contest/contest-access.service.ts");
  const { ContestScoreService } = require("../contest/contest-score.service.ts");
  const { reviewBaseline } = require("../contest/contest-review-baseline.ts");
  const { changedOwners } = require("../contest/contest-score-cache.ts");
  const { publishedGrades, requireMaterialized } = require("../contest/contest-publication.ts");
  const { observeGrades, gradesUnchanged, invalidateGrades } = require("../contest/contest-grade-generation.ts");
  const { candidateOwnerIds } = require("../contest/contest-candidate-owners.ts");
  const { prepareDeltas, verifiedDeltas, copyReviewedGrades } = require("../contest/contest-candidate-publication.ts");
  const { manager } = db;
  const capacity = new CapacityService(db, { fleetStates: async () => [] });
  await capacity.refresh();
  assert(capacity.read(), "capacity.service.ts must not swallow a queue query error");
  await JudgeQueueService.prototype.deleteOldJobs.call({ connection: db });
  const uuid = randomUUID();
  const files = Object.assign(Object.create(FileService.prototype), { fileRepository: db.getRepository("file") });
  await db.transaction(m => files.retainedObjects(m, [uuid, "staging/" + uuid], true));
  await requestDeletion(manager, [{ uuid }]);
  await restoreSnapshotPins(manager);
  await readGuardSignature(manager);
  const problem = await db.getRepository("problem").findOneByOrFail({ ownerId: user.id });
  await db.getRepository("problem_data_version").insert({
    problemId: problem.id,
    version: 1,
    digest: "1".repeat(64),
    problemType: problem.type,
    judgeInfo: {},
    testData: [{ uuid, filename: "1.in" }],
    createdAt: new Date()
  });
  await problemDependencies(manager, problem, false);
  const retention = new TestDataRetentionService(db, files, null, {
    get: async () => ({ contestDays: 1, resultDays: 1 })
  });
  assert.deepEqual((await retention.evaluate([{ uuid, requestedAt: new Date() }], Date.now()))[0].versions, [1]);
  const viewer = await createUser(db, "reader");
  await readProblemForAccess(db.getRepository("problem"), problem.id, viewer);
  const privileges = {
    userHasPrivilege: async (_, key) => !String(key).startsWith("Manage"),
    permissionDecision: async (_user, _key, fallback) => fallback
  };
  assert.equal(await new PermissionService(db).userOrItsGroupsHavePermission(viewer, problem.id, "Problem", 1), false);
  const filter = await hackTargetVisibility(viewer, privileges, false);
  await db.getRepository("submission").createQueryBuilder("s").where(filter.sql, filter.parameters).getCount();
  const team = Object.assign(Object.create(TeamService.prototype), {
    db,
    privileges,
    users: { findUsersByExistingIds: async () => [viewer] }
  });
  for (const kind of ["problems", "contests", "discussions", "assignments", "files"])
    await team.resourcePage(viewer, 1, { userId: viewer.id, groupId: 1 }, [], 0, kind, "1", false);
  await team.assignmentRows(
    { assignment: { deadline: new Date() }, resultProblemIds: [problem.id], resultsVisible: true },
    [{ userId: viewer.id }]
  );
  const users = Object.assign(Object.create(UserService.prototype), { userRepository: db.getRepository("user") });
  for (const by of ["rating", "acceptedProblemCount"]) assert.equal((await users.getUserList(by, 1, 1))[1], 2);
  const submissions = Object.assign(Object.create(SubmissionService.prototype), {
    submissionRepository: db.getRepository("submission"),
    userPrivilegeService: privileges
  });
  await submissions.getUserLatestSubmissionByProblems(user, [problem], "preferAccepted");
  await submissions.getUserRecentlySubmissionCountPerDay(user, 7, "America/New_York", "2025-11-04T12:00:00Z");
  await new SubmissionOccupancyService(db).load();
  await new SubmissionOperationService(db).expire();
  await pendingSnapshots(
    { mget: async () => [JSON.stringify({ submissionId: 1, attempt: { taskId: uuid, fence: 1, sequence: 1 } })] },
    db,
    [1]
  );
  for (const result of [false, true])
    await progressRows(db.getRepository("submission"), [1], { result, problem: true });
  await backfillContestScores(db, true);
  const contest = await createContest(db, user);
  const id = contest.id;
  const contestAccess = {
    get: async () => ({ contest: { ...contest, rule: "noi", ruleOptions: { selfEvalEnabled: true } }, manager: true })
  };
  await SelfEvalService.prototype.history.call({ db, privileges, contestAccess }, viewer, {
    contestId: id,
    problemId: problem.id
  });
  await slotsWithRevision({ snapshot: manager }, id);
  const access = new ContestAccessService(db, privileges);
  for (const overview of [true, false]) await access.boardRows(manager, user, id, overview);
  for (const rule of ["strictioi", "acm"]) await ContestScoreService.candidateRanks(manager, { ...contest, rule }, 1);
  await reviewBaseline(manager, id, { batchId: 1, total: 0 });
  for (const revision of ["0", "0:0"]) await changedOwners(manager, id, { revision, lastChange: "0" }, revision);
  for (const detail of [undefined, {}]) await publishedGrades(manager, [{ id: 1, contestId: id }], detail);
  await candidateOwnerIds(manager, 1);
  await prepareDeltas(db, 1);
  assert(await verifiedDeltas(manager, 1));
  await db.transaction(async m => {
    await requireMaterialized(m, id, 1);
    await copyReviewedGrades(m, null, 1, user.id, "apply");
  });
  const token = await observeGrades(db, id);
  await db.transaction(async m => {
    assert(await gradesUnchanged(m, id, token));
    await invalidateGrades(m, id);
  });
}

// These benchmark queries have no service entry point without a running stack.
// Use their literal text so edits to aliases or expressions reach the server.
function benchmarkStatements() {
  const ts = require("typescript");
  const statements = [];
  for (const file of ["benchmark/ai/stops.mjs", "benchmark/judge-load.mjs", "dev/benchmark-stack.mjs"]) {
    const source = ts.createSourceFile(file, fs.readFileSync(path.join(deploy, file), "utf8"), ts.ScriptTarget.Latest);
    const visit = node => {
      if (ts.isStringLiteralLike(node) && /^(?:SELECT |INSERT INTO contest_problem )/.test(node.text)) {
        const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
        const sql = node.text.endsWith("IN (") ? node.text + "?)" : node.text;
        if (!statements.some(([, seen]) => seen === sql)) statements.push([file + ":" + line, sql]);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return statements;
}

async function operatorStatements(tables) {
  const { stdout } = await execFile("python3", ["-B", path.join(__dirname, "ai-sql-statements.py"), ...tables], {
    encoding: "utf8"
  });
  return JSON.parse(stdout);
}

test("operator SQL inventory includes queue, backup, doctor and downgrade paths", async () => {
  const tables = Object.values(require(path.join(deploy, "backup-inventory.json")).tables).flat();
  const statements = await operatorStatements(tables);
  for (const script of ["backup_inventory.py", "doctor.py", "upgrade.py", "verify-backup.py"])
    assert(
      statements.some(([where]) => where.startsWith(script + ":")),
      script
    );
  const benchmark = benchmarkStatements();
  assert.equal(benchmark.length, 9, benchmark.map(([place]) => place).join(", "));
  assert(benchmark.every(([, sql]) => !/\+\s*$/.test(sql)));
});

async function maintenanceQueries(db) {
  const { backfillGeneratedFiles, backfillPrivateTestData } = require(
    path.join(deploy, "problem-authoring-schema.mjs")
  );
  const { scoreInventory } = require(path.join(deploy, "score-inventory.mjs"));
  const { checkJudgingData } = require(path.join(deploy, "check-judging-data.mjs"));
  const { transactionWithRetry } = require("../database/transaction-retry.ts");
  const { createContest } = require("../database/disposable-database.cjs");
  const user = await db.getRepository("user").findOneByOrFail({ username: "monitor" });
  const problem = await db.getRepository("problem").findOneByOrFail({ ownerId: user.id });
  await createContest(db, user);
  await backfillGeneratedFiles(db);
  await backfillPrivateTestData(db);
  await scoreInventory(db, async () => {});
  const counts = await checkJudgingData(db, { check: async () => ({ result: "match" }) }, transactionWithRetry);
  assert.equal(counts.historicalExpired, 1);
  const operations = await operatorStatements(db.entityMetadatas.map(m => m.tableName));
  for (const [place, sql] of [...operations, ...benchmarkStatements()]) {
    assert.match(sql, /^(?:SELECT |SHOW |INSERT INTO contest_problem )/);
    try {
      const value = sql.startsWith("INSERT") ? problem.id : sql.startsWith("SELECT j.status") ? randomUUID() : 0;
      await db.query(sql, Array(sql.split("?").length - 1).fill(value));
    } catch (error) {
      throw new Error(place + " failed", { cause: error });
    }
  }
}
