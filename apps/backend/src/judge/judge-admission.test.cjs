const { test } = require("node:test");
const assert = require("node:assert/strict");
require("../redis/register-typescript.cjs");
const { randomUUID } = require("node:crypto");
const { SubmissionOperationEntity } = require("../submission/submission-operation.entity.ts");
const { HackService } = require("../hack/hack.service.ts");
const { HackEntity, HackProblemEntity } = require("../hack/hack.entity.ts");
const { SelfEvalService } = require("../self-eval/self-eval.service.ts");
const { SelfEvalSetEntity, SelfEvalEntity, SelfEvalQuotaEntity } = require("../self-eval/self-eval.entity.ts");
const { ContestEntity } = require("../contest/contest.entity.ts");
const { UserEntity } = require("../user/user.entity.ts");
const { JudgeJobEntity } = require("./judge-job.entity.ts");
const { JudgeQueueService } = require("./judge-queue.service.ts");

const problem = { id: 7 };
const user = { id: 3 };
const target = { id: 5, problemId: problem.id, submitterId: 9, status: "Accepted", score: 100 };
const content = {
  language: "cpp", code: "int main(){}", compileAndRunOptions: { compiler: "g++", std: "c++17", O: "2", m: "64" }
};
const context = {
  problem, manager: true, canPrepare: true, limit: 1, scope: "contest:4:problem:7", quotaScope: "contest:4",
  recipeHash: "recipe", configHash: "config", judgeInfo: { selfEval: { subtaskIds: [1] } }, testData: {},
  languages: ["cpp:c++17"]
};

// Only the transaction's private copy changes before commit. Stop on either side of every write and notification.
function fixture(action, stop) {
  const durable = { jobs: [] };
  if (action === "retry") durable.hack = {
    id: 1, problemId: problem.id, status: "Failed", taskId: null, inputData: "1", message: "previous result",
    snapshot: { testData: {}, targetResult: { executed: true } }
  };
  if (action === "evaluate") durable.set = {
    scope: context.scope, recipeHash: context.recipeHash, configHash: context.configHash, status: "Ready", cases: []
  };
  const initial = structuredClone(durable);
  const events = [];
  function point(name) {
    events.push(name);
    if (stop === name) throw new Error("stopped " + name);
  }
  const table = new Map([[SubmissionOperationEntity, "receipt"], [HackEntity, "hack"], [SelfEvalSetEntity, "set"], [SelfEvalEntity, "evaluation"]]);
  const db = {
    getRepository(entity) {
      return {
        create: row => Object.assign(new entity(), row),
        findOneBy(where) {
          if (entity === ContestEntity)
            return { rule: "noi", ruleOptions: { selfEvalEnabled: true }, startTime: new Date(Date.now() + 60000) };
          if (entity === UserEntity) return user;
          if (entity === HackProblemEntity) return { validatorLanguage: "cpp", validatorCode: "validate" };
          const row = durable[table.get(entity)];
          if (row && Object.keys(where).every(key => row[key] === where[key]))
            return Object.assign(new entity(), structuredClone(row));
          return null;
        },
        countBy: () => Number(!!durable[table.get(entity)]),
        createQueryBuilder: () => ({ where() { return this; }, getCount: () => 0 })
      };
    },
    async transaction(_isolation, work) {
      const tx = structuredClone(durable);
      const manager = {
        createQueryBuilder() {
          let entity, values;
          return {
            insert() { return this; },
            into(type) { entity = type; return this; },
            values(data) { values = data; return this; },
            orIgnore() { return this; },
            useTransaction(enabled) { assert.equal(enabled, true); return this; },
            async execute() {
              if (entity === SelfEvalQuotaEntity) {
                point("before quota insert");
                tx.quota ??= values;
                point("after quota insert");
                return;
              }
              assert.equal(entity, JudgeJobEntity);
              point("before enqueue");
              const { taskId, type, state, priority, fence } = values;
              if (!tx.jobs.some(job => job.taskId === taskId)) tx.jobs.push({ taskId, type, state, priority, fence });
              point("after enqueue");
            }
          };
        },
        findOne(entity, options) {
          if (entity.name === "ProblemEntity") {
            assert.equal(options.lock.mode, "pessimistic_read");
            assert.equal(options.where.id, problem.id);
            return problem;
          }
          assert.equal(entity, SelfEvalQuotaEntity);
          assert.equal(options.lock.mode, "pessimistic_write");
          return Object.assign(new SelfEvalQuotaEntity(), tx.quota);
        },
        async insert(entity, row) {
          assert.equal(entity, SubmissionOperationEntity);
          point("before receipt");
          assert.equal(tx.receipt, undefined);
          tx.receipt = structuredClone(row);
          point("after receipt");
        },
        async save(entity, row) {
          if (row === undefined) { row = entity; entity = row.constructor; }
          if (entity === SelfEvalQuotaEntity) {
            point("before quota update");
            tx.quota = structuredClone(row);
            point("after quota update");
            return row;
          }
          point("before save");
          if (entity !== SelfEvalSetEntity) row.id ??= 1;
          tx[table.get(entity)] = structuredClone(row);
          point("after save");
          return row;
        }
      };
      const result = await work(manager);
      point("before commit");
      Object.assign(durable, tx);
      point("after commit");
      return result;
    }
  };
  const queue = Object.assign(Object.create(JudgeQueueService.prototype), {
    connection: db,
    notifyJobsAvailable() {
      assert.equal(durable.jobs.length, 1);
      point("before notify");
      point("after notify");
    }
  });
  const problemLocks = {
    lockProblemById: (id, mode, write) => {
      assert.equal(id, problem.id);
      assert.equal(mode, "Read");
      return write(problem);
    }
  };
  const common = { db, queue, problemLocks, locks: { lock: (_key, write) => write() } };
  const hack = Object.assign(Object.create(HackService.prototype), common, {
    eligibility: () => ({ canHack: true }),
    canConfigure: () => true,
    canView: () => true,
    submissions: { findSubmissionById: () => target, getSubmissionDetail: () => ({ content }) },
    submissionJudging: { lockSubmission: (row, lock, run) => { assert.equal(lock, true); return run(row); } },
    problems: { findProblemById: () => problem },
    standardContent: () => content, referenceFileIo: () => null, targetData: () => ({ judgeInfo: {}, testData: [] }),
    taskAuthorised: () => true
  });
  const evaluation = Object.assign(Object.create(SelfEvalService.prototype), common, {
    context: () => context,
    privileges: { userHasPrivilege: () => true },
    problemAccess: { userHasPermission: () => true }
  });
  const submit = {
    create: data => hack.create(user, { submissionId: target.id, inputData: "1", ...data }),
    retry: data => hack.rejudge(user, 1, { id: 1, ...data }),
    prepare: () => evaluation.prepare(user, { problemId: problem.id, contestId: 4 }),
    evaluate: data => evaluation.create(user, { problemId: problem.id, contestId: 4, content, ...data })
  }[action];
  return { submit, durable, initial, events, hack, evaluation, problemLocks };
}

for (const [action, resource, type] of [
  ["create", "hack", "Hack"],
  ["retry", "hack", "Hack"],
  ["prepare", "set", "SelfEvalPrepare"],
  ["evaluate", "evaluation", "SelfEval"]
]) {
  const writes = action === "evaluate" ? ["quota insert", "quota update", "save"] : ["save"];
  for (const operation of [...writes, "enqueue", "commit", "notify"]) {
    for (const side of ["before", "after"]) {
      const stop = side + " " + operation;
      test(`${type} ${action} stopped ${stop} leaves no partial admission`, async () => {
        const { submit, durable, initial, events, hack, evaluation } = fixture(action, stop);
        await assert.rejects(submit(), { message: "stopped " + stop });
        if (stop !== "after commit" && operation !== "notify") {
          assert.deepEqual(durable, initial);
          assert.equal(events.includes("before notify"), false);
          return;
        }
        const row = durable[resource];
        assert.equal(row.status, "Pending");
        assert.equal(durable.jobs.length, 1);
        const [job] = durable.jobs;
        assert.equal(job.type, type);
        assert.equal(job.state, "Queued");
        assert.equal(job.taskId, row.taskId);
        assert.ok(job.taskId);
        assert.equal(durable.quota?.used ?? 0, Number(action === "evaluate"));
        if (action === "retry") {
          assert.equal(row.id, initial.hack.id);
          assert.equal(row.message, null);
          assert.equal(row.snapshot.targetResult, undefined);
        }
        const handler = type === "Hack" ? hack : evaluation;
        const task = await handler.getTaskToBeSentToJudgeByTaskId(job.taskId, job.priority);
        assert.deepEqual(task.getMeta(), { taskId: row.taskId, type });
      });
    }
  }
}

for (const action of ["create", "retry", "evaluate"]) {
  test(action + " rolls back interrupted receipts and recovers lost replies exactly once", async () => {
    for (const stop of ["before receipt", "after receipt", "after enqueue", "before commit", "after commit", "before notify", "after notify", null]) {
      const { submit, durable, initial, events, hack, evaluation } = fixture(action, stop);
      const operationId = randomUUID();
      const data = { operationId, expectedOwnerId: user.id };
      if (["before receipt", "after receipt", "after enqueue", "before commit"].includes(stop)) {
        await assert.rejects(submit(data), { message: "stopped " + stop });
        assert.deepEqual(durable, initial);
        continue;
      }
      const original = await submit(data);
      assert.ok(original.acceptedAt instanceof Date);
      assert.deepEqual(original, {
        id: 1, operationId, acceptedAt: durable.receipt.acceptedAt, replayed: stop !== null,
        ...(action === "retry" && { ok: true })
      });
      const before = structuredClone(durable);
      const attempts = [...events];
      assert.deepEqual(await submit({ operationId: operationId.toUpperCase() }), { ...original, replayed: true });
      const change = action === "evaluate" ? { content: { ...content, code: "changed" } } : { inputData: "2" };
      assert.deepEqual(await submit({ ...data, ...change }), { error: "OPERATION_CONFLICT" });
      assert.equal(durable.jobs.length, 1);
      assert.equal(durable.jobs[0].taskId, (durable.hack ?? durable.evaluation).taskId);
      assert.equal(durable.quota?.used ?? 0, Number(action === "evaluate"));
      hack.canView = () => false;
      evaluation.context = () => { throw new Error("no longer visible"); };
      await assert.rejects(submit(data), err => err.getStatus?.() === 403 || err.message === "no longer visible");
      assert.deepEqual(events, attempts);
      assert.deepEqual(durable, before);
    }
  });
}

test("repeating a preparation keeps the same leased job, owner and fence", async () => {
  const { submit, durable, events } = fixture("prepare");
  await submit();
  Object.assign(durable.jobs[0], { state: "Leased", leaseOwner: "worker", fence: 3 });
  const before = structuredClone(durable);
  assert.deepEqual(await submit(), { ok: true });
  assert.deepEqual(durable, before);
  assert.equal(events.filter(event => event === "after save").length, 1);
});

test("deletion while waiting for the problem lock prevents new work", async () => {
  for (const action of ["retry", "prepare", "evaluate"]) {
    const { submit, durable, initial, problemLocks } = fixture(action);
    problemLocks.lockProblemById = (_id, _mode, write) => write(null);
    await assert.rejects(submit(), { status: 404 });
    assert.deepEqual(durable, initial);
  }
});
