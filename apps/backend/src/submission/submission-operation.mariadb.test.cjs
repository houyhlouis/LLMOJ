const assert = require("node:assert/strict");
const { createHash, randomUUID } = require("node:crypto");
const { Readable } = require("node:stream");
const test = require("node:test");
require("../redis/register-typescript.cjs");
require("@nestjs/common").Logger.overrideLogger(false);
const { disposableDatabase, createUser, createContest } = require("../database/disposable-database.cjs");
const { startRedis } = require("../../test/temporary-redis.cjs");
const { SubmissionService } = require("./submission.service.ts");
const { SubmissionController } = require("./submission.controller.ts");
const { SubmissionJudgingService } = require("./submission-judging.service.ts");
const { SubmissionAccessService } = require("./submission-access.service.ts");
const { SubmissionOperationService } = require("./submission-operation.service.ts");
const { StatisticsOutboxService } = require("./statistics-outbox.service.ts");
const { ContestScoreRevisionService } = require("./contest-score-revision.service.ts");
const { ContestAccessService } = require("../contest/contest-access.service.ts");
const { ContestSubmissionService } = require("../contest/contest-submission.service.ts");
const { ContestController } = require("../contest/contest.controller.ts");
const { UserPrivilegeService } = require("../user/user-privilege.service.ts");
const { ProblemAccessService } = require("../problem/problem-access.service.ts");
const { ProblemLockService } = require("../problem/problem-lock.service.ts");
const { LockService } = require("../redis/lock.service.ts");
const { RedisService } = require("../redis/redis.service.ts");
const { FileService, stagingObject } = require("../file/file.service.ts");
const { JudgeQueueService } = require("../judge/judge-queue.service.ts");
const { MetricsService } = require("../metrics/metrics.service.ts");
const { CodeLanguageService } = require("../code-language/code-language.service.ts");
const { ProblemTypeTraditionalService } = require("../problem-type/types/traditional/problem-type.service.ts");
const { ProblemTypeSubmitAnswerService } = require("../problem-type/types/submit-answer/problem-type.service.ts");

const configPath = process.env.LLMOJ_SUBMISSION_OPERATION_TEST_DB_CONFIG;
const config = { config: { resourceLimit: { submissionFileSize: 8192 },
  preference: { serverSideOnly: { dynamicTaskPriority: false } } } };
const code = { language: "cpp", code: "int main(){}", compileAndRunOptions: { compiler: "g++", std: "c++17", O: "0", m: "64" } };

test("submission operations commit exactly one attempt, its sealed file and queue job across deadlines", {
  skip: !configPath && "needs LLMOJ_SUBMISSION_OPERATION_TEST_DB_CONFIG and redis-server", timeout: 120000
}, async t => {
  const db = await disposableDatabase(t, configPath, "submission_operation");
  const redis = Object.assign(Object.create(RedisService.prototype), { client: await startRedis(t) });
  const repo = name => db.getRepository(name);
  const admin = await createUser(db, "manager", true);
  const player = await createUser(db, "entrant");
  const privileges = new UserPrivilegeService(db, repo("user_privilege"));
  const contests = new ContestAccessService(db, privileges);
  const problemAccess = new ProblemAccessService(db, privileges, null, config);
  const problems = { findProblemById: id => repo("problem").findOneBy({ id }), getProblemJudgeInfo: async () => [{}, true] };
  const access = new SubmissionAccessService(db, repo("submission"), problems, problemAccess, privileges);
  const languages = new CodeLanguageService();
  const types = { Traditional: new ProblemTypeTraditionalService(config, languages), SubmitAnswer: new ProblemTypeSubmitAnswerService(config, languages) };
  const objects = new Map();
  const files = Object.assign(Object.create(FileService.prototype), {
    fileRepository: repo("file"), bucket: "answers",
    minioClient: {
      async statObject(_bucket, key) {
        const data = objects.get(key);
        if (!data) throw Object.assign(new Error("missing"), { code: "NoSuchKey" });
        return { size: data.length, etag: createHash("md5").update(data).digest("hex"), lastModified: new Date() };
      },
      async composeObject(dest, [source]) { objects.set(dest.Object, Buffer.from(objects.get(source.Object))); },
      async getObject(_bucket, key) { return Readable.from([objects.get(key)]); },
      async removeObject(_bucket, key) { objects.delete(key); },
      async removeObjects(_bucket, keys) { keys.forEach(key => objects.delete(key)); }
    }
  });
  const revisions = new ContestScoreRevisionService(db, redis);
  revisions.onModuleInit();
  t.after(() => revisions.onModuleDestroy());
  const outbox = Object.assign(new StatisticsOutboxService(db, redis), { contestScores: revisions });
  const queue = new JudgeQueueService(db, redis, new MetricsService(config));
  t.after(() => queue.onModuleDestroy());
  const consumed = new Set();
  const challenge = name => ({ verify: async request => {
    const key = name + request.id;
    assert.ok(!consumed.has(key), "one proof per admission");
    consumed.add(key);
    return true;
  } });
  function backend() {
    const locks = new LockService(redis);
    t.after(() => locks.onModuleDestroy());
    const operations = new SubmissionOperationService(db, locks, privileges, access, contests, challenge("proof"), challenge("captcha"));
    const problemLocks = new ProblemLockService(repo("problem"), locks);
    const submissionService = Object.assign(Object.create(SubmissionService.prototype), {
      connection: db, fileService: files, configService: config, problemTypeFactoryService: { type: name => types[name] },
      judgeQueueService: queue, statisticsOutboxService: outbox,
      submissionJudgingService: Object.assign(Object.create(SubmissionJudgingService.prototype), {
        configService: config, judgeQueueService: queue, problemDataVersionService: { current: async () => ({ id: 1 }) }
      })
    });
    return {
      operations,
      practice: Object.assign(Object.create(SubmissionController.prototype), {
        submissionService, operations, problemLocks, problemAccess, problemService: problems
      }),
      contest: Object.assign(Object.create(ContestController.prototype), {
        operations, contestSubmissions: new ContestSubmissionService(db, contests, problems, problemLocks, submissionService)
      })
    };
  }
  const first = backend(), other = backend();
  const base = Math.floor(Date.now() / 1000) * 1000;
  let now = base;
  t.mock.method(Date, "now", () => now);
  const bytes = Buffer.from("42\n");
  const counters = async () => Promise.all(["submission", "submission_detail", "judge_job", "submission_operation", "file"]
    .map(name => repo(name).count()));
  for (const mode of ["practice", "official", "virtual"]) for (const answer of [false, true]) {
    await t.test(mode + (answer ? " answer" : " code"), async () => {
      now = base + 59999;
      const problem = await repo("problem").save({ type: answer ? "SubmitAnswer" : "Traditional",
        ownerId: admin.id, isPublic: true, locales: ["en_US"], submissionCount: 0, acceptedSubmissionCount: 0 });
      const resource = { problemId: problem.id };
      if (mode !== "practice") {
        const shift = mode === "virtual" ? 3600000 : 0;
        const contest = await createContest(db, admin, base - shift, base + 60000 - shift);
        if (mode === "virtual") await repo("contest_virtual_participation").save({ userId: player.id, contestId: contest.id,
          startTime: new Date(base), endTime: new Date(base + 60000), createdAt: new Date() });
        const slot = await repo("contest_problem").save({ contestId: contest.id, problemId: problem.id, position: 1, attachments: [] });
        Object.assign(resource, { contestId: contest.id, problemId: slot.id });
      }
      const operationId = randomUUID();
      const request = { id: randomUUID() };
      const uploadInfo = answer ? { uuid: randomUUID(), size: bytes.length } : undefined;
      if (answer) objects.set(stagingObject(uploadInfo.uuid), bytes);
      const data = { operationId, content: answer ? {} : code, uploadInfo };
      const send = (server, body = data, req = request) => mode === "practice"
        ? server.practice.submit(player, { ...resource, ...body }, req)
        : server.contest.submit(player, { id: resource.contestId, problemId: resource.problemId, data: body }, req);
      const before = await counters();
      const [a, b] = await Promise.all([send(first), send(other)]);
      const original = a.replayed ? b : a, replay = a.replayed ? a : b;
      assert.equal(original.replayed, false);
      assert.deepEqual(replay, { ...original, replayed: true });
      now = base + 60001;
      assert.deepEqual(await send(other), replay, "the response was lost before the close");
      assert.deepEqual(await first.practice.getSubmissionReceipt(player, { operationId, ...resource }), replay);
      assert.deepEqual(await send(other, { ...data, content: { changed: true } }), { error: "OPERATION_CONFLICT" });
      if (mode !== "practice") await assert.rejects(send(first, { ...data, operationId: randomUUID() }, { id: randomUUID() }),
        e => e.getStatus() === 403 && e.message === "Contest has ended");
      const submission = await repo("submission").findOneByOrFail({ id: original.submissionId });
      assert.equal((await repo("judge_job").findOneByOrFail({ taskId: submission.taskId })).state, "Queued");
      assert.deepEqual((await counters()).map((n, i) => n - before[i]), [1, 1, 1, 1, Number(answer)]);
      if (answer) {
        const sealed = await repo("file").findOneByOrFail({ uploadUuid: uploadInfo.uuid });
        assert.equal((await repo("submission_detail").findOneByOrFail({ submissionId: submission.id })).fileUuid, sealed.uuid);
        assert.deepEqual(objects.get(sealed.uuid), bytes);
        assert.ok(!objects.has(stagingObject(uploadInfo.uuid)));
      }
      if (mode === "practice") {
        const fresh = await repo("user").findOneByOrFail({ id: player.id });
        assert.equal(fresh.submissionCount, answer ? 2 : 1);
      } else assert.equal(await revisions.revision(resource.contestId, true), mode === "virtual" ? "0:1" : "1:0");
    });
  }
  for (const keyed of [false, true]) await t.test("practice answer observes its bytes before sealing, keyed = " + keyed, async t => {
    const problem = await repo("problem").save({ type: "SubmitAnswer", ownerId: admin.id, isPublic: true,
      locales: ["en_US"], submissionCount: 0, acceptedSubmissionCount: 0 });
    const uploadInfo = { uuid: randomUUID(), size: bytes.length }, key = stagingObject(uploadInfo.uuid);
    now = base;
    objects.set(key, Buffer.from("11\n"));
    const get = files.minioClient.getObject.bind(files.minioClient);
    t.mock.method(files.minioClient, "getObject", async (bucket, name) => {
      if (name !== key) return get(bucket, name);
      now = base + 3000;
      objects.set(key, bytes);
      return Readable.from((async function* () { now += 4000; yield bytes; })());
    });
    const payload = { problemId: problem.id, uploadInfo, content: {}, ...(keyed && { operationId: randomUUID() }) };
    const result = await first.practice.submit(player, payload, { id: randomUUID() });
    const row = await repo("submission").findOneByOrFail({ id: result.submissionId });
    assert.equal(+row.submitTime, base + 3000);
    if (keyed) assert.equal(+result.acceptedAt, base + 3000);
    const detail = await repo("submission_detail").findOneByOrFail({ submissionId: row.id });
    assert.deepEqual(objects.get(detail.fileUuid), bytes);
  });
  assert.equal(await repo("submission_operation").count(), 7);
  now += 31 * 86400000;
  await first.operations.expire();
  assert.equal(await repo("submission_operation").count(), 0);
  assert.equal(await repo("submission").count(), 8);
});
