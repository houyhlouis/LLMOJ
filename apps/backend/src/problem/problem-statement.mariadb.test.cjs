const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
require("../redis/register-typescript.cjs");
require("@nestjs/common").Logger.overrideLogger(false);
const { disposableDatabase, createUser } = require("../database/disposable-database.cjs");
const { startRedis } = require("../../test/temporary-redis.cjs");
const { RedisService } = require("../redis/redis.service.ts");
const { LockService } = require("../redis/lock.service.ts");
const { AuditService } = require("../audit/audit.service.ts");
const { LocalizedContentService } = require("../localized-content/localized-content.service.ts");
const { UserPrivilegeService } = require("../user/user-privilege.service.ts");
const { PermissionService } = require("../permission/permission.service.ts");
const { ProblemController } = require("./problem.controller.ts");
const { bareProblemServices } = require("./problem-test-services.cjs");
const { aiServices } = require("../ai/ai-test-services.cjs");
const { statementDigest } = require("./problem-statement.ts");

const configPath = process.env.LLMOJ_PROBLEM_STATEMENT_TEST_DB_CONFIG;
const text = (title, locale = "en_US") => ({
  locale,
  title,
  contentSections: [{ type: "Text", sectionTitle: "Free form", text: "  body\r\n" }]
});
const sample = { inputData: "1 \r\n", outputData: "\t1\n" };
const createBody = () => ({
  type: "Traditional",
  statement: {
    localizedContents: [text("Initial")],
    samples: [sample],
    problemTagIds: [],
    difficulty: 900,
    originalProblem: "  source  "
  }
});
const image = page => ({
  localizedContents: page.localizedContentsOfAllLocales,
  samples: page.samples,
  problemTagIds: page.tagsOfLocale.map(tag => tag.id),
  difficulty: page.meta.difficulty,
  originalProblem: page.meta.originalProblem,
  revision: page.statementRevision
});

test(
  "statement snapshots, receipts and competing writers share durable problem state",
  {
    skip: !configPath && "needs LLMOJ_PROBLEM_STATEMENT_TEST_DB_CONFIG and redis-server",
    timeout: 120000
  },
  async t => {
    const db = await disposableDatabase(t, configPath, "problem_statement");
    const repo = name => db.getRepository(name);
    const owner = await createUser(db, "writer", true);
    const other = await createUser(db, "other");
    const redis = Object.assign(Object.create(RedisService.prototype), { client: await startRedis(t) });
    const locks = new LockService(redis);
    t.after(() => locks.onModuleDestroy());
    const audit = new AuditService(repo("audit_log"));
    const privileges = new UserPrivilegeService(db, repo("user_privilege"));
    const problems = bareProblemServices();
    const localized = new LocalizedContentService(repo("localized_content"), redis);
    Object.assign(problems, {
      connection: db,
      problemRepository: repo("problem"),
      problemSampleRepository: repo("problem_sample"),
      problemJudgeInfoRepository: repo("problem_judge_info"),
      problemTagRepository: repo("problem_tag"),
      problemTagMapRepository: repo("problem_tag_map"),
      userPrivilegeService: privileges,
      permissionService: new PermissionService(db),
      configService: { config: { preference: { security: { allowEveryoneCreateProblem: true } } } },
      localizedContentService: localized,
      problemTypeFactoryService: {
        type: () => ({ getDefaultJudgeInfo: () => ({ timeLimit: 1000, memoryLimit: 128 }) })
      },
      auditService: audit
    });
    let proofs = 0;
    const controller = Object.assign(Object.create(ProblemController.prototype), {
      db,
      locks,
      proof: {
        verify: async () => {
          proofs++;
          return true;
        }
      },
      problemService: problems,
      problemAccess: problems,
      problemTags: problems,
      userPrivilegeService: privileges,
      auditService: audit
    });
    const create = (body = createBody(), actor = owner) =>
      controller.createProblem(actor, body, { socket: { destroyed: false } });
    const get = id =>
      controller.getProblem(owner, {
        id,
        localizedContentsOfAllLocales: true,
        localizedContentsOfLocale: "en_US",
        samples: true,
        tagsOfLocale: "en_US",
        tagsOfAllLocales: true
      });
    const save = (problemId, revision, patch = {}, actor = owner) =>
      controller.updateStatement(actor, {
        problemId,
        revision,
        localizedContents: [{ locale: "en_US" }],
        problemTagIds: [],
        ...patch
      });
    const edits = id =>
      repo("audit_log").find({
        where: { action: "problem.update_statement", firstObjectId: id },
        order: { id: "ASC" }
      });
    const revision = id => repo("problem_statement_revision").findOneBy({ problemId: id });
    const lookup = async title =>
      (await problems.queryProblemsAndCount(owner, true, title, [], null, false, 0, 30))[0].map(row => row.id);
    function intercept(connection, after) {
      const wrapped = Object.create(db);
      wrapped.transaction = async (...args) => {
        const result = await db.transaction(...args);
        connection.connection = db;
        await after();
        return result;
      };
      connection.connection = wrapped;
    }

    await t.test(
      "replayed concurrent creation consumes one proof and creates one private problem, operation and audit",
      async () => {
        const body = { ...createBody(), operationId: randomUUID(), expectedOwnerId: owner.id };
        const replies = await Promise.all([
          create(body),
          create({ ...body, operationId: body.operationId.toUpperCase() })
        ]);
        assert.deepEqual(replies.map(x => x.replayed).sort(), [false, true]);
        const { id, acceptedAt } = replies[0];
        assert.equal(proofs, 1);
        assert.equal(await repo("problem").count(), 1);
        assert.equal(await repo("submission_operation").count(), 1);
        for (const response of replies) {
          assert.equal(response.id, id);
          assert.equal(response.operationId, body.operationId);
          assert.equal(+response.acceptedAt, +acceptedAt);
        }
        const page = await get(id);
        assert.equal(page.meta.isPublic, false);
        assert.equal(page.meta.originalProblem, "source");
        const logs = await repo("audit_log").findBy({ action: "problem.create" });
        assert.equal(logs.length, 1);
        assert.deepEqual(logs[0].details.statement, image(page));
        assert.deepEqual(await create({ ...body, statement: { ...body.statement, difficulty: 800 } }), {
          error: "OPERATION_CONFLICT"
        });
        assert.deepEqual(await create(body, other), { error: "OPERATION_OWNER_CHANGED" });
        assert.equal(proofs, 1);
        const unkeyed = await create();
        assert.deepEqual(Object.keys(unkeyed), ["id"]);
        assert.notEqual(unkeyed.id, id);
        assert.equal(proofs, 2);
        assert.equal(await repo("submission_operation").count(), 1);
      }
    );

    await t.test(
      "a lost commit reply recovers the original acceptance time, and expiry permits a new operation",
      async () => {
        const body = { ...createBody(), operationId: randomUUID() };
        const before = proofs;
        intercept(problems, async () => {
          throw new Error("lost reply");
        });
        const recovered = await create(body);
        assert.equal(recovered.replayed, true);
        assert.deepEqual(await create(body), recovered);
        const stored = await repo("submission_operation").findOneByOrFail({ operationId: body.operationId });
        assert.equal(stored.recordId, recovered.id);
        assert.equal(+stored.acceptedAt, +recovered.acceptedAt);
        assert.equal(proofs, before + 1);
        await repo("submission_operation").update(
          { operationId: body.operationId },
          { acceptedAt: new Date(Date.now() - 31 * 86400000) }
        );
        const replacement = await create(body);
        assert.notEqual(replacement.id, recovered.id);
        assert.equal(replacement.replayed, false);
        assert.equal(proofs, before + 2);
      }
    );

    await t.test("team creation and copying share the statement writer and record each new revision", async () => {
      const { TeamService } = require("../team/team.service.ts");
      const team = { id: 42 };
      const teams = Object.assign(Object.create(TeamService.prototype), {
        db,
        problems,
        audit,
        privileges,
        problemAccess: problems,
        access: async () => ({ team }),
        activeAccess: async () => ({ team }),
        registerResource: async () => {}
      });
      const tag = await problems.createProblemTag([["en_US", "Team"]], "blue");
      const { problemId } = await teams.createProblem(owner, { teamId: team.id });
      const first = image(await get(problemId));
      assert.equal(first.revision.split(".")[0], "1");
      const log = id => repo("audit_log").findOneByOrFail({ action: "problem.create", firstObjectId: id });
      assert.deepEqual((await log(problemId)).details.statement, first);
      const updated = await save(problemId, first.revision, {
        localizedContents: [text("Copy"), text("", "zh_CN")],
        problemTagIds: [tag.id],
        samples: [sample],
        originalProblem: "source",
        difficulty: 1234
      });
      assert.ok(updated.revision);
      const source = image(await get(problemId));
      const { problemId: copy } = await teams.createProblem(owner, { teamId: team.id, sourceProblemId: problemId });
      assert.equal((await problems.findProblemById(copy)).privateTestData, false);
      await repo("problem").update(problemId, { privateTestData: null });
      const { problemId: unclassified } = await teams.createProblem(owner, { teamId: team.id, sourceProblemId: problemId });
      assert.equal((await problems.findProblemById(unclassified)).privateTestData, true);
      const cloned = image(await get(copy));
      assert.deepEqual(cloned, { ...source, revision: "1." + statementDigest(source) });
      assert.deepEqual((await log(copy)).details.statement, cloned);
      assert.ok((await lookup("Copy")).includes(copy));
      assert.deepEqual(await edits(copy), []);
    });

    await t.test("display, publication and retention writes recheck the locked account and audit only successes", async () => {
      const { ProblemDataVersionService } = require("./problem-data-version.service.ts");
      const { TestDataRetentionService } = require("./test-data-retention.service.ts");
      const { SubmissionService } = require("../submission/submission.service.ts");
      problems.submissionService = Object.create(SubmissionService.prototype);
      const versions = repo("problem_data_version");
      const keep = repo("problem_data_version_keep");
      controller.problemDataVersions = new ProblemDataVersionService(versions);
      controller.testDataRetention = new TestDataRetentionService(db);
      controller.testDataRetention.describeAvailability = async () => new Map();
      const { id } = await create();
      const version = await versions.save({problemId:id,version:1,digest:"a".repeat(64),problemType:"Traditional",
        judgeInfo:{},testData:[],createdAt:new Date()});
      const stale = { ...other, isAdmin:true };
      const display = actor => controller.setProblemDisplayId(actor, {problemId:id,displayId:1234});
      const publish = actor => controller.setProblemPublic(actor, {problemId:id,isPublic:true});
      const pin = (actor,keep) => controller.setTestDataKept(actor,{problemId:id,version:1,keep});
      const denied = async write => {
        const previous = await repo("audit_log").count();
        assert.deepEqual(await write(stale),{error:"PERMISSION_DENIED"});
        assert.equal(await repo("audit_log").count(),previous);
      };
      await denied(display);
      assert.equal((await problems.findProblemById(id)).displayId,null);
      assert.deepEqual(await display(owner),{});
      await denied(publish);
      assert.equal((await problems.findProblemById(id)).isPublic,false);
      await denied(actor=>pin(actor,true));
      assert.equal(await keep.countBy({problemDataVersionId:version.id}),0);
      assert.equal((await pin(owner,true)).error,undefined);
      await denied(actor=>pin(actor,false));
      assert.equal(await keep.countBy({problemDataVersionId:version.id}),1);
      assert.equal((await pin(owner,false)).error,undefined);
      assert.equal(await keep.countBy({problemDataVersionId:version.id}),0);
      assert.deepEqual(await publish(owner),{});
      assert.equal((await problems.findProblemById(id)).isPublic,true);
    });

    await t.test("revocation while a tag deletion waits on a member protects names, all statements and audits", async () => {
      const setter = await createUser(db, "tagSetter");
      await repo("user_privilege").insert({ userId: setter.id, privilegeType: "ManageProblem" });
      const body = { color: "blue", localizedNames: [{ locale: "en_US", name: "Numbers" }] };
      const tag = await controller.createProblemTag(setter, body);
      assert.ok(tag.id);
      const ids = [(await create()).id, (await create()).id];
      for (const id of ids) assert.ok((await save(id, (await get(id)).statementRevision, { problemTagIds: [tag.id] })).revision);
      const before = await Promise.all(ids.map(async id => [image(await get(id)), await revision(id)]));
      const count = await repo("audit_log").count();
      const blocker = db.createQueryRunner();
      await blocker.connect();
      await blocker.startTransaction();
      const started = Promise.withResolvers();
      const wrapped = Object.create(db);
      wrapped.transaction = (level, work) => db.transaction(level, async manager => {
        const find = manager.findOne.bind(manager);
        manager.findOne = (type, options) => {
          if (type.name === "ProblemEntity" && options.lock?.mode === "pessimistic_write") started.resolve();
          return find(type, options);
        };
        return work(manager);
      });
      let pending;
      try {
        await blocker.query("SELECT id FROM problem WHERE id=? FOR UPDATE", [ids[0]]);
        problems.connection = wrapped;
        pending = controller.deleteProblemTag(setter, tag);
        await Promise.race([started.promise, pending.then(() => assert.fail("missing member lock"))]);
        await repo("user_permission_rule").insert({ userId: setter.id, permission: "ManageProblemTags", allowed: false });
      } finally {
        problems.connection = db;
        await blocker.rollbackTransaction();
        await blocker.release();
      }
      assert.deepEqual(await pending, { error: "PERMISSION_DENIED" });
      assert.deepEqual(await Promise.all(ids.map(async id => [image(await get(id)), await revision(id)])), before);
      assert.equal(await repo("audit_log").count(), count);
      const stale = { ...setter, isAdmin: true };
      assert.deepEqual(await controller.createProblemTag(stale, body), { error: "PERMISSION_DENIED" });
      assert.deepEqual(await controller.updateProblemTag(stale, { ...tag, ...body, color: "red" }), { error: "PERMISSION_DENIED" });
      assert.equal((await problems.findProblemTagById(tag.id)).color, "blue");
      assert.equal(await repo("audit_log").count(), count);
      await repo("user_permission_rule").delete({ userId: setter.id });
      assert.deepEqual(await controller.updateProblemTag(setter, { ...tag, ...body, color: "red" }), {});
      assert.equal((await problems.findProblemTagById(tag.id)).color, "red");
      assert.deepEqual(await controller.deleteProblemTag(setter, tag), {});
      for (const id of ids) {
        assert.deepEqual(image(await get(id)).problemTagIds, []);
        assert.equal((await edits(id)).length, 2);
      }
    });

    await t.test("two editors have one winner and one complete conflict, including every locked field", async () => {
      const { id } = await create();
      const before = image(await get(id));
      const tag = await problems.createProblemTag([["en_US", "Geometry"]], "blue");
      const patch = i => ({
        localizedContents: [text("Winner" + i), text("新题" + i, "zh_CN")],
        problemTagIds: [tag.id],
        difficulty: 1200 + i,
        originalProblem: " next " + i,
        samples: [{ ...sample, inputData: String(i) }]
      });
      const results = await Promise.all([save(id, before.revision, patch(1)), save(id, before.revision, patch(2))]);
      const page = await get(id),
        after = image(page);
      assert.equal(results.filter(result => result.revision === after.revision).length, 1);
      assert.deepEqual(
        results.find(result => result.error),
        { error: "STATEMENT_CHANGED", current: after }
      );
      assert.deepEqual(page.localizedContentsOfLocale, after.localizedContents[0]);
      assert.deepEqual(page.meta.locales, ["en_US", "zh_CN"]);
      assert.equal(page.tagsOfAllLocales[0].localizedNames[0].name, "Geometry");
      assert.equal((await revision(id)).digest, statementDigest(after));
      const winner = results.findIndex(result => result.revision) + 1;
      assert.deepEqual(await save(id, before.revision, patch(winner)), { revision: after.revision });
      const logs = await edits(id);
      assert.equal(logs.length, 1);
      assert.equal(logs[0].userId, owner.id);
      assert.deepEqual(logs[0].details, { oldStatement: before, newStatement: after });
      assert.ok((await lookup("Winner" + winner)).includes(id));
      assert.ok(!(await lookup("Initial")).includes(id));
      const oldClient = await save(id, undefined, { localizedContents: [text("Legacy")], problemTagIds: [tag.id] });
      assert.deepEqual((await get(id)).localizedContentsOfAllLocales[1], after.localizedContents[1]);
      const removed = await save(id, oldClient.revision, { removedLocales: ["zh_CN"], problemTagIds: [tag.id] });
      assert.deepEqual((await get(id)).meta.locales, ["en_US"]);
      assert.ok(!(await lookup("新题" + winner)).includes(id));
      assert.deepEqual(await controller.deleteProblemTag(owner, { id: tag.id }), {});
      const untagged = image(await get(id));
      assert.notEqual(untagged.revision, removed.revision);
      assert.deepEqual(untagged.problemTagIds, []);
      assert.deepEqual((await edits(id)).at(-1).details.newStatement, untagged);
      assert.deepEqual(await save(id, removed.revision, { problemTagIds: [tag.id] }), {
        error: "STATEMENT_CHANGED",
        current: untagged
      });
      assert.deepEqual(await save(id, untagged.revision, { problemTagIds: [tag.id] }), {
        error: "NO_SUCH_PROBLEM_TAG"
      });
    });

    await t.test(
      "the read snapshot cannot mix a newly committed title, samples or tags with old metadata",
      async () => {
        const { id } = await create();
        const before = image(await get(id));
        const original = problems.readStatement;
        const gate = Promise.withResolvers(),
          resume = Promise.withResolvers();
        let first = true;
        problems.readStatement = async (...args) => {
          if (first) {
            first = false;
            gate.resolve();
            await resume.promise;
          }
          return original(...args);
        };
        const reading = get(id);
        await gate.promise;
        try {
          const result = await save(id, before.revision, {
            localizedContents: [text("Interleaved")],
            samples: [],
            difficulty: 2345
          });
          assert.ok(result.revision);
        } finally {
          resume.resolve();
          problems.readStatement = original;
        }
        assert.deepEqual(image(await reading), before);
        assert.equal((await get(id)).localizedContentsOfLocale.title, "Interleaved");
      }
    );

    await t.test("audit failure rolls back statements, search, receipts, creation and the revision", async () => {
      const { id } = await create();
      const before = image(await get(id)),
        key = randomUUID();
      const log = audit.logInTransaction.bind(audit);
      const count = await repo("problem").count();
      audit.logInTransaction = async (...args) => {
        await log(...args);
        throw new Error("forced audit failure");
      };
      try {
        await assert.rejects(
          save(id, before.revision, { localizedContents: [text("NeverCommitted")], samples: [], difficulty: null }),
          /forced audit/
        );
        await assert.rejects(create({ ...createBody(), operationId: key }), /forced audit/);
      } finally {
        audit.logInTransaction = log;
      }
      assert.equal(await repo("problem").count(), count);
      assert.equal(await repo("submission_operation").countBy({ operationId: key }), 0);
      assert.deepEqual(image(await get(id)), before);
      assert.deepEqual(await lookup("NeverCommitted"), []);
      assert.deepEqual(await edits(id), []);
    });

    await t.test(
      "legacy rows start at zero and an edit reverted to identical bytes still invalidates old tokens",
      async () => {
        const { id } = await create();
        await repo("problem_statement_revision").delete({ problemId: id });
        const legacy = image(await get(id));
        assert.match(legacy.revision, /^0\./);
        const changed = await save(id, legacy.revision, { difficulty: 1000 });
        const reverted = await save(id, changed.revision, { difficulty: legacy.difficulty });
        assert.notEqual(reverted.revision, legacy.revision);
        assert.equal(statementDigest(image(await get(id))), statementDigest(legacy));
        assert.equal((await save(id, legacy.revision, { difficulty: 1100 })).error, "STATEMENT_CHANGED");
        await repo("problem").update(id, { isArchived: true });
        assert.ok(await revision(id));
        await repo("problem").delete(id);
        assert.equal(await revision(id), null);
        assert.deepEqual(await save(id, reverted.revision), { error: "NO_SUCH_PROBLEM" });
      }
    );

    await t.test("the locked actor cannot recover a private conflict after permission loss", async () => {
      const { id } = await create();
      const user = await repo("user").findOneByOrFail({ id: owner.id });
      await repo("problem").update(id, { ownerId: other.id });
      const original = problems.updateProblemStatement;
      problems.updateProblemStatement = async (...args) => {
        await repo("user").update(user.id, { isAdmin: false });
        await repo("user_permission_rule").save({ userId: user.id, permission: "ViewProblem", allowed: false });
        return original(...args);
      };
      try {
        assert.deepEqual(await save(id, "old", { difficulty: 1400 }, user), { error: "PERMISSION_DENIED" });
        assert.deepEqual(await edits(id), []);
      } finally {
        problems.updateProblemStatement = original;
        await repo("user_permission_rule").delete({ userId: user.id });
        await repo("user").update(user.id, { isAdmin: true });
      }
    });

    await t.test(
      "translation competes with human saves in both orders and commits its provenance with the revision",
      async () => {
        for (const humanFirst of [false, true]) {
          const body = createBody();
          body.statement.localizedContents[0].contentSections[0].sectionTitle = "Description";
          const { id } = await create(body);
          const before = image(await get(id));
          const service = aiServices(db, {}, repo("ai_job"), privileges, problems, {}, {});
          const job = await repo("ai_job").save({
            id: randomUUID(),
            ownerId: owner.id,
            problemId: id,
            action: "translate",
            status: "running",
            runToken: randomUUID(),
            step: "translate",
            input: { count: 5 },
            state: {}
          });
          const problem = await problems.findProblemById(id);
          const snapshot = await service.snapshot(problem);
          service.model = async () => ({ locale: "zh_CN", title: "新题目", description: "译文" });
          const write = () => service.edit(job, owner, problem, {}, snapshot, "translate");
          const human = () => save(id, before.revision, { localizedContents: [text("Human")] });
          if (humanFirst) {
            const commit = service.commitProblem;
            service.commitProblem = async (...args) => {
              assert.ok((await human()).revision);
              return commit(...args);
            };
            await assert.rejects(write(), /PROBLEM_CHANGED_DURING_AI/);
            assert.deepEqual(image(await get(id)).localizedContents, [text("Human")]);
            assert.equal((await repo("ai_job").findOneByOrFail({ id: job.id })).state.translationReceipt, undefined);
          } else {
            await write();
            const current = image(await get(id));
            const stored = (await repo("ai_job").findOneByOrFail({ id: job.id })).state;
            assert.equal(stored.translationReceipt.before, before.revision);
            assert.equal(stored.translationReceipt.after, current.revision);
            assert.deepEqual(await human(), { error: "STATEMENT_CHANGED", current });
            assert.deepEqual(current.localizedContents[0], before.localizedContents[0]);
            assert.equal(current.localizedContents[1].title, "新题目");
          }
          assert.equal((await edits(id)).length, 1);
        }
      }
    );
  }
);
