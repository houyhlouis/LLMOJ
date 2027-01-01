const assert = require("node:assert/strict");
const { randomUUID, createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { generationFixture } = require("./ai-prompt-replay.fixture.cjs");
const { qualityReceipt } = require("./ai-quality.fixture.cjs");
const { AiWorkflowService } = require("./ai-workflow.service.ts");
const { GraphRun } = require("./graph/engine.ts");
const { NodeRunner } = require("./graph/runner.ts");
const { activeNode } = require("./graph/context.ts");
const { captureTask } = require("./graph/admission.ts");
const { aiJobFeatures } = require("./ai-job-options.ts");
const { logicalKey } = require("./operation/dependencies.ts");
const { saveProofs } = require("./operation/receipts.ts");
const { aiOperationKey } = require("./ai-operation.ts");
const { withAiRuntime } = require("./ai-runtime.ts");
const provider = require("./ai-provider.ts");
const protocol = require("@libreoj/judge-protocol");
const { aiContractDigest: digest } = protocol;
const hash = b => createHash("sha256").update(b).digest("hex");
const ref = bytes => ({ id: randomUUID(), digest: hash(bytes), revision: 1 });
const delay = n => new Promise(resolve => setTimeout(resolve, n));
const execution = () => ({
  contract: protocol.AI_EXECUTION_PROTOCOL_VERSION,
  qualityPolicy: protocol.AI_QUALITY_POLICY_VERSION,
  receiptVersion: protocol.AI_RECEIPT_VERSION,
  attemptId: randomUUID(),
  runtime: { judgeProgram: hash("judge"), arch: "x64", sandboxImage: "offline" },
  startedAt: new Date().toISOString(),
  finishedAt: new Date().toISOString(),
  reuse: { builds: 0, inputs: 0 }
});
const metadata = () => ({
  llm: {
    type: "chat",
    structuredOutput: "json_schema",
    model: "solver",
    baseUrl: "https://example.invalid",
    apiKey: randomUUID()
  },
  search: {}
});
const settings = { jobRequests: 22, concurrentRequests: 12, userDailyTokens: 100000 };
function admission() {
  const source = { id: 8, type: "Traditional", judgeInfo: {}, statements: [{ locale: "en_US", title: "Sum" }] };
  const input = {
    engine: "graph",
    features: aiJobFeatures({}),
    count: 10,
    candidatePreview: true,
    corpusPolicy: "private"
  };
  const stored = new Map();
  const store = {
    stageRoot(_s, _r, value) {
      const bytes = Buffer.from(JSON.stringify(value));
      const handle = ref(bytes);
      stored.set(handle.id, bytes);
      return handle;
    },
    async read(_s, handle) {
      return { bytes: stored.get(handle.id) };
    }
  };
  const scope = { ownerId: 1, jobId: randomUUID() },
    config = metadata();
  const capture = async () => captureTask(store, scope, input, source, config, settings);
  return { scope, input, source, config, stored, store, capture };
}

function memoryRunner(job, source) {
  const bodies = new Map(),
    ops = new Map(),
    proofs = new Map(),
    claims = new Map();
  const db = {
    manager: {
      findOne: async () => null,
      findBy: async (_t, where) => proofs.get(where.operationId) || [],
      createQueryBuilder: () => ({
        select() {
          return this;
        },
        where() {
          return this;
        },
        andWhere() {
          return this;
        },
        getMany: async () => []
      })
    }
  };
  const runner = new NodeRunner(db, {}, job, 10000000, async () => {});
  const save = (draft, bytes, handle = ref(bytes)) => {
    const info = { ...draft, ref: handle };
    bodies.set(handle.id, { info, bytes });
    return info;
  };
  save({ role: "statement" }, Buffer.from(JSON.stringify(source)), job.input.task.source);
  runner.artifacts = {
    put: async (_, draft, bytes) => save(draft, bytes),
    get: async (_, id) => bodies.get(id).info,
    read: async (_, ref) => bodies.get(ref.id)
  };
  runner.workspace = { prepare: async (_, base, entries) => ref(JSON.stringify({ base, entries })) };
  const { EMPTY_HEAD } = require("./operation/job-lock.ts");
  const { AiError } = require("./ai.types.ts");
  let head = job.state.workspace?.digest ?? EMPTY_HEAD;
  runner.operations = {
    enqueue: async (run, plan) => {
      if (run.runToken !== job.runToken || run.jobId !== job.id || run.ownerId !== job.ownerId)
        throw new AiError("JOB_LEASE_LOST");
      const k = logicalKey(plan);
      if (ops.has(k)) return ops.get(k);
      if (plan.workspaceHead !== head) throw new AiError("WORKSPACE_CONFLICT");
      const operation = { ...plan, id: randomUUID(), attempt: 1, fence: "1", logicalKey: k };
      const item = { operation, status: "ready" };
      ops.set(k, item);
      claims.set(operation.id, item);
      return item;
    },
    claim: async (_pool, worker, _duration, eligible, tokens) => {
      const item = claims.get(eligible[0]);
      assert.equal(item.status, "ready");
      assert.equal(tokens.get(eligible[0]), job.runToken);
      item.status = "running";
      return {
        started: true,
        operation: item.operation,
        lease: { ...runner.run, operationId: eligible[0], leaseOwner: worker, fence: "1" }
      };
    },
    start: async () => assert.fail("graph start must be part of claim"),
    complete: async (lease, { output, receipts = [], workspace }) => {
      if (lease.runToken !== job.runToken) throw new AiError("JOB_LEASE_LOST");
      const item = claims.get(lease.operationId);
      assert.equal(item.status, "running");
      for (const edge of item.operation.requires)
        if (edge.upstreamId) {
          const parent = claims.get(edge.upstreamId);
          assert.equal(parent.status, "completed");
          assert.equal(edge.artifact.id, parent.outputArtifactId);
        }
      if (receipts.length) {
        const manager = {
          createQueryBuilder: () => ({
            where() {
              return this;
            },
            andWhere() {
              return this;
            },
            getMany: async () =>
              [...bodies.values()]
                .map(({ info }) => ({
                  ...info,
                  ...info.ref,
                  jobId: job.id,
                  ownerId: job.ownerId,
                  createdAt: new Date(),
                  size: "1",
                  parentIds: { version: 1, refs: info.parents || [] }
                }))
                .filter(row => row.id === output.id)
          }),
          insert: async (_, rows) => proofs.set(lease.operationId, rows)
        };
        await saveProofs(manager, runner.run, item.operation, output, receipts);
      }
      if (workspace) {
        if (item.operation.workspaceHead !== head) throw new AiError("WORKSPACE_CONFLICT");
        head = workspace.digest;
      }
      Object.assign(item, { outputArtifactId: output.id, status: "completed" });
    },
    stop: async (lease, status) => {
      if (claims.get(lease.operationId).status !== "completed") claims.get(lease.operationId).status = status;
    },
    publish: async (_, lease, install) => {
      const saved=await install();
      claims.get(lease.operationId).status = "completed";
      return saved;
    }
  };
  return { runner, ops, bodies, proofs, claims };
}

async function dataFixture(t, options = {}) {
  const legacy = options.engine === "legacy";
  const timed = options.delay;
  const replayRequests = [];
  const f = generationFixture("10", {
    ...aiJobFeatures({}),
    datasetSeeds: 0,
    buildReceipts: 0,
    verificationReceipts: 0,
    sharedQualification: options.shared ? 1 : 0
  });
  const { job, svc, source, plan, quality } = f;
  if (options.authoring) Object.assign(job.input,{authoring:1,allocationMode:"coverage"});
  if (options.protocolType) {
    Object.assign(plan, {
      ...(options.protocolType === "Communication" && {communicationMode:"run-twice"}),
      protocolInputFormat: "Two hidden integers",
      protocolDescription: "Communicate their sum using the specified protocol."
    });
  }
  const { config, store } = admission();
  const scope = { ownerId: 1, jobId: randomUUID() };
  source.id = 8;
  source.ownerId = 1;
  source.judgeInfo.hiddenSamples = [];
  Object.assign(job, {
    action: "testdata",
    ownerId: 1,
    id: scope.jobId,
    runToken: randomUUID(),
    problemId: 8,
    status: "running",
    attempt: 1
  });
  Object.assign(job.input, { engine: "graph", candidatePreview: true, corpusPolicy: "private" });
  job.input.task = captureTask(store, scope, job.input, source, config, settings);
  job.input.policy = job.input.task.policy;
  job.input.policy.execution = "judges";
  job.state.graphDeadline = new Date(Date.now() + 120000).toISOString();
  const memory = memoryRunner(job, source);
  const { runner } = memory;
  let graph = new GraphRun(runner);
  if (legacy) job.input.engine = "legacy";
  if (options.local) {
    job.input.policy.execution = "local";
    job.state.graphLocal = 1;
  }
  if (options.shared) {
    job.state.sharedQualificationOffset = 7777;
    job.state.workflow = {
      ...require("./ai-workflow-state.ts").workflowState(job.state),
      contract: { available: [protocol.AI_RUNNER_CAPABILITIES], status: "verified" }
    };
  }
  const service = svc.services.workflow;
  for (const method of ["compileArtifact", "qualifyCandidate", "runGenerationSandbox"])
    service[method] = AiWorkflowService.prototype[method];
  const directory = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "graph-job-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const calls = [],
    starts = [],
    ends = [],
    checks = [];
  const old = provider.generateText;
  t.after(() => (provider.generateText = old));
  provider.generateText = async (_, system, prompt) => {
    const name =
      activeNode.getStore()?.operation.node ||
      (prompt.startsWith("Design a test-data plan") || prompt.startsWith("Correct the rejected initial plan")
        ? "turn.plan"
        : prompt.startsWith("Independently analyze")
          ? "turn.quality-plan"
          : "turn." + prompt.match(/^(?:Generate|Repair) ONLY ([\w-]+)\.cpp/)?.[1]);
    starts.push(name);
    calls.push({ name, system, prompt });
    await delay(timed ? timed(prompt) : name === "turn.quality-plan" || name.endsWith("challenge-1") ? 25 : 2);
    ends.push(name);
    if (name === "turn.plan") return options.initialPlan?.(plan,prompt) ?? JSON.stringify(plan);
    if (name === "turn.quality-plan") return options.qualityPlan?.() ?? JSON.stringify(quality);
    const answer = options.program?.(name, prompt);
    if (answer) return answer;
    if (options.rejectRole?.(name)) return "no program";
    return "int main(){/* " + (options.engine ? prompt.split(".cpp")[0] : name) + " */return 0;}";
  };
  let final;
  const result = req => ({
    operation: { key: aiOperationKey(job.id, req), origin: "judge", result: "new" },
    execution: execution(),
    validation: { profiles: digest(req.profiles), samplesPassed: 1, sampleInputsPassed: 1 }
  });
  service.execution = {
    mode: () => (options.local ? "local" : "judges"),
    outputDirectory: () => directory,
    replay: async (_, req) => {
      replayRequests.push(JSON.parse(JSON.stringify(req)));
      const role = req.replay.role;
      starts.push("build." + role);
      await delay(2);
      ends.push("build." + role);
      const run = options.compile?.(role, req.replay.programs[role]) ?? { outcome: "passed", summary: "ok" };
      return { ...result(req), replay: { runs: [run] } };
    },
    run: async (_, req) => {
      checks.push(JSON.parse(JSON.stringify(req)));
      const r = result(req);
      if (req.operation === "qualify") {
        starts.push("check." + req.quality.challenges[0].id);
        return {
          ...r,
          qualification: {
            fuzzPassed: req.quality.fuzzCases.length,
            candidates: req.quality.challenges.map(c => c.id),
            ...(req.sharedQualification && { sharedQualification: 1, cohort: digest(req.quality.fuzzCases) }),
            baselines: [],
            ...options.qualification?.(req)
          }
        };
      }
      const output = legacy
        ? directory
        : path.join(directory, activeNode.getStore().operation.id, ...(options.local ? [job.id] : []));
      fs.mkdirSync(output, { recursive: true });
      const files = [],
        corpus = req.cases.map(({ subtask, seed }, i) => {
          const side = suffix => {
            const name = i + 1 + suffix,
              bytes = Buffer.from(String(i + 1) + "\n");
            files.push(name);
            fs.writeFileSync(path.join(output, name), bytes);
            return { sha256: hash(bytes), size: bytes.length };
          };
          return {
            index: i + 1,
            subtask,
            scenarioIndex: seed,
            origin: "generated",
            input: side(".in"),
            output: side(".out")
          };
        });
      Object.assign(r.validation, {
        ...(protocol.needsSelfEvalProbe(req) && { selfEvalProfiles: digest(protocol.selfEvalProfiles(req.profiles)) }),
        boundariesPassed: req.boundaryCases.length,
        boundaryDigest: digest(req.boundaryCases),
        inputsPassed: req.cases.length,
        ...(req.quality
          ? { quality: qualityReceipt(req) }
          : {
              protocolCasesPassed: req.cases.length,
              protocolSamplesPassed: req.protocolSamples.length,
              sampleInputsPassed: req.protocolSamples.length,
              samplesPassed: 0
            })
      });
      final = { ...r, directory: output, files, corpus };
      return final;
    }
  };
  service.coordinator.assertJob = async () => ({ id: 1 });
  service.coordinator.saveGraph = async () => {};
  service.publisher.assertSnapshot = async () => ({ id: 1 });
  let sealed = 0,
    installs = 0;
  service.manifests = {
    baseline: async () => hash("baseline"),
    stage: async (_job, _p, _s, _b, info, sources, _evidence, _progress, describe) => {
      if (!legacy) assert.equal(activeNode.getStore().operation.kind, "seal");
      if(options.inspectInstallation)options.inspectInstallation(info,sources);
      else assert.equal(info.subtasks[0].testcases.length, 10);
      assert.equal(sources.filter(s => s.filename.endsWith(".in")).length, 10);
      sealed++;
      const id = randomUUID();
      if (!legacy)
        _job.state.graphSealed = { id, base: _b, digest: hash(id), operationId: activeNode.getStore().operation.id };
      describe?.(id);
      return id;
    },
    finish: async () => {
      if (legacy) installs++;
      if (activeNode.getStore())
        await graph.install({}, async () => {
          installs++;
        });
    }
  };
  const problem = { type: "Traditional", id: 8 };
  const run = () =>
    withAiRuntime({ ownerId: 1, claimResponse: async () => {}, admit: async () => {}, record: async () => {} }, () =>
      legacy
        ? service.testdata(job, { id: 1 }, problem, config, source, 0, 100)
        : graph.run(() => service.testdata(job, { id: 1 }, problem, config, source, 0, 100))
    );
  return {
    ...memory,
    service,config,source,
    replayRequests,
    run,
    calls,
    checks,
    job,
    graph,
    starts,
    ends,
    final: () => final,
    restart: state => {
      job.state = state;
      graph = new GraphRun(runner);
      return run();
    },
    counts: () => [sealed, installs]
  };
}

module.exports = { dataFixture, admission, metadata, settings, execution, hash };
