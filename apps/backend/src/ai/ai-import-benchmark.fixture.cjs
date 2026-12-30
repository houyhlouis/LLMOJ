const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { aiContractDigest: digest } = require("@libreoj/judge-protocol");
const { dataFixture, admission, settings } = require("./ai-job-graph.fixture.cjs");
const { captureTask } = require("./graph/admission.ts");
const { withAiRuntime } = require("./ai-runtime.ts");
const { withWorkflowModels } = require("./ai-model-policy.ts");
const provider = require("./ai-provider.ts");
const { tutorialCodeSha } = require("./ai-tutorial-binding.ts");

const markdown =
  "# Addition\n\n## Description\nRead two integers and add them.\n## Input\nTwo integers.\n## Output\nThe sum.\n## Limits and hints\nBoth absolute values are at most 1000000000.\n## Sample Input\n```\n1 2\n```\n## Sample Output\n```\n3\n```\nTime limit: 1000 ms\nMemory limit: 256 MiB";

async function authoring(t, track = "T8", engine = "graph", change = {}) {
  const f = await dataFixture(t, { engine, protocolType: change.protocolType });
  const { job, service, graph, config, source } = f;
  const hash = s => createHash("sha256").update(s).digest("hex");
  const owner = { id: 1 },
    problem = { id: 8, ownerId: 1, isPublic: false, type: "Traditional" };
  const statements = [],
    documents = [],
    edits = [],
    calls = [],
    timing = new Map(),
    catalog = [];
  if (change.protocolType) problem.type = source.type = change.protocolType;
  Object.assign(job, { action: "import", problemId: null });
  Object.assign(job.input, {
    authoring: 1,
    workflow: track === "T1" ? "draft_only" : "default",
    markdown,
    candidatePreview: false,
    problemType: problem.type,
    ...(problem.type === "Communication" && { communicationMode: "run-twice" }),
    ...change.input
  });
  config.sourcePolicy = "off";
  Object.assign(config, change.config);
  if (job.input.urlMaterial) {
    const { importOrigin } = require("./ai-url-material.ts");
    job.state.importOrigin = importOrigin(job.input.urlMaterial);
    job.state.sourceHints = [job.state.importOrigin.canonicalUrl];
  }
  const { store, stored } = admission();
  if (!change.protocolType) {
    job.input.task = captureTask(
      store,
      { ownerId: 1, jobId: job.id },
      job.input,
      undefined,
      config,
      settings,
      job.action
    );
    job.input.policy = job.input.task.policy;
    job.input.policy.execution = "judges";
    for (const key of ["source", "settings"]) {
      const ref = job.input.task[key];
      graph[key] = { ref };
      f.bodies.set(ref.id, { info: { ref, role: key === "source" ? "statement" : key }, bytes: stored.get(ref.id) });
    }
  } else {
    assert.equal(engine, "legacy");
    delete job.input.task;
    delete job.input.policy;
  }
  let draftMs;
  let agreement;
  const stage = service.manifests.stage;
  service.manifests.stage = async (...args) => {
    agreement = args[6].referenceAgreement;
    return stage(...args);
  };
  const manager = {
    findOneBy: async type => {
      if (type.name === "ProblemJudgeInfoEntity") return { judgeInfo: source.judgeInfo };
      if (type.name === "AiTestdataManifestEntity")
        return {
          id: job.state.testdataManifestId,
          jobId: job.id,
          digest: hash("dataset"),
          state: "approved",
          evidence: { referenceAgreement: change.agreement || agreement }
        };
      if (type.name === "AiManifestFileEntity")
        return { sha256: hash(job.state.stdCode), size: job.state.stdCode.length };
      throw Error("unexpected read " + type.name);
    },
    update: async (_type, _id, patch) => Object.assign(source, patch)
  };
  service.db = { manager, getRepository: () => ({ find: async () => [] }) };
  service.execution.release = service.execution.acknowledge = async () => {};
  Object.assign(service.coordinator, {
    checkpoint: async (_, step, progress) => Object.assign(job, { step, progress }),
    assertEvidenceRead: async () => {},
    assertImportAuthorization: async () => owner,
    recordAiAudit: async (_actor, event, record, details) => {
      if (change.editAfterSource && event === "step.complete" && details.step === "source") {
        assert.equal(record.state.workflow.provenance.status, "verified");
        source.statementRevision = "owner-edit";
        source.statements[0].title = "Changed by another editor";
      }
    },
    saveInTransaction: async () => {},
    editable: async () => problem
  });
  Object.assign(service.publisher, {
    snapshot: async () => structuredClone(source),
    lockProblemCommit: async () => ({ problem, user: owner }),
    commitProblem: async (_job, snapshot, work) => {
      if (change.stale) throw Error("PROBLEM_CHANGED_DURING_AI");
      assert.equal(snapshot.statementRevision, source.statementRevision);
      return work(manager, problem, owner);
    },
    applyStatement: async (_job, snapshot, transaction, _problem, patch) => {
      assert.equal(transaction, manager);
      assert.equal(snapshot.statementRevision, source.statementRevision);
      edits.push(Object.keys(patch));
      source.statementRevision = String(1 + edits.length);
      if (patch.localizedContents) source.statements = patch.localizedContents;
      if (patch.problemTagIds) source.tagIds = patch.problemTagIds;
      if (patch.difficulty) source.difficulty = patch.difficulty;
      if (patch.originalProblem) source.originalProblem = problem.originalProblem = patch.originalProblem;
      return source.statementRevision;
    }
  });
  service.problems = {
    createProblem: async (actor, type, value, _tags, after, before) => {
      await before(manager);
      assert.equal(actor, owner);
      assert.equal(type, problem.type);
      if (job.input.urlMaterial) {
        assert(!value.originalProblem);
        assert.deepEqual(value.samples, job.input.urlMaterial.statement.samples);
      }
      statements.push(value);
      Object.assign(source, {
        statements: value.localizedContents,
        samples: value.samples,
        tagIds: [],
        statementRevision: "1",
        isPublic: false
      });
      await after(problem, manager, { revision: "1" }, fn => fn());
      draftMs = performance.now() - start;
      return problem;
    },
    invalidateStatement: async () => {}
  };
  service.problemTags = {
    getAllProblemTags: async () => [{ id: 1 }],
    tagCatalog: async (_tags, tx) => {
      catalog.push(!!tx);
      return [{ id: 1, names: { en_US: "Addition", zh_CN: "加法" } }];
    },
    invalidateProblemTagCaches: async () => {}
  };
  service.discussions = {
    userHasCreateDiscussionPermission: async () => true,
    createDiscussion: async (_actor, _title, content, _problem, after, before) => {
      await before(manager);
      const row = { id: documents.length + 1, content };
      await after(row, manager);
      documents.push(row);
      return row;
    }
  };
  service.manifests.recordTranslation = async () => {};
  service.publications = async () =>
    new Map([[job.id, { reference: hash(job.state.stdCode), publication: { state: "active", activated: 10 } }]]);
  const originalSearch = provider.searchWeb;
  const url = "https://example.org/problems/456";
  const core = "Read two integers and add them.",
    domain = "Both absolute values are at most 1000000000.";
  const searches = [];
  provider.searchWeb = async (_cfg, q) => {
    searches.push(q);
    return JSON.stringify({ results: [{ url, title: "Addition", content: core + " " + domain }] });
  };
  const original = provider.generateText;
  provider.generateText = async (cfg, system, prompt) => {
    const replies = [
      ["Identify candidate original", "source.review", { candidates: [{ url, title: "Addition" }], queries: [] }],
      [
        "Independently verify this candidate",
        "source.verify",
        {
          sameProblem: !change.conflict,
          pageType: "problem",
          matches: [
            { aspect: "core", quote: core },
            { aspect: "constraints", quote: domain }
          ],
          contradictions: change.conflict ? ["Conflicting constraints"] : [],
          originalTitle: "Addition"
        }
      ],
      [
        "Translate the statement",
        "translate",
        {
          locale: "zh_CN",
          title: "相加",
          description: "读取两个整数并相加。",
          input: "两个整数。",
          output: "它们的和。",
          limitsAndHints: "绝对值至多十亿。"
        }
      ],
      [
        "Write a rigorous",
        "tutorial",
        {
          text: "Add in 64 bits to cover the range. Constant time and space.\n<!-- REFERENCE SOLUTION -->",
          algorithm: "64-bit addition",
          complexity: "O(1)"
        }
      ],
      [
        "Translate this accepted",
        "tutorial.translate",
        { text: "用 64 位整数相加，时间和空间均为常数。\n<!-- REFERENCE SOLUTION -->" }
      ],
      ["Classify the algorithms", "tags", { tags: [{ id: 1, en_US: "Addition", zh_CN: "加法" }] }],
      ["Estimate Codeforces", "difficulty", { difficulty: 1200 }]
    ];
    const reply = replies.find(([prefix]) => prompt.startsWith(prefix));
    if (!reply) return original(cfg, system, prompt);
    const [, role, value] = reply;
    if (role === "tutorial.translate") assert(prompt.includes("Add in 64 bits"));
    if (engine === "graph" && role === "difficulty" && !change.agreement) assert(prompt.includes("64-bit addition"));
    calls.push({ role, bytes: Buffer.byteLength(prompt + system) });
    const interval = { start: performance.now() };
    timing.set(role, interval);
    await new Promise(resolve => setTimeout(resolve, 8));
    interval.end = performance.now();
    return JSON.stringify(value);
  };
  const start = performance.now();
  try {
    const run = () =>
      withWorkflowModels(
        job,
        config,
        async () => {},
        () => service.executeActions(job, config)
      );
    await withAiRuntime(
      { ownerId: 1, claimResponse: async () => {}, admit: async () => {}, record: async () => {} },
      () => (engine === "graph" ? graph.run(run) : run())
    );
  } finally {
    provider.generateText = original;
    provider.searchWeb = originalSearch;
    if (change.editAfterSource) {
      assert.equal(f.calls.length, 0);
      assert(!calls.find(c => !c.role.startsWith("source.")));
      assert.equal(documents.length, 0);
      assert.deepEqual(edits, [["originalProblem"]]);
    }
    if (change.conflict) {
      assert.equal(f.calls.length, 0);
      assert.equal(edits.length, 0);
      assert.deepEqual(f.counts(), [0, 0]);
    }
  }
  const elapsedMs = performance.now() - start;
  if (change.checkSource) change.checkSource({ job, searches, calls, source, edits });
  assert.equal(statements.length, 1);
  assert.deepEqual(source.samples, [{ inputData: "1 2\n", outputData: "3\n" }]);
  const total = f.calls.length + calls.length;
  if (track === "T1") {
    assert.equal(total, 0);
    assert.deepEqual(f.counts(), [0, 0]);
    assert.equal(documents.length, 0);
  } else {
    if (change.agreement) {
      assert.deepEqual(documents, []);
      assert(!calls.some(call => call.role.startsWith("tutorial")));
      assert(job.state.warnings.includes("TUTORIAL_REFERENCE_UNAVAILABLE"));
    } else assert.equal(documents.length, 2);
    assert(job.state.completed.includes("tutorial"));
    if (change.protocolType) {
      assert.deepEqual(agreement, { agreed: 0, total: 0 });
      const { tutorialViews } = require("./ai-tutorial-binding.ts");
      const views = tutorialViews(job.state, (await service.publications()).get(job.id));
      assert.deepEqual(
        views.map(v => v.assurance),
        ["data-tested", "data-tested"]
      );
    }
    assert.equal(source.statements.length, 2);
    assert.equal(source.difficulty, 1200);
    assert.deepEqual(source.tagIds, [1]);
    assert.deepEqual(catalog, [false, true]);
    assert.deepEqual(f.counts(), [1, 1]);
    assert(documents.every(d => tutorialCodeSha(d.content, false) === hash(job.state.stdCode.trim())));
    if (engine === "graph") {
      const sourceEdit = change.config?.sourcePolicy === "required" || change.config?.sourcePolicy === "optional";
      assert.equal(edits.length, sourceEdit ? 2 : 1);
      if (sourceEdit) assert.deepEqual(edits[0], ["originalProblem"]);
      if (change.config?.sourcePolicy === "required") {
        assert.equal(source.originalProblem, url);
        const plan = [...f.ops.values()].find(op => op.operation.node === "turn.plan");
        assert(plan.operation.requires.some(edge => edge.artifact.id === graph.links.provenance.ref.id));
        assert(searches.length >= 2);
        assert(!searches.some(q => q.endsWith("editorial algorithm difficulty")));
      }
      assert(timing.get("tags").start < timing.get("translate").end, JSON.stringify([...timing]));
      assert([...f.ops.values()].every(op => op.status === "completed"));
    }
  }
  return {
    track,
    engine,
    generations: total,
    modelInputBytes:
      calls.reduce((n, c) => n + c.bytes, 0) + f.calls.reduce((n, c) => n + Buffer.byteLength(c.system + c.prompt), 0),
    draftMs,
    elapsedMs,
    edits: edits.length,
    discussions: documents.length,
    activations: f.counts()[1]
  };
}
module.exports = { authoring, markdown };
