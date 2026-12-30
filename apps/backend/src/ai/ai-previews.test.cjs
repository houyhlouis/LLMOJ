const assert = require("node:assert/strict");
const { test } = require("node:test");
const { generationFixture, services } = require("./ai-prompt-replay.fixture.cjs");
const { AiWorkflowService } = require("./ai-workflow.service.ts");
const { aiJobFeatures } = require("./ai-job-options.ts");
const { verifiedIndependentSources } = require("./ai-dependency-receipts.ts");
const {
  aiContractDigest,
  AI_EXECUTION_PROTOCOL_VERSION,
  AI_RECEIPT_VERSION,
  AI_QUALITY_POLICY_VERSION
} = require("@libreoj/judge-protocol");

test("import preflight shares start authorization and estimates each logical role without queueing or spending", async () => {
  const svc = services();
  const user = { id: 5 };
  const privileges = [];
  svc.requirePrivilege = async (actor, privilege) => {
    assert.equal(actor, user);
    privileges.push(privilege);
  };
  svc.problemAccess = { userHasCreateProblemPermission: async () => true };
  const config = {
    llm: { model: "reasoner", apiKey: "fixture" },
    search: {},
    modelPolicies: { metadata: { model: "tagger" } }
  };
  svc.config = async () => config;
  svc.enqueue = svc.recordAiAudit = svc.wake = () => assert.fail("preview wrote a job");
  const input = { action: "import", markdown: "# Addition", count: 300 };
  const result = await svc.importPreflight(user, input);
  assert.equal(privileges.length, 3);
  assert.deepEqual(result.sources, { kind: "markdown", attachment: false });
  assert.equal(result.searchPolicy, "off");
  assert.equal(result.expectedCases, 300);
  const estimate = result.estimatedGenerations;
  assert.deepEqual(estimate.ordinary, { min: 9, max: 16 });
  assert.deepEqual(estimate.contingent, { min: 0, max: 6 });
  assert.equal(estimate.maximum, 22);
  assert.equal(estimate.min, estimate.ordinary.min);
  assert.equal(estimate.max, estimate.maximum);
  assert(estimate.contingencies.some(item => item.step === "testdata.checker" && item.max === 1));
  assert(estimate.contingencies.some(item => item.step === "testdata.compiler-fix" && item.max === 3));
  assert.equal(result.phases.find(v => v.action === "translate").model, "tagger");
  assert.equal(result.phases.find(v => v.action === "testdata.oracle").model, "reasoner");
  const metadata = await svc.importPreflight(user, { ...input, workflow: "metadata_only" });
  assert.deepEqual(metadata.estimatedGenerations, {
    min: 3, max: 4, ordinary: { min: 3, max: 4 }, contingent: { min: 0, max: 0 }, maximum: 4, contingencies: []
  });
  assert.equal(metadata.expectedCases, 0);
  config.search.apiKey = "fixture";
  config.sourcePolicy = "required";
  svc.validateAttachmentToken = () => ({ uuid: "upload", expires: Date.now() + 60000 });
  svc.files = { previewAiUpload: async () => {} };
  svc.reviewAttachment = async (owner, {attachmentToken:token}) => {
    assert.equal(owner, user);
    assert.equal(token, "attached");
  };
  const photo = await svc.importPreflight(user, {
    ...input,
    image: "data:image/png;base64,YQ==",
    workflow: "qualify_first",
    attachmentToken: "attached"
  });
  assert.deepEqual(photo.sources, { kind: "photo", attachment: true });
  assert(
    photo.phases.findIndex(v => v.action === "source") < photo.phases.findIndex(v => v.action === "testdata.plan")
  );
  assert.equal(photo.searchPolicy, "required");
  svc.problemAccess.userHasCreateProblemPermission = async () => false;
  await assert.rejects(svc.importPreflight(user, input), /PERMISSION_DENIED/);
  await assert.rejects(svc.start(user, input), /PERMISSION_DENIED/);
});

test("an uploaded metadata job covers its chosen steps and both gates refuse undersized combined plans", async t => {
  const { svc, user, state } = require("./ai-attachment.fixture.cjs").fixture(t);
  const input = { action: "import", markdown: "Read an integer and print its square.", workflow: "metadata_only" };
  const config = await svc.config();
  svc.config = async () => config;
  const staged = new Map();
  svc.files.uploadFile = async (id, bytes) => staged.set(id, bytes);
  svc.files.readObject = async id => staged.get(id);
  svc.loadKey = async () => svc.key;
  svc.previewScope = async () => ({ unavailable: [] });
  const view = await svc.estimateAuthoring(user, { ...input, stageMaterial: true });
  assert.equal(view.estimatedGenerations.ordinary.max, 4);
  await svc.start(user, {
    action: input.action,
    workflow: input.workflow,
    materialHandle: view.materialHandle,
    scopeDigest: view.scopeDigest
  });
  const budget = state.enqueued[0].settings.workflowBudget;
  assert.equal(budget.task, "metadata");
  assert(budget.limits.turns >= 4);
  const refuse = async request => {
    await assert.rejects(svc.estimateAuthoring(user, request), /AI_BUDGET_EXCEEDED/);
    await assert.rejects(svc.start(user, request), /AI_BUDGET_EXCEEDED/);
    assert.equal(state.enqueued.length, 1);
  };
  config.workflowLimits = { metadata: { turns: 3 }, complete: { turns: 4 } };
  await refuse(input);
  await svc.importPreflight(user, { ...input, metadataSteps: ["tags", "difficulty"] });
  await refuse({ ...input, workflow: "default" });
  config.search = { type: "tavily", baseUrl: "https://search.example", apiKey: "fixture" };
  config.workflowLimits.metadata = { toolCalls: 7 };
  await refuse(input);
  config.workflowLimits.metadata = { turns: 7 };
  await refuse(input);
  config.workflowLimits.metadata = { turns: 8, toolCalls: 8 };
  await svc.start(user, input);
  const searched = state.enqueued[1].settings.workflowBudget;
  assert.equal(searched.limits.turns, 8);
  assert.equal(searched.limits.toolCalls, 8);
});

const execution = arch => ({
  contract: AI_EXECUTION_PROTOCOL_VERSION,
  qualityPolicy: AI_QUALITY_POLICY_VERSION,
  receiptVersion: AI_RECEIPT_VERSION,
  attemptId: require("node:crypto").randomUUID(),
  runtime: { judgeProgram: "0".repeat(64), sandboxImage: "one", arch },
  startedAt: new Date().toISOString(),
  finishedAt: new Date().toISOString(),
  reuse: { builds: 0, inputs: 0 }
});

test("versioned retry receipts keep independent source, re-admit for a changed architecture and repeat every qualification", async () => {
  const f = generationFixture("10", { ...aiJobFeatures({}), dependencyReceipts: 1 });
  const { job, svc, run } = f;
  job.action = "testdata";
  job.status = "failed";
  job.revision = 5;
  const builds = [],
    qualifications = [];
  let arch = "x64";
  svc.compileArtifact = AiWorkflowService.prototype.compileArtifact;
  svc.qualifyCandidate = AiWorkflowService.prototype.qualifyCandidate;
  svc.execution = {
    mode: () => "local",
    replay: async (_job, req) => {
      builds.push(req.replay.role);
      return {
        execution: execution(arch),
        validation: { profiles: aiContractDigest(req.profiles) },
        replay: { runs: [{ outcome: "passed", summary: "ok" }] }
      };
    }
  };
  svc.runSandbox = async (_job, req) => {
    assert.equal(req.operation, "qualify");
    const ids = req.quality.challenges.map(c => c.id);
    qualifications.push(...ids);
    return {
      execution: execution(arch),
      validation: { samplesPassed: 1, sampleInputsPassed: 1 },
      qualification: { fuzzPassed: 64, candidates: ids, baselines: [] }
    };
  };
  assert.equal((await run()).length, 10);
  job.step = "testdata.validate-samples";
  job.error = "sample mismatch";
  const initial = structuredClone(job.state);
  assert(verifiedIndependentSources(job));
  for (const [mode, n] of [
    ["validate-samples", 0],
    ["std", 1],
    ["regenerate", 9]
  ]) {
    job.state = structuredClone(initial);
    Object.assign(job, { step: "testdata.validate-samples", error: "sample mismatch" });
    job.state.workflow.blocking = { kind: "qualification_failed" };
    const before = structuredClone(job);
    const preview = svc.previewRetryState(job, mode);
    assert.deepEqual(job, before);
    assert(preview.newGenerations.min <= n && preview.newGenerations.max >= n, JSON.stringify(preview));
    if (mode !== "regenerate") {
      assert.deepEqual(preview.newGenerations.ordinary, { min: n, max: n });
      assert.deepEqual(preview.newGenerations.contingent, { min: 0, max: 3 });
      assert.equal(preview.newGenerations.maximum, n + 3);
      assert.equal(preview.newGenerations.max, n + 3);
    }
    job.state = svc.retryState(job, mode);
    if (mode === "std") {
      assert.equal(job.state.stdCode, undefined);
      assert.deepEqual(job.state.dependencies.qualifications, {});
      assert.equal(job.state.dependencies.publication, undefined);
      assert.deepEqual(job.state.qualityArtifacts, initial.qualityArtifacts);
    }
    if (mode === "std") job.state.generationFailure = "SAMPLE_MISMATCH: PRIVATE_RETRY_INPUT.in";
    builds.length = 0;
    qualifications.length = 0;
    arch = "arm64";
    const calls = await run();
    assert.equal(calls.length, n);
    if (mode === "std") {
      assert.deepEqual(
        calls.map(c => c.role),
        ["std"]
      );
      assert.match(calls[0].prompt, /SAMPLE_MISMATCH/);
      assert.doesNotMatch(calls[0].prompt, /PRIVATE_RETRY_INPUT/);
    }
    assert.equal(qualifications.length, 2);
    assert(builds.includes("std") && builds.includes("validator"));
    assert.notEqual(initial.dependencies.builds.validator, job.state.dependencies.builds.validator);
  }
  for (const mutate of [
    s => {
      delete s.dependencies;
    },
    s => {
      s.dependencies.version = 2;
    },
    s => {
      s.dependencies.sources.validator = "a".repeat(64);
    },
    s => {
      s.validatorCode += " // changed";
    },
    s => {
      s.testdataSnapshotHash = "changed statement";
    },
    s => {
      s.plan.caseSensitive = !s.plan.caseSensitive;
    }
  ]) {
    job.state = structuredClone(initial);
    mutate(job.state);
    job.error = "sample mismatch";
    job.step = "testdata.validate-samples";
    assert.equal(verifiedIndependentSources(job), false);
    const next = svc.retryState(job, "std");
    assert.equal(next.validatorCode, undefined);
    assert.equal(next.qualityArtifacts, undefined);
  }
});

test("admission and preflight stop before queuing without a model or required search", async () => {
  const svc = services();
  svc.requirePrivilege = async () => {};
  svc.problemAccess = { userHasCreateProblemPermission: async () => true };
  svc.enqueue = svc.recordAiAudit = svc.wake = svc.model = () => assert.fail("invalid task admitted");
  const config = { llm: {}, search: {}, sourcePolicy: "required" };
  svc.config = async () => config;
  const input = { action: "import", markdown: "problem" };
  const user = { id: 1 };
  for (const [llm, error] of [
    [{ model: "text" }, /LLM_NOT_CONFIGURED/],
    [{ apiKey: require("node:crypto").randomUUID() }, /LLM_NOT_CONFIGURED/],
    [{ model: "text", apiKey: require("node:crypto").randomUUID() }, /SEARCH_NOT_CONFIGURED/]
  ]) {
    config.llm = llm;
    await assert.rejects(svc.importPreflight(user, input), error);
    await assert.rejects(svc.start(user, input), error);
    assert.throws(() => svc.previewRetryState({ action: "import", input, state: {} }, undefined, undefined, undefined, config), error);
  }
});

test("retry selection reuses published work and respects field and program budgets", async () => {
  const { job, svc, run, source } = generationFixture("10", aiJobFeatures({}));
  Object.assign(job, { status: "failed", action: "testdata", step: "testdata.validate-samples", error: "sample mismatch" });
  await run();
  const state = job.state;
  const preview = mode => svc.previewRetryState(job, mode, mode === "repair" ? "std" : undefined, source);
  state.testdataManifestId = "pending";
  assert.equal(preview().newGenerations.maximum, 0);
  delete state.testdataManifestId;
  state.repair = { version: 1, automatic: 2, infrastructure: 0, revisions: Array(7).fill({}),
    review: { roles: ["std"], kind: "compile_error", observationId: "kept" } };
  const manual = preview("repair");
  assert.deepEqual(manual.newGenerations.ordinary, { min: 1, max: 1 });
  assert.equal(manual.newGenerations.maximum, 1);
  assert(manual.repeats.some(item => item.step === "testdata.compiler-fix" && item.reason === "owner_requested"));
  assert.equal(preview().newGenerations.maximum, 1);
  state.repair.automatic = 3;
  state.planRepair = { status: "accepted", spent: 1, limit: 1 };
  assert.equal(preview("regenerate").newGenerations.contingent.max, 0);
  delete state.stdCode;
  const reference = preview();
  assert.deepEqual(reference.newGenerations, {
    min: 0, max: 1, ordinary: { min: 0, max: 0 }, contingent: { min: 0, max: 1 },
    maximum: 1, contingencies: [{ step: "testdata.std", max: 1 }]
  });
  state.qualityArtifacts.challenges.shift();
  assert.deepEqual(preview().newGenerations.ordinary, { min: 1, max: 1 });
  delete state.testdataSnapshotHash;
  assert(preview().newGenerations.ordinary.min >= 8, "unbound programs will be discarded before compilation");
});

test("retrying a tutorial compares the current snapshot, published languages and pending correction", async () => {
  const { job, svc, source } = generationFixture("10", aiJobFeatures({}));
  job.action = "tutorial";
  job.state.tutorialContents = { zh_CN: "相加", en_US: "Add" };
  const preview = () => svc.previewRetryState(job, undefined, undefined, source);
  assert.equal(preview().newGenerations.maximum, 1);
  job.state.tutorialSnapshotHash = svc.problemSnapshotFingerprint(source);
  assert.equal(preview().newGenerations.maximum, 0);
  job.state.discussionIds = { zh_CN: 1, en_US: 2 };
  job.state.tutorialCorrection = true;
  job.state.stdCode = "int main(){}";
  assert.equal(preview().newGenerations.maximum, 1);
  assert(preview().repeats.some(item => item.step === "tutorial.correct"));
  const sha256 = require("./ai-tutorial-binding.ts").sha256Of(job.state.stdCode);
  job.state.tutorialBindings = [{ sha256, locale: "en_US", discussionId: 2 }];
  assert.equal(preview().newGenerations.maximum, 0);
});

test("the locked retry preview reads current settings and never writes a job or reservation", async () => {
  const svc = services();
  const user = { id: 1 };
  const job = { ownerId: 1, id: "job", action: "import", status: "failed", input: { markdown: "task" }, state: { completed: [] } };
  const manager = {
    findOne: async entity => entity.name === "AiJobEntity" ? job : user,
    query: async () => [{ seconds: Date.now() / 1000 }],
    getRepository: () => ({ countBy: async () => 0, findOneBy: async () => null })
  };
  svc.jobs = { findOneBy: async () => job };
  svc.db = { transaction: async (_isolation, work) => work(manager) };
  svc.config = async () => ({ llm: { apiKey: require("node:crypto").randomUUID(), model: "fixture" }, search: {} });
  svc.enqueue = svc.wake = svc.recordAiAudit = svc.model = () => assert.fail("side effect");
  const before = structuredClone(job);
  const preview = await svc.retryPreview(user, job.id);
  assert.equal(preview.newGenerations.maximum, 22);
  assert.deepEqual(job, before);
  await assert.rejects(svc.retryPreview(user, job.id, "std"), /INVALID_RETRY_MODE/);
  job.status = "completed";
  await assert.rejects(svc.retryPreview(user, job.id), /JOB_NOT_FAILED/);
});
