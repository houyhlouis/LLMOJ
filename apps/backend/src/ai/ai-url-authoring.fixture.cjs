const assert = require("node:assert/strict");
const { createHash, randomBytes, randomUUID } = require("node:crypto");
const { aiContractDigest } = require("@libreoj/judge-protocol");
const { markdown } = require("./ai-import-benchmark.fixture.cjs");
const { extractMarkdown } = require("./ai-import-extraction.ts");
const { statementDigest } = require("./url-import/statement.ts");
const { AiService } = require("./ai.service.ts");
const { AiJobCoordinator } = require("./ai-job-coordinator.service.ts");
const { AiWorkflowService } = require("./ai-workflow.service.ts");
const { AiStartController } = require("./agent/start.controller.ts");
const { defaultConfiguration } = require("./ai.types.ts");
const { DEFAULT_AI_POLICY } = require("../settings/ai-policy.service.ts");
const { dataFixture } = require("./ai-job-graph.fixture.cjs");
const { GraphRun } = require("./graph/engine.ts");
const { compactState, hydrateGraph } = require("./graph/state.ts");

const problemUrl = "https://atcoder.jp/contests/abc300/tasks/abc300_a";
function snapshot(text = markdown) {
  const statement = extractMarkdown(text);
  return {
    version: 1,
    judge: "atcoder",
    problemKey: "abc300/abc300_a",
    canonicalUrl: problemUrl,
    retrievedAt: new Date().toISOString(),
    parserVersion: "atcoder/1",
    resourceLabels: { time: "1 sec", memory: "256 MiB" },
    statement,
    statementDigest: statementDigest(statement),
    sourceTags: ["sum"]
  };
}

function urlAuthoring(t, engine = "legacy") {
  for (const [name, value] of Object.entries({ LLMOJ_AI_ENGINE: engine, LLMOJ_AI_URL_IMPORT_JUDGES: "atcoder" })) {
    const previous = process.env[name];
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
    process.env[name] = value;
  }
  const user = { id: 1 };
  const state = {
    reads: 0,
    denied: new Set(),
    page: snapshot(markdown.replace("1 2\n", "1  2  \n\n")),
    config: { ...structuredClone(defaultConfiguration), sourcePolicy: "off" },
    policy: { ...DEFAULT_AI_POLICY },
    jobs: [],
    drafts: [],
    bytes: new Map(),
    artifacts: [],
    receipts: new Map()
  };
  const key = randomBytes(32);
  let locked = false;
  const repository = {
    findOne: async ({ where }) =>
      structuredClone(
        state.jobs.find(row =>
          where.id
            ? row.id === where.id && (!where.ownerId || row.ownerId === where.ownerId)
            : row.clientOperationId === where.clientOperationId
        )
      ),
    findOneBy: async ({ id, ownerId }) => state.jobs.find(row => row.id === id && row.ownerId === ownerId),
    countBy: async () => state.active ?? state.jobs.length,
    save: async row => {
      const saved = { ...JSON.parse(JSON.stringify(row)), createdAt: new Date(), updatedAt: new Date(), revision: 1 };
      state.jobs.push(saved);
      return saved;
    }
  };
  const manager = {
    query: async () => [{ seconds: Date.now() / 1000 }],
    findOne: async (entity, { where }) => {
      if (entity.name === "CreateOperationEntity") return state.receipts.get(where.operationId);
      assert.equal(entity.name, "UserEntity");
      return { id: where.id };
    },
    findOneBy: async (entity, { id }) => {
      assert.equal(entity.name, "ProblemEntity");
      return state.drafts.find(row => row.id === id);
    },
    getRepository: () => repository,
    insert: async (entity, row) => {
      assert(locked);
      if (entity.name === "AiArtifactEntity") return state.artifacts.push(row);
      assert.equal(entity.name, "CreateOperationEntity");
      state.receipts.set(row.operationId, row);
    },
    createQueryBuilder: () => ({
      where() {
        return this;
      },
      andWhere() {
        return this;
      },
      getMany: async () => state.artifacts
    })
  };
  const db = {
    manager,
    getRepository: entity => (entity.name === "UserEntity" ? { findOneBy: async () => user } : repository),
    async transaction(_, run) {
      assert(!locked);
      locked = true;
      try {
        return await run(manager);
      } finally {
        locked = false;
      }
    }
  };
  const files = {
    uploadFile: async (id, bytes) => {
      assert(!locked);
      state.bytes.set(id, bytes);
    },
    readObject: async id => {
      assert(!locked);
      return state.bytes.get(id);
    },
    hashStoredObject: async id => {
      assert(!locked);
      const bytes = state.bytes.get(id);
      return { size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
    },
    registerSealedUpload: async () => assert(locked)
  };
  const configuration = { config: async () => state.config, loadKey: async () => key };
  const check = async (_, name) => !state.denied.has(name);
  const access = {
    userHasCreateProblemPermission: async (_, tx, purpose = "ordinary") => {
      assert.equal(purpose, state.createPurpose ?? "ordinary");
      return !state.denied.has("CreateProblem");
    },
    userHasPermission: async (actor, problem, kind) =>
      actor.id === problem.ownerId &&
      !state.denied.has("ViewProblem") &&
      (kind === "View" || (kind === "Modify" && !state.denied.has("EditOwnProblem")))
  };
  const privileges = { userHasPrivilege: check, permissionDecision: check };
  const problems = { findProblemById: async id => state.drafts.find(draft => draft.id === id) };
  const coordinator = new AiJobCoordinator(db, repository, privileges, problems, access, configuration);
  const workflow = Object.assign(Object.create(AiWorkflowService.prototype), {
    db,
    files,
    canDiscuss: async () => !state.denied.has("CreateDiscussion")
  });
  coordinator.registerWorkflow(workflow);
  coordinator.policy = async () => state.policy;
  coordinator.wake = () => {};
  const api = new AiService(repository, access, files, configuration, coordinator, workflow);
  api.urlImports = {
    async read(ownerId, value, signal) {
      state.reads++;
      assert(!locked);
      assert.equal(ownerId, user.id);
      assert.equal(value, problemUrl);
      if (state.read) return state.read(signal);
      return state.page;
    }
  };
  const controller = new AiStartController(null, api);
  const estimate = (data = { problemUrl }, goal = "import", res) => controller.estimate(user, { goal, ...data }, res);
  const confirm = ({ goal, materialHandle, scopeDigest }) => ({
    goal,
    materialHandle,
    scopeDigest,
    expectedOwnerId: user.id,
    clientOperationId: randomUUID()
  });
  const start = body => controller.start(user, body);
  return { user, state, controller, api, db, files, estimate, confirm, start, coordinator };
}

// Run the admitted input through a fresh worker, with only committed objects and rows available.
async function install(t, fixture, { corrupt = false } = {}) {
  const { user, state, db, files } = fixture;
  const saved = state.jobs[0];
  const { engine } = saved.input;
  const { job, service, calls, runner, bodies } = await dataFixture(t, { engine });
  const manager = {
    findOneBy: async () => ({ judgeInfo: {} }),
    update: async (_, id, { judgeInfo }) =>
      Object.assign(
        state.drafts.find(d => d.id === id),
        { judgeInfo }
      )
  };
  service.problems = {
    findProblemById: async id => state.drafts.find(d => d.id === id),
    createProblem: async (actor, type, statement, tags, after, before) => {
      await before(manager);
      assert.equal(actor.id, user.id);
      assert.deepEqual(tags, []);
      assert.deepEqual(statement.problemTagIds, []);
      assert.equal(statement.originalProblem, undefined);
      const draft = { id: 12, type, ownerId: user.id, isPublic: false, statement };
      state.drafts.push(draft);
      await after(draft, manager, { revision: "1" }, work => work());
      return draft;
    }
  };
  Object.assign(service.coordinator, {
    checkpoint: async () => {},
    assertImportAuthorization: async () => user,
    saveInTransaction: async (_, draft, changes) =>
      Object.assign(saved, {
        problemId: changes.problemId,
        state: structuredClone(compactState(draft))
      })
  });
  for (const row of state.artifacts) bodies.set(row.id, { info: row, bytes: state.bytes.get(row.objectUuid) });
  const resume = async () => {
    saved.status = "running";
    saved.runToken = job.runToken;
    saved.input.settings.attemptAt = Date.now();
    Object.assign(job, structuredClone(saved), { status: "running", attempt: 1 });
    runner.run.jobId = job.id;
    if (engine === "graph") {
      job.state.graphDeadline ||= new Date(Date.now() + job.input.task.budget.wallMs).toISOString();
      const root = JSON.parse(bodies.get(job.input.task.source.id).bytes);
      assert.equal(job.input.task.snapshot, aiContractDigest(root));
      assert.equal(root.urlMaterial.statementDigest, job.state.importOrigin.statementDigest);
      await hydrateGraph(job, db, files);
    }
    if (corrupt) {
      job.state.importStatement = structuredClone(job.input.urlMaterial.statement);
      job.state.importStatement.samples[0].outputData = "changed after extraction";
    }
    const run = () => service.executeActions(job, state.config);
    if (engine === "graph") await new GraphRun(runner).run(run);
    else await run();
    await fixture.coordinator.assertJob(job);
    assert.deepEqual(calls, []);
    assert.deepEqual(job.state.completed, ["import"]);
    assert.deepEqual(job.state.importSourceTags, ["sum"]);
  };
  await resume();
  assert.equal(saved.problemId, 12);
  if (engine === "graph") {
    assert(!saved.state.importStatement);
    const { ref } = saved.state.graphLinks.extraction;
    const objectUuid = randomUUID();
    const bytes = bodies.get(ref.id).bytes;
    state.bytes.set(objectUuid, bytes);
    state.artifacts.push({
      ...state.artifacts.find(row => row.role === "statement"),
      ...ref,
      size: String(bytes.length),
      objectUuid
    });
  }
  // Resume the same committed publication after a crash before the step-complete checkpoint.
  await resume();
  assert.equal(state.drafts.length, 1);
  return state.drafts[0];
}

module.exports = { urlAuthoring, problemUrl, snapshot, install };
