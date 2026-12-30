const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const test = require("node:test");
require("../redis/register-typescript.cjs");
require("@nestjs/common").Logger.overrideLogger(false);
const { disposableDatabase, createUser, createContest } = require("../database/disposable-database.cjs");
const { ProblemService } = require("./problem.service.ts");
const { ProblemLifecycleService } = require("./problem-lifecycle.service.ts");
const { ProblemCleanupService } = require("./problem-cleanup.service.ts");
const { ProblemAccessService } = require("./problem-access.service.ts");
const { ProblemLockService } = require("./problem-lock.service.ts");
const { ProblemFileService } = require("./problem-file.service.ts");
const { ProblemController } = require("./problem.controller.ts");
const { TestDataRetentionService } = require("./test-data-retention.service.ts");
const { PermissionService } = require("../permission/permission.service.ts");
const { AuditService } = require("../audit/audit.service.ts");
const { UserPrivilegeService } = require("../user/user-privilege.service.ts");
const { FileService } = require("../file/file.service.ts");
const { StatisticsOutboxService } = require("../submission/statistics-outbox.service.ts");
const { SubmissionController } = require("../submission/submission.controller.ts");
const { ContestScoreService } = require("../contest/contest-score.service.ts");
const { ContestScoreRevisionService } = require("../submission/contest-score-revision.service.ts");
const { ContestSubmissionService } = require("../contest/contest-submission.service.ts");
const { ContestAccessService } = require("../contest/contest-access.service.ts");
const { JudgeQueueService } = require("../judge/judge-queue.service.ts");
const { SubmissionJudgingService } = require("../submission/submission-judging.service.ts");
const { SubmissionService } = require("../submission/submission.service.ts");
const { AiJobCoordinator } = require("../ai/ai-job-coordinator.service.ts");
const { recordCleanup } = require("./problem-cleanup.entity.ts");
const { StudyListService } = require("../study-list/study-list.service.ts");

const configPath = process.env.LLMOJ_PROBLEM_LIFECYCLE_TEST_DB_CONFIG;
test("locked problem lifecycle, cascades, counters and recoverable cleanup", {
  skip: !configPath && "needs LLMOJ_PROBLEM_LIFECYCLE_TEST_DB_CONFIG", timeout: 120000
}, async t => {
  const db = await disposableDatabase(t, configPath, "problem_lifecycle");
  const repo = name => db.getRepository(name);
  const admin = await createUser(db, "manager", true), player = await createUser(db, "player");
  const privileges = new UserPrivilegeService(db, repo("user_privilege"));
  const permissions = new PermissionService(db);
  const access = new ProblemAccessService(db, privileges, permissions, { config: { preference: { security: {} } } });
  const locks = new ProblemLockService(repo("problem"), { lockReadWrite: async (_key, _mode, run) => run() });
  const problems = Object.assign(Object.create(ProblemService.prototype), {
    connection: db, userPrivilegeService: privileges, problemRepository: repo("problem"), problemJudgeInfoRepository: repo("problem_judge_info"),
    problemSampleRepository: repo("problem_sample"), localizedContentService: { getMany: async items => items.map(() => "Title") }
  });
  const audit = new AuditService(repo("audit_log"));
  const outbox = new StatisticsOutboxService(db);
  const invalidated = [];
  const lifecycle = new ProblemLifecycleService(db, problems, Object.create(ProblemFileService.prototype), access, privileges, locks,
    permissions, outbox, { onProblemDeleted: async id => invalidated.push(id) }, audit, { generationCache: { invalidate: async () => {} } });
  const controller = Object.assign(Object.create(ProblemController.prototype), { lifecycle });
  const practice = Object.assign(Object.create(SubmissionController.prototype), { problemLocks: locks, problemService: problems, problemAccess: access });
  const contestWriter = new ContestSubmissionService(db, new ContestAccessService(db, privileges), problems, locks);
  const scores = Object.assign(new ContestScoreService(db), { scoreRevisions: new ContestScoreRevisionService(db) });
  const lists = new StudyListService(db, problems, access, { getUserLatestSubmissionByProblems: async () => new Map() });
  const queue = Object.assign(Object.create(JudgeQueueService.prototype), { connection: db, notifyJobsAvailable() {} });
  const shared = {
    connection: db, problemLocks: locks, lockService: { lock: (_key, run) => run() },
    submissionRepository: repo("submission"), submissionDetailRepository: repo("submission_detail"),
    statisticsOutboxService: outbox, judgeQueueService: queue,
    configService: { config: { preference: { serverSideOnly: { dynamicTaskPriority: false } } } },
    submissionStatisticsService: { onSubmissionUpdated() { throw new Error("stopped after commit"); } }
  };
  const judging = Object.assign(Object.create(SubmissionJudgingService.prototype), shared);
  const mutations = Object.assign(Object.create(SubmissionService.prototype), shared, { submissionJudgingService: judging });
  const summary = async problemId => (await controller.getProblemDeletionSummary(admin, { problemId })).summary;
  const remove = problemId => controller.deleteProblem(admin, { problemId });
  const archive = problemId => controller.archiveProblem(admin, { problemId });
  const restore = problemId => controller.restoreProblem(admin, { problemId });
  const rows = (table, problemId) => repo(table).countBy({ problemId });
  const userCounts = async () => {
    const row = await repo("user").findOneByOrFail({ id: player.id });
    return [row.submissionCount, row.acceptedProblemCount];
  };
  async function problem() {
    const { id } = await repo("problem").save({ type: "Traditional", ownerId: admin.id, locales: ["en_US"],
      isPublic: true, submissionCount: 0, acceptedSubmissionCount: 0 });
    await repo("problem_sample").save({ problemId: id, data: [] });
    await repo("problem_judge_info").save({ problemId: id, judgeInfo: {}, submittable: true });
    for (const [type, data] of [["ProblemTitle", "Title " + id], ["ProblemContent", "[]"]])
      await repo("localized_content").save({ objectId: id, type, locale: "en_US", data });
    return id;
  }
  async function submission(problemId, extra = {}, fileUuid = null) {
    const row = await repo("submission").save({ problemId, submitterId: player.id, isPublic: true,
      status: "Accepted", score: 100, submitTime: new Date(), ...extra });
    await repo("submission_detail").save({ submissionId: row.id, fileUuid, content: {},
      result: { score: row.score, status: row.status, subtasks: [{ fullScore: 100, score: row.score }] } });
    return row;
  }

  for (const mixed of [false, true]) await t.test(mixed ? "mixed problem" : "contest-only problem", async () => {
    const id = await problem();
    const before = await userCounts();
    assert.equal((await summary(id)).canDelete, true);
    const contest = await createContest(db, admin);
    const slot = await repo("contest_problem").save({ contestId: contest.id, problemId: id, position: 1, weight: 100,
      attachments: [{ filename: "guide", uuid: randomUUID(), size: 5 }] });
    assert.equal((await remove(id)).error, "PROBLEM_IN_USE", "a new slot invalidates the earlier preview");
    const attempt = await submission(id, { contestId: contest.id, contestProblemId: slot.id, isPublic: false });
    if (mixed) await submission(id);
    const result = await remove(id);
    assert.equal(result.error, "PROBLEM_IN_USE");
    assert.equal(result.summary.practiceSubmissions, Number(mixed));
    assert.equal(result.summary.retainedGrades, 1);
    assert.equal(result.summary.files, 1);
    const standing = await scores.contestScores(contest, [slot]);
    assert.equal(standing.length, 1);
    assert.deepEqual(await archive(id), {});
    assert.deepEqual(await archive(id), {});
    assert.equal((await summary(id)).isArchived, true);
    assert.deepEqual(await practice.prepareFileUpload(player, { problemId: id }), { error: "PROBLEM_ARCHIVED" });
    assert.deepEqual(await contestWriter.submit(player, contest.id, slot.id, {}), { error: "PROBLEM_ARCHIVED" });
    assert.deepEqual(await contestWriter.submit(player, contest.id, slot.id, {}, true), { error: "PROBLEM_ARCHIVED" });
    assert.equal((await remove(id)).error, "PROBLEM_IN_USE");
    assert.equal((await repo("submission").findOneByOrFail({ id: attempt.id })).score, 100);
    assert.equal((await repo("contest_problem").findOneByOrFail({ id: slot.id })).attachments.length, 1);
    assert.deepEqual(await scores.contestScores(contest, [slot]), standing);
    assert.deepEqual(await userCounts(), before);
    assert.equal(await repo("deferred_file_deletion").count(), 0);
    const versions=await require("./problem-test-services.cjs").trackJudgingData(db);
    try {
      await restore(id);
      const active=await repo("problem_active_data").findOneByOrFail({problemId:id});
      assert.equal(active.digest,(await versions.current({id})).digest);
    } finally {versions.onModuleDestroy();}
    assert.equal((await problems.findProblemById(id)).isArchived, false);
    await repo("contest_problem").delete({ id: slot.id });
    const retained = await remove(id);
    assert.equal(retained.error, "PROBLEM_IN_USE", "a retained grade alone blocks a cascade");
    assert.equal(retained.summary.contests, 1);
  });

  await t.test("legacy ID collations preserve pending work and distinct file ownership", async () => {
    await db.query("ALTER TABLE ai_execution MODIFY jobId varchar(36) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL");
    await db.query("ALTER TABLE ai_candidate_score MODIFY manifestId char(36) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL, MODIFY taskId char(36) CHARACTER SET ascii NOT NULL");
    await db.query("ALTER TABLE ai_manifest_file MODIFY manifestId char(36) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL, MODIFY uuid char(36) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL");
    const id = await problem(), jobId = randomUUID(), manifestId = randomUUID(), uuid = randomUUID(), now = new Date();
    await repo("ai_job").save({ id: jobId, ownerId: admin.id, problemId: id, action: "testdata",
      status: "completed", input: {}, state: {} });
    await repo("ai_execution").insert({ jobId, taskId: randomUUID(), state: "Running", sampleFiles: [], createdAt: now });
    await repo("ai_testdata_manifest").insert({ id: manifestId, jobId, problemId: id, state: "sealed", review: true,
      installed: false, invalidate: false, base: "a".repeat(64), digest: "b".repeat(64), judgeInfo: {}, evidence: {},
      createdAt: now, expiresAt: new Date(+now + 60000) });
    await repo("ai_candidate_score").insert({ taskId: randomUUID(), manifestId, submissionId: 1, before: {}, active: true });
    await repo("ai_manifest_file").insert({ uuid, manifestId, type: "TestData", filename: "a.in", size: 1, sha256: "c".repeat(64) });
    await repo("hack").insert({ problemId: id, submissionId: 1, submitterId: player.id, hackerId: admin.id,
      status: "Failed", targetFingerprint: "a".repeat(64), inputData: "", createTime: now,
      snapshot: { testData: { a: uuid, b: randomUUID() } } });
    const blocked = await remove(id);
    assert.equal(blocked.error, "PROBLEM_IN_USE");
    assert.equal(blocked.summary.pendingWork, 3);
    assert.equal(blocked.summary.files, 2);
    assert.equal(await repo("ai_manifest_file").countBy({ uuid }), 1);
  });

  await t.test("pending submissions and jobs block permanent removal even with no queue row", async () => {
    const id = await problem();
    const attempt = await submission(id, { status: "Pending", taskId: randomUUID() });
    assert.equal((await remove(id)).summary.pendingWork, 1);
    assert.equal(await rows("submission", id), 1);
    await assert.rejects(judging.cancelSubmission(attempt), /stopped after commit/);
    await queue.enqueue(attempt.taskId, "Submission", 1, db.manager);
    assert.equal((await repo("judge_job").findOneByOrFail({ taskId: attempt.taskId })).state, "Canceled",
      "stale recovery cannot re-create a missing job after cancellation");
    await repo("ai_job").save({ id: randomUUID(), ownerId: admin.id, problemId: id, action: "testdata",
      status: "running", input: {}, state: {} });
    const blocked = await remove(id);
    assert.equal(blocked.summary.aiJobs, 1);
    assert.equal(blocked.error, "PROBLEM_IN_USE");
    assert.deepEqual(await archive(id), {});
    assert.equal(await rows("ai_job", id), 1);
  });

  await t.test("a team binding supersedes even the global problem manager and the owner", async () => {
    const id = await problem();
    const team = await repo("team").save({ name: "Team", ownerId: admin.id, announcement: "", description: "",
      permissionGroupId: 1, createdAt: new Date() });
    await repo("team_resource").save({ kind: "problem", resourceId: id, teamId: team.id, invitedUserIds: [] });
    for (const act of [remove, archive, restore]) assert.deepEqual(await act(id), { error: "PERMISSION_DENIED" });
    assert.equal((await problems.findProblemById(id)).isArchived, false);
  });

  await t.test("archive filters, ID fallback, tag search and list notes survive restore", async () => {
    const id = await problem();
    const tag = await repo("problem_tag").save({ color: "blue", locales: [] });
    await repo("problem_tag_map").save({ problemId: id, problemTagId: tag.id });
    const query = archived => problems.queryProblemsAndCount(player, false, "Title", [tag.id], null, false, 0, 10, null, null, archived);
    const notes = [{ problemId: id, note: "Keep this", section: "A" }];
    const list = await repo("study_list").save({ ownerId: player.id, items: notes, title: "List", description: "" });
    assert.equal((await summary(id)).studyLists, 1);
    assert.equal((await query(false))[1], 1);
    await archive(id);
    assert.equal((await query(false))[1], 0);
    assert.equal((await query(true))[1], 1);
    assert.ok(!(await problems.getLatestUpdatedProblems(100)).find(row => row.id === id));
    assert.deepEqual(await lists.describeItems(player, list), []);
    assert.deepEqual((await lists.listOwned(player))[0].items, []);
    assert.deepEqual((await lists.queryOwned(player, { skipCount: 0, takeCount: 10 })).lists[0].items, []);
    const hidden = await lists.findOwned(player, list.id);
    assert.deepEqual(await lists.save(player, list.id, hidden.version, { title: "New", items: [] }), { id: list.id });
    const beforeRestore = await lists.findOwned(player, list.id);
    assert.deepEqual(await lists.save(player, undefined, undefined, { title: "Another", items: notes }),
      { error: "PROBLEM_UNAVAILABLE" });
    await restore(id);
    assert.equal((await query(false))[1], 1);
    assert.deepEqual(await lists.save(player, list.id, beforeRestore.version, { title: "Older", items: [] }), { error: "CHANGED" });
    assert.deepEqual((await lists.findOwned(player, list.id)).items, notes);
    assert.ok((await problems.getLatestUpdatedProblems(100)).find(row => row.id === id));
  });

  await t.test("practice recount, dependent files, lost cleanup acknowledgements and audit identity", async () => {
    const id = await problem(), survivor = await problem();
    const now = new Date(), taskId = randomUUID();
    const files = Array.from({ length: 6 }, () => randomUUID());
    const [answer, data, hack, set, run, reused] = files;
    await repo("file").insert(files.map(uuid => ({ uuid, size: 3, uploadTime: now })));
    for (const [problemId, uuid] of [[id, data], [id, reused], [survivor, reused]])
      await repo("problem_file").insert({ problemId, uuid, filename: uuid + ".in", type: "TestData" });
    const a = await submission(id, {}, answer);
    const pending = await submission(id, { status: "Pending", taskId });
    const surviving = await submission(survivor);
    await submission(survivor);
    await submission(survivor, { status: "WrongAnswer", score: 0 });
    await repo("discussion").insert({ publisherId: player.id, problemId: id, title: "Question", publishTime: now,
      editTime: now, sortTime: now, replyCount: 0, isPublic: true });
    await repo("hack").insert({ problemId: id, submissionId: a.id, submitterId: player.id, hackerId: admin.id,
      status: "Failed", targetFingerprint: "a".repeat(64), inputData: "", createTime: now, snapshot: { testData: { a: hack } } });
    await repo("self_eval_set").insert({ scope: "set", problemId: id, recipeHash: "a".repeat(64), configHash: "b".repeat(64),
      status: "Ready", createdAt: now, snapshot: { testData: { a: set } } });
    await repo("self_eval").insert({ scope: "set", problemId: id, submitterId: player.id, status: "Accepted",
      content: {}, createTime: now, snapshot: { testData: { a: run } } });
    await queue.enqueue(taskId, "Submission", 1, db.manager);
    const originalRecord = outbox.record;
    outbox.record = async () => { throw new Error("before commit"); };
    try { await assert.rejects(judging.cancelSubmission(pending), /before commit/); }
    finally { outbox.record = originalRecord; }
    assert.equal((await repo("submission").findOneByOrFail({ id: pending.id })).taskId, taskId);
    assert.equal((await repo("judge_job").findOneByOrFail({ taskId })).state, "Queued");
    await assert.rejects(judging.cancelSubmission(pending), /stopped after commit/);
    assert.equal((await repo("submission").findOneByOrFail({ id: pending.id })).taskId, null);
    assert.equal((await repo("judge_job").findOneByOrFail({ taskId })).state, "Canceled");
    await repo("user").update(player.id, { submissionCount: 99, acceptedProblemCount: 99 });
    const deferred = await db.transaction("READ COMMITTED", async m => [
      ...await outbox.record(m, null, a), ...await outbox.record(m, null, surviving)
    ]);
    const plan = await summary(id);
    assert.deepEqual([plan.files, plan.practiceSubmissions, plan.hacks, plan.selfEvals, plan.selfEvalSets, plan.discussions],
      [6, 2, 1, 1, 1, 1]);
    assert.equal(plan.canDelete, true);
    const original = outbox.removeProblem.bind(outbox);
    outbox.removeProblem = async (...args) => { await original(...args); throw new Error("before commit"); };
    await assert.rejects(remove(id), /before commit/);
    assert.equal(await rows("submission", id), 2);
    assert.equal(await repo("deferred_file_deletion").count(), 0);
    assert.equal(await repo("problem_cleanup").count(), 0);
    assert.deepEqual(await userCounts(), [99, 99]);
    outbox.removeProblem = original;
    assert.deepEqual(await remove(id), {});
    assert.deepEqual(invalidated, [id]);
    assert.equal(await problems.findProblemById(id), null);
    for (const table of ["submission", "hack", "self_eval", "self_eval_set", "discussion", "problem_file"])
      assert.equal(await rows(table, id), 0);
    assert.equal(await repo("submission_detail").countBy({ submissionId: a.id }), 0);
    const [{ attempts, accepted }] = await db.query("SELECT COUNT(*) attempts, COUNT(DISTINCT IF(status='Accepted',problemId,NULL)) accepted FROM submission WHERE contestId IS NULL AND submitterId=?", [player.id]);
    assert.deepEqual(await userCounts(), [+attempts, +accepted]);
    await outbox.apply(deferred);
    assert.deepEqual(await userCounts(), [+attempts, +accepted]);
    assert.equal(await repo("statistics_outbox").count(), 0);
    const log = await repo("audit_log").findOneByOrFail({ action: "problem.delete", firstObjectId: id });
    assert.deepEqual([log.details.problemId, log.details.title], [id, "Title " + id]);
    assert.equal(await repo("deferred_file_deletion").count(), 6);
    assert.equal(await repo("problem_cleanup").countBy({ kind: "task", uuid: taskId }), 0);
    const objects = new Set(files);
    const storage = Object.assign(Object.create(FileService.prototype), { fileRepository: repo("file"), minioClient: {
      async removeObjects(_bucket, uuids) { for (const uuid of uuids) objects.delete(uuid); throw new Error("lost reply"); }
    } });
    const retention = new TestDataRetentionService(db, storage, null, { get: async () => ({ contestDays: 0, resultDays: 0 }) });
    assert.equal(await retention.sweepDeferredFiles(Date.now() + 3600000), 5);
    assert.equal(await repo("object_deletion").count(), 5);
    for (let i = 0; i < 100 && await repo("object_deletion").countBy({errorCode:"StorageError"}) < 5; i++)
      await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(await repo("object_deletion").countBy({errorCode:"StorageError"}), 5);
    assert.equal(await repo("file").countBy({ uuid: reused }), 1);
    storage.minioClient.removeObjects = async (_bucket, ids) => { for (const uuid of ids) objects.delete(uuid); return []; };
    assert.deepEqual(await storage.drainDeletions(new Date(Date.now() + 60000)), {requested:5,deleted:5});
    assert.equal(Number((await db.query("SELECT COUNT(*) n FROM object_deletion WHERE completedAt IS NOT NULL"))[0].n),5);
    const legacy = randomUUID();
    objects.add(legacy);
    await db.transaction(manager => recordCleanup(manager, "file", [legacy]));
    // Cleanup work retained from earlier deployments must also survive a lost acknowledgement.
    const retired = randomUUID();
    await queue.enqueue(retired, "Submission", 1, db.manager);
    await db.transaction(manager => recordCleanup(manager, "task", [retired]));
    const cleanup = new ProblemCleanupService(db, storage, {
      cancelTask: async id => { await queue.cancel(id); throw new Error("lost cancel reply"); }
    });
    await assert.rejects(cleanup.sweep(), /lost cancel reply/);
    assert.equal((await repo("judge_job").findOneByOrFail({ taskId })).state, "Canceled");
    assert.equal((await repo("judge_job").findOneByOrFail({ taskId: retired })).state, "Canceled");
    cleanup.judge.cancelTask = id => queue.cancel(id);
    assert.equal(await cleanup.sweep(new Date(Date.now() + 120000)), 1);
    assert.equal(await cleanup.sweep(new Date(Date.now() + 240000)), 0);
    assert.deepEqual([...objects], [reused]);
    assert.equal(await repo("problem_cleanup").count(), 0);
  });

  await t.test("SQL rollback, holder release and process restart fence physical deletion", async () => {
    const {pinFile, releaseFilePins} = require("../file/object-deletion.ts");
    const uuid = randomUUID(), other = randomUUID(), removed = [];
    await repo("file").insert([uuid,other].map(id => ({uuid:id, size:1, uploadTime:new Date()})));
    const storage = () => Object.assign(Object.create(FileService.prototype), {fileRepository:repo("file"),
      minioClient:{async removeObjects(_bucket,ids) { removed.push(...ids); return []; }}});
    await assert.rejects(db.transaction(async manager => {
      await storage().deleteFile(uuid,manager);
      throw new Error("interrupted");
    }), /interrupted/);
    assert.equal(await repo("file").countBy({uuid}),1);
    assert.equal(await repo("object_deletion").countBy({uuid}),0);
    await db.transaction(manager => pinFile(manager, uuid, "review", "candidate", new Date(0)));
    await db.transaction(manager => storage().deleteFile([uuid,other], manager));
    assert.equal(await repo("file").countBy({uuid}),1);
    assert.equal(await repo("deferred_file_deletion").countBy({uuid}),1);
    assert.deepEqual(await storage().drainDeletions(), {requested:1,deleted:1});
    assert.deepEqual(removed,[other]);
    const retention = new TestDataRetentionService(db, storage(), null, {get:async()=>({contestDays:0,resultDays:0})});
    const later = Date.now()+3600000;
    assert.equal(await retention.sweepDeferredFiles(later),0);
    await db.transaction(manager => releaseFilePins(manager,"review","candidate"));
    assert.equal(await retention.sweepDeferredFiles(later),1);
    assert.equal(await repo("file").countBy({uuid}),0);
  });

  for (const change of ["fake", "delete", "rejudge"]) await t.test(change + " retires a leased job at commit", async () => {
    const id = await problem(), taskId = randomUUID();
    const row = await submission(id, { status: "Pending", taskId });
    await queue.enqueue(taskId, "Submission", 1, db.manager);
    await repo("judge_job").update(taskId, { state: "Leased", fence: 2, leaseOwner: "worker", leaseUntil: new Date(Date.now() + 60000) });
    await repo("judge_job_attempt").insert({ taskId, fence: 2, leaseOwner: "worker", startedAt: new Date() });
    const run = {
      fake: () => mutations.fakeSubmission(row, admin.id),
      delete: () => mutations.deleteSubmission(row),
      rejudge: async () => {
        const after = await db.transaction("READ COMMITTED", manager =>
          judging.queuePinnedSubmission(manager, repo("submission").create(row), null, true, admin.id));
        await after();
      }
    };
    await assert.rejects(run[change](), /stopped after commit/);
    const task = await repo("judge_job").findOneByOrFail({ taskId });
    assert.deepEqual([task.state, task.leaseOwner, task.leaseUntil], ["Canceled", null, null]);
    const attempt = await repo("judge_job_attempt").findOneByOrFail({ taskId, fence: 2 });
    assert.equal(attempt.outcome, "Canceled");
    assert.ok(attempt.endedAt);
    const current = await repo("submission").findOneBy({ id: row.id });
    if (change === "delete") assert.equal(current, null);
    else if (change === "fake") assert.deepEqual([current.status, current.taskId], ["Fake", null]);
    else {
      assert.notEqual(current.taskId, taskId);
      assert.equal((await repo("judge_job").findOneByOrFail({ taskId: current.taskId })).state, "Queued");
    }
  });

  // Pause deletion between the dependency check and the cascade, or another winner
  // before commit. The other connection must wait on the problem,
  // without taking the actor first. Observe the actual wait, not a sleep interval.
  async function race(first, second, beforeCascade = false) {
    const ready = Promise.withResolvers(), release = Promise.withResolvers(), waiter = Promise.withResolvers();
    let holder, holderQuery, winning, waiting;
    const cascade = lifecycle.remove;
    if (beforeCascade) lifecycle.remove = async (...args) => {
      ready.resolve();
      await release.promise;
      return cascade.apply(lifecycle, args);
    };
    const observer = {
      beforeQuery({ queryRunner, query }) {
        if (!queryRunner.isTransactionActive || !/(FOR UPDATE|LOCK IN SHARE MODE)$/.test(query)) return;
        if (!holder) { holder = queryRunner; holderQuery = query; }
        if (queryRunner !== holder) waiter.resolve({ query, id: queryRunner.databaseConnection.threadId });
      },
      async beforeTransactionCommit({ queryRunner }) {
        if (queryRunner === holder && queryRunner.transactionDepth === 1) {
          ready.resolve();
          await release.promise;
        }
      }
    };
    db.subscribers.push(observer);
    async function pause(barrier, operation) {
      let timer;
      try {
        return await Promise.race([barrier.promise, operation.then(() => assert.fail("no lock contention")),
          new Promise((_, reject) => { timer = setTimeout(() => reject(Error("missing lock request")), 8000); })]);
      } finally { clearTimeout(timer); }
    }
    try {
      winning = first();
      await pause(ready, winning);
      assert.ok(holderQuery.includes("FROM `problem`"), holderQuery);
      waiting = second();
      const { id, query } = await pause(waiter, waiting);
      assert.ok(query.includes("FROM `problem`"), query);
      assert.notEqual(holder.databaseConnection.threadId, id);
      const until = performance.now() + 8000;
      while (!(await db.query("SHOW FULL PROCESSLIST")).some(row =>
        Number(row.Id) === id && String(row.Info).includes("FROM `problem`"))) {
        assert.ok(performance.now() < until, "second connection did not block on problem");
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    } finally {
      release.resolve();
      await Promise.allSettled([winning, waiting]);
      lifecycle.remove = cascade;
      db.subscribers.splice(db.subscribers.indexOf(observer), 1);
    }
    return Promise.all([winning, waiting]);
  }

  for (const keepFirst of [true, false]) await t.test("keep vs delete, keep first = " + keepFirst, async () => {
    const id = await problem(), uuid = randomUUID();
    await repo("file").insert({ uuid, size: 1, uploadTime: new Date() });
    const version = await repo("problem_data_version").save({ problemId: id, version: 1, digest: "c".repeat(64),
      problemType: "Traditional", testData: [{ filename: "a.in", uuid }], judgeInfo: {}, createdAt: new Date() });
    const retention = new TestDataRetentionService(db);
    const keep = () => retention.keep(version, admin), drop = () => remove(id);
    assert.equal((await summary(id)).canDelete, true);
    if (keepFirst) {
      const [kept, refusal] = await race(keep, drop);
      assert.equal(kept, true);
      assert.equal(refusal.error, "PROBLEM_IN_USE");
      assert.deepEqual([refusal.summary.keptVersions, refusal.summary.canDelete], [1, false]);
      assert.equal(await rows("problem_data_version", id), 1);
      assert.equal(await repo("deferred_file_deletion").countBy({ uuid }), 0);
      assert.equal((await summary(id)).keptVersions, 1);
      await retention.release(version);
      assert.deepEqual(await drop(), {});
    } else assert.deepEqual(await race(drop, keep, true), [{}, false]);
    assert.equal(await repo("problem_data_version_keep").countBy({ problemDataVersionId: version.id }), 0);
    assert.equal(await rows("problem_data_version", id), 0);
    assert.equal(await repo("deferred_file_deletion").countBy({ uuid }), 1);
  });

  for (const admitFirst of [true, false]) await t.test("same manager queues work vs deletes, admit first = " + admitFirst, async () => {
    const id = await problem();
    const coordinator = Object.assign(Object.create(AiJobCoordinator.prototype), {
      db,
      privileges,
      problemAccess: access,
      configuration: { config: async () => ({ llm: { type: "chat", model: "test" } }) }
    });
    const admit = () => coordinator.enqueue(admin, { action: "metadata", problemId: id });
    const drop = () => remove(id);
    if (admitFirst) {
      const [job, refusal] = await race(admit, drop);
      assert.equal(job.status, "queued");
      assert.deepEqual([refusal.error, refusal.summary.pendingWork], ["PROBLEM_IN_USE", 1]);
      assert.equal(await rows("ai_job", id), 1);
    } else {
      const [deleted] = await race(drop, () => assert.rejects(admit(), /NO_SUCH_PROBLEM/));
      assert.deepEqual(deleted, {});
      assert.equal(await rows("ai_job", id), 0);
    }
  });
});
