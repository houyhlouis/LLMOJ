const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { setup } = require("./ai-solution.fixture.cjs");
const { AiJobEntity } = require("./ai.entity.ts");
const { UserEntity } = require("../user/user.entity.ts");
const { ProblemEntity } = require("../problem/problem.entity.ts");
const { SolutionAdmission } = require("./agent/admission.ts");
const { VerificationGoals } = require("./verification/goals.service.ts");
const { AiStartController } = require("./agent/start.controller.ts");
const { NodeRunner } = require("./graph/runner.ts");
const { GraphRun } = require("./graph/engine.ts");
const { runVerified } = require("./verification/goals-job.ts");
const { withAiRuntime } = require("./ai-runtime.ts");
const { AI_RUNNER_CAPABILITIES } = require("@libreoj/judge-protocol");
function localOperations(f) {
  const service = f.workflow.execution;
  const previous = service.runLocal;
  const path = require("node:path"),
    fs = require("node:fs");
  service.outputDirectory = id => path.join(f.root, "generated", id);
  service.runLocal = async function (job, request, progress, check) {
    const incoming = JSON.parse(JSON.stringify({ ...request, localOperationId: this.localOperationId }));
    let layout;
    if (this.localOperationId) {
      assert.equal(this.localOperationId, require("./graph/context.ts").currentNode().operation.id);
      f.calls.localFrames ??= [];
      f.calls.localFrames.push({ operation: request.operation, id: this.localOperationId });
      const outputRoot = this.outputDirectory(job.id);
      layout = {
        ...f.layout,
        outputRoot,
        snapshotRoot: f.layout.outputRoot,
        evidenceDirectory: path.join(outputRoot, "failure")
      };
      fs.mkdirSync(outputRoot, { recursive: true });
    }
    return previous.call(this, job, f.runner.validateLocal(incoming), progress, check, layout, this.localOperationId);
  };
}
// Preserve dispatch, capability checks, delivery, the remote task, durable
// completion and collection. Replace only the queue and temporary storage.
function queuedOperations(f, s) {
  const service = f.workflow.execution;
  const { AiExecutionEntity } = require("./ai-execution.entity.ts");
  const { db } = s;
  const objects = new Map();
  const requests = new Map();
  const m = db.manager;
  db.getRepository = type => ({
    findOneBy: where => m.findOneBy(type, where),
    find: opts => m.find(type, opts),
    update: (where, changes) => m.update(type, where, changes)
  });
  service.mode = () => "judges";
  service.deferredChecks = new WeakMap();
  service.connection = db;
  service.coordinator = {
    assertJob: async ({ id }) => assert(s.rows(AiJobEntity).some(j => j.id === id && j.status === "running")),
    assertReplayAccess: async () => assert.fail("unexpected evidence")
  };
  service.judgeGateway = { availableAiCapabilities: async () => [AI_RUNNER_CAPABILITIES] };
  service.judgeQueueService = {
    notifyJobsAvailable() {},
    cancel: async () => {},
    enqueue: async (id, type, priority, manager, requirements) => {
      const task = await manager.findOneBy(AiExecutionEntity, { taskId: id });
      const key = [...objects.keys()].find(name => name.endsWith(id + "/request.json"));
      assert(task && key && requirements.length);
      requests.set(id, key);
    }
  };
  service.fileService = {
    putTemporaryObject: async (key, bytes) => objects.set(key, Buffer.from(bytes)),
    readObject: async (key, limit) => {
      const bytes = objects.get(key);
      assert(bytes && bytes.length <= limit);
      return Buffer.from(bytes);
    },
    hashStoredObject: async key => ({
      size: objects.get(key).length,
      sha256: require("node:crypto").createHash("sha256").update(objects.get(key)).digest("hex")
    }),
    downloadFileToPath: async (key, path) => {
      const bytes = objects.get(key);
      require("node:fs").writeFileSync(path, bytes);
      return bytes.length;
    },
    listTemporaryObjects: async prefix =>
      [...objects.keys()].filter(key => key.startsWith(prefix)).map(name => ({ name })),
    removeTemporaryObjects: async keys => keys.forEach(k => objects.delete(k))
  };
  f.calls.queued = [];
  const dispatch = service.dispatch;
  let worker = Promise.resolve();
  service.dispatch = async function (...args) {
    const id = await dispatch.apply(this, args);
    const work = worker.then(async () => {
      const row = await m.findOneBy(AiExecutionEntity, { taskId: id });
      const { extraInfo } = await this.prepareTask(id, 1, row);
      const { request } = extraInfo;
      assert(!("localOperationId" in request) && !("deliveryBundle" in request));
      f.calls.queued.push(request.operation || "generate");
      const completed = await f.remote(request, id, extraInfo);
      assert.equal(completed.status, "Complete", completed.failure?.observations?.[0]?.kind || completed.message);
      const uploads = f.calls.uploads.map(([name, data]) => {
        objects.set(requests.get(id).replace(/request\.json$/, "files/" + name), data);
        return { name, size: data.length };
      });
      await m.update(AiExecutionEntity, { taskId: id }, { uploads });
      assert(await this.onTaskProgress(id, JSON.parse(JSON.stringify(completed))));
    });
    worker = work.catch(() => {});
    await work;
    return id;
  };
}

async function goalFixture(t, choice, execution = "local") {
  const mode = process.env.LLMOJ_AI_EXECUTION;
  process.env.LLMOJ_AI_EXECUTION = execution;
  t.after(() => {
    if (mode === undefined) delete process.env.LLMOJ_AI_EXECUTION;
    else process.env.LLMOJ_AI_EXECUTION = mode;
  });
  const prior = process.env.LLMOJ_AI_AGENT_ENABLED;
  process.env.LLMOJ_AI_AGENT_ENABLED = "1";
  t.after(() => {
    if (prior === undefined) delete process.env.LLMOJ_AI_AGENT_ENABLED;
    else process.env.LLMOJ_AI_AGENT_ENABLED = prior;
  });
  const s = await setup(t);
  const { f, job, db, files, rows, configuration, problem } = s;
  localOperations(f);
  if (execution === "judges") queuedOperations(f, s);
  const user = { id: 7 };
  const owner = rows(AiJobEntity);
  owner.splice(0);
  rows(UserEntity).push(user);
  rows(ProblemEntity).push(problem);
  db.manager.save = async (t, x) => {
    rows(t).push(x);
    return x;
  };
  db.manager.connection = db;
  db.manager.findOneOrFail = async (type, options) => {
    const row = await db.manager.findOne(type, options);
    assert(row);
    return row;
  };
  const { AiSessionEntity } = require("./operation/operation.entity.ts");
  const { update, existsBy } = db.manager;
  db.manager.update = async (type, where, changes) => {
    if (typeof where === "string") where = { id: where };
    if (type !== AiSessionEntity || typeof changes.revision !== "function") return update(type, where, changes);
    const matched = await db.manager.findBy(type, where);
    for (const row of matched) await update(type, { id: row.id }, { ...changes, revision: row.revision + 1 });
    return { affected: matched.length };
  };
  db.manager.existsBy = async (type, where) => {
    if (type !== AiSessionEntity || !where.expiresAt) return existsBy(type, where);
    const row = await db.manager.findOneBy(type, where);
    return !!row && +row.expiresAt > Date.now();
  };
  const transaction = db.transaction.bind(db);
  let locked = 0;
  // One job row. As in SQL, hold its write lock through the revision CAS.
  let tail = Promise.resolve();
  db.transaction = (...args) => {
    const write = tail.then(() =>
      transaction(...args.slice(0, -1), async manager => {
        locked++;
        try {
          return await args.at(-1)(manager);
        } finally {
          locked--;
        }
      })
    );
    tail = write.catch(() => {});
    return write;
  };
  const create = db.createQueryRunner;
  db.createQueryRunner = () => ({ ...create(), manager: { ...db.manager, transaction: db.transaction } });
  let admitting = false;
  let held;
  files.holdAiUpload = async ids => {
    assert.equal(locked, 0);
    assert(!held);
    held = new Set(ids);
    return {
      transfer: async manager => {
        assert(locked && manager === db.manager);
        assert.equal(held.size, 0);
      },
      release: async () => {
        assert.equal(locked, 0);
        held = undefined;
      }
    };
  };
  for (const method of ["readObject", "uploadFile", "hashStoredObject"]) {
    const io = files[method].bind(files);
    files[method] = (...args) => {
      if (admitting) assert.equal(locked, 0, method + " while holding admission locks");
      if (admitting && method === "uploadFile") assert(held.delete(args[0]));
      return io(...args);
    };
  }
  const active = async () => {
    if (s.denied) throw new Error("denied");
  };
  const config = { llm: s.model, sourcePolicy: "off" };
  configuration.modelSettings = async () => ({ settings: s.settings, config });
  const coordinator = {
    assertJobAccess: active,
    requirePrivilege: active,
    assertEvidenceRead: active,
    assertEvidenceAccess: active,
    policy: async () => s.site,
    recordAiAudit: active,
    wake: () => {},
    checkpoint: async (j, step) => s.steps.push(step),
    saveGraph: active
  };
  const admissions = new SolutionAdmission(
    db,
    coordinator,
    { snapshot: async () => problem },
    configuration,
    { admissionCapabilities: async () => [AI_RUNNER_CAPABILITIES] },
    { usage: async () => ({ requests: 0, tokens: 0 }) },
    { get: async () => ({ customEndpoints: "public", endpoints: [] }) },
    files,
    { admit: active }
  );
  const goals = new VerificationGoals(admissions, db, coordinator, null, files);
  const api = new AiStartController(admissions);
  const base = { ...choice, expectedRevision: problem.statementRevision };
  async function start(input) {
    admitting = true;
    const v = await api.estimate(user, input);
    const body = { ...input, clientOperationId: randomUUID(), optIn: true, scopeDigest: v.scopeDigest };
    const saved = await api.start(user, body);
    assert(!held);
    assert.deepEqual(await api.start(user, body), saved);
    admitting = false;
    const j = owner.find(r => r.id === saved.id);
    assert.equal(j.input.settings.agent, true);
    assert.equal(j.input.settings.engine, "graph");
    assert.equal(j.input.settings.workflowBudget.limits.sessions, v.budget.sessions);
    assert.equal(j.input.policy.engine, "hybrid");
    assert.equal(j.input.task.goal, input.goal);
    assert.equal(j.input.policy.execution, execution);
    assert(j.input.confirmedSettings);
    j.runToken = job.runToken;
    j.status = "running";
    if (j.input.policy.execution === "local") j.state.graphLocal = 1;
    j.attempt = 1;
    j.state.graphDeadline = new Date(Date.now() + 1000000).toISOString();
    return j;
  }
  f.calls.tokenChecker = true;
  f.calls.legal = input => /^\s*\d+\s*$/.test(input) && Number(input) > 0 && Number(input) <= 100;
  const execute = async (j, work = () => assert.fail("helper cannot publish")) => {
    // SQL workspace updates replace the stored JSON. They never mutate the worker's private copy.
    owner[owner.findIndex(row => row.id === j.id)] = structuredClone(j);
    const runtime = { ...s.runtime, jobId: j.id, signal: s.cancel.signal };
    const service = f.workflow.execution;
    service.connection = db;
    return withAiRuntime(runtime, async () => {
      const graph = new GraphRun(new NodeRunner(db, files, j, 1e8, active), service);
      const result = await graph.run(() =>
        runVerified({ graph, files, snapshot: problem }, configuration, coordinator, work)
      );
      await db.manager.update(AiJobEntity, { id: j.id }, { state: require("./graph/state.ts").compactState(j) });
      return result;
    });
  };
  return Object.assign(s, { api, goals, base, start, execute, user, owner, coordinator, config });
}

async function reclaim(s, job, failure) {
  const { db, user, problem, coordinator, owner } = s;
  const { compactState, hydrateGraph } = require("./graph/state.ts");
  const { AiJobLifecycle } = require("./events/lifecycle.ts");
  const { AiJobViewService } = require("./ai-job-view.service.ts");
  const { AiSessionEntity } = require("./operation/operation.entity.ts");
  const { renewAttempt } = require("./configuration/budget.ts");
  const lifecycle = new AiJobLifecycle(db);
  const current = owner.find(j => j.id === job.id);
  const sessions = () => s.rows(AiSessionEntity).filter(row => row.jobId === job.id);
  const identities = () =>
    structuredClone(
      sessions().map(({ id, role, ordinal, spent, policyHash, contextArtifactId }) => ({
        id,
        role,
        ordinal,
        spent,
        policyHash,
        contextArtifactId
      }))
    );
  const before = identities();
  assert(before.length);
  if (failure) {
    await lifecycle.write(job, { status: "failed", error: failure, state: compactState(job) });
    assert(sessions().every(row => row.status === "closed"));
    for (const row of sessions()) row.expiresAt = new Date(0);
    const requeue = async (actor, saved, resume) =>
      db.transaction(async manager => {
        assert.equal(actor.id, user.id);
        const state = await resume(saved, problem, manager, user);
        state.graphDeadline = await renewAttempt(manager, saved, state);
        Object.assign(saved, { state, status: "queued", error: null });
        await lifecycle.admit(manager, saved);
      });
    if (failure === "AI_ALLOCATION_REVIEW_REQUIRED") {
      const views = Object.assign(Object.create(AiJobViewService.prototype), {
        coordinator: { ...coordinator, requeue },
        authorizedJob: async () => current
      });
      await assert.rejects(views.approveAllocation(user, job.id, "a".repeat(64)), /ALLOCATION_REVIEW_CHANGED/);
      await views.approveAllocation(user, job.id, current.state.allocationReview.digest);
    } else {
      assert.equal(failure, "AI_SCORING_REVIEW_REQUIRED");
      await requeue(user, current, async saved => s.f.workflow.retryState(saved, "replace-scoring"));
    }
  }
  assert.deepEqual(identities(), before);
  assert(sessions().every(row => row.status === "active" && +row.expiresAt > Date.now()));
  const token = job.runToken;
  Object.assign(current, { status: "running", attempt: job.attempt + 1, runToken: randomUUID() });
  assert.notEqual(current.runToken, token);
  const { lockRun } = require("./operation/job-lock.ts");
  await assert.rejects(
    db.transaction(m => lockRun(m, { jobId: job.id, ownerId: user.id, runToken: token })),
    /JOB_LEASE_LOST/
  );
  Object.assign(job, structuredClone(current));
  // The recovered worker gets only the committed state.
  job.state = structuredClone(current.state);
  await hydrateGraph(job, db, s.files);
}
module.exports = { goalFixture, localOperations, queuedOperations, reclaim };
