/* AI budgets on a disposable MariaDB database (tables created from the real entities; never a production database):
   the site AI policy, reservations that can't overshoot a budget under concurrency, and their settlement with
   reported, unknown and background usage. Opt in with LLMOJ_AI_BUDGET_TEST_DB_CONFIG. No provider or network. */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const ts = require("typescript");

require("reflect-metadata");
require.extensions[".ts"] = (module, filename) =>
  module._compile(
    ts.transpileModule(fs.readFileSync(filename, "utf8"), {
      compilerOptions: {
        target: ts.ScriptTarget.ES2020,
        module: ts.ModuleKind.CommonJS,
        esModuleInterop: true,
        experimentalDecorators: true,
        emitDecoratorMetadata: true
      }
    }).outputText,
    filename
  );
String.prototype.format ||= function (...args) {
  return require("node:util").format(this, ...args);
};
require("@nestjs/common").Logger.overrideLogger(false);
const { DataSource } = require("typeorm");
const { withAiRuntime, meterProviderRequest } = require("./ai-runtime.ts");
const { AiAdmissionService } = require("./ai-admission.service.ts");
const { AiUsageService } = require("./ai-usage.service.ts");
const { AiUsageEntity, AiResponseCheckpointEntity } = require("./ai-usage.entity.ts");
const { taskRequest } = require("./model/budget.ts");
const { effectiveLimits } = require("./model/limits.ts");
const { AiModelBudgetEntity } = require("./ai-model-budget.entity.ts");
const { AiReservationEntity } = require("./ai-reservation.entity.ts");
const { AiPolicyService, DEFAULT_AI_POLICY } = require("../settings/ai-policy.service.ts");
const { SettingsEntity } = require("../settings/settings.entity.ts");
const { AuditLogEntity } = require("../audit/audit-log.entity.ts");
const { UserEntity } = require("../user/user.entity.ts");
const { UserAuthEntity } = require("../auth/user-auth.entity.ts");

const { AiJobEventEntity } = require("./observability/ai-job-event.entity.ts");
const { AiQuerySubscriber, withJobEvents, sweepEvents } = require("./observability/events.ts");
const { traceWriter, persistBatch } = require("./observability/writer.ts");
const { jobMeasurements } = require("./observability/measurements.ts");
const { measure } = require("./observability/trace.ts");

const configPath = process.env.LLMOJ_AI_BUDGET_TEST_DB_CONFIG;
const generate = { target: "llm", provider: "chat", host: "api.example.com", model: "m", operation: "generate" };

test("AI budgets (real MariaDB)", { skip: !configPath && "needs LLMOJ_AI_BUDGET_TEST_DB_CONFIG", timeout: 120000 }, async t => {
  const config = require("js-yaml").load(fs.readFileSync(configPath, "utf8")).services.database;
  const ds = new DataSource({
    ...config,
    entities: [
      UserEntity,
      UserAuthEntity,
      AuditLogEntity,
      SettingsEntity,
      AiUsageEntity,
      AiJobEventEntity,
      require("./ai.entity.ts").AiJobEntity,
      AiResponseCheckpointEntity,
      AiReservationEntity,
      AiModelBudgetEntity
    ],
    subscribers: [AiQuerySubscriber],
    synchronize: false,
    logging: false
  });
  await ds.initialize();
  try {
    const [{ count }] = await ds.query("SELECT COUNT(*) AS count FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()");
    assert.equal(Number(count), 0, "the test database must start empty");
    await ds.synchronize();
    const users = ds.getRepository(UserEntity);
    const user = (id, isAdmin) =>
      users.save({
        id,
        username: "budget" + id,
        email: `budget${id}@example.test`,
        publicEmail: false,
        avatarInfo: "",
        nickname: "",
        bio: "",
        isAdmin,
        acceptedProblemCount: 0,
        submissionCount: 0,
        rating: 0,
        registrationTime: new Date()
      });
    const admin = await user(1, true);
    const member = await user(2, false);
    const policies = new AiPolicyService(ds);
    const admission = new AiAdmissionService(ds, policies);
    const usage = new AiUsageService(ds, ds.getRepository(AiUsageEntity), ds.getRepository(AiResponseCheckpointEntity));
    usage.admission = admission;
    const runtime = (ownerId, jobId) => ({
      ...usage.context(ownerId, jobId),
      admit: metadata => admission.admit(ownerId, jobId, metadata)
    });
    const reservations = () => ds.getRepository(AiReservationEntity).find({ order: { createdAt: "ASC" } });

    await t.test("only site administrators change the AI policy, and every change is audited", async () => {
      assert.deepEqual(await policies.get(), DEFAULT_AI_POLICY);
      await assert.rejects(policies.update(member, { ...DEFAULT_AI_POLICY, paused: true }, "127.0.0.1"), /Forbidden/);
      await assert.rejects(policies.update(admin, { ...DEFAULT_AI_POLICY, jobRequests: -1 }, "127.0.0.1"), /Invalid/);
      const saved = await policies.update(admin, { ...DEFAULT_AI_POLICY, userDailyTokens: 1000 }, "127.0.0.1");
      assert.equal(saved.userDailyTokens, 1000);
      assert.equal((await policies.get()).userDailyTokens, 1000);
      const [audit] = await ds.getRepository(AuditLogEntity).find({ where: { action: "site.ai_policy.update" } });
      assert.equal(audit.userId, admin.id);
      assert.equal(audit.details.new.userDailyTokens, 1000);
      // A damaged stored policy pauses AI rather than lifting its limits.
      await ds.query("UPDATE settings SET value = ? WHERE `key` = 'ai-policy'", [JSON.stringify({ paused: false })]);
      assert.equal((await policies.get()).paused, true);
      await policies.update(admin, { ...DEFAULT_AI_POLICY, revision:(await policies.getForAdministrator(admin)).revision, userDailyTokens: 1000 }, "127.0.0.1");
    });

    await t.test("simultaneous requests never reserve more than the budget", async () => {
      const results = await Promise.allSettled(
        Array.from({ length: 12 }, () => admission.admit(member.id, "race", { ...generate, reserveTokens: 300 }))
      );
      const admitted = results.filter(result => result.status === "fulfilled");
      assert.equal(admitted.length, 3);
      assert(results.every(result => result.status === "fulfilled" || /AI_BUDGET_EXCEEDED/.test(result.reason.message)));
      assert.deepEqual(await admission.usage(member.id), { tokens: 900, requests: 3, heldTokens: 900 });
      for (const result of admitted) result.value.release();
      await ds.getRepository(AiReservationEntity).clear();
    });

    await t.test("two legacy searches append to the same lifetime ledger under repeatable read", async () => {
      const jobId = "search-race";
      const policy = { task: "metadata", limits: effectiveLimits("metadata"), currency: null, startedAt: Date.now() };
      const search = (worker, generationId) =>
        taskRequest.run(
          { ownerId: member.id, jobId, sessionId: jobId, generationId, output: 0, searchCredits: 2, policy },
          () => worker.admit(member.id, jobId, { target: "search", operation: "search", provider: "fixture" })
        );
      (await search(admission, "seed")).release();
      // Both connections reach the owner's locking read before either can append.
      const ready = Promise.withResolvers();
      let arrivals = 0;
      const db = Object.create(ds);
      db.transaction = (...args) =>
        ds.transaction(args.length === 2 ? args[0] : "REPEATABLE READ", async manager => {
          const findOne = manager.findOne.bind(manager);
          manager.findOne = async (entity, options) => {
            if (entity === UserEntity && options.lock) {
              if (++arrivals === 2) ready.resolve();
              await ready.promise;
            }
            return findOne(entity, options);
          };
          return args.at(-1)(manager);
        });
      const holds = await Promise.all(["first", "second"].map(id => search(new AiAdmissionService(db, policies), id)));
      for (const hold of holds) hold.release();
      const { ledger } = await ds.getRepository(AiModelBudgetEntity).findOneByOrFail({ jobId });
      assert.deepEqual(ledger.entries.map(e => e.generationId).sort(), ["first", "second", "seed"]);
      assert.equal((await reservations()).length, 3);
      await ds.getRepository(AiReservationEntity).clear();
    });

    await t.test("reported usage replaces the reservation; unknown usage keeps it", async () => {
      const respond = data => withAiRuntime(runtime(member.id, "job"), () =>
        meterProviderRequest({ ...generate, reserveTokens: 400 }, async () => ({ data })));
      await respond({ choices: [{ message: { content: "ok" } }], usage: { prompt_tokens: 50, completion_tokens: 70 } });
      assert.deepEqual(await reservations(), []);
      assert.deepEqual(await admission.usage(member.id), { tokens: 120, requests: 1, heldTokens: 0 });
      await respond({ choices: [{ message: { content: "ok" } }] });
      const [kept] = await reservations();
      assert.equal(Number(kept.tokens), 400);
      assert(kept.settledAt);
      // Counted once as a request (its usage row), and at its reserved maximum.
      assert.deepEqual(await admission.usage(member.id), { tokens: 520, requests: 2, heldTokens: 400 });
      // 520 used: another 400-token request would leave 80, but 600 would not fit.
      await assert.rejects(
        withAiRuntime(runtime(member.id, "job"), () =>
          meterProviderRequest({ ...generate, reserveTokens: 600 }, async () => assert.fail("must not be sent"))),
        /AI_BUDGET_EXCEEDED/
      );
      await ds.getRepository(AiReservationEntity).clear();
      await ds.getRepository(AiUsageEntity).clear();
    });

    await t.test("a background response's usage, reported by its last poll, releases the reservation", async () => {
      const context = runtime(member.id, "background");
      await withAiRuntime(context, () =>
        meterProviderRequest({ ...generate, provider: "responses", reserveTokens: 400 }, async () => ({
          data: { id: "resp_1", object: "response", status: "queued" }
        })));
      assert.equal((await reservations()).length, 1);
      for (const status of ["in_progress", "completed"])
        await withAiRuntime(context, () =>
          meterProviderRequest({ ...generate, provider: "responses", operation: "responses.poll" }, async () => ({
            data: {
              id: "resp_1",
              object: "response",
              status,
              ...(status === "completed" ? { usage: { input_tokens: 30, output_tokens: 40 } } : {})
            }
          })));
      assert.deepEqual(await reservations(), []);
      // Polls aren't billable requests.
      assert.deepEqual(await admission.usage(member.id), { tokens: 70, requests: 1, heldTokens: 0 });
    });

    await t.test("a job's request limit counts its recorded and running requests", async () => {
      await policies.update(admin, { ...DEFAULT_AI_POLICY, jobRequests: 2 }, "127.0.0.1");
      const call = () => withAiRuntime(runtime(member.id, "limited"), () =>
        meterProviderRequest(generate, async () => ({ data: { usage: { prompt_tokens: 1, completion_tokens: 1 } } })));
      await call();
      await call();
      await assert.rejects(call(), /AI_JOB_REQUEST_LIMIT/);
    });

    await t.test("configuration tests journal purpose and identity before dispatch without inventing a job", async () => {
      const { recoverableResponse } = require("./ai-responses.ts");
      const ids = [];
      for (let attempt = 0; attempt < 2; attempt++) {
        const context = usage.context(member.id);
        assert.equal(context.jobId, undefined);
        await withAiRuntime(context, () => recoverableResponse({ type: "responses", baseUrl: "https://api.openai.com/v1", apiKey: "synthetic", model: "fixture" }, {}, async (_, __, ___, identity) => {
          const checkpoint = await ds.getRepository(AiResponseCheckpointEntity).findOneBy({ ownerId: member.id, generationId: identity.generationId });
          assert(checkpoint);
          assert.equal(checkpoint.purpose, "configuration");
          assert.match(checkpoint.jobId, /^cfg:[a-f0-9]{32}$/);
          ids.push(identity.generationId);
          return { id: `resp_configuration_${attempt}`, status: "completed" };
        }));
      }
      assert.notEqual(ids[0], ids[1], "a new explicit connection test must not replay an earlier test's response");
    });

    await t.test("in-progress cumulative usage is reconciled without releasing or double-counting its reservation", async () => {
      await policies.update(admin, { ...DEFAULT_AI_POLICY, userDailyTokens: 100000 }, "127.0.0.1");
      const job = "88888888-8888-4888-8888-888888888888", identity = { generationId: job, purpose: "plan" };
      const before = await admission.usage(member.id);
      let attempt = 0;
      const report = (status, output, operation) => withAiRuntime(runtime(member.id, job), () => meterProviderRequest(
        { ...generate, provider: "responses", ...identity, requestAttempt: ++attempt, operation, ...(operation === "generate" ? { reserveTokens: 400 } : {}) },
        async () => ({ data: { object: "response", id: "resp_progress", status, usage: { input_tokens: 100, output_tokens: output } } })));
      await report("queued", 0, "generate");
      assert.equal((await admission.usage(member.id)).tokens - before.tokens, 400);
      assert.equal((await admission.usage(member.id)).heldTokens - before.heldTokens, 300);
      await report("in_progress", 50, "responses.poll");
      assert.equal((await admission.usage(member.id)).tokens - before.tokens, 400);
      assert.equal((await admission.usage(member.id)).heldTokens - before.heldTokens, 250);
      await report("completed", 80, "responses.poll");
      const after = await admission.usage(member.id);
      assert.equal(after.tokens - before.tokens, 180);
      assert.equal(after.heldTokens, before.heldTokens);
      const total = (await usage.jobTotals(member.id, [job])).get(job);
      assert.equal(total.inputTokens, 100);
      assert.equal(total.outputTokens, 80);
      assert.equal(total.generations, 1);
      assert.equal(total.polls, 2);
      const immediateJob = "99999999-9999-4999-8999-999999999999";
      const beforeImmediate = await admission.usage(member.id);
      await withAiRuntime(runtime(member.id, immediateJob), () => meterProviderRequest({ ...generate, provider: "responses", reserveTokens: 400, generationId: immediateJob, requestAttempt: 1 },
        async () => ({ data: { object: "response", id: "resp_immediate", status: "completed" } })));
      assert.equal((await admission.usage(member.id)).heldTokens - beforeImmediate.heldTokens, 400);
      await withAiRuntime(runtime(member.id, immediateJob), () => meterProviderRequest({ ...generate, provider: "responses", operation: "responses.poll", generationId: immediateJob, requestAttempt: 2 },
        async () => ({ data: { object: "response", id: "resp_immediate", status: "completed", usage: { input_tokens: 10, output_tokens: 20 } } })));
      assert.equal((await admission.usage(member.id)).heldTokens, beforeImmediate.heldTokens, "terminal acknowledgement without usage remains linked for later reconciliation");
    });

    // Review Part IV, W01: logical generations apart from transport requests, the purpose each request was sent for,
    // and usage resolved per generation; a repeated retrieval still isn't counted twice
    await t.test("a generation and its 100 polls: one generation, 101 requests, its usage once", async () => {
      await policies.update(admin, { ...DEFAULT_AI_POLICY }, "127.0.0.1");
      const job = "11111111-1111-4111-8111-111111111111";
      const context = runtime(member.id, job);
      const send = (metadata, data) =>
        withAiRuntime(context, () => meterProviderRequest({ ...generate, provider: "responses", ...metadata }, async () => ({ data })));
      const identity = { generationId: "22222222-2222-4222-8222-222222222222", purpose: "plan" };
      await send({ ...identity, reserveTokens: 400 }, { id: "resp_9", object: "response", status: "queued" });
      for (let index = 0; index < 99; index++)
        await send({ ...identity, operation: "responses.poll" }, { id: "resp_9", object: "response", status: "in_progress" });
      const completed = { id: "resp_9", object: "response", status: "completed", usage: { input_tokens: 100, output_tokens: 200 } };
      await send({ ...identity, operation: "responses.poll" }, completed);
      // A later run of the job recovers the same response again: its usage is already counted
      await send({ generationId: "33333333-3333-4333-8333-333333333333", purpose: "plan", operation: "responses.poll" }, completed);
      // A generation whose provider never reports usage stays unresolved, in another purpose
      await send({ generationId: "44444444-4444-4444-8444-444444444444", purpose: "programs" }, { choices: [{ message: { content: "x" } }] });
      // A request recorded before generations had IDs counts by itself
      await ds.query(
        `INSERT INTO ai_usage (id, ownerId, jobId, target, provider, host, model, operation, success, errorCode, elapsedMs,
          usageReported, createdAt) VALUES ('55555555-5555-4555-8555-555555555555', ?, ?, 'llm', 'chat', 'api.example.com',
          'm', 'generate', 1, NULL, 1, 0, NOW(6))`,
        [member.id, job]
      );
      const totals = (await usage.jobTotals(member.id, [job], new Date(Date.now() - 3600000))).get(job);
      assert.deepEqual(totals, {
        generations: 3,
        polls: 101,
        legacyUnlinkedRequests: 1,
        requests: 104,
        searches: 0,
        failed: 0,
        inputTokens: 100,
        outputTokens: 200,
        inputTokensReported: true,
        outputTokensReported: true,
        searchCredits: null,
        cachedTokens: null,
        reasoningTokens: null,
        unreported: 2,
        // The request recorded before purposes isn't counted by one
        purposes: { plan: { generations: 1, requests: 102 }, programs: { generations: 1, requests: 1 } }
      });
      assert.deepEqual(await usage.generationCounts(member.id, job), { logicalGenerations: 0, legacyGenerationRequests: 3 },
        "old request-local IDs do not prove durable generation identity");
      const legacyJob = "66666666-6666-4666-8666-666666666666";
      await withAiRuntime(runtime(member.id, legacyJob), () => meterProviderRequest({ ...generate, provider: "responses", operation: "responses.poll" },
        async () => ({ data: { id: "resp_unlinked", object: "response", status: "in_progress" } })));
      const legacy = (await usage.jobTotals(member.id, [legacyJob])).get(legacyJob);
      assert.equal(legacy.inputTokensReported, false);
      assert.equal(legacy.outputTokensReported, false);
      assert.equal(legacy.legacyUnlinkedRequests, 1);
      const partialJob = "77777777-7777-4777-8777-777777777777";
      for (const tokens of [{ input_tokens: 10 }, { input_tokens: 10, output_tokens: 20 }]) {
        await withAiRuntime(runtime(member.id, partialJob), () => meterProviderRequest({ ...generate, provider: "responses", operation: "responses.poll", generationId: partialJob },
          async () => ({ data: { id: "resp_partial", object: "response", status: "completed", usage: tokens } })));
      }
      const partial = (await usage.jobTotals(member.id, [partialJob])).get(partialJob);
      assert.equal(partial.inputTokens, 10);
      assert.equal(partial.outputTokens, 20);
      assert.equal(partial.unreported, 0, "input/output reported in separate rows reconcile to one complete generation");
      const report = await usage.report(member.id, 1);
      assert.equal(report.totals.generations >= 3, true);
      assert.equal(report.totals.requests >= 104, true);
    });

    await t.test(
      "a decreasing response reconciles with the largest durable debit in either arrival order",
      async () => {
        const { randomUUID } = require("node:crypto");
        for (const order of [
          [2, 3],
          [3, 2]
        ]) {
          const id = randomUUID();
          const context = usage.context(member.id, id);
          for (const requestAttempt of order) {
            await withAiRuntime(context, () =>
              meterProviderRequest(
                {
                  ...generate,
                  provider: "responses",
                  operation: "responses.poll",
                  generationId: id,
                  requestAttempt
                },
                async () => ({
                  data: {
                    id: "resp_fixture",
                    object: "response",
                    status: "completed",
                    usage: {
                      input_tokens: 50,
                      input_tokens_details: { cached_tokens: 10 },
                      output_tokens: requestAttempt === 2 ? 17 : 5
                    }
                  }
                })
              )
            );
          }
          const totals = (await usage.jobTotals(member.id, [id])).get(id);
          const { accounting } = await jobMeasurements(ds, member.id, id);
          assert.equal(totals.outputTokens, 17);
          assert.equal(accounting.output, totals.outputTokens);
          assert.equal(accounting.complete, false);
          assert.equal(accounting.cost, null);
        }
      }
    );

    await t.test("durable trace records are separate from job state and expire independently of the usage ledger", async () => {
      const id = require("node:crypto").randomUUID();
      const state = { value: "实例", step: 7 };
      await withJobEvents(ds, { id, attempt: 1 }, async () => {
        await measure("checkpoint", {}, () =>
          ds.getRepository(require("./ai.entity.ts").AiJobEntity).update({ id }, { problemId: 1, state, projection: {} })
        );
        await withAiRuntime(usage.context(member.id, id), () => meterProviderRequest({
          ...generate, provider: "anthropic", generationId: id, requestAttempt: 1
        }, async () => ({ data: { usage: {
          input_tokens: 40, cache_read_input_tokens: 3000, cache_creation_input_tokens: 250, output_tokens: 9
        } } })));
      });
      assert.equal(await traceWriter.flush(3000), true);
      const report = await jobMeasurements(ds, member.id, id);
      assert.equal(report.counters.checkpointStatements, 1);
      assert.equal(report.counters.stateBytes, Buffer.byteLength(JSON.stringify(state)));
      assert.equal(report.accounting.input, 3290);
      assert.equal(report.accounting.write, 250);
      const events = ds.getRepository(AiJobEventEntity);
      assert.equal(await events.countBy({jobId:id}), 1);
      await events.update({jobId:id}, {expiresAt: new Date(0)});
      await sweepEvents(ds);
      assert.equal(await events.countBy({jobId:id}), 0);
      assert.equal((await jobMeasurements(ds, member.id, id)).accounting.input, 3290);
    });

    await t.test("simultaneous deliveries cannot exceed the retained batch cap", async () => {
      const events = ds.getRepository(AiJobEventEntity);
      const jobId = require("node:crypto").randomUUID();
      const batch = { jobId, kind:"external", payload:{version:1,final:true,omitted:0,spans:[]} };
      await events.insert(Array.from({length:127},()=>({...batch,createdAt:new Date(),expiresAt:new Date(Date.now()+60000)})));
      const writes = ["trace","external"].map(kind=>persistBatch({...batch,kind,db:ds,payload:{...batch.payload,omitted:1}}));
      await Promise.all(writes);
      assert.equal(await events.countBy({jobId}),128);
      const last = await events.findOne({where:{jobId},order:{id:"DESC"}});
      assert.equal(last.payload.omitted,2);
    });

    await t.test("job measurements use an ordered range inside a large owner history", async () => {
      const {randomUUID} = require("node:crypto");
      const jobId = randomUUID();
      const repository = ds.getRepository(AiUsageEntity);
      const row = {ownerId:member.id, ...generate,success:true,usageReported:false, elapsedMs:1};
      for(let batch=0;batch<6;batch++)
        await repository.insert(Array.from({length:400},(_,i)=>({...row,id:randomUUID(),jobId:i===0?jobId:randomUUID()})));
      await ds.query("ANALYZE TABLE ai_usage");
      let statement;
      const capture = {beforeQuery: event => {
        if (event.query.includes("FROM `ai_usage`")) statement={sql:event.query,params:event.parameters};
      }};
      ds.subscribers.push(capture);
      try {
        await jobMeasurements(ds, member.id, jobId);
      } finally {
        ds.subscribers.splice(ds.subscribers.indexOf(capture),1);
      }
      assert.ok(statement);
      assert.match(statement.sql,/ORDER BY .*createdAt.*ASC, .*id.*ASC LIMIT 1001/);
      const [plan] = await ds.query("EXPLAIN " + statement.sql, statement.params);
      assert.equal(plan.key, "IDX_ai_usage_owner_job_created");
      assert.match(plan.type,/^(?:ref|range)$/);
      assert.doesNotMatch(plan.Extra || "",/filesort/i);
      assert.ok(Number(plan.rows)<100);
      assert.equal(await repository.countBy({ownerId:member.id,jobId}),6);
    });
  } finally {
    await ds.dropDatabase();
    await ds.destroy();
  }
});
