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
  assert.deepEqual(result.estimatedGenerations, { min: 13, max: 17 });
  assert.equal(result.phases.find(v => v.action === "translate").model, "tagger");
  assert.equal(result.phases.find(v => v.action === "testdata.oracle").model, "reasoner");
  const metadata = await svc.importPreflight(user, { ...input, workflow: "metadata_only" });
  assert.deepEqual(metadata.estimatedGenerations, { min: 4, max: 4 });
  assert.equal(metadata.expectedCases, 0);
  config.search.apiKey = "fixture";
  config.sourcePolicy = "required";
  svc.validateAttachmentToken = async (owner, token) => {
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
    if (mode !== "regenerate") assert.deepEqual(preview.newGenerations, { min: n, max: n });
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
