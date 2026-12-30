// Two independent database sessions contend for the same durable admission. The runner and provider do no work.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { randomUUID } = require("node:crypto");
const { UserEntity } = require("../auth/registration-test-helpers.cjs");
const { DataSource, EntitySchema } = require("typeorm");
const { AiJobEntity } = require("./ai.entity.ts");
const { AiJobActionEntity } = require("./ai-job-action.entity.ts");
const { AiJobCoordinator } = require("./ai-job-coordinator.service.ts");
const { AiError } = require("./ai.types.ts");
const gate = () => Promise.withResolvers();

test("MariaDB serializes retry and replay, rechecks the owner and fences expired actions", {
  skip: !process.env.LLMOJ_AI_JOB_ACTION_TEST_DB_CONFIG && "needs LLMOJ_AI_JOB_ACTION_TEST_DB_CONFIG"
}, async t => {
  const config = require("js-yaml").load(fs.readFileSync(process.env.LLMOJ_AI_JOB_ACTION_TEST_DB_CONFIG)).services.database;
  assert.equal(config.database, "llmoj_test_ai_job_action");
  const prefix = "action_" + randomUUID().replaceAll("-", "") + "_";
  const opts = { ...config, entityPrefix: prefix, synchronize: false, entities: [AiJobEntity, AiJobActionEntity,
    new EntitySchema({ target: UserEntity, name: "UserEntity", tableName: "user",
      columns: { id: { type: Number, primary: true } } })] };
  const first = new DataSource(opts), second = new DataSource(opts);
  await first.initialize();
  try {
    await first.synchronize();
    await second.initialize();
    const jobs = first.getRepository(AiJobEntity), actions = first.getRepository(AiJobActionEntity);
    const user = await first.getRepository(UserEntity).save({ id: 1 });
    const coordinators = [first, second].map(db => new AiJobCoordinator(db, db.getRepository(AiJobEntity),
      { userHasPrivilege: async () => true }, {}, {}, {}));
    const [a, b] = coordinators;
    const failed = () => jobs.save({ id: randomUUID(), status: "failed", action: "difficulty", ownerId: 1,
      problemId: null, state: {}, input: { count: 1 }, error: "RESPONSE_RECOVERY_INTERRUPTED" });
    const retry = (c, job) => c.requeue(user, job, () => ({}));
    const replay = (c, job, work) => c.admitJobAction(user, job, "replay", work ?? (async (_m, _j, _p, token) => token));
    await t.test("retry first commits a single queue transition and a waiting replay cannot start", async () => {
      const job = await failed(), entered = gate(), release = gate();
      const original = a.requirePrivilege.bind(a);
      a.requirePrivilege = async (...args) => { entered.resolve(); await release.promise; return original(...args); };
      const winner = retry(a, job);
      await entered.promise;
      const loser = assert.rejects(replay(b, job, () => assert.fail("replay ran")), /AI_JOB_BUSY/);
      release.resolve();
      await Promise.all([winner, loser]);
      a.requirePrivilege = original;
      assert.equal((await jobs.findOneBy({ id: job.id })).status, "queued");
      await assert.rejects(retry(b, job), /AI_JOB_BUSY/);
      assert.equal(await actions.count(), 0);
    });
    await t.test("another worker reloads a fresh attempt deadline after a confirmed retry",async()=>{
      const job=await failed();
      const admittedAt=Date.now()-3600000;
      await jobs.update(job.id,{input:{settings:{jobSeconds:60,admittedAt}}});
      await retry(a,await jobs.findOneByOrFail({id:job.id}));
      const read=await second.getRepository(AiJobEntity).findOneByOrFail({id:job.id});
      assert.equal(read.input.settings.admittedAt,admittedAt);
      assert(read.input.settings.attemptAt>admittedAt);
      assert.equal(read.input.settings.attemptSeconds,60);
      require("./configuration/job.ts").checkElapsed(read);
    });
    await t.test("replay first wins both interleavings, an expired owner cannot finish a replacement", async () => {
      const job = await failed(), entered = gate(), release = gate();
      const winner = replay(a, job, async (_manager, _job, _problem, token) => {
        entered.resolve(); await release.promise; return token;
      });
      await entered.promise;
      const loser = assert.rejects(retry(b, job), /AI_JOB_BUSY/);
      release.resolve();
      const [old] = await Promise.all([winner, loser]);
      assert.equal((await jobs.findOneBy({ id: job.id })).status, "failed");
      await assert.rejects(replay(b, job), /AI_REPLAY_BUSY/);
      const other = await failed();
      await assert.rejects(replay(b, other), /AI_REPLAY_BUSY/);
      assert.equal(await actions.count(), 1);
      await actions.update({ jobId: job.id }, { expiresAt: new Date(0) });
      await a.finishReplay(job.id, old, () => assert.fail("expired worker finished"));
      const next = await replay(b, job);
      await a.finishReplay(job.id, old, () => assert.fail("late worker released new owner"));
      assert.equal((await actions.findOneBy({ jobId: job.id })).token, next);
      let finished = false;
      await b.finishReplay(job.id, next, async () => { finished = true; });
      assert(finished);
      assert.equal(await actions.count(), 0);
    });
    await t.test("preview checks the live reservation without creating, reclaiming or consuming one", async () => {
      const job = await failed();
      const token = await replay(a, job);
      await assert.rejects(b.previewRequeue(user, job, () => assert.fail("planning ran")), /AI_JOB_BUSY/);
      await actions.update({ jobId: job.id }, { expiresAt: new Date(0) });
      const before = await jobs.findOneBy({ id: job.id });
      assert.equal(await b.previewRequeue(user, before, current => current.revision), before.revision);
      assert.deepEqual(await jobs.findOneBy({ id: job.id }), before);
      assert.equal((await actions.findOneBy({ jobId: job.id })).token, token);
      await actions.delete({ jobId: job.id });
    });
    await t.test("revoked permission and deleted jobs consume no reservation or replay quota", async () => {
      const job = await failed();
      a.requirePrivilege = async () => { throw new AiError("PERMISSION_DENIED"); };
      await assert.rejects(replay(a, job), /PERMISSION_DENIED/);
      await assert.rejects(retry(a, job), /PERMISSION_DENIED/);
      await jobs.delete({ id: job.id });
      await assert.rejects(replay(b, job), /NO_SUCH_JOB/);
      await assert.rejects(retry(b, job), /NO_SUCH_JOB/);
      assert.equal(await actions.count(), 0);
    });
  } finally {
    if (second.isInitialized) await second.destroy();
    try {
      for (const { tableName } of first.entityMetadatas) {
        assert(tableName.startsWith(prefix));
        await first.query("DROP TABLE IF EXISTS `" + tableName + "`");
      }
    } finally { await first.destroy(); }
  }
});
