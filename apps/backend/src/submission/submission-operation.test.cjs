const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const test = require("node:test");
require("../redis/register-typescript.cjs");
const main = require.resolve("../main.ts");
require.cache[main] = { id: main, filename: main, loaded: true, exports: { appGitRepoInfo: {} } };
require("./submission.service.ts");
const { Reflector } = require("@nestjs/core");
const { CaptchaGuard } = require("../captcha/captcha.guard.ts");
const { ProofOfWorkGuard } = require("../proof-of-work/proof-of-work.guard.ts");
const { UserPrivilegeType } = require("../user/user-privilege.service.ts");
const { SubmissionController } = require("./submission.controller.ts");
const { ContestController } = require("../contest/contest.controller.ts");
const { SubmissionOperationEntity } = require("./submission-operation.entity.ts");
const { SubmissionOperationService, submissionDigest } = require("./submission-operation.service.ts");
const { SubmissionEntity } = require("./submission.entity.ts");
const { SubmissionDetailEntity } = require("./submission-detail.entity.ts");
const { SubmissionService } = require("./submission.service.ts");
const { SubmissionJudgingService } = require("./submission-judging.service.ts");
const { ContestSubmissionService } = require("../contest/contest-submission.service.ts");
const { AccessGuard } = require("../access/access.guard.ts");

const deny = e => e.getStatus() === 403;
const code = { language: "cpp", code: "int main() {}", compileAndRunOptions: { std: "c++17", compiler: "g++", m: "64", O: "0" } };
function fixture({ contest = false, file = false, failAt } = {}) {
  const actor = { id: 101 };
  const operationId = randomUUID();
  const target = { problemId: contest ? 44 : 7, ...(contest ? { contestId: 9 } : {}) };
  const problem = { id: 7, isPublic: true, type: file ? "SubmitAnswer" : "Traditional" };
  const data = file ? { operationId, content: {}, uploadInfo: { uuid: randomUUID(), size: 18 } } : { operationId, content: code };
  const state = { challenges: [], jobs: [], receipts: [], submissions: [], details: [], counts: [], uploads: 0, notifications: 0 };
  const rights = { submit: true, view: true, resource: true };
  const privileges = { userHasPrivilege: async (_user, type) => type === UserPrivilegeType.SubmitProblem ? rights.submit :
    type === UserPrivilegeType.ViewSubmission ? rights.view : true };
  const proof = new ProofOfWorkGuard(new Reflector(), { verify: async token => {
    if (state.challenges.includes(token)) return false;
    state.challenges.push(token);
    return true;
  } });
  const captcha = new CaptchaGuard(new Reflector(), { isConfigured: true, verify: async token => {
    if (state.challenges.includes(token)) return false;
    state.challenges.push(token);
    return true;
  } });
  function req() {
    const id = randomUUID();
    return { session: { user: actor, userHasSkipRecaptchaPrivilege: async () => false }, get: name => name + id };
  }
  const original = req();
  const matches = (row, where) => Object.keys(where).every(k => row[k] === where[k]);
  const check = label => { if (failAt === label) throw new Error("interrupted " + label); };
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  const db = {
    getRepository(entity) {
      const rows = entity === SubmissionOperationEntity ? state.receipts :
        entity === SubmissionEntity ? state.submissions : [{ id: 44, contestId: 9, problemId: 7 }];
      const findOneBy = async where => rows.find(row => matches(row, where));
      return { findOneBy, delete: async ({ acceptedAt, ...key }) => {
        assert.equal(entity, SubmissionOperationEntity);
        const row = rows.findIndex(r => matches(r, key) && r.acceptedAt <= acceptedAt.value);
        if (row >= 0) rows.splice(row, 1);
      }, createQueryBuilder: () => ({ where: where => ({ getOne: () => findOneBy(where) }) }) };
    },
    async transaction(_level, run) {
      const pending = { jobs: [], submissions: [], details: [], counts: [], receipts: [] };
      const result = await run({
        pending,
        query: async sql => { assert.match(sql, /FROM contest/); return [{}]; },
        async save(row) {
          if (row instanceof SubmissionEntity) {
            if (!row.id) {
              row.id = state.submissions.length + 1;
              pending.submissions.push(row);
              entered.resolve();
              await resume.promise;
            }
            check("submission");
          } else {
            assert.ok(row instanceof SubmissionDetailEntity);
            pending.details.push(row);
            check("detail");
          }
        },
        async insert(entity, row) {
          assert.equal(entity, SubmissionOperationEntity);
          pending.receipts.push(row);
          check("receipt");
        }
      });
      check("before commit");
      for (const key of Object.keys(pending)) state[key].push(...pending[key]);
      check("after commit");
      return result;
    }
  };
  const active = new Map();
  const locks = { async lock(name, call) {
    const previous = active.get(name);
    const gate = Promise.withResolvers();
    active.set(name, gate.promise);
    try { await previous; return await call(); } finally { gate.resolve(); }
  }};
  const configService = { config: { resourceLimit: { submissionFileSize: 128 }, preference: { serverSideOnly: { dynamicTaskPriority: false } } } };
  const judgeQueueService = {
    async enqueue(id, type, priority, manager) {
      manager.pending.jobs.push({ id, type, priority });
      check("enqueue");
    },
    notifyJobsAvailable() {
      state.notifications++;
      check("notify");
    }
  };
  const submissions = Object.assign(Object.create(SubmissionService.prototype), {
    connection: db, configService, judgeQueueService, validateSubmissionContent: async () => [],
    problemTypeFactoryService: { type: () => ({ shouldUploadAnswerFile: () => file,
      getCodeLanguageAndAnswerSizeFromSubmissionContentAndFile: async () => ({ language: "cpp", answerSize: 18 }) }) },
    submissionJudgingService: Object.assign(Object.create(SubmissionJudgingService.prototype), {
      configService, judgeQueueService, problemDataVersionService: { current: async () => ({ id: 123 }) }
    }),
    fileService: { withPreparedUpload: async (_info, _check, insert) => {
      state.uploads++;
      const { FileEntity } = require("../file/file.entity.ts");
      return await insert(async () => Object.assign(new FileEntity(), { uuid: randomUUID() }));
    }},
    statisticsOutboxService: { record: async (manager, _old, row) => {
      manager.pending.counts.push(row.id);
      check("counts");
      return [];
    }, apply: async () => {} }
  });
  const event = { id: 9, startTime: new Date(Date.now() - 60000), endTime: new Date(Date.now() + 60000), languages: ["cpp:c++17"] };
  const contests = {
    requirePrivilege: async () => {},
    async get() {
      if (!rights.resource) throw new (require("@nestjs/common").ForbiddenException)();
      return { contest: event, manager: false, now: Date.now() };
    },
    admitSubmission: async () => ({ contestId: 9, contestProblemId: 44, submitTime: new Date() })
  };
  const operations = new SubmissionOperationService(db, locks, privileges, { userHasPermission: async () => rights.resource }, contests, proof, captcha);
  const problems = { findProblemById: async () => problem, getProblemJudgeInfo: async () => [{}, true] };
  const problemLocks = { lockProblemById: async (_id, _type, run) => run(problem) };
  const practice = Object.assign(Object.create(SubmissionController.prototype), {
    operations, problemLocks, problemService: problems, submissionService: submissions,
    problemAccess: { userHasPermission: async () => rights.resource }
  });
  const competition = Object.assign(Object.create(ContestController.prototype), {
    operations, contestSubmissions: new ContestSubmissionService(db, contests, problems, problemLocks, submissions)
  });
  const send = (payload = data, request = original) => contest
    ? competition.submit(actor, { id: 9, problemId: target.problemId, data: payload }, request)
    : practice.submit(actor, { problemId: target.problemId, ...payload }, request);
  const lookup = (user = actor, resource = target) => practice.getSubmissionReceipt(user, { ...resource, operationId });
  return { data, state, rights, event, send, lookup, entered, resume, req, problem, privileges, actor, original, locks };
}

function counts(state) {
  return ["submissions", "details", "receipts", "jobs", "counts"].map(name => state[name].length);
}

test("an account switch or missing session stops all seven routes before permissions, receipts and admission", async () => {
  const { HackService } = require("../hack/hack.service.ts");
  const { HackController } = require("../hack/hack.controller.ts");
  const { SelfEvalService } = require("../self-eval/self-eval.service.ts");
  const { SelfEvalController } = require("../self-eval/self-eval.controller.ts");
  const unavailable = new Proxy({}, { get() { assert.fail("request reached a dependency"); } });
  const operations = new SubmissionOperationService(...Array(7).fill(unavailable));
  const { ProblemController } = require("../problem/problem.controller.ts");
  const problem = Object.assign(Object.create(ProblemController.prototype), { problemAccess: unavailable });
  const practice = Object.assign(Object.create(SubmissionController.prototype), { operations });
  const contest = Object.assign(Object.create(ContestController.prototype), { operations });
  const hack = new HackController(Object.create(HackService.prototype));
  const evaluation = new SelfEvalController(Object.create(SelfEvalService.prototype));
  const guard = new AccessGuard(unavailable);
  const expected = { error: "OPERATION_OWNER_CHANGED" };
  for (const user of [undefined, { id: 2 }]) for (const keyed of [false, true]) {
    const body = { expectedOwnerId: 1, ...(keyed && { operationId: randomUUID() }), id: 5, problemId: 7, submissionId: 4 };
    for (const [route, controller, method] of [
      ["submission", practice, "submit"], ["contest", contest, "submit"],
      ["submission", practice, "getSubmissionReceipt"], ["hack", hack, "create"],
      ["hack", hack, "rejudge"], ["selfEval", evaluation, "create"], ["problem", problem, "createProblem"]
    ]) {
      const payload = route === "contest" ? { id: 9, problemId: 44, data: body } : body;
      const req = { route: { path: "/API/" + route + "/" + method + "/" }, body: payload, session: user && { user } };
      await assert.rejects(guard.canActivate({ getType: () => "http", switchToHttp: () => ({ getRequest: () => req }) }), err => {
        assert.equal(err.getStatus(), 200);
        assert.deepEqual(err.getResponse(), expected);
        return true;
      });
      assert.deepEqual(await controller[method](user, payload, req), expected);
    }
  }
});

test("Hack detail has only its record ID, independent of retry fields", () => {
  const { HackController } = require("../hack/hack.controller.ts");
  const { GetHackRequestDto } = require("../hack/hack-request.dto.ts");
  const { plainToInstance } = require("class-transformer");
  const { validateSync } = require("class-validator");
  assert.equal(Reflect.getMetadata("design:paramtypes", HackController.prototype, "get")[1], GetHackRequestDto);
  const options = { whitelist: true, forbidNonWhitelisted: true };
  const detail = plainToInstance(GetHackRequestDto, { id: "4" });
  assert.deepEqual(validateSync(detail, options), []);
  assert.deepEqual({ ...detail }, { id: 4 });
  const retry = plainToInstance(GetHackRequestDto, { id: "4", operationId: randomUUID(), expectedOwnerId: 5 });
  assert.deepEqual(validateSync(retry, options).map(e => e.property).sort(), ["expectedOwnerId", "operationId"]);
});

for (const contest of [false, true]) for (const file of [false, true]) {
  test(`${contest ? "contest" : "practice"} ${file ? "answer" : "code"} serializes retries before single-use challenges`, async () => {
    const f = fixture({ contest, file });
    const initial = f.send();
    await f.entered.promise;
    const retry = f.send();
    assert.deepEqual(await f.lookup(), { error: "RECEIPT_NOT_FOUND" });
    f.resume.resolve();
    const accepted = await initial;
    assert.equal(accepted.replayed, false);
    const recovered = { ...accepted, replayed: true };
    assert.deepEqual(await retry, recovered);
    f.event.endTime = new Date(0);
    f.problem.isArchived = true;
    f.rights.submit = false;
    assert.deepEqual(await f.send(), recovered);
    assert.deepEqual(await f.lookup(), recovered);
    assert.deepEqual(await f.lookup({ id: 2 }), { error: "RECEIPT_NOT_FOUND" });
    assert.deepEqual(await f.lookup(f.actor, { problemId: 91 }), { error: "RECEIPT_NOT_FOUND" });
    const changed = file ? { uploadInfo: { ...f.data.uploadInfo, uuid: randomUUID() } } : { content: { ...code, code: "changed" } };
    assert.deepEqual(await f.send({ ...f.data, ...changed }), { error: "OPERATION_CONFLICT" });
    f.rights.resource = false;
    await assert.rejects(f.lookup(), deny);
    f.rights.resource = true;
    f.rights.view = false;
    await assert.rejects(f.send(), deny);
    assert.deepEqual(counts(f.state), [1, 1, 1, 1, 1]);
    assert.equal(f.state.jobs[0].id, f.state.submissions[0].taskId);
    assert.equal(f.state.notifications, 1);
    assert.equal(f.state.uploads, Number(file));
    assert.equal(f.state.challenges.length, contest ? 1 : 2);
  });
}

for (const failAt of ["submission", "detail", "receipt", "enqueue", "counts", "before commit", "after commit", "notify"])
  test("receipt and judge job have one commit boundary at " + failAt, async () => {
    const f = fixture({ failAt });
    f.resume.resolve();
    if (["after commit", "notify"].includes(failAt)) {
      const accepted = await f.send();
      assert.equal(accepted.replayed, true);
      assert.deepEqual(await f.send(), accepted);
      assert.deepEqual(await f.lookup(), accepted);
      assert.deepEqual(counts(f.state), [1, 1, 1, 1, 1]);
    } else {
      await assert.rejects(f.send(), /interrupted/);
      assert.deepEqual(await f.lookup(), { error: "RECEIPT_NOT_FOUND" });
      assert.deepEqual(counts(f.state), [0, 0, 0, 0, 0]);
      assert.equal(f.state.notifications, 0);
    }
  });

test("a different operation still requires fresh challenges, submission rights and a live problem", async () => {
  const f = fixture();
  f.resume.resolve();
  const accepted = await f.send();
  assert.deepEqual(await f.send({ ...f.data, content: { code: code.code, compileAndRunOptions: code.compileAndRunOptions, language: code.language } }),
    { ...accepted, replayed: true });
  const newAttempt = { ...f.data, operationId: randomUUID() };
  await assert.rejects(f.send(newAttempt), deny);
  const proofOnly = f.req();
  await assert.rejects(f.send(newAttempt, { ...proofOnly, get: name => name.includes("Captcha") ? f.original.get(name) : proofOnly.get(name) }), deny);
  f.rights.submit = false;
  const access = new AccessGuard(f.privileges);
  const context = { getType: () => "http", switchToHttp: () => ({ getRequest: () => ({
    path: "/api/submission/submit", body: newAttempt, session: { user: f.actor }
  }) }) };
  assert.equal(await access.canActivate(context), true);
  await assert.rejects(f.send(newAttempt, f.req()), deny);
  f.rights.submit = true;
  f.problem.isArchived = true;
  assert.deepEqual(await f.send(newAttempt, f.req()), { error: "PROBLEM_ARCHIVED" });
  f.problem.isArchived = false;
  assert.notEqual((await f.send(newAttempt, f.req())).submissionId, accepted.submissionId);
  assert.deepEqual(await f.send({ content: code }, f.req()), { submissionId: 3 });
  assert.equal(f.state.jobs.length, 3);
  assert.equal(f.state.receipts.length, 2);
  await assert.rejects(f.send({ ...f.data, operationId: "bad" }), e => e.getStatus() === 400);
  assert.notEqual(submissionDigest(f.data), submissionDigest({ content: { ...code, code: code.code + "\n" } }));
});

test("an expired key returns no receipt, and its original proof cannot admit another submission", async () => {
  const f = fixture();
  f.resume.resolve();
  const original = await f.send();
  f.state.receipts[0].acceptedAt = new Date(Date.now() - 31 * 86400000);
  assert.deepEqual(await f.lookup(), { error: "RECEIPT_NOT_FOUND" });
  assert.equal(f.state.receipts.length, 1, "lookup is read only");
  await assert.rejects(f.send(), deny);
  const later = await f.send(f.data, f.req());
  assert.notEqual(later.submissionId, original.submissionId);
  assert.equal(later.replayed, false);
  assert.deepEqual(counts(f.state), [2, 2, 1, 2, 2]);
});

test("removing a submission cannot turn a receipt replay into another attempt", async () => {
  const f = fixture();
  f.resume.resolve();
  await f.send();
  f.state.submissions.length = 0;
  await assert.rejects(f.send(f.data, f.req()), e => e.getStatus() === 404);
  assert.equal(f.state.receipts.length, 1);
  assert.equal(f.state.jobs.length, 1);
});

test("a slow upload can outlast lock acquisition without consuming the retry's proof", async () => {
  const { LockContentionError } = require("../redis/lock.service.ts");
  const f = fixture({ file: true, contest: true });
  const original = f.send();
  await f.entered.promise;
  let observed = false;
  f.locks.lock = async key => { throw new LockContentionError(key); };
  f.locks.isLocked = async () => {
    observed = true;
    f.resume.resolve();
    await original;
    return true;
  };
  const replay = await f.send(f.data, { ...f.original, socket: { destroyed: false } });
  assert.equal(observed, true);
  assert.deepEqual(replay, { ...await original, replayed: true });
  assert.equal(f.state.challenges.length, 1);
  assert.equal(f.state.uploads, 1);
  assert.equal(f.state.jobs.length, 1);
});
