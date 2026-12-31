const assert = require("node:assert/strict");
const { test } = require("node:test");
const { randomUUID } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { generationFixture } = require("./ai-prompt-replay.fixture.cjs");
const { AiJobCoordinator } = require("./ai-job-coordinator.service.ts");
const { graphContext, activeNode } = require("./graph/context.ts");
const { judgeNode } = require("./graph/judges.ts");
const { compactState } = require("./graph/state.ts");
const { verificationUsage } = require("./graph/accounting.ts");
const { captureTask, admittedConfiguration, engineAtAdmission } = require("./graph/admission.ts");
const { aiOperationKey } = require("./ai-operation.ts");
const { withAiRuntime } = require("./ai-runtime.ts");
const protocol = require("@libreoj/judge-protocol");
const { aiContractDigest: digest } = protocol;
const { dataFixture, admission, metadata, settings, execution, hash } = require("./ai-job-graph.fixture.cjs");

test("admission freezes the engine and private settings, excluding secrets and unsupported contracts", async () => {
  const { input, source, config, stored, scope, store, capture } = admission();
  assert.equal(engineAtAdmission("testdata", ""), "legacy");
  assert.equal(engineAtAdmission("testdata", "graph"), "graph");
  assert.equal(engineAtAdmission("import", "graph"), "graph");
  assert.throws(() => engineAtAdmission("testdata", "unknown"), /UNSUPPORTED/);
  input.task = await capture();
  input.policy = input.task.policy;
  assert.equal(input.task.budget.modelTurns, 22);
  const job = { id: scope.jobId, ownerId: 1, problemId: 8, input, action: "testdata" };
  assert(![...stored.values()].some(body => body.includes(config.llm.apiKey)));
  assert(!JSON.stringify(input).includes(config.llm.apiKey));
  config.llm.model = "updated";
  assert.equal((await admittedConfiguration(store, job, config)).llm.model, "solver");
  await assert.rejects(admittedConfiguration(store, job, metadata()), /BINDING_CHANGED/);
  source.type = "Communication";
  await assert.rejects(capture(), /UNSUPPORTED/);
});

test("progress and stage writes have a constant byte bound with a full workspace", async () => {
  const coordinator = Object.create(AiJobCoordinator.prototype);
  coordinator.assertJob = async () => ({});
  const sizes = [];
  coordinator.jobs = {
    update: async (where, changes) => {
      assert.equal(where.status, "running");
      assert.equal(where.runToken, token);
      assert.deepEqual(Object.keys(changes).sort(), ["progress", "step"]);
      sizes.push(Buffer.byteLength(JSON.stringify([where, changes])));
      return { affected: 1 };
    }
  };
  const token = randomUUID();
  for (const n of [1, 256 * 1024]) {
    const code = "x".repeat(n);
    const job = {
      id: randomUUID(),
      runToken: token,
      progress: 0,
      input: { engine: "graph" },
      state: {
        makeCode: code,
        stdCode: code,
        checkerCode: code,
        validatorCode: code,
        protocolExtraSourceFiles: { "header.h": code },
        repairProposal: { source: code },
        repair: { revisions: [{ diff: { text: code } }] },
        workflow: { stages: [{ stage: code }] },
        qualityArtifacts: { smallMakeCode: code, oracleCode: code, alternatives: [{ code }], challenges: [{ code }] }
      }
    };
    await coordinator.checkpoint(job, "testdata.compile", 25);
    await coordinator.progress(job, "testdata.generate", 61);
    assert(!JSON.stringify(compactState(job)).includes("x".repeat(20)));
  }
  assert.deepEqual(sizes.slice(0, 2), sizes.slice(2));
  assert(Math.max(...sizes) < 300);
});

test("provider and verifier accounting counts physical work once, never credits proof mirrors", () => {
  const row = {
    attemptId: randomUUID(),
    summary: { kind: "operation", counters: { freshBuilds: 3, compilerSteps: 4, programLaunches: 70, comparisons: 64 } }
  };
  const second = { ...row, attemptId: randomUUID() };
  const counts = protocol.storageCounts();
  counts.download = { requests: 2, bytes: 24 };
  const transfer = { id: randomUUID(), summary: { kind: "storage", counts } };
  const total = verificationUsage([row, row, second, { summary: { kind: "proof" } }, transfer, transfer]);
  assert.equal(total.freshBuilds, 6);
  assert.equal(total.launches, 140);
  assert.equal(total.storage.download.bytes, 24);
  assert.equal(verificationUsage([]).launches, null);
});

test("traditional data graph overlaps independent authors and builds, verifies every target and seals once", async t => {
  const f = await dataFixture(t);
  await f.run();
  assert.equal(f.calls.length, 10);
  assert(f.starts.indexOf("build.std") < f.starts.indexOf("turn.make"));
  assert(
    f.starts.indexOf("turn.quality-challenge-1") < f.starts.findIndex(name => name.startsWith("check.")),
    JSON.stringify(f.starts)
  );
  assert.equal(f.checks.filter(req => req.operation === "qualify").length, 2);
  assert.equal(f.checks[2].quality.fuzzCases.length, 64);
  assert.equal(f.job.state.generated.count, 10);
  const kinds = [...f.proofs.values()].flat().map(row => row.kind);
  assert.equal(kinds.filter(k => k === "proof.qualification").length, 2);
  assert.equal(kinds.filter(k => k === "proof.final").length, 1);
  assert.deepEqual(f.counts(), [1, 1]);
  assert.equal(f.job.state.workspace.digest.length, 64);
  const stale = f.runner.plan({
    name: "stale",
    kind: "tool",
    role: "report",
    basis: 1,
    parents: [],
    head: "0".repeat(64)
  });
  await assert.rejects(f.runner.operations.enqueue(f.runner.run, stale), /WORKSPACE_CONFLICT/);
  await assert.rejects(
    f.runner.operations.enqueue({ ...f.runner.run, runToken: randomUUID() }, stale),
    /JOB_LEASE_LOST/
  );
  assert.equal([...f.ops.values()].filter(op => op.status !== "completed").length, 0);
  assert(!JSON.stringify(compactState(f.job)).includes("int main"));
  await f.run();
  assert.deepEqual(f.counts(), [1, 1]);
  assert.equal(f.calls.length, 10);
});

test("a selected solution bypasses reference authorship but still runs full data qualification", async t => {
  const f = await dataFixture(t);
  const code = "int main(){/* selected reference */return 0;}";
  const source = JSON.parse(f.bodies.get(f.job.input.task.source.id).bytes.toString());
  const { stableSnapshot } = require("./graph/state.ts");
  const stored = await f.runner.artifacts.put(
    null,
    { role: "solution", origin: "snapshot", visibility: "holdout" },
    Buffer.from(code)
  );
  f.graph.links["src.std"] = { ref: stored.ref };
  Object.assign(f.job.state, {
    pinnedReference: { id: randomUUID(), digest: stored.ref.digest, revision: 1 },
    testdataSnapshotHash: stableSnapshot(source),
    stdCode: code,
    referenceSource: { kind: "solution", sha256: stored.ref.digest, validated: false }
  });
  await f.run();
  assert(!f.starts.includes("turn.std"));
  assert(f.starts.includes("build.std"));
  assert(f.calls.every(call => !call.prompt.includes("selected reference")));
  assert.equal(f.checks.length, 3);
  assert.equal(f.checks[2].stdCode, code);
  assert.equal(f.checks[2].quality.fuzzCases.length, 64);
  assert.equal(f.job.state.referenceSource.sha256, hash(code));
});

test("a new candidate rechecks only its own preflight and an earlier check cannot retire a completed final result", async t => {
  const f = await dataFixture(t);
  await f.run();
  const first = f.graph.links.final,
    attempt = f.final().execution.attemptId;
  const [preflight, , final] = f.checks;
  assert.deepEqual(f.graph.outdated(), []);
  const check = async req => f.service.execution.run(f.job, req);
  await graphContext.run(f.graph, async () => {
    const other = { ...preflight, cases: preflight.cases.slice(1) };
    await judgeNode(other, () => check(other));
    const saved = await judgeNode(final, async () => assert.fail("paid final repeated"));
    assert.equal(saved.execution.attemptId, attempt);
    assert.deepEqual(f.graph.links.final, first);
    const sibling = f.graph.links["qualified.quality-challenge-1"];
    const role = "quality-challenge-0";
    const code = "int main(){return 7;}";
    f.job.state.qualityArtifacts.challenges[0].code = code;
    await f.service.compileArtifact(f.job, { id: 8, type: "Traditional" }, { judgeInfo: {} }, role, code);
    assert.deepEqual(f.graph.outdated(), [0]);
    await f.service.recheckChanged(
      f.job,
      { id: 8, type: "Traditional" },
      { judgeInfo: {}, samples: [{ inputData: "1 2", outputData: "3" }] },
      metadata()
    );
    assert.deepEqual(f.graph.outdated(), []);
    assert.deepEqual(f.graph.links["qualified.quality-challenge-1"], sibling);
    assert.equal(f.checks.length, 5);
  });
});

test("the real remote dispatch reattaches by the normalized key and never retires other candidates or finals", async () => {
  const { AiExecutionService } = require("./ai-execution.service.ts");
  const { runOperation } = require("./graph/execution-port.ts");
  const service = new AiExecutionService({}, {}, {}, {});
  const job = {
    id: randomUUID(),
    runToken: randomUUID(),
    input: { engine: "graph", policy: { execution: "judges" } },
    state: {}
  };
  const requests = ["generate", "qualify", "qualify"].map((operation, i) => ({
    jobId: job.id,
    operation,
    cases: [{ seq: i }]
  }));
  const rows = requests.map(req => ({
    jobId: job.id,
    operation: req.operation,
    operationKey: aiOperationKey(job.id, req),
    taskId: randomUUID(),
    state: "Complete",
    result: { result: { execution: execution() } }
  }));
  const db = {
    manager: {
      find: async (_entity, { where }) => rows.filter(row => Object.entries(where).every(([k, v]) => row[k] === v))
    }
  };
  service.connection = db;
  service.deferredChecks = new WeakMap();
  service.mode = () => "judges";
  service.workflowRuns = async () => rows;
  service.retire = async () => assert.fail("a sibling was retired");
  service.dispatch = async () => assert.fail("completed run was dispatched again");
  service.collect = async function (_j, request, row) {
    assert.equal(row.operationKey, request.operationKey);
    return {
      execution: row.result.result.execution,
      directory: this.outputDirectory(job.id),
      operation: { key: row.operationKey }
    };
  };
  const nodes = requests.map(() => ({
    lease: { jobId: job.id, runToken: job.runToken },
    operation: { id: randomUUID() }
  }));
  const run = i =>
    activeNode.run(nodes[i], () =>
      runOperation(
        service,
        db,
        job,
        requests[i],
        async () => {},
        async () => {}
      )
    );
  const [first, second] = await Promise.all([run(1), run(2)]);
  const result = await run(0);
  assert.equal(new Set([first.directory, second.directory, result.directory]).size, 3);
  assert.equal(result.execution.attemptId, rows[0].result.result.execution.attemptId);
  assert.equal((await service.workflowRuns()).length, 3);
});

test("a pending response is retrieved under the original binding and a lost POST is never sent twice", async () => {
  const { recoverableResponse } = require("./ai-responses.ts");
  const { journalText } = require("./graph/transport.ts");
  const config = { ...metadata().llm, type: "responses" };
  const node = { operation: { logicalKey: hash("model") } };
  let saved,
    posts = 0,
    polls = 0;
  const runtime = {
    ownerId: 1,
    record: async () => {},
    admit: async () => {},
    claimResponse: async (key, value) => {
      assert.equal(key, node.operation.logicalKey);
      assert.equal(value.lifecycle, "prepared");
      saved = structuredClone(value);
      return { checkpoint: structuredClone(value), created: true };
    },
    saveResponse: async (key, value) => {
      assert.equal(key, node.operation.logicalKey);
      saved = structuredClone(value);
    },
    loadResponse: async () => structuredClone(saved),
    nextResponseAttempt: async () => 1
  };
  const send = async suffix => {
    if (!suffix) {
      posts++;
      assert.equal(saved.lifecycle, "prepared");
      saved.lifecycle = "dispatching";
      throw new Error("connection disappeared");
    }
    polls++;
    assert.equal(suffix, "/saved_handle");
    return { id: "saved_handle", status: "completed", text: "done" };
  };
  const { dispatch } = require("./ai-model-dispatch.ts");
  const turn = (binding = config) =>
    dispatch.run({ operationKey: node.operation.logicalKey }, () =>
      activeNode.run(node, () =>
        withAiRuntime(runtime, () =>
          journalText(async () => (await recoverableResponse(binding, {}, send, { pollMs: 1 })).text)
        )
      )
    );
  await assert.rejects(turn(), /ACKNOWLEDGEMENT_UNKNOWN/);
  await assert.rejects(turn(), /ACKNOWLEDGEMENT_UNKNOWN/);
  saved.lifecycle = "pending";
  saved.responseId = "saved_handle";
  await assert.rejects(turn({ ...config, apiKey: randomUUID() }), /BINDING_CHANGED/);
  assert.equal(await turn(), "done");
  assert.deepEqual([posts, polls], [1, 1]);
});

test("missing and corrupted execution evidence reverify the affected build without charging an author", async t => {
  const f = await dataFixture(t);
  await f.run();
  const role = "std",
    original = f.graph.links["build.std"];
  const build = () =>
    graphContext.run(f.graph, () =>
      f.service.compileArtifact(
        f.job,
        { type: "Traditional", id: 8 },
        { judgeInfo: { timeLimit: 1000, memoryLimit: 256, fileIo: null } },
        role,
        f.job.state.stdCode
      )
    );
  await build();
  assert.deepEqual(f.graph.links["build.std"], original);
  const saved = f.proofs.get(original.operationId);
  f.proofs.delete(original.operationId);
  await build();
  assert.notEqual(f.graph.links["build.std"].operationId, original.operationId);
  saved[0].basisDigest = hash("bad proof");
  f.proofs.set(original.operationId, saved);
  await build();
  assert.equal(f.starts.filter(key => key === "build.std").length, 3);
  assert.equal(f.calls.length, 10);
  assert.deepEqual(f.graph.outdated(), [0, 1]);
});

test("the serial and graph paths send the same multiset of model instructions", async t => {
  const graph = await dataFixture(t);
  await graph.run();
  const legacy = generationFixture("10", graph.job.input.features);
  legacy.source.id = 8;
  legacy.source.ownerId = 1;
  legacy.source.judgeInfo.hiddenSamples = [];
  legacy.job.input.corpusPolicy = graph.job.input.corpusPolicy;
  const serial = await legacy.run();
  // Each job has fresh opaque target IDs. Compare their uses by target ordinal.
  const messages = (calls, job) =>
    calls
      .map(({ system, prompt }) => {
        for (const [i, target] of job.state.qualityPlan.targets.entries())
          prompt = prompt.replaceAll(target.id, "target-" + i);
        return digest([system, prompt]);
      })
      .sort();
  assert.deepEqual(messages(graph.calls, graph.job), messages(serial, legacy.job));
});

test("a stop after sealing resumes the original manifest without reading the scratch directory", async t => {
  const f = await dataFixture(t);
  const done = f.runner.operations.complete;
  let interrupted = false;
  f.runner.operations.complete = async (lease, result) => {
    if (!interrupted && f.claims.get(lease.operationId).operation.kind === "seal") {
      interrupted = true;
      throw Error("after sealing");
    }
    return done(lease, result);
  };
  await assert.rejects(f.run(), /after sealing/);
  const manifest = f.job.state.testdataManifestId;
  assert.equal(manifest, f.job.state.graphSealed.id);
  assert.deepEqual(f.counts(), [1, 0]);
  fs.rmSync(f.final().directory, { recursive: true, force: true });
  await f.run();
  assert.equal(f.job.state.testdataManifestId, manifest);
  assert.deepEqual(f.counts(), [1, 1]);
  assert.equal(f.checks.length, 3);
  assert.equal(f.calls.length, 10);
});

test("a rejected first plan stays rejected on recovery and only an authorized retry buys a replacement", async t => {
  let calls = 0;
  const fixture = await dataFixture(t, { initialPlan: () => ++calls === 1 ? "{bad" : null });
  await assert.rejects(fixture.run());
  const { job, service } = fixture;
  const rejected = job.state.graphRejectedTurns.plan;
  assert.equal(rejected, job.state.graphLinks["turn.plan"].ref.id);
  await assert.rejects(fixture.restart(structuredClone(job.state)));
  assert.equal(calls, 1);
  const next = service.retryState({ ...job, status: "failed", error: "INVALID_MODEL_JSON" });
  assert.equal(next.graphRejectedTurns, undefined);
  await fixture.restart(next);
  assert.equal(calls, 2);
  assert.notEqual(job.state.graphLinks["turn.plan"].ref.id, rejected);
  assert.deepEqual(fixture.counts(), [1, 1]);
});

test("an expired candidate replaces its missing physical final and keeps the accepted predecessors", async t => {
  const f = await dataFixture(t);
  const finish = f.service.manifests.finish;
  f.service.manifests.finish = async () => { throw new Error("CANDIDATE_EXPIRED"); };
  await assert.rejects(f.run(), /CANDIDATE_EXPIRED/);
  f.service.manifests.finish = finish;
  const prior = f.job.state.graphLinks.final.operationId;
  const purchases = f.calls.length;
  const checks = f.checks.length;
  fs.rmSync(f.final().directory, { recursive: true, force: true });
  const next = f.service.retryState({ ...f.job, status: "failed", error: "CANDIDATE_EXPIRED", revision: 42 });
  await f.restart(next);
  assert.notEqual(f.job.state.graphLinks.final.operationId, prior);
  assert.equal(f.calls.length, purchases);
  assert.equal(f.checks.length, checks + 1);
  assert.deepEqual(f.counts(), [2, 1]);
});

test("invalid quality JSON rotates only the rejected turn, preserving the first plan and independent authors", async t => {
  let calls = 0;
  const f = await dataFixture(t, { qualityPlan: () => ++calls === 1 ? "{" : undefined });
  await assert.rejects(f.run(), /INVALID_MODEL_JSON/);
  const next = f.service.retryState({ ...f.job, status: "failed", error: "INVALID_MODEL_JSON" });
  await f.restart(next);
  assert.equal(calls, 2);
  assert.equal(f.calls.filter(c => c.name === "turn.plan").length, 1);
  assert.equal(f.calls.filter(c => c.name === "turn.std").length, 1);
});

for (const invalid of [{ unexpected: true }, { correctAlgorithms: ["same", "same"], targets: [] }]) {
  test("quality rejection survives recovery until confirmed retry for " + Object.keys(invalid)[0], async t => {
    let calls = 0;
    const f = await dataFixture(t, { qualityPlan: () => ++calls === 1 ? JSON.stringify(invalid) : undefined });
    await assert.rejects(f.run(), /INVALID_AI_QUALITY_PLAN/);
    const turn = f.job.state.graphLinks["turn.quality-plan"].ref.id;
    assert.equal(f.job.state.graphRejectedTurns["quality-plan"], turn);
    await assert.rejects(f.restart(structuredClone(f.job.state)));
    assert.equal(calls, 1);
    await f.restart(f.service.retryState({ ...f.job, status: "failed", error: "INVALID_AI_QUALITY_PLAN" }));
    assert.equal(calls, 2);
    assert.notEqual(f.job.state.graphLinks["turn.quality-plan"].ref.id, turn);
    assert.equal(f.calls.filter(c => c.name === "turn.plan").length, 1);
    assert.equal(f.calls.filter(c => c.name === "turn.std").length, 1);
  });
}

test("an invalid program buys a new answer only for its rejected role", async t => {
  let turns = 0;
  const f = await dataFixture(t, { rejectRole: name => name === "turn.make" && ++turns === 1 });
  await assert.rejects(f.run(), /INVALID_GENERATED_CODE/);
  const next = f.service.retryState({ ...f.job, status: "failed", error: "INVALID_GENERATED_CODE" });
  await f.restart(next);
  assert.equal(turns, 2);
  assert.equal(f.calls.filter(c => c.name === "turn.plan").length, 1);
  assert.equal(f.calls.filter(c => c.name === "turn.std").length, 1);
});

test("a timeout or renewal failure leaves graph jobs failed and eligible to retry", async () => {
  const { aiCancellationError, renewalError } = require("./ai-runtime.ts");
  for (const [failure, expected] of [[new DOMException("timeout", "TimeoutError"), "OPERATION_DEADLINE"],
    [renewalError(new Error("renewal failed")), "OPERATION_RENEWAL_FAILED"]]) {
    const coordinator = Object.create(AiJobCoordinator.prototype);
    const job = { id: randomUUID(), ownerId: 1, status: "running", step: "testdata", progress: 20,
      runToken: randomUUID(), attempt: 1, state: {}, input: { engine: "graph", task: { budget: { wallMs: 100 } } },
      timeline: { entries: [], omitted: 0 } };
    coordinator.workflow = { execute: async () => { throw aiCancellationError(AbortSignal.abort(failure)); } };
    coordinator.withRuntime = async (_id, _job, run) => run();
    coordinator.recordAiAudit = async () => {};
    coordinator.jobs = { findOneBy: async () => job, update: async (_, patch) => { Object.assign(job, patch); return { affected: 1 }; } };
    await coordinator.runClaimed(job);
    assert.equal(job.status, "failed");
    assert.equal(job.error, expected);
  }
});

test("revoking only site access fences both graph dispatch and a locked commit", async () => {
  const job = { id: randomUUID(), ownerId: 12, problemId: 5, action: "testdata", status: "running", runToken: randomUUID() };
  const owner = { id: job.ownerId };
  const problem = { id: job.problemId };
  let allowed = true;
  const coordinator = Object.assign(Object.create(AiJobCoordinator.prototype), {
    jobs: { findOne: async () => job },
    db: { getRepository: () => ({ findOneBy: async () => owner }) },
    privileges: { permissionDecision: async () => true, userHasPrivilege: async (_, name) => allowed || name !== "ViewSite" },
    problemAccess: { userHasPermission: async () => true }, problems: { findProblemById: async () => problem }
  });
  const manager = { findOne: async (_entity, { where }) => where.id === job.id ? job : owner };
  for (const lock of [undefined, manager]) {
    allowed = true;
    await coordinator.assertJob(job, lock, problem);
    allowed = false;
    await assert.rejects(coordinator.assertJob(job, lock, problem), /PERMISSION_DENIED/);
  }
  const { AiExecutionService } = require("./ai-execution.service.ts");
  const delivery = Object.assign(Object.create(AiExecutionService.prototype), {
    coordinator,
    fileService: { readObject: async key => Buffer.from(key.endsWith("transfers.json") ? "[]" : "{}") },
    connection: { getRepository: () => ({ update: () => assert.fail("revoked assignment entered running") }) }
  });
  for (const operation of ["generate", "qualify", "validate-reference", "replay", "development"])
    await assert.rejects(delivery.prepareTask(randomUUID(), 1, { jobId: job.id, operation }), /PERMISSION_DENIED/);
});

test("a private compile needs ordinary job rights while kept files and development require evidence access", async () => {
  const { AiExecutionService } = require("./ai-execution.service.ts");
  const job = { id: randomUUID(), ownerId: 12, action: "testdata", status: "running", problemId: null };
  const coordinator = Object.assign(Object.create(AiJobCoordinator.prototype), {
    jobs: { findOne: async () => job },
    db: { getRepository: () => ({ findOneBy: async () => ({ id: job.ownerId }) }) },
    privileges: { permissionDecision: async () => true, userHasPrivilege: async () => true }
  });
  const pending = [], running = [];
  const delivery = Object.assign(Object.create(AiExecutionService.prototype), {
    coordinator,
    fileService: {
      readObject: async key => Buffer.from(JSON.stringify(key.endsWith("transfers.json") ? pending :
        { operation: "replay", replay: { check: "compile", files: {} } })),
      signDownloadLink: async () => assert.fail("private job cannot transfer kept files")
    },
    connection: { getRepository: () => ({ update: async ({ taskId }, { state }) => running.push([taskId, state]) }) }
  });
  const compile = randomUUID();
  const replay = { jobId: job.id, operation: "replay" };
  const task = await delivery.prepareTask(compile, 1, replay);
  assert.equal(task.extraInfo.request.replay.check, "compile");
  assert.equal(task.extraInfo.transfers, undefined);
  pending.push({ name: "replay.input", object: "kept" });
  await assert.rejects(delivery.prepareTask(randomUUID(), 1, replay), /PERMISSION_DENIED/);
  await assert.rejects(delivery.prepareTask(randomUUID(), 1, { ...replay, operation: "development" }), /PERMISSION_DENIED/);
  assert.deepEqual(running, [[compile, "Running"]]);
});

test("simultaneous qualification failures of one generator buy one repair and rerun both targets", async t => {
  const { AiError } = require("./ai.types.ts");
  const f = await dataFixture(t, { shared: false });
  const { service, job } = f;
  const priorRun = service.execution.run;
  const failed = new Set(), passed = new Set();
  const gate = Promise.withResolvers();
  let repairs = 0;
  const repaired = "int main(){return 5;}";
  service.execution.run = async (current, request, ...rest) => {
    if (request.operation === "qualify") {
      const target = request.quality.challenges[0].id;
      if (request.makeCode !== repaired) {
        failed.add(target);
        if (failed.size === 2) gate.resolve();
        await gate.promise;
        throw Object.assign(new AiError("SANDBOX_GENERATION_FAILED"), {
          observationId: randomUUID(), failure: { kind: "generator_too_narrow", role: "make", phase: "generate" }
        });
      }
      passed.add(target);
    }
    return priorRun(current, request, ...rest);
  };
  service.keptFailure = async (_, id) => ({ id });
  service.repairProgram = async (_, _config, problem, snapshot, role) => {
    assert.equal(role, "make");
    assert.equal(++repairs, 1);
    job.state.makeCode = repaired;
    await service.compileArtifact(job, problem, snapshot, role, repaired);
    return { role };
  };
  await f.run();
  assert.equal(failed.size, 2);
  assert.deepEqual(failed, passed);
  assert.equal(repairs, 1);
  assert.equal(f.checks.at(-1).makeCode, repaired);
});

test("the terminal status update is independent of input, generated sources and timeline length", async () => {
  const coordinator = Object.create(AiJobCoordinator.prototype);
  coordinator.workflow = { execute: async () => {} };
  coordinator.recordAiAudit = coordinator.assertJob = async () => {};
  coordinator.withRuntime = async (_id, _job, run) => run();
  const terminal = [];
  coordinator.jobs = {
    update: async (where, changes) => {
      if (changes.status === "completed") terminal.push(Buffer.byteLength(JSON.stringify([where, changes])));
      assert(!JSON.stringify(changes).includes("PROGRAM_CONTENT"));
      return { affected: 1 };
    }
  };
  for (const n of [1, 16384]) {
    const source = "PROGRAM_CONTENT".repeat(n);
    await coordinator.runClaimed({
      id: randomUUID(),
      ownerId: 1,
      status: "running",
      step: "testdata",
      progress: 98,
      runToken: randomUUID(),
      attempt: 1,
      state: { stdCode: source, completed: ["testdata"] },
      input: { engine: "graph", task: { budget: { wallMs: 5000 } }, count: 10 },
      timeline: { entries: [], omitted: 0 }
    });
  }
  assert.equal(terminal.length, 2);
  assert.equal(terminal[0], terminal[1]);
  assert(terminal[0] < 300);
});

test("recovering before source checkpoint restores the same target IDs and charges each author once", async t => {
  const f = await dataFixture(t);
  let checkpoint;
  f.service.coordinator.saveGraph = async job => {
    if (!checkpoint) checkpoint = structuredClone(compactState(job));
    else if (job.state.qualityArtifacts) throw Error("process lost after preflight");
  };
  await assert.rejects(f.run(), /process lost after preflight/);
  assert.equal(checkpoint.qualityPlan, undefined);
  const accepted = f.job.state.qualityPlan.targets.map(t => t.id);
  const charged = f.calls.length;
  assert.equal(charged, 10);
  f.service.coordinator.saveGraph = async () => {};
  await f.restart(checkpoint);
  assert.deepEqual(
    f.job.state.qualityPlan.targets.map(t => t.id),
    accepted
  );
  assert.equal(f.calls.length, charged);
  assert.equal(f.checks.length, 3);
  assert.deepEqual(f.counts(), [1, 1]);
});

test("admission under the owner and problem locks never reselects an existing job after a flag change", async t => {
  const { source, config, store } = admission();
  const prior = process.env.LLMOJ_AI_ENGINE;
  t.after(() => {
    if (prior === undefined) delete process.env.LLMOJ_AI_ENGINE;
    else process.env.LLMOJ_AI_ENGINE = prior;
  });
  const jobStore = [];
  const user = { id: 5 };
  const repo = {
    findOneBy: async where => jobStore.find(job => job.problemId === where.problemId),
    countBy: async () => jobStore.length,
    save: async job => {
      jobStore.push(job);
      return job;
    }
  };
  const locked = [];
  const manager = {
    findOne: async (_, options) => {
      assert.equal(options.lock.mode, "pessimistic_write");
      locked.push(options.where.id);
      return { id: options.where.id };
    },
    getRepository: () => repo
  };
  const coordinator = Object.create(AiJobCoordinator.prototype);
  let inTransaction = false;
  coordinator.db = { transaction: async (_, work) => {
    inTransaction = true;
    try { return await work(manager); } finally { inTransaction = false; }
  } };
  coordinator.configuration = { config: async () => config };
  coordinator.problemAccess = { userHasPermission: async () => true };
  coordinator.privileges = { userHasPrivilege: async () => true, permissionDecision: async () => true };
  coordinator.requirePrivilege = async () => {};
  coordinator.registerWorkflow({
    admission: async (m, problem, ownerId, jobId, input) => {
      assert.deepEqual(locked.slice(-2), [8, 5]);
      assert.equal(m, manager);
      assert.equal(problem.id, 8);
      const task = captureTask(store, { ownerId, jobId }, input, source, config, settings);
      return { task, digest: task.snapshot, roots: {
        uploadRoots: async () => assert.equal(inTransaction, false),
        registerRoots: async () => assert.equal(inTransaction, true),
        releaseRootHold: async () => assert.equal(inTransaction, false)
      } };
    }
  });
  const input = { problemId: 8, action: "testdata", count: 10 };
  process.env.LLMOJ_AI_ENGINE = "graph";
  const captured = await coordinator.enqueue(user, input);
  assert.deepEqual(locked, [8, 5, 8, 5]);
  assert.equal(captured.input.engine, "graph");
  assert.equal(captured.input.task.policy.engine, "graph");
  delete process.env.LLMOJ_AI_ENGINE;
  assert.equal(await coordinator.enqueue(user, input), captured);
  assert.equal(captured.input.engine, "graph");
  const next = await coordinator.enqueue(user, { ...input, problemId: 9 });
  assert.equal(next.input.engine, "legacy");
  assert.equal(next.input.task, undefined);
});

test("creation receipts bind active aliases and recover a completed import without its temporary attachment", async () => {
  const { AiService } = require("./ai.service.ts");
  const { CreateOperationEntity } = require("../common/create-operation.entity.ts");
  const user = { id: 11 },
    records = [],
    receipts = new Map();
  const repository = {
    findOne: async ({ where }) => records.find(row => row.clientOperationId === where.clientOperationId),
    findOneBy: async where =>
      records.find(row =>
        where.id
          ? where.id === row.id && where.ownerId === row.ownerId
          : where.problemId === row.problemId && row.status === "queued"
      ),
    countBy: async () => 0,
    save: async value => {
      records.push(value);
      return value;
    }
  };
  let editable = true;
  const manager = {
    getRepository: () => repository,
    findOneBy: async (_type, { id }) => ({ id }),
    findOne: async (type, { where }) =>
      type === CreateOperationEntity ? receipts.get(where.operationId) : { id: where.id },
    insert: async (type, row) => {
      assert.equal(type, CreateOperationEntity);
      assert(!receipts.has(row.operationId));
      receipts.set(row.operationId, row);
    }
  };
  const coordinator = Object.assign(Object.create(AiJobCoordinator.prototype), {
    db: { transaction: async (_level, work) => work(manager) },
    problemAccess: { userHasPermission: async () => editable, userHasCreateProblemPermission: async () => true },
    privileges: { permissionDecision: async () => true, userHasPrivilege: async () => true },
    configuration: { config: async () => ({ llm: {}, search: {} }) },
    workflow: { canDiscuss: async () => true },
    canReadEvidence: async () => true,
    wake() {}
  });
  const base = { action: "tags", problemId: 41, expectedOwnerId: 11, operationId: randomUUID() };
  const alias = { ...base, operationId: randomUUID() };
  const first = await coordinator.enqueue(user, base);
  assert.equal((await coordinator.enqueue(user, alias)).id, first.id);
  first.status = "completed";
  assert.equal((await coordinator.enqueue(user, alias)).id, first.id);
  assert.equal(first.clientOperationId, base.operationId);
  assert.equal(first.requestDigest, receipts.get(base.operationId).digest);
  const request = { action: "import", markdown: "# Example", attachmentToken: randomUUID(), operationId: randomUUID() };
  const original = await coordinator.enqueue(user, request, { digest: hash("review"), publicFileIds: [] });
  Object.assign(original, { problemId: 42, status: "completed" });
  const api = Object.assign(Object.create(AiService.prototype), {
    coordinator,
    workflow: { retryOptions: () => [], repairRoles: () => [] },
    validateStart: async () => {},
    reviewAttachment: async () => assert.fail("a committed import does not need the temporary file")
  });
  const response = await api.start(user, request);
  assert.equal(response.job.id, original.id);
  assert.equal(response.job.problemId, 42);
  editable = false;
  await assert.rejects(api.start(user, request), /PERMISSION_DENIED/);
  assert.equal(records.length, 2);
  assert.equal(receipts.size, 3);
});

test("a remote compiler admission reattaches to its task and acknowledges after the durable proof", async () => {
  const { AiExecutionService } = require("./ai-execution.service.ts");
  const { replayOperation } = require("./graph/execution-port.ts");
  const job = {
    id: randomUUID(),
    runToken: randomUUID(),
    input: { engine: "graph", policy: { execution: "judges" } },
    state: {}
  };
  const request = {
    operation: "replay",
    jobId: job.id,
    cases: [],
    replay: { check: "compile", role: "std", files: {}, repeat: 1, programs: { std: "int main(){}" } }
  };
  const operationKey = aiOperationKey(job.id, { ...request, transfers: [] });
  const row = {
    taskId: randomUUID(),
    jobId: job.id,
    operation: "replay",
    operationKey,
    state: "Complete",
    result: { result: { execution: execution() } }
  };
  const removed = [];
  const db = {
    manager: {
      find: async (_, query) => {
        assert.deepEqual(query.where, { jobId: job.id, operation: "replay", operationKey });
        return [row];
      }
    }
  };
  const service = new AiExecutionService(db);
  service.mode = () => "judges";
  service.dispatch = async () => assert.fail("original task was lost");
  service.waitFor = async (id, _request, _signal, _check, _progress, finish) => {
    assert.equal(row.taskId, id);
    return finish(row);
  };
  service.removeExecution = async id => removed.push(id);
  const node = { lease: { jobId: job.id, runToken: job.runToken } };
  const result = await activeNode.run(node, () => replayOperation(service, db, job, request, []));
  assert.equal(result.operation.task, row.taskId);
  assert.equal(result.execution.attemptId, row.result.result.execution.attemptId);
  assert.deepEqual(removed, []);
  await node.acknowledge();
  assert.deepEqual(removed, [row.taskId]);
});

test("both orders preserve compiler profiles, the shared cohort and the final judge request", async t => {
  const requests = [];
  for (const engine of ["legacy", "graph"]) {
    const f = await dataFixture(t, { engine, shared: true, local: true });
    await f.run();
    assert.equal(f.job.state.wholeProgram, 1);
    assert.equal(f.checks.length, 2);
    assert.equal(f.checks[0].sharedQualification, 1);
    assert.equal(f.checks[0].quality.challenges.length, 2);
    assert(f.checks[1].profiles.roles.generator.wholeProgram);
    assert(f.checks[1].profiles.roles.validator.wholeProgram);
    assert.equal(f.checks[1].profiles.roles.std.wholeProgram, undefined);
    assert.deepEqual(f.counts(), [1, 1]);
    const normalize = req => {
      let data = JSON.stringify({ ...req, jobId: null });
      for (const [index, target] of f.job.state.qualityPlan.targets.entries())
        data = data.replaceAll(target.id, "target-" + index);
      return JSON.parse(data);
    };
    requests.push([
      ...f.replayRequests.map(normalize).sort((a, b) => a.replay.role.localeCompare(b.replay.role)),
      ...f.checks.map(normalize)
    ]);
  }
  assert.deepEqual(requests[0], requests[1]);
});

test("local admissions overlap with separate scratch roots and keep the original dataset draw on replay", async t => {
  const f = await dataFixture(t, { engine: "graph", shared: true, local: true });
  const service = f.service.execution;
  const replay = service.replay;
  const barrier = Promise.withResolvers();
  const folders = new Set();
  const timer = setTimeout(() => barrier.reject(new Error("local admissions did not overlap")), 4000);
  t.after(() => clearTimeout(timer));
  service.replay = async function (job, request, ...rest) {
    assert.equal(path.basename(this.outputDirectory(job.id)), activeNode.getStore().operation.id);
    folders.add(this.outputDirectory(job.id));
    if (folders.size === 2) barrier.resolve();
    await barrier.promise;
    return replay(job, request, ...rest);
  };
  await f.run();
  assert.equal(folders.size, 8);
  assert.equal(
    f.final().directory,
    path.join(service.outputDirectory(f.job.id), f.graph.links.final.operationId, f.job.id)
  );
  const { replayPlan } = require("./ai-replay.ts");
  const failure = { role: "make", kind: "runtime_error", subtask: 1, scenarioIndex: 7, artifacts: [] };
  const policy = { protocol: false, customChecker: false, seeded: true };
  assert.equal(replayPlan(failure, policy).unsupported, "NOT_REPLAYABLE");
  const dataset = { id: randomUUID(), version: 1 };
  const generatorDraw = { dataset, purpose: "final", ordinal: 3 };
  const { plan } = replayPlan({ ...failure, generatorDraw }, policy);
  f.service.publisher.snapshot = async () => ({ judgeInfo: { fileIo: null, timeLimit: 1000, memoryLimit: 256 } });
  const { request } = await f.service.replayRequest(f.job, { type: "Traditional", id: 8 }, plan);
  assert.deepEqual(request.dataset, dataset);
  assert.deepEqual(request.replay.generatorDraw, generatorDraw);
  assert.equal(request.profiles.roles.generator.wholeProgram, true);
  const linked = protocol.selfEvalProfiles(request.profiles);
  for (const role of ["make", "validator"]) {
    const replay = replayPlan({ role, kind: "compile_error", selfEvalLink: true, artifacts: [] }, policy);
    assert.equal(replay.plan.selfEvalLink, true);
    const diagnostic = await f.service.replayRequest(
      f.job,
      { type: "Traditional", id: 8 },
      replay.plan,
      digest(linked)
    );
    assert.equal(diagnostic.profiles, "same");
    assert.deepEqual(diagnostic.request.profiles, linked);
  }
});

test("old socket capabilities retain the serial path and a captured isolated operation refuses downgrade", async t => {
  const f = await dataFixture(t, { engine: "graph", local: true });
  const worker = { ...protocol.AI_RUNNER_CAPABILITIES };
  f.service.execution.availableCapabilities = async () => [worker];
  const ensure = () =>
    graphContext.run(f.graph, () =>
      f.service.ensureTaskContract(
        f.job,
        {},
        { type: "Traditional" },
        {
          type: "Traditional",
          statements: [],
          samples: [],
          judgeInfo: {}
        }
      )
    );
  f.service.ensureTaskContract = require("./ai-workflow.service.ts").AiWorkflowService.prototype.ensureTaskContract;
  await assert.rejects(ensure(), /AI_CAPABILITY_UNSUPPORTED/);
  delete f.job.state.graphLocal;
  await ensure();
  assert.equal(f.job.state.graphLocal, 0);
  const oldJob = { ...f.job, input: { count: 10 }, state: {} };
  assert.deepEqual(require("./ai-execution-receipts.ts").buildPolicy(oldJob), {});
  assert.equal(oldJob.state.wholeProgram, undefined);
});

test("the socket discloses no operation inputs to an old local worker and abort closes only its own request", async t => {
  const { EventEmitter } = require("node:events");
  const { AiExecutionService } = require("./ai-execution.service.ts");
  const { replayOperation } = require("./graph/execution-port.ts");
  const service = Object.assign(Object.create(AiExecutionService.prototype), {
    mode: () => "local",
    outputDirectory: id => id
  });
  const root = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "graph-inputs-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const previous = process.env.HYHOJ_AI_SAMPLE_INPUTS_DIR;
  process.env.HYHOJ_AI_SAMPLE_INPUTS_DIR = root;
  t.after(() => {
    if (previous === undefined) delete process.env.HYHOJ_AI_SAMPLE_INPUTS_DIR;
    else process.env.HYHOJ_AI_SAMPLE_INPUTS_DIR = previous;
  });
  const job = {
    id: randomUUID(),
    runToken: randomUUID(),
    input: { engine: "graph", policy: { execution: "local" } },
    state: { graphLocal: 1 }
  };
  const sockets = [];
  const opened = Promise.withResolvers();
  const firstWrite = Promise.withResolvers();
  t.mock.method(require("node:net"), "createConnection", () => {
    const socket = Object.assign(new EventEmitter(), {
      end() {},
      destroy() {
        this.destroyed = true;
      },
      write(line) {
        this.request = JSON.parse(line);
        firstWrite.resolve();
        if (sockets.filter(s => s.request).length === 2) opened.resolve();
      }
    });
    sockets.push(socket);
    const current = sockets.length > 1;
    setImmediate(() =>
      socket.emit(
        "data",
        Buffer.from(
          JSON.stringify({
            type: "capabilities",
            protocolVersion: protocol.AI_EXECUTION_PROTOCOL_VERSION,
            aiCapabilities: { ...protocol.AI_RUNNER_CAPABILITIES, ...(current && { operationWorkspace: 1 }) },
            aiQualityPolicyVersions: [protocol.AI_QUALITY_POLICY_VERSION],
            aiReceiptVersions: [protocol.AI_RECEIPT_VERSION]
          }) + "\n"
        )
      )
    );
    return socket;
  });
  const issue = signal => {
    const node = { operation: { id: randomUUID() }, lease: { jobId: job.id, runToken: job.runToken } };
    return activeNode.run(node, () =>
      withAiRuntime({ signal }, () =>
        replayOperation(
          service,
          {},
          job,
          {
            jobId: job.id,
            operation: "replay",
            replay: { check: "compile", role: "make", repeat: 1, programs: { make: "private" } }
          },
          []
        )
      )
    );
  };
  await assert.rejects(issue(), /AI_CAPABILITY_UNSUPPORTED/);
  assert.equal(sockets[0].request, undefined);
  const cancel = new AbortController();
  const first = issue(cancel.signal);
  await firstWrite.promise;
  const second = issue();
  await opened.promise;
  assert.notEqual(sockets[1].request.localOperationId, sockets[2].request.localOperationId);
  assert.equal(sockets[1].request.operationKey, sockets[2].request.operationKey);
  cancel.abort();
  await assert.rejects(first, /JOB_CANCELLED/);
  assert.equal(sockets[1].destroyed, true);
  assert(!sockets[2].destroyed);
  sockets[2].emit("data", Buffer.from('{"type":"complete"}\n'));
  assert.equal((await second).type, "complete");
});

test("the external observer records graph solution time at the first committed novel qualification", async t => {
  const { subscriber } = await import("../../../../deploy/benchmark/ai/observe.mjs");
  const fixture = await dataFixture(t);
  await fixture.run();
  const rows = [...fixture.proofs.values()].flat();
  const accepted = rows.find(row => row.kind === "proof.qualification");
  const events = [];
  const observer = subscriber(
    event => events.push(event),
    () => assert.fail("unexpected interrupt")
  );
  const queryRunner = { isTransactionActive: true };
  const insert = entity =>
    observer.afterInsert({ metadata: { tableName: "ai_verification_receipt" }, entity, queryRunner });
  const commit = () => {
    queryRunner.isTransactionActive = false;
    observer.afterTransactionCommit({ queryRunner });
    queryRunner.isTransactionActive = true;
  };
  let now = 10;
  t.mock.method(Date, "now", () => now);
  for (const row of rows.filter(r => r.kind !== "proof.qualification")) insert(row);
  insert({ ...accepted, outcome: "fail" });
  insert({ ...accepted, attemptId: randomUUID() });
  const empty = structuredClone(accepted);
  empty.summary.receipt.counters = { cases: 0, passed: 0 };
  insert(empty);
  commit();
  assert.deepEqual(events, []);
  insert(accepted);
  observer.afterTransactionRollback({ queryRunner });
  commit();
  assert.deepEqual(events, []);
  insert(accepted);
  observer.afterTransactionCommit({ queryRunner });
  assert.deepEqual(events, []);
  now = 21;
  commit();
  now = 38;
  insert(rows.find(r => r.kind === "proof.final"));
  commit();
  assert.deepEqual(events, [{ solutionAt: 21, proof: "qualified" }]);
});

const brokenGenerator = "int main(){ return missing_symbol; }";
const rejection = {
  outcome: "failed",
  kind: "compile_error",
  execution: { status: "RuntimeError", termination: "exited", exitCode: 1 },
  summary: "undeclared identifier " + "x".repeat(4000)
};
const rejectBroken = (_role, code) => (code === brokenGenerator ? rejection : undefined);

for (const engine of ["legacy", "graph"]) {
  test(
    engine + " corrects a rejected generator once before qualification and keeps the other seven authors",
    async t => {
      const f = await dataFixture(t, {
        engine,
        shared: true,
        program: (_, prompt) => prompt.startsWith("Generate ONLY make.cpp") && brokenGenerator,
        compile: rejectBroken
      });
      await f.run();
      assert.equal(f.calls.length, 11);
      const fixes = f.calls.filter(c => c.prompt.startsWith("Repair ONLY"));
      assert.equal(fixes.length, 1);
      assert.match(fixes[0].prompt, /^Repair ONLY make\.cpp/);
      assert(fixes[0].prompt.includes(brokenGenerator));
      assert(fixes[0].prompt.includes("undeclared identifier"));
      assert(!fixes[0].prompt.includes("x".repeat(2001)));
      assert.equal(f.job.state.repair.automatic, 1);
      assert.equal(f.job.state.repair.revisions[0].test, "passed");
      assert.equal(f.job.state.compileFailure, undefined);
      assert.equal(f.replayRequests.length, 9);
      assert.deepEqual(
        f.replayRequests.filter(r => r.replay.role === "make").map(r => r.replay.programs.make),
        [brokenGenerator, f.job.state.makeCode]
      );
      assert.notEqual(f.job.state.makeCode, brokenGenerator);
      assert.equal(f.checks.length, 2);
      assert(f.checks.every(req => req.makeCode === f.job.state.makeCode && req.quality.challenges.length === 2));
      assert.deepEqual(f.counts(), [1, 1]);
    }
  );
}

test("a repeated rejected source cannot be recompiled or patched again and regeneration changes only its author", async t => {
  let turn = 0;
  const f = await dataFixture(t, {
    shared: true,
    program: name => name === "turn.make" && ++turn <= 2 && brokenGenerator,
    compile: rejectBroken
  });
  await assert.rejects(f.run(), /AI_ARTIFACT_COMPILE_FAILED/);
  const job = { ...f.job, error: "AI_ARTIFACT_COMPILE_FAILED: make", status: "failed", revision: 17 };
  assert.equal(job.state.repair.revisions[0].rejected, "IDENTICAL");
  assert.equal(f.calls.length, 11);
  const sibling = job.state.graphLinks["build.quality-challenge-1"];
  const resume = f.service.retryState(job);
  await assert.rejects(f.restart(resume), /AI_ARTIFACT_COMPILE_FAILED/);
  assert.equal(f.calls.length, 11);
  assert.equal(f.replayRequests.length, 8);
  const next = f.service.retryState(job, "regenerate");
  assert.equal(next.makeCode, undefined);
  assert.deepEqual(next.graphLinks["build.quality-challenge-1"], sibling);
  await f.restart(next);
  assert.equal(f.calls.length, 12);
  assert.equal(f.calls.at(-1).name, "turn.make");
  assert.equal(f.replayRequests.length, 9);
  assert.deepEqual(f.counts(), [1, 1]);
});

test("unknown or interrupted compiler outcomes and problem helpers cannot authorize a repair", () => {
  const { compileError, CompilerRejection } = require("./graph/preflight-repair.ts");
  const job = { state: { makeCode: brokenGenerator, checkerCode: brokenGenerator, problemHelpers: ["checker"] } };
  for (const run of [
    { ...rejection, kind: "infrastructure_error" },
    { ...rejection, kind: "canceled" },
    { ...rejection, execution: undefined },
    { ...rejection, execution: { ...rejection.execution, termination: "signaled" } },
    { ...rejection, execution: { ...rejection.execution, status: "Unknown" } },
    { ...rejection, execution: { ...rejection.execution, exitCode: 0 } }
  ])
    assert(!(compileError(job, "make", brokenGenerator, run, randomUUID()) instanceof CompilerRejection));
  assert(!(compileError(job, "checker", brokenGenerator, rejection, randomUUID()) instanceof CompilerRejection));
  assert.equal(job.state.rejectedPrograms, undefined);
});

test("a zero automatic repair allowance stops before the patch and keeps sibling receipts", async t => {
  const f = await dataFixture(t, {
    shared: true,
    program: name => name === "turn.make" && brokenGenerator,
    compile: rejectBroken
  });
  f.job.input.task.budget.repairs = 0;
  await assert.rejects(f.run(), /AI_ARTIFACT_COMPILE_FAILED/);
  assert.equal(f.job.state.repair.review.reason, "REPAIR_LIMIT");
  assert.equal(f.calls.length, 10);
  assert.equal(f.job.state.repair.automatic, 0);
  assert(f.job.state.graphLinks["build.quality-oracle"]);
});

for (const engine of ["legacy", "graph"]) {
  test(engine + " repairs only the wrong candidate that exhausted its passing-case search", async t => {
    let count = 0;
    const f = await dataFixture(t, {
      engine,
      shared: true,
      qualification: req =>
        ++count === 1 ? { rejected: [req.quality.challenges[1].id], privateInput: "never-show-this-input" } : {}
    });
    Object.assign(f.job.state, { verificationVersion: 1, developmentCases: 16 });
    await f.run();
    assert.equal(f.calls.length, 11);
    const repairs = f.calls.filter(c => c.prompt.startsWith("Repair ONLY"));
    assert.equal(repairs.length, 1);
    assert.match(repairs[0].prompt, /^Repair ONLY challenge\.cpp/);
    assert.match(repairs[0].prompt, /passed no legal small input/);
    assert(!repairs[0].prompt.includes("never-show-this-input"));
    assert.equal(f.job.state.repair.revisions[0].role, "quality-challenge-1");
    assert.equal(f.job.state.repair.revisions[0].test, "passed");
    assert.equal(f.replayRequests.length, 9);
    assert.equal(f.replayRequests.at(-1).replay.role, "quality-challenge-1");
    assert.deepEqual(
      f.checks.map(c => c.quality.challenges.length),
      [2, 1, 2]
    );
    const [initial, retry, final] = f.checks.map(c => c.quality);
    assert.equal(initial.fuzzCases.length, 256);
    assert.deepEqual(retry.fuzzCases, initial.fuzzCases);
    assert.equal(final.fuzzCases.length, 64);
    assert.equal(retry.challenges[0].id, initial.challenges[1].id);
    assert.notEqual(retry.challenges[0].code, initial.challenges[1].code);
    assert.deepEqual(final.challenges, [initial.challenges[0], retry.challenges[0]]);
    assert.deepEqual(f.counts(), [1, 1]);
  });
}

test("a replacement challenge with no passing case stops after one correction", async t => {
  const f = await dataFixture(t, {
    shared: true,
    qualification: req => ({ rejected: [req.quality.challenges[0].id] }),
    program: (_, prompt) => prompt.startsWith("Repair ONLY") && "int main(){return 1;}"
  });
  Object.assign(f.job.state, { verificationVersion: 1, developmentCases: 16 });
  await assert.rejects(f.run(), error => {
    assert.equal(error.code, "TESTDATA_QUALITY_GATE_FAILED");
    assert.equal(error.failure.kind, "invalid_challenge");
    assert.equal(error.failure.role, "quality-challenge-0");
    assert.deepEqual(error.failure.artifacts, []);
    return true;
  });
  assert.equal(f.calls.length, 11);
  assert.equal(f.checks.length, 2);
  assert.equal(f.job.state.repair.revisions[0].test, "failed");
  assert.deepEqual(f.counts(), [0, 0]);
});

test("a transient patch compiler failure retains the source and resumes the same paid correction", async t => {
  const { AiError } = require("./ai.types.ts");
  let interrupted = false;
  const f = await dataFixture(t, {
    shared: true,
    program: (_, prompt) => prompt.startsWith("Generate ONLY make.cpp") && brokenGenerator,
    compile: (role, source) => {
      if (role === "make" && source !== brokenGenerator && !interrupted) {
        interrupted = true;
        throw new AiError("SANDBOX_UNAVAILABLE");
      }
      return rejectBroken(role, source);
    }
  });
  await assert.rejects(f.run(), /SANDBOX_UNAVAILABLE/);
  assert.equal(compactState(f.job).graphLinks["src.make"].ref.digest, hash(brokenGenerator));
  assert.equal(f.job.state.repair.automatic, 1);
  const next = f.service.retryState({ ...f.job, status: "failed", error: "SANDBOX_UNAVAILABLE" });
  await f.restart(next);
  assert.equal(f.calls.length, 11);
  assert.equal(f.job.state.repair.automatic, 1);
  assert.equal(f.replayRequests.filter(r => r.replay.programs.make === brokenGenerator).length, 1);
  assert.deepEqual(f.counts(), [1, 1]);
});

test("a recovered generator repair binds qualification and final search to the replacement dataset", async t => {
  const f = await dataFixture(t, {
    shared: true,
    program: (_, prompt) => prompt.startsWith("Repair ONLY make.cpp") && f.job.state.makeCode
  });
  const { service, job } = f;
  job.input.features.datasetSeeds = 1;
  const datasets = [1, 2].map(() => ({ version: 1, id: randomUUID() }));
  service.prepareDataset = async current => {
    current.state.datasetRevision ||= 1;
    current.state.dataset = datasets[current.state.datasetRevision - 1];
  };
  const generate = service.runGenerationSandbox;
  service.runGenerationSandbox = async () => {
    throw Error("interrupted");
  };
  await assert.rejects(f.run(), /interrupted/);
  service.runGenerationSandbox = generate;
  const state = structuredClone(job.state);
  state.graphRepair = { by: "automatic", role: "make", observationId: randomUUID() };
  service.keptFailure = async (_, id) => ({
    id,
    observation: {
      kind: "challenge_survived",
      phase: "quality-adversarial",
      role: "quality-challenge-0",
      caseOrigin: "protected_holdout",
      artifacts: [],
      search: { stoppedBy: "budget" }
    }
  });
  const requests = [];
  const run = service.execution.run;
  service.execution.run = async (current, request, ...rest) => {
    requests.push([request.operation || "generate", current.state.dataset]);
    return run(current, request, ...rest);
  };
  await f.restart(state);
  assert.deepEqual(requests, [
    ["qualify", datasets[1]],
    ["generate", datasets[1]]
  ]);
  const { quality } = f.checks.at(-1);
  assert.equal(quality.smallGeneratorSearch, 1);
  assert.equal(quality.searchBatches, 1);
  assert.equal(quality.extraAttempts, protocol.searchBudget(quality.challenges));
  assert.equal(job.state.repair.revisions[0].result, "passed");
});

for (const engine of ["graph", "legacy"]) {
  test(engine + " recovers a malformed initial plan and missing main, then qualifies and installs once", async t => {
    let proposals=0, programs=0;
    const f = await dataFixture(t, { engine, authoring:true, local:engine==="legacy",
      initialPlan: plan => ++proposals === 1 ? JSON.stringify({...plan,unrecognized:"PRIVATE_VALUE"}) : undefined,
      program: (_name,prompt) => {
        if (prompt.startsWith("Generate ONLY challenge.cpp") && ++programs===1) return "// main( is not a program";
        if (prompt.startsWith("Your previous response")) return "int main(){return 0;}";
      }
    });
    await f.run();
    assert.deepEqual(f.counts(),[1,1]);
    assert.equal(proposals,2);
    const {authoringValidation:validation,authoringRepairs:repairs}=f.job.state;
    assert.equal(validation.initialRejected,1);
    assert.equal(validation.programsRejected,1);
    assert.equal(repairs["plan-repair"].status,"accepted");
    assert.equal(repairs["challenge-repair"].status,"accepted");
    assert(!JSON.stringify(f.calls).includes("PRIVATE_VALUE"));
    assert(f.checks.some(row=>row.operation!=="qualify" && row.quality.fuzzCases.length>=64));
  });

  for (const unsuitable of ["mixed","all","infeasible","exhausted"]) {
    test(engine + " checks one replacement round for " + unsuitable + " challenges",async t=>{
      let replacements=0, failed=false;
      const f = await dataFixture(t,{engine,authoring:true,shared:true,
        program:(_name,prompt)=>{
          if (unsuitable==="infeasible" && !failed && prompt.startsWith("Generate ONLY challenge.cpp")) {
            failed=true;
            return "TARGET_INFEASIBLE";
          }
          if (!prompt.startsWith("Select new challenge targets")) return;
          replacements++;
          const slots = JSON.parse(prompt.split("Slots to replace: ")[1].split("\n")[0]);
          return JSON.stringify({targets:slots.map((s,i)=>({...s,algorithm:"A new defect "+i,construction:"Boundary family "+i}))});
        },
        qualification:req=>{
          if (unsuitable==="infeasible" || (replacements && unsuitable!=="exhausted")) return {};
          const group=req.quality.challenges;
          const reject=unsuitable==="mixed" ? group.slice(0,1) : group;
          return {baselines:reject.map(t=>({id:t.id,sample:1,verdict:"WA",corpus:"public_example"})),
            fuzzPassed:reject.length===group.length ? 0 : req.quality.fuzzCases.length};
        }
      });
      if (unsuitable==="exhausted") {
        await assert.rejects(f.run(),/AI_NOVEL_TARGET_REQUIRED/);
        assert.deepEqual(f.counts(),[0,0]);
      } else {
        await f.run();
        assert.deepEqual(f.counts(),[1,1]);
      }
      assert.equal(replacements,1);
      assert.equal(f.calls.filter(c=>c.prompt.startsWith("Generate ONLY make.cpp")).length,2);
      const baseline=f.job.state.authoringValidation.history.filter(row=>row.reason==="public_baseline");
      assert.equal(baseline.length,{all:2,mixed:1,infeasible:0,exhausted:4}[unsuitable]);
      assert(baseline.every(row=>row.sample===1 && row.verdict==="WA"));
      if (unsuitable==="mixed") {
        const cohorts=f.checks.filter(row=>row.operation==="qualify").map(r=>r.quality.challenges);
        assert.equal(cohorts[0][1].id,cohorts[1][1].id);
        assert.notEqual(cohorts[0][0].id,cohorts[1][0].id);
      }
    });
  }
}
