const { randomUUID, randomBytes, createHash } = require("node:crypto");
const assert = require("node:assert/strict");
const { admissionFixture } = require("./ai-runner-contract.fixture.cjs");
const { AI_RUNNER_CAPABILITIES } = require("@libreoj/judge-protocol");
const { AiArtifactStore } = require("./artifact/artifact-store.ts");
const { AiJobEntity } = require("./ai.entity.ts");
const { AiOperationEntity } = require("./operation/operation.entity.ts");
const { AiArtifactEntity } = require("./artifact/artifact.entity.ts");
const { AiVerificationReceiptEntity } = require("./ai-verification-receipt.entity.ts");
const { AiUsageEntity } = require("./ai-usage.entity.ts");
const { snapshot, initialSettings } = require("./model/settings.ts");
const { solutionPlan, captureSolution } = require("./agent/policy.ts");
const { currentNode } = require("./graph/context.ts");
const { withAiRuntime } = require("./ai-runtime.ts");
const { AiError } = require("./ai.types.ts");
const provider = require("./ai-provider.ts");
const sha = value => createHash("sha256").update(value).digest("hex");
const clone = structuredClone;
const matching = (row, filter) =>
  Object.entries(filter || {}).every(([k, v]) =>
    v?._type === "in" ? v.value.includes(row[k]) : v?._type === "raw" ? true : row[k] === v
  );

// The store, dependency, lease, journal, proof and workspace logic run unchanged. This is a single-worker SQL double.
function tables() {
  const data = new Map(),
    rows = t => {
      if (!data.has(t)) data.set(t, []);
      return data.get(t);
    };
  const state = { rows, after: () => {}, uploads: new Map() };
  const m = {
    queryRunner: { isTransactionActive: true },
    query: async (sql, params) => {
      if (sql.includes("UNIX_TIMESTAMP")) return [{ seconds: Date.now() / 1000 }];
      if (sql.includes("AS active")) return [{ active: 0 }];
      if (sql.includes("SELECT op.id")) {
        const row = rows(AiOperationEntity).find(
          r => params.at(-1).includes(r.id) && ["ready", "running", "claimed"].includes(r.status)
        );
        return row ? [{ jobId: row.jobId, ownerId: row.ownerId, id: row.id }] : [];
      }
      assert.fail(sql);
    },
    transaction: async (...params) => params.at(-1)(m),
    insert: async (t, items) => {
      rows(t).push(...clone([items].flat()));
    },
    findBy: async (t, w) => clone(rows(t).filter(r => matching(r, w))),
    countBy: async (t, w) => rows(t).filter(r => matching(r, w)).length,
    find: async (t, { where, order, take }) => {
      let entries = await m.findBy(t, where);
      if (order) {
        const [field, direction] = Object.entries(order)[0];
        entries.sort((a, b) => (direction === "DESC" ? -1 : 1) * (a[field] - b[field]));
      }
      return entries.slice(0, take ?? entries.length);
    },
    findOne: async (...args) => (await m.find(...args))[0],
    findOneBy: async (...args) => (await m.findBy(...args))[0],
    findOneByOrFail: async (...args) => {
      const v = await m.findOneBy(...args);
      assert(v);
      return v;
    },
    existsBy: async (t, w) => rows(t).some(r => matching(r, w)),
    delete: async (t, w) =>
      data.set(
        t,
        rows(t).filter(r => !matching(r, w))
      ),
    update: async (t, w, changes) => {
      const found = rows(t).filter(r => matching(r, w));
      for (const row of found) Object.assign(row, clone(changes));
      return { affected: found.length };
    },
    createQueryBuilder: t => {
      let filter,
        changes,
        params = {};
      const q = {
        where: (x, args) => {
          filter = typeof x === "string" ? { id: args.jobId, ownerId: args.ownerId } : x;
          return q;
        },
        update: x => {
          t = x;
          return q;
        },
        select: () => q,
        addSelect: () => q,
        andWhere: () => q,
        setLock: () => q,
        set: x => {
          changes = x;
          return q;
        },
        setParameter: (k, v) => {
          params[k] = v;
          return q;
        },
        setParameters: values => {
          Object.assign(params, values);
          return q;
        },
        getOne: () => m.findOneBy(t, filter),
        getMany: () => m.findBy(t, filter),
        async getRawOne() {
          if (t === AiJobEntity) {
            const j = await q.getOne();
            if (!j) return;
            return { ...j, workspace: j.state.workspace ?? null };
          }
          if (t === AiVerificationReceiptEntity) return { cpuMs: null };
          const a = await q.getMany(),
            bytes = a.reduce((sum, r) => sum + Number(r.size), 0);
          const same = a.filter(r => r.role === params.role && r.nameHash === params.hash);
          return {
            ...{ used: bytes, count: a.length, artifacts: a.length, bytes },
            ...{ previous: Math.max(0, ...same.map(r => r.revision)), seconds: Date.now() / 1000 }
          };
        },
        async execute() {
          const old = await q.getOne();
          if (!old) return { affected: 0 };
          const values = {};
          for (const [k, v] of Object.entries(changes))
            values[k] =
              typeof v !== "function"
                ? v
                : k === "state"
                  ? { ...old.state, workspace: JSON.parse(params.head) }
                  : k === "attempt"
                    ? old.attempt + 1
                    : k === "fence"
                      ? String(Number(old.fence) + 1)
                      : k === "leaseUntil"
                        ? new Date(Date.now() + 30000)
                        : new Date();
          return m.update(t, filter, values);
        }
      };
      return q;
    }
  };
  const db = {
    manager: m,
    transaction: async (...args) => {
      const cb = args.at(-1);
      const ops = rows(AiOperationEntity);
      const count = rows(AiArtifactEntity).length;
      const before = new Map(ops.map(o => [o.id, o.status]));
      const output = await cb(m);
      for (const artifact of rows(AiArtifactEntity).slice(count)) state.onArtifact?.(artifact);
      for (const op of ops)
        if (op.status === "completed" && before.get(op.id) !== "completed") state.after("complete", op);
      return output;
    },
    driver: { escape: x => x },
    options: { database: "mock" },
    getMetadata: x => ({ tableName: x.name }),
    createQueryRunner: () => ({
      manager: m,
      connect: async () => {},
      release: async () => {},
      query: async (sql, params) => {
        if (sql.includes("GET_LOCK")) return [{ acquired: 1 }];
        if (sql.includes("RELEASE_LOCK")) return [{ released: 1 }];
        return m.query(sql, params);
      }
    })
  };
  const files = {
    async uploadFile(id, bytes) {
      state.uploads.set(id, Buffer.from(bytes));
    },
    async hashStoredObject(id) {
      const bytes = state.uploads.get(id);
      return { sha256: sha(bytes), size: bytes.length };
    },
    async registerSealedUpload() {
      return {};
    },
    async readObject(id) {
      return Buffer.from(state.uploads.get(id));
    },
    async deleteFile(id) {
      return async () => state.uploads.delete(id);
    },
    async discardSealedUpload() {}
  };
  return Object.assign(state, { db, files });
}

const solver = "#include <iostream>\nint main(){long long x;std::cin>>x;std::cout<<2*x<<'\\n';} // PRIVATE_SOLUTION";
const brute = '#include <cstdio>\nint main(){int x;scanf("%d",&x);printf("%d\\n",x+x);}';
const oracle =
  "#include <iostream>\nint main(){int n;std::cin>>n;int r=0;for(int i=0;i<n;i++)r+=2;std::cout<<r<<'\\n';}";
const validator = "#include <iostream>\nint main(){int n;char c;return !(std::cin>>n)||n<1||n>100||bool(std::cin>>c);}";
const generator = "#include <iostream>\nint main(){int t,s;std::cin>>t>>s;std::cout<<1+((s*37)%100)<<'\\n';}";
const helpers = { oracle, validator, "small-generator": generator };
const submit = (head, files) => ({
  name: "submit_artifacts",
  args: {
    manifest: head,
    files,
    complexity: "O(1) time and space",
    explanation: "Adding two copies is multiplication by two. We cover the entire range 1 through 100."
  }
});
function patch(notice, source, from, to) {
  const start = Buffer.byteLength(source.split(from)[0]);
  assert(source.includes(from));
  return {
    name: "apply_patch",
    args: {
      name: notice.file,
      role: notice.role,
      base: notice.base,
      edits: [{ start, end: start + Buffer.byteLength(from), text: to }]
    }
  };
}

async function setup(t, options = {}) {
  const f = admissionFixture(t);
  const { calls, workflow } = f;
  calls.scenarios = 100;
  const dbState = tables();
  // One owner and one job. Serialize the job lock through each revision CAS.
  const transaction = dbState.db.transaction;
  let locked = Promise.resolve();
  dbState.db.transaction = (...args) => {
    const pending = locked.then(() => transaction(...args));
    locked = pending.catch(() => {});
    return pending;
  };
  const { db, files, rows } = dbState;
  const create = db.createQueryRunner;
  db.createQueryRunner = () => ({ ...create(), manager: { ...db.manager, transaction: db.transaction } });
  const goal = options.existing ? "verify" : "solve";
  const problem = options.problem ?? {
    id: 23,
    type: "Traditional",
    judgeInfo: {
      timeLimit: 1000,
      memoryLimit: 64,
      checker: { type: "tokens", caseSensitive: true },
      hiddenSamples: [{ inputFile: "DO_NOT_SEND_PRIVATE_INPUT" }]
    },
    samples: [{ inputData: "2\n", outputData: "4\n" }],
    statements: [
      {
        locale: "en_US",
        title: "Double",
        contentSections: [{ type: "Text", text: "Print twice an integer x, 1 <= x <= 100." }]
      }
    ]
  };
  problem.statementRevision ??= require("../problem/problem-statement.ts").statementSnapshot(
    {
      localizedContents: problem.statements,
      samples: problem.samples,
      problemTagIds: [],
      difficulty: null,
      originalProblem: null
    },
    { revision: "9" }
  ).revision;
  const model = {
    model: options.modelName ?? "scripted",
    type: "chat",
    apiKey: randomUUID(),
    maxTokens: 8192,
    baseUrl: "https://provider.invalid/v1"
  };
  const settings = initialSettings(),
    key = randomBytes(32);
  const scope = { ownerId: 7, jobId: randomUUID() };
  const site = { jobRequests: 500, paused: false };
  const configuration = {
    loadKey: async () => key,
    async selectModel(owner, task, role, opts) {
      assert.equal(owner, scope.ownerId);
      const policy = snapshot({ llm: model }, settings, task, role, opts);
      return { model, policy, outputLimit: 8192 };
    }
  };
  const store = new AiArtifactStore(db, files, 1e8);
  const plan = await solutionPlan(scope.ownerId, problem, configuration, site, {
    goal,
    reading: options.reading,
    independent: options.independent ?? true,
    limits: options.limits
  });
  plan.policy.execution = "local";
  const input = captureSolution(store, scope, problem, plan, options.existing);
  await store.uploadRoots([]);
  await store.registerRoots(db.manager);
  const job = {
    id: scope.jobId,
    ownerId: scope.ownerId,
    problemId: problem.id,
    runToken: randomUUID(),
    action: goal,
    input,
    state: { completed: [] },
    revision: 1,
    status: "running",
    attempt: 1,
    progress: 0,
    step: "prepare"
  };
  rows(AiJobEntity).push(job);
  const execution = workflow.execution;
  execution.availableCapabilities = async () => [AI_RUNNER_CAPABILITIES];
  execution.acknowledge = async () => {
    state.acks++;
  };
  execution.release = async () => {};
  const state = Object.assign(dbState, {
    f,
    site,
    settings,
    configuration,
    model,
    problem,
    job,
    requests: [],
    acks: 0,
    steps: [],
    errors: [],
    cancel: new AbortController(),
    planned: options.source ?? solver,
    submitted: options.files ?? helpers
  });
  const active = async () => {
    state.cancel.signal.throwIfAborted();
    if (job.status !== "running") throw new AiError("JOB_CANCELLED");
    if (state.denied) throw new AiError("PERMISSION_DENIED");
  };
  const publisher = {
    assertSnapshot: async (j, s) => {
      await active();
      if (s.statementRevision !== problem.statementRevision) throw new AiError("PROBLEM_CHANGED_DURING_AI");
    },
    lockProblemCommit: async (j, s) => {
      await publisher.assertSnapshot(j, s);
      return { user: { id: scope.ownerId } };
    }
  };
  const coordinator = {
    assertJob: active,
    assertEvidenceRead: active,
    policy: async () => site,
    progress: async (j, step) => {
      await active();
      state.steps.push(step);
      await state.onStep?.(step);
    },
    saveInTransaction: async (m, j, { state: next }) => {
      await active();
      job.state = clone(next);
      state.after("install");
    }
  };
  Object.assign(workflow, { db, files, coordinator, publisher, configuration });
  const runtime = {
    ...scope,
    checkActive: active,
    modelPolicy: async (task, role) => (await configuration.selectModel(7, task, role)).policy,
    reserveAuthors: async (run, requests) => {
      await active();
      (state.reservations ??= []).push(requests);
      return async () => {};
    },
    reserveTools: async () => {},
    checkEndpoint: active,
    admit: async () => {},
    claimResponse: async () => {},
    loadResponse: async () => null,
    saveResponse: async () => {},
    nextResponseAttempt: async () => 1,
    record: async () => {}
  };
  state.runtime = runtime;
  const paid = new Set();
  const original = provider.requestGeneration;
  provider.requestGeneration = async (_model, body) => {
    const op = currentNode().operation;
    if (paid.has(op.id)) {
      state.errors.push("duplicate");
      throw new Error("duplicate");
    }
    paid.add(op.id);
    const context = JSON.parse(body.messages[2].content);
    const notice = body.messages[3]?.content?.includes('"untrusted":true')
      ? JSON.parse(body.messages[3].content)
      : undefined;
    const by = context.role;
    const wire = JSON.stringify(body);
    if (wire.includes("DO_NOT_SEND_PRIVATE_INPUT") || (by === "verifier" && wire.includes("PRIVATE_SOLUTION")))
      state.errors.push("private");
    const ask = { by, context, notice, body, signal: require("./ai-runtime.ts").currentAiRuntime().signal };
    state.requests.push(ask);
    const answer =
      (await state.respond?.(ask)) ??
      submit(context.workspaceHead, by === "solver" ? { solution: state.planned, oracle: brute } : state.submitted);
    const content =
      typeof answer === "string"
        ? answer
        : JSON.stringify(answer.type ? answer : { ...answer, type: "tool", callId: "turn_" + paid.size });
    const usage = state.measure?.(by, body, content);
    rows(AiUsageEntity).push({ ...scope, id: randomUUID(), operation: "generate", target: "llm", generationId: op.id });
    return {
      choices: [{ finish_reason: "stop", message: { role: "assistant", content } }],
      usage: usage ?? { prompt_tokens: 1550, completion_tokens: 132 }
    };
  };
  t.after(() => {
    provider.requestGeneration = original;
    assert.deepEqual(state.errors, []);
  });
  state.run = async () => {
    job.runToken = randomUUID();
    const saved = clone(job);
    saved.state.graphDeadline = new Date(Date.now() + 1e6).toISOString();
    return withAiRuntime({ ...runtime, signal: state.cancel.signal }, () => workflow.execute(saved));
  };
  state.read = ref => {
    const row = rows(AiArtifactEntity).find(r => r.id === ref.id);
    return dbState.uploads.get(row.objectUuid).toString();
  };
  state.result = () => JSON.parse(state.read(job.state.solutionResult.ref));
  state.operations = () => rows(AiOperationEntity);
  state.artifacts = () => rows(AiArtifactEntity);
  state.proofs = () => rows(AiVerificationReceiptEntity);
  state.calls = calls;
  return state;
}
module.exports = { tables, setup, helpers, solver, brute, oracle, validator, generator, patch, submit, sha };

module.exports.persistent = async function (t, first, second, files) {
  const { AiArtifactStore: Store } = require("../../dist/ai/artifact/artifact-store");
  const { AiJobEntity: Job } = require("../../dist/ai/ai.entity");
  const { AiOperationEntity: Operation } = require("../../dist/ai/operation/operation.entity");
  const { AiError: JobError } = require("../../dist/ai/ai.types");
  const { runSolution } = require("../../dist/ai/agent/job");
  const { withAiRuntime: run } = require("../../dist/ai/ai-runtime");
  const transport = require("../../dist/ai/ai-provider");
  const test = await setup(t, { independent: false });
  const {
    job,
    problem,
    f: { workflow }
  } = test;
  const { configuration, publisher, execution } = workflow;
  const scope = { ownerId: job.ownerId, jobId: job.id };
  const store = new Store(first, files, 1e7);
  const { task } = job.input;
  const settings = JSON.parse(test.read(task.settings));
  task.source = store.stageRoot(scope, "statement", problem);
  task.settings = store.stageRoot(scope, "settings", settings);
  await store.uploadRoots([]);
  await first.transaction(async m => {
    await store.registerRoots(m);
    await m.insert(Job, job);
  });
  let paid = 0;
  t.mock.method(transport, "requestGeneration", async (_model, body) => {
    paid++;
    const { workspaceHead } = JSON.parse(body.messages[2].content);
    const content = JSON.stringify({ type: "tool", callId: "propose", ...submit(workspaceHead, { solution: solver }) });
    return { choices: [{ finish_reason: "stop", message: { role: "assistant", content } }] };
  });
  const runtime = {
    ...scope,
    signal: new AbortController().signal,
    checkActive: async () => {},
    modelPolicy: async () => settings.models[0].policy,
    record: async () => {},
    reserveTools: async () => {},
    checkEndpoint: async () => {},
    admit: async () => {},
    loadResponse: async () => null,
    claimResponse: async () => {},
    nextResponseAttempt: async () => 1,
    saveResponse: async () => {}
  };
  const resume = async db => {
    const saved = await db.manager.findOneByOrFail(Job, { id: job.id });
    saved.state.graphDeadline = new Date(Date.now() + 600000).toISOString();
    const coordinator = {
      ...workflow.coordinator,
      async progress(_job, step) {
        if (db === first && step === "compile") throw new JobError("AI_PAUSED");
      },
      async saveInTransaction(m, current, fields) {
        const write = await m.update(Job, { id: job.id, runToken: current.runToken, status: "running" }, fields);
        assert.equal(write.affected, 1);
      }
    };
    return run(runtime, () => runSolution(saved, { db, configuration, files, publisher, coordinator, execution }));
  };
  await assert.rejects(resume(first), /AI_PAUSED/);
  assert.equal(paid, 1);
  const before = await second.manager.findOneByOrFail(Job, { id: job.id });
  assert(before.state.workspace);
  assert(!before.state.solutionResult);
  await second.manager.update(Job, { id: job.id }, { runToken: randomUUID(), attempt: 2 });
  await resume(second);
  const after = await first.manager.findOneByOrFail(Job, { id: job.id });
  assert.equal(after.state.solutionResult.assurance, "samples");
  assert.equal(paid, 1);
  assert.equal(await second.manager.countBy(Operation, { ...scope, kind: "model", status: "completed" }), 1);
  assert.equal(test.calls.requests.length, 2);
  const result = await store.read(scope, after.state.solutionResult.ref, "verifier");
  assert.equal(JSON.parse(result.bytes.toString()).accepted.digest, sha(solver));
};
