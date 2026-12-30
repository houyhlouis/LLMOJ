const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID, createHash } = require("node:crypto");
const { EventEmitter } = require("node:events");
const path = require("node:path");
const fs = require("node:fs");
const { admissionFixture, provisionDataset, runnerFixture, esm } = require("./ai-runner-contract.fixture.cjs");
const protocol = require("@libreoj/judge-protocol");
const { AiExecutionService } = require("./ai-execution.service.ts");
const { deriveCase, drawValues } = require("./ai-dataset.ts");
const { verificationPolicy } = require("./ai-qualification.ts");
const { executionReceipts } = require("./ai-execution-receipts.ts");
const { aiJobFeatures } = require("./ai-job-options.ts");
const { repairContract } = require("./ai-repair.ts");

const noop = async () => {};
const flush = () => new Promise(resolve => setImmediate(resolve));
const sha = input => createHash("sha256").update(input).digest("hex");

function harness() {
  let queries = 0,
    checks = 0;
  const taskId = randomUUID();
  const row = { taskId, state: "Running" };
  const service = Object.create(AiExecutionService.prototype);
  service.connection = {
    getRepository: () => ({
      async findOneBy(where) {
        assert.equal(where.taskId, taskId);
        queries++;
        const copy = { ...row };
        await service.afterSelect?.();
        return copy;
      }
    })
  };
  const wait = () =>
    service.waitFor(
      taskId,
      { cases: [] },
      undefined,
      async () => checks++,
      noop,
      async execution => execution.state
    );
  return { service, row, taskId, wait, counts: () => [queries, checks] };
}

test("a committed result survives an early notification and a waiter restart", async () => {
  const h = harness();
  h.row.state = "Complete";
  h.service.notifications.complete(h.taskId);
  assert.equal(await h.wait(), "Complete");
  const restarted = harness();
  restarted.row.state = "Failed";
  assert.equal(await restarted.wait(), "Failed");
  assert.deepEqual(h.counts(), [1, 1]);
  assert.deepEqual(restarted.counts(), [1, 1]);
});

test("completion during SELECT, duplicate and unrelated hints, same-process and shared Redis delivery", async () => {
  const h = harness();
  let sent = 0;
  const bus = new EventEmitter();
  let disconnected = 0;
  const subscriber = {
    on: bus.on.bind(bus),
    subscribe: async name => assert.equal(name, "judge-jobs-available"),
    disconnect() {
      disconnected++;
    }
  };
  const publisher = {
    async publish(name, message) {
      sent++;
      bus.emit("message", name, message);
    },
    disconnect() {
      disconnected++;
    }
  };
  const redis = { getClient: options => (options ? publisher : subscriber) };
  const other = harness();
  for (const { service } of [h, other]) {
    service.redisService = redis;
    service.judgeQueueService = { registerTaskType() {} };
    service.onModuleInit();
  }
  h.service.afterSelect = async () => {
    delete h.service.afterSelect;
    h.row.state = "Complete";
    other.service.notifications.complete(h.taskId);
    other.service.notifications.complete(h.taskId);
  };
  assert.equal(await h.wait(), "Complete");
  assert.deepEqual(h.counts(), [2, 1]);
  h.row.state = "Running";
  const pending = h.wait();
  other.service.notifications.complete(other.taskId);
  await flush();
  assert.deepEqual(h.counts(), [3, 1]);
  // A message alone grants nothing, even on the exact task.
  h.service.notifications.complete(h.taskId);
  await flush();
  assert.deepEqual(h.counts(), [4, 1]);
  h.row.state = "Failed";
  h.service.notifications.complete(h.taskId);
  assert.equal(await pending, "Failed");
  assert.equal(sent, 5);
  assert.equal(h.service.notifications.pending.size, 0);
  h.service.onModuleDestroy();
  other.service.onModuleDestroy();
  assert.equal(disconnected, 4);
});

test("a lost notification is recovered by a single jittered fallback poll", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 100 });
  const h = harness();
  const pending = h.wait();
  await flush();
  h.row.state = "Complete";
  t.mock.timers.tick(4499);
  await flush();
  assert.deepEqual(h.counts(), [1, 0]);
  t.mock.timers.tick(1001);
  assert.equal(await pending, "Complete");
  assert.deepEqual(h.counts(), [2, 2]);
});

test("only a committed fenced finish notifies waiters", async () => {
  const h = harness();
  let allow = false,
    committed = false;
  const notices = [];
  h.service.notifications.complete = id => notices.push([id, committed]);
  h.service.connection.transaction = async (_, fn) => {
    const accepted = await fn({ update: async () => ({ affected: 1 }) });
    committed = accepted;
    return accepted;
  };
  const finish = () =>
    h.service.onTaskProgress(h.taskId, { finished: true, status: "Failed" }, { confirm: async () => allow });
  assert.equal(await finish(), false);
  assert.deepEqual(notices, []);
  allow = true;
  assert.equal(await finish(), true);
  assert.deepEqual(notices, [[h.taskId, true]]);
});

test("admitted small filter extends only a missing wrong candidate and keeps an independent 64", async t => {
  const f = admissionFixture(t, true);
  const { calls, job, request, qualify, workflow } = f;
  job.input.features.developmentCases = aiJobFeatures({}).developmentCases;
  assert.equal(job.input.features.developmentCases, 16);
  assert.equal(aiJobFeatures({ LLMOJ_AI_DEVELOPMENT_CASES: "64" }).developmentCases, 64);
  const previous = calls.transform;
  calls.transform = (role, out, input) =>
    role === "quality-challenge-0" && Number(input) >= 4107 && Number(input) < 4124
      ? "wrong\n"
      : previous(role, out, input);
  await qualify([0, 1]);
  const preflight = calls.events.filter(e => e.type === "complete").at(-1);
  assert.equal(preflight.qualification.fuzzPassed, 18);
  const development = preflight.execution.verification.checks;
  const inputs = role =>
    development.filter(c => c.phase === "differential" && !c.basis && c.role === role).map(c => c.input);
  const digests = Array.from({ length: 18 }, (_, i) => sha(4107 + i + "\n"));
  assert.deepEqual(inputs("quality-challenge-0"), digests);
  assert.deepEqual(inputs("quality-challenge-1"), digests.slice(0, 16));
  const last = await workflow.runSandbox(job, { ...request, ...verificationPolicy(job) }, noop);
  const protectedCases = last.execution.verification.checks.filter(
    c => c.phase === "independent" && !c.basis && c.role === "validator"
  );
  assert.equal(protectedCases.length, 64);
  assert.equal(
    protectedCases.some(c => digests.includes(c.input)),
    false
  );
});

for (const verdict of ["TLE", "MLE"])
  test("a parallel " + verdict + " is retried alone and the provisional result has no credit", async t => {
    const { calls, job, request, workflow, rows } = admissionFixture(t, true);
    job.input.features.developmentCases = 16;
    let count = 0,
      active = 0,
      release;
    const both = new Promise(resolve => {
      release = resolve;
    });
    calls.onLaunch = async (role, input) => {
      if (input !== "11\n" || !["std", "quality-alt-0"].includes(role)) return;
      active++;
      if (count === 0) {
        if (active === 2) release();
        await both;
      } else assert.equal(active, 1);
      active--;
    };
    calls.memory = verdict === "MLE";
    calls.timeout = (role, input) => role === "std" && input === "11\n" && count++ === 0;
    await workflow.runSandbox(job, { ...request, ...verificationPolicy(job) }, noop);
    const observed = [...rows.values()].filter(
      row => row.kind === "run" && row.summary.item.role === "std" && row.summary.item.input === sha("11\n")
    );
    assert.equal(count, 2);
    assert.deepEqual(
      observed.map(row => [row.summary.item.phase, row.summary.item.outcome, !!row.summary.credit]),
      [
        ["contention", verdict, false],
        ["independent", "pass", true]
      ]
    );
  });

test("dataset encoding golden values separate purpose, task, index and redraw", () => {
  const root = Buffer.from(Array.from({ length: 32 }, (_, i) => i));
  const vectors = [
    ["development", 1, 2, 0, "a4948760fde210d1c145d9785d6cd5ac0a66bfd6015e9af63c2d197c3f1916c9"],
    ["qualification", 1, 2, 0, "f358df395ba6771b7dbb0863cc44eaed201bf0885f63568bb48f14fe45c8171e"],
    ["holdout", 1, 2, 0, "6bcb35823ac7db7a5c8913e28aede99276ce256ec3686818b7370e621774df21"],
    ["final", 2, 1, 1, "d2292725e1562ed3ccc2c1207bbac875283a537f371876d8ef4bd75027c924e6"],
    ["search", 9, 1000000000, 7, "0667bdd1215547dbc2eea8351cdcb3d7aa130fbf7f6eb1ec7c284ad596867f44"]
  ];
  for (const [purpose, subtask, scenario, redraw, expected] of vectors)
    assert.equal(deriveCase(root, purpose, subtask, scenario, redraw), expected);
  const derive = (...coords) => deriveCase(root, "final", ...coords);
  assert.equal(
    new Set(
      [
        [1, 23, 0],
        [12, 3, 0],
        [1, 23, 1],
        [2, 23, 0]
      ].map(coords => derive(...coords))
    ).size,
    4
  );
  assert.match(repairContract("make"), /random_device/);
  for (const role of ["make", "quality-small-make"]) {
    const contract = repairContract(role, null, true);
    assert.doesNotMatch(contract, /random_device|time\(/);
    assert.match(contract, /registerGen\(2, args, 1\)|registerGen\(2,args,1\)/);
  }
});

test("encrypted dataset admission survives a lost response and refuses key loss or row substitution", async t => {
  const f = admissionFixture(t, true);
  const { admit, store } = await provisionDataset(t, f);
  const { job, root, manager, request } = f;
  const dataset = job.state.dataset;
  assert.deepEqual(Object.keys(dataset).sort(), ["id", "version"]);
  assert.equal(store[0].ciphertext.length, 60);
  const resolve = () => drawValues(manager, { ...request, dataset });
  const before = await resolve();
  delete job.state.dataset;
  await admit();
  assert.equal(store.length, 1);
  assert.deepEqual(job.state.dataset, dataset);
  assert.deepEqual(await resolve(), before);
  for (const key of ["ownerId", "datasetRevision", "policyVersion", "keyVersion"]) {
    store[0][key]++;
    await assert.rejects(resolve(), /AI_DATASET_UNAVAILABLE/);
    store[0][key]--;
  }
  store[0].ciphertext[15] ^= 1;
  await assert.rejects(resolve(), /AI_DATASET_UNAVAILABLE/);
  store[0].ciphertext[15] ^= 1;
  const filename = path.join(root, "dataset-v1.key");
  assert.equal(fs.statSync(filename).mode & 0o777, 0o600);
  fs.renameSync(filename, filename + ".backup");
  await assert.rejects(admit(), /AI_DATASET_UNAVAILABLE/);
  assert.equal(fs.existsSync(filename), false);
  fs.renameSync(filename + ".backup", filename);
  assert.deepEqual(await resolve(), before);
  job.state.datasetRevision++;
  delete job.state.dataset;
  await admit();
  assert.equal(store.length, 2);
  assert.notEqual(job.state.dataset.id, dataset.id);
});

test("sampled draws, first draws and official cases repeat across restart, cache loss, and another worker without leaking the value", async t => {
  const f = admissionFixture(t, true);
  const { job, request, manager } = f;
  await provisionDataset(t, f);
  job.input.features.developmentCases = 16;
  const wire = { ...request, ...verificationPolicy(job), dataset: job.state.dataset };
  const expected = await drawValues(manager, wire);
  const material = Object.values(expected.caseValues).flat();
  assert.equal(new Set(material).size, material.length);
  // Make the first held-out case collide with a sample. All remaining inputs
  // depend on their own case value, including the second draw of this case.
  const generator = (name, output, input) => {
    if (!["quality-small-make", "make"].includes(name)) {
      if (name.startsWith("quality-challenge-"))
        return Number(input) >= 101 && Number(input) <= 105 ? "wrong\n" : 2 * Number(input) + "\n";
      return output;
    }
    const [subtask, index, value, ordinal] = input.trim().split(" ");
    const purpose = name === "make" ? "final" : "holdout";
    assert.ok(value === expected.caseValues[protocol.caseCoordinate(purpose, Number(subtask), Number(index))][ordinal]);
    if (name === "make") return output;
    if (index === "1" && ordinal === "0") return "2\n";
    return 1000 + parseInt(value.slice(0, 10), 16) + "\n";
  };
  const deliveries = [];
  for (const worker of [f, runnerFixture(t)]) {
    worker.calls.transform = generator;
    worker.workflow.execution.connection = { manager };
    const result = await worker.workflow.runSandbox(job, wire, noop);
    const checks = result.execution.verification.checks;
    const draws = checks.filter(c => c.draw && !c.draw.repeat);
    assert.equal(draws.length, 70);
    const inputDigests = draws.map(c => c.output);
    const required = draws.filter(
      (c, i) =>
        i < 2 ||
        c.role === "make" ||
        expected.caseValues[protocol.caseCoordinate(c.draw.purpose, ...c.args.map(Number))][c.draw.ordinal].startsWith(
          "0"
        )
    );
    assert.deepEqual(
      checks.filter(c => c.draw?.repeat).map(c => c.output),
      required.map(c => c.output)
    );
    const { verifyDrawInputs } = require("./ai-dataset.ts");
    for (const removed of [required[0], required[1], required.at(-1)]) {
      const unpaired = checks.filter(c => !c.draw?.repeat || c.input !== removed.input);
      await assert.rejects(verifyDrawInputs(manager, wire, unpaired), /INVALID_SANDBOX_RESPONSE/);
    }
    assert.deepEqual(
      checks
        .filter(c => c.draw)
        .slice(0, 4)
        .map(c => [c.draw.ordinal, c.draw.repeat]),
      [
        [0, 0],
        [0, 1],
        [1, 0],
        [1, 1]
      ]
    );
    assert.equal(inputDigests[0], sha("2\n"));
    assert.notEqual(inputDigests[0], inputDigests[1]);
    const serialized = JSON.stringify([job, worker.calls.events, [...f.rows.values()], result]);
    assert.ok(material.every(value => !serialized.includes(value)));
    const partial = structuredClone(result);
    partial.execution.verification.checks = partial.execution.verification.checks.slice(0, -1);
    const partialRows = executionReceipts(wire, result.operation.key, partial, true);
    assert.equal(partialRows.at(-1).outcome, "inconclusive");
    assert.ok(partialRows.at(-1).summary.draws.length >= draws.length);
    const missing = structuredClone(result);
    missing.execution.verification.checks = missing.execution.verification.checks.filter(
      c => c.input !== draws[1].input
    );
    missing.execution.work.freshSeeds--;
    missing.execution.reuse.inputs++;
    assert.throws(() => executionReceipts(wire, result.operation.key, missing), /INVALID_SANDBOX_RESPONSE/);
    const corrupt = structuredClone(result);
    corrupt.execution.verification.checks.find(c => c.draw?.repeat).output = "0".repeat(64);
    assert.throws(() => executionReceipts(wire, result.operation.key, corrupt), /INVALID_SANDBOX_RESPONSE/);
    const forged = structuredClone(result);
    for (const c of forged.execution.verification.checks) if (c.draw) c.input = sha("unassigned");
    await assert.rejects(
      worker.workflow.execution.confirmExecution(job, wire, result.operation.key, forged),
      /INVALID_SANDBOX_RESPONSE/
    );
    deliveries.push({ inputDigests, corpus: result.corpus });
  }
  assert.deepEqual(deliveries[0], deliveries[1]);
  const lost = runnerFixture(t);
  lost.workflow.execution.connection = { manager };
  let n = 0;
  lost.calls.transform = (role, out) => (role === "quality-small-make" ? ++n + "\n" : out);
  await assert.rejects(lost.workflow.runSandbox(job, wire, noop), error => {
    assert.equal(error.failure.observations[0].kind, "generator_not_reproducible");
    assert.match(error.message, /same case value run twice produced different bytes/i);
    assert.ok(material.every(value => !JSON.stringify(error).includes(value)));
    return true;
  });
});

test("replacing a disclosed holdout rotates the dataset and retirement keeps an identity tombstone", async t => {
  const f = admissionFixture(t, true);
  const { store, admit } = await provisionDataset(t, f);
  const { job, manager, request } = f;
  const dataset = job.state.dataset;
  const { loadExclusions } = require("./ai-holdout.ts");
  await loadExclusions({ query: async () => [{ retired: [{ input: sha("seen") }] }] }, job);
  assert.equal(job.state.dataset, undefined);
  assert.equal(job.state.datasetRevision, 2);
  await admit();
  const { sweepDatasets } = require("./ai-dataset.ts");
  const now = new Date();
  const row = store[0];
  row.expiresAt = now;
  let pinned = true;
  const db = {
    manager: { find: async () => [row] },
    transaction: async (_, fn) =>
      fn({
        findOne: async entity => (entity.name === "AiJobEntity" ? job : row),
        update: async (_entity, id, patch) => {
          assert.equal(id, row.id);
          Object.assign(row, patch);
        },
        query: async () => (pinned ? [1] : [])
      })
  };
  await sweepDatasets(db, now);
  assert.ok(row.ciphertext);
  pinned = false;
  await sweepDatasets(db, row.expiresAt);
  assert.ok(row.retiredAt);
  assert.equal(row.ciphertext, null);
  await assert.rejects(drawValues(manager, { ...request, dataset }), /AI_DATASET_UNAVAILABLE/);
  assert.equal(store.length, 2);
});

test("both bounded progress windows preserve cumulative delivery counters without raw fields", async () => {
  const rows = [];
  const receiver = new protocol.AiProgressWindow(async row => {
    rows.push(row);
    return true;
  });
  const sender = new protocol.AiProgressWindow(row => receiver.push(row));
  const attemptId = randomUUID();
  const storage = protocol.storageCounts();
  const telemetry = { version: 1, attemptId, startedAt: 123, series: [] };
  for (let i = 1; i <= 100; i++) {
    storage.upload = { requests: i, bytes: i * 12 };
    sender.push({ finished: false, storage, telemetry, secret: "discard" });
  }
  sender.finishSending();
  await receiver.finish();
  assert.deepEqual(
    rows.map(row => row.completed),
    [1, 100]
  );
  assert.deepEqual(rows.at(-1), { phase: "storage", completed: 100, total: 0, storage, telemetry });
  assert.equal(rows[0].storage.upload.bytes, 12);
});

test("the development filter allocates two different inputs even to the tenth subtask", async t => {
  const { job, qualify, calls } = admissionFixture(t, true);
  job.input.features.developmentCases = 16;
  const subtasks = Array.from({ length: 10 }, (_, index) => ({ id: index + 1 }));
  job.state.plan.subtasks = subtasks;
  job.state.caseAllocation.cases = subtasks.map(s => ({ subtask: s.id, seed: 1 }));
  const previous = calls.transform;
  calls.transform = (role, out, input) => {
    if (role === "quality-small-make") {
      const [subtask, scenario] = input.split(" ").map(Number);
      return subtask * 100000 + scenario + "\n";
    }
    return previous(role, out, input);
  };
  await qualify([0, 1]);
  const result = calls.events.filter(e => e.type === "complete").at(-1);
  assert.equal(result.qualification.fuzzPassed, 20);
  const legal = result.execution.verification.checks.filter(c => c.role === "validator" && c.phase === "differential");
  for (const { id } of subtasks)
    assert.equal(new Set(legal.filter(c => Number(c.args[0]) === id).map(c => c.input)).size, 2);
});

test("the deterministic sample takes two per generator and subtask, every final draw and one of sixteen", () => {
  const sample = protocol.drawSampler();
  for (const role of ["make", "quality-small-make"])
    for (const subtask of [1, 2]) {
      const take = value => sample(role, subtask, "development", value);
      assert.deepEqual(["a", "b", "c"].map(take), [true, true, false]);
      assert.deepEqual([..."0123456789abcdef"].filter(take), ["0"]);
      assert.ok(sample(role, subtask, "final", "a"));
    }
});

test("large terminal evidence leaves SQL bounded and reopens only the authenticated winning payload", async () => {
  const { splitResult, loadResult, INLINE_RESULT_BYTES } = require("./ai-result-storage.ts");
  const content = "x".repeat(INLINE_RESULT_BYTES);
  assert.equal(splitResult({ status: "Complete", result: { body: "small" } }), undefined);
  for (const [status, key] of [
    ["Complete", "result"],
    ["Failed", "partialExecution"]
  ]) {
    const original = { status, finished: true, [key]: { body: content } };
    const { metadata, data } = splitResult(original);
    assert.equal(metadata.payload.sha256, sha(data));
    assert.ok(JSON.stringify(metadata).length < 300);
    assert.equal(metadata[key], undefined);
    const open = async bytes => {
      const execution = { result: structuredClone(metadata) };
      await loadResult(
        {
          readObject: async (name, limit) => {
            assert.equal(name, "attempt-" + sha(data));
            assert.equal(limit, data.length);
            return bytes;
          }
        },
        "attempt-",
        execution
      );
      return execution.result;
    };
    assert.deepEqual(await open(data), original);
    await assert.rejects(open(data.subarray(1)), /INVALID_SANDBOX_RESPONSE/);
    const foreign = Buffer.from(data);
    foreign[100] = 65;
    await assert.rejects(open(foreign), /INVALID_SANDBOX_RESPONSE/);
  }
});

test("a promoted search input gets a private repetition before replacing an official case", async t => {
  const f = admissionFixture(t, true);
  await provisionDataset(t, f);
  const { calls, workflow, job, request } = f;
  const normal = calls.transform;
  request.quality.extraAttempts = 2;
  calls.transform = (role, out, input) => {
    if (role === "make" && Number(input.split(" ")[1]) >= 1e9) return "201\n";
    if (role.startsWith("quality-challenge-")) return Number(input) === 201 ? "bad" : 2 * Number(input) + "\n";
    return normal(role, out, input);
  };
  const final = await workflow.runSandbox(job, request, noop);
  const wire = calls.requests.at(-1);
  assert.equal(final.corpus.filter(c => c.origin === "adversarial").length, 1);
  const checks = final.execution.verification.checks;
  assert.deepEqual(
    checks.filter(c => c.draw?.purpose === "search").map(c => c.draw.repeat),
    [0, 1]
  );
  const corrupt = structuredClone(final);
  corrupt.execution.verification.checks = checks.filter(c => !(c.draw?.purpose === "search" && c.draw.repeat));
  assert.throws(() => executionReceipts(wire, wire.operationKey, corrupt), /INVALID_SANDBOX_RESPONSE/);
});

test("a warm generator needs confirmed bytes for the same executable and scenario", async t => {
  const { calls, qualify, job, rows } = admissionFixture(t, true);
  job.input.features.developmentCases = 16;
  await qualify([0, 1]);
  const op = [...rows.values()].find(row => row.kind === "operation");
  assert.equal(op.summary.draws.length, 16);
  op.summary.draws.pop();
  calls.executed.length = 0;
  await qualify([0, 1]);
  assert.deepEqual(calls.executed, ["quality-small-make"]);
  const wire = calls.requests.at(-1);
  const result = calls.events.filter(e => e.type === "complete").at(-1);
  assert.throws(
    () => executionReceipts({ ...wire, confirmedDraws: [] }, wire.operationKey, result),
    /INVALID_SANDBOX_RESPONSE/
  );
  assert.throws(
    () =>
      executionReceipts(wire, wire.operationKey, {
        ...result,
        qualification: { ...result.qualification, rejected: ["boundary"] }
      }),
    /INVALID_SANDBOX_RESPONSE/
  );
});

test("the thousand-case envelope bounds redraws and separates private delivery bytes from the stored request", async t => {
  const { deriveValues } = require("./ai-dataset.ts");
  const subtasks = Array.from({ length: 333 }, (_, i) => i + 1);
  const cases = subtasks.flatMap(subtask => [1, 2, 3].map(seed => ({ subtask, seed })));
  cases.push({ subtask: 1, seed: 4 });
  const request = {
    operation: "generate",
    verification: { version: 1 },
    cases,
    boundaryCases: subtasks.flatMap(subtask =>
      Array.from({ length: 18 }, (_, i) => ({ subtask, seed: i + 1, family: "coverage" }))
    ),
    quality: {
      fuzzCases: subtasks.map(subtask => ({ subtask, seed: 1 })),
      extraAttempts: 16,
      challenges: Array.from({ length: 4 }, () => ({ subtasks }))
    }
  };
  const values = await deriveValues(Buffer.alloc(32), request);
  assert.equal(Object.keys(values).length, 333 * (18 + 1 + 16));
  const bytes = Buffer.byteLength(JSON.stringify(values));
  assert.ok(bytes < 12 * 1024 * 1024);
  t.diagnostic(JSON.stringify({ cases: cases.length, coordinates: Object.keys(values).length, deliveryBytes: bytes }));
  const small = {
    ...request,
    verification: {},
    quality: undefined,
    cases: [],
    boundaryCases: Array(20001).fill({ subtask: 1, seed: 1 })
  };
  await assert.rejects(deriveValues(Buffer.alloc(32), small), /AI_DATASET_UNAVAILABLE/);
});

test("Nest registers the initialized service and wakes the waiter directly and from another backend process", async t => {
  const { backend } = require("./ai-completion.fixture.cjs");
  const path = require.resolve("./ai-completion.fixture.cjs");
  const { fork } = require("node:child_process");
  const { JudgeGateway } = require("../judge/judge.gateway.ts");
  const local = await backend(() => {}); // No Redis loopback to mask a split local map.
  t.after(() => local.app.close());
  assert.equal(local.app.get(JudgeGateway).execution, local.service);
  assert.ok(local.queue.taskServices.get("AiExecution") === local.service);
  const handler = { active: async () => [] };
  local.submission.registerShadowHandler("12345678", handler);
  assert.equal(
    local.queue.taskServices.get("Submission").shadowHandler("12345678-0000-8000-8000-000000000000"),
    handler
  );
  t.mock.timers.enable({ apis: ["setTimeout"] }); // Do not allow a poll to satisfy either assertion.
  for (const remote of [false, true]) {
    const taskId = randomUUID();
    local.row.state = "Running";
    let state;
    const pending = local.wait(taskId).then(result => {
      state = result;
    });
    await flush();
    assert.equal(local.service.notifications.pending.size, 1);
    if (remote) {
      const peer = fork(path, [], { execArgv: [] });
      const messages = [];
      peer.on("message", event => {
        if (event.committed) local.row.state = event.committed;
        else {
          messages.push(event);
          local.bus.emit("message", event.channel, event.message);
        }
      });
      peer.send(taskId);
      const [code] = await require("node:events").once(peer, "exit");
      assert.equal(code, 0);
      assert.deepEqual(messages, [{ channel: "judge-jobs-available", message: "ai-finished:" + taskId }]);
    } else await local.finish(taskId);
    await flush();
    assert.equal(state, "Failed");
    await pending;
    assert.equal(local.service.notifications.pending.size, 0);
  }
  assert.equal(local.reads(), 4);
});

test("seeded qualification members are available when a new final request exhausts its first scenario", async t => {
  const f = admissionFixture(t, true);
  const { calls, qualify, job, workflow, request } = f;
  await provisionDataset(t, f);
  job.input.features.developmentCases = 16;
  const values = Array.from({ length: 16 }, (_, i) => i + 1 + "\n");
  calls.legal = input => values.includes(input);
  calls.transform = (role, out, input) =>
    role === "quality-small-make" ? values[(Number(input.split(" ")[1]) - 1) % values.length] : out;
  await qualify([0, 1]);
  assert.equal(request.dataset, undefined);
  Object.assign(request, verificationPolicy(job));
  await assert.rejects(workflow.runSandbox(job, request, noop), error => {
    assert.deepEqual(error.discoveredDomain?.inputs, values);
    assert.equal(error.discoveredDomain.proof.draws, 24);
    return true;
  });
  const [qualification, final] = calls.requests;
  assert.ok(qualification.dataset);
  assert.deepEqual(final.dataset, qualification.dataset);
  assert.deepEqual(
    final.verification.development.map(item => item.input),
    values
  );
});

test("a reproduction mismatch in shared qualification repairs the small generator and requalifies the set", async t => {
  const f = admissionFixture(t, true);
  const { workflow, job, problem, snapshot, calls } = f;
  await provisionDataset(t, f);
  job.input.features.developmentCases = 16;
  const before = job.state.qualityArtifacts.smallMakeCode;
  const transform = calls.transform;
  let n = 0,
    repairs = 0;
  calls.transform = (role, out, input) => (role === "quality-small-make" ? ++n + "\n" : transform(role, out, input));
  const local = workflow.execution.runLocal;
  const { AiError } = require("./ai.types.ts");
  const { routingFailure } = require("./ai-evidence-policy.ts");
  let row;
  workflow.execution.runLocal = async (...args) => {
    try {
      return await local(...args);
    } catch (failure) {
      row = { id: randomUUID(), observation: failure.failure.observations[0] };
      const error = new AiError("SANDBOX_GENERATION_FAILED");
      error.observationId = row.id;
      error.failure = routingFailure(row.observation);
      throw error;
    }
  };
  workflow.keptFailure = async (_, id) => (id === row.id ? row : null);
  workflow.repairProgram = async (_job, _config, _problem, _snapshot, role, kept, kind) => {
    assert.equal(++repairs, 1);
    assert.equal(role, "quality-small-make");
    assert.equal(kind, "automatic");
    assert.equal(kept.observation.kind, "generator_not_reproducible");
    calls.transform = transform;
    job.state.qualityArtifacts.smallMakeCode = before + "\n// repaired";
    return true;
  };
  assert.equal(await workflow.qualifyCandidate(job, problem, snapshot, [0, 1], {}), true);
  assert.equal(repairs, 1);
  assert.deepEqual(
    calls.requests.map(r => r.quality.smallMakeCode),
    [before, job.state.qualityArtifacts.smallMakeCode]
  );
  assert.deepEqual(
    calls.requests.map(r => r.quality.challenges.length),
    [2, 2]
  );
  assert.notEqual(calls.requests[0].operationKey, calls.requests[1].operationKey);
});

function deliveryStorage(f) {
  const objects = new Map();
  const execution = f.workflow.execution;
  const queued = [];
  execution.coordinator = { assertJob: noop, assertReplayAccess: noop };
  execution.connection.getRepository = () => ({ update: async () => ({ affected: 1 }) });
  execution.connection.transaction = async (_, run) => run({ insert: async (_, row) => queued.push(row) });
  execution.judgeQueueService = {
    enqueue: async (_id, _type, _priority, _manager, requirements) => {
      queued.at(-1).requirements = requirements;
    },
    notifyJobsAvailable() {}
  };
  execution.fileService = {
    putTemporaryObject: async (name, data) => objects.set(name, Buffer.from(data)),
    readObject: async name => objects.get(name)
  };
  async function deliver(request) {
    const key = require("./ai-operation.ts").aiOperationKey(f.job.id, request);
    const bytes = Buffer.from(JSON.stringify({ ...request, operationKey: key }));
    const id = await execution.dispatch(f.job.id, key, request.operation, bytes, [], request.replay ? [] : undefined);
    const delivery = await execution.prepareTask(id, 1, queued.at(-1));
    return { id, wire: delivery.extraInfo.request };
  }
  return { deliver, objects, queued };
}

test("failed private stdin never reaches artifacts, previews, logs, telemetry, stored requests or uploads on either path", async t => {
  const f = admissionFixture(t, true);
  const { job, request, manager, calls, workflow, root } = f;
  await provisionDataset(t, f);
  const { deliver, objects, queued } = deliveryStorage(f);
  const coordinate = protocol.caseCoordinate("holdout", 1, request.quality.fuzzCases[0].seed);
  const marker = (await drawValues(manager, { ...request, dataset: job.state.dataset })).caseValues[coordinate][0];
  const absent = data => {
    const bytes = Buffer.isBuffer(data) ? data : Buffer.from(JSON.stringify(data));
    assert.ok(!bytes.includes(marker) && !bytes.includes(Buffer.from(marker, "hex")), "private case value escaped");
  };
  calls.logs = [];
  const roles = new Set();
  for (const remote of [false, true]) {
    for (const [mode, kind] of [
      ["oversize", "output_limit"],
      ["crash", "runtime_error"],
      ["timeout", "time_limit"],
      ["killed", "runtime_error"],
      ["mismatch", "generator_not_reproducible"],
      ["echo", "runtime_error"]
    ]) {
      let launches = 0;
      calls.exit = (name, input, options, outside, status) => {
        absent(options);
        if (name !== "quality-small-make") return;
        roles.add(name);
        assert.ok(input.includes(marker));
        assert.equal(options.parameters.length, 2);
        assert.equal(typeof options.stdin, "object");
        assert.equal(options.stderr, "/dev/null");
        launches++;
        fs.writeFileSync(
          outside(options.stdout),
          mode === "oversize" ? Buffer.alloc(16 * 1024 * 1024 + 1) : mode === "mismatch" ? launches + "\n" : input
        );
        const ok = ["oversize", "echo", "mismatch"].includes(mode);
        return {
          status: ok ? status.OK : mode === "timeout" ? status.TimeLimitExceeded : status.RuntimeError,
          code: ok ? 0 : 1,
          termination: ["timeout", "killed"].includes(mode) ? "signaled" : "exited",
          time: 100000,
          memory: 1024
        };
      };
      let failure;
      if (remote) {
        const { wire, id } = await deliver({ ...request, dataset: job.state.dataset });
        const result = await f.remote(wire, id);
        assert.equal(result.status, "Failed");
        failure = result.failure;
        for (const [name, bytes] of calls.uploads) {
          absent(name);
          absent(bytes);
        }
        assert.deepEqual(calls.uploads, []);
      } else {
        const error = await workflow.runSandbox(job, request, noop).then(
          () => null,
          e => e
        );
        absent([error, error.message, error.stack]);
        failure = error.failure;
      }
      const parsed = protocol.parseAiRunFailure(failure);
      const observation = parsed?.observations[0];
      assert.equal(observation?.kind, kind, mode + " " + (remote ? "remote" : "local"));
      assert.equal(launches, mode === "mismatch" ? 2 : 1);
      assert.deepEqual(observation.artifacts, []);
      assert.deepEqual(observation.generatorDraw, { dataset: job.state.dataset, purpose: "holdout", ordinal: 0 });
      absent([failure, job, calls.events, calls.logs, queued, [...f.rows.values()]]);
      for (const bytes of objects.values()) absent(bytes);
      for (const name of fs.readdirSync(root, { recursive: true })) {
        const filename = path.join(root, name);
        absent(name);
        if (fs.lstatSync(filename).isFile()) absent(fs.readFileSync(filename));
      }
    }
  }
  assert.deepEqual([...roles], ["quality-small-make"]);
});

test("a repaired seeded generator receives the original redraw in three fresh replays even after revision rotation", async t => {
  const f = admissionFixture(t, true);
  const { job, workflow, calls, snapshot, problem, request } = f;
  const { admit } = await provisionDataset(t, f);
  const original = job.state.dataset;
  const role = "quality-small-make";
  let failedInput;
  calls.exit = (name, input, options, outside, status) => {
    if (name !== role) return;
    if (input.trim().endsWith(" 0")) {
      fs.writeFileSync(outside(options.stdout), "2\n"); // Force collision with the sample.
      return { status: status.OK, code: 0, termination: "exited", time: 10, memory: 100 };
    }
    failedInput = input;
    return { status: status.RuntimeError, code: 1, termination: "exited", time: 10, memory: 100 };
  };
  const failure = await workflow.runSandbox(job, request, noop).then(
    () => null,
    e => e.failure
  );
  const observation = protocol.parseAiRunFailure(failure).observations[0];
  const expected = { dataset: original, purpose: "holdout", ordinal: 1 };
  assert.deepEqual(observation.generatorDraw, expected);
  const { replayPlan } = require("./ai-replay.ts");
  const options = { customChecker: false, protocol: false, seeded: true };
  const { plan } = replayPlan(observation, options);
  assert.deepEqual(plan.generatorDraw, expected);
  assert.equal(replayPlan({ ...observation, generatorDraw: undefined }, options).unsupported, "NOT_REPLAYABLE");
  assert.equal(
    protocol.parseAiRunFailure({
      ...failure,
      observations: [{ ...observation, generatorDraw: { ...expected, ordinal: 8 } }]
    }),
    null
  );
  const { AiEvidenceService } = require("./ai-evidence.service.ts");
  const view = Object.create(AiEvidenceService.prototype).view(
    {
      id: randomUUID(),
      observation: { ...observation, phase: "development", caseOrigin: "development" }
    },
    job
  );
  assert.ok(!JSON.stringify(view).includes(original.id));
  job.state.datasetRevision++;
  delete job.state.dataset;
  await admit();
  assert.notEqual(job.state.dataset.id, original.id);
  workflow.publisher = { snapshot: async () => snapshot };
  job.state.qualityArtifacts.smallMakeCode += "\n// consumes four tokens";
  const { request: replay } = await workflow.replayRequest(job, problem, plan);
  assert.deepEqual(replay.dataset, original);
  const inputs = [];
  calls.exit = (name, input, options, _outside, status) => {
    if (name !== role) return;
    inputs.push(input);
    assert.equal(options.parameters.length, 2);
    if (input !== failedInput) return { status: status.RuntimeError, code: 1, termination: "exited" };
  };
  const response = await workflow.execution.replay(job, replay, []);
  assert.deepEqual(
    response.replay.runs.map(row => row.outcome),
    ["passed", "passed", "passed"]
  );
  const operation = [...f.rows.values()].find(row => row.kind === "operation" && row.summary.operation === "replay");
  assert.deepEqual(operation.summary.generatorDraw, expected);
  const { objects, queued, deliver } = deliveryStorage(f);
  const { wire, id } = await deliver(replay);
  assert.ok(queued.at(-1).requirements.includes("ai:generatorReplay:1"));
  assert.equal(Object.values(wire.caseValues).flat().filter(Boolean).length, 1);
  const remote = await f.remote(wire, id);
  assert.equal(remote.status, "Complete");
  assert.deepEqual(remote.result.replay.runs, response.replay.runs);
  assert.ok(
    inputs.length === 6 && inputs.every(input => input === failedInput && input.trim().split(" ").length === 4)
  );
  const marker = failedInput.split(" ")[2];
  assert.ok(!JSON.stringify([job, failure, [...f.rows.values()], queued, response, remote]).includes(marker));
  assert.ok([...objects.values()].every(bytes => !bytes.includes(marker)));
  const checks = response.execution.verification.checks;
  assert.ok(checks.every(check => !check.origin && check.phase === "diagnostic"));
  await require("./ai-dataset.ts").verifyDrawInputs(f.manager, replay, checks);
  checks[0].input = sha("1 1\n");
  await assert.rejects(
    require("./ai-dataset.ts").verifyDrawInputs(f.manager, replay, checks),
    /INVALID_SANDBOX_RESPONSE/
  );
});

test("GCC whole-program flags follow negotiated standalone role profiles through admission, verification and replay", async t => {
  const { aiRequirements, skippedAiRequirements } = require("../judge/ai-requirements.ts");
  const { buildPolicy } = require("./ai-execution-receipts.ts");
  const { aiRunProfiles } = require("./ai-run-profiles.ts");
  const { job, calls, admit, qualify, request, workflow, snapshot, problem, rows } = admissionFixture(t, true);
  const peers = job.state.workflow.contract.available;
  const old = { ...peers[0], wholeProgram: undefined };
  const modern = { ...peers[0] };
  assert.equal(modern.wholeProgram, 1);
  assert.equal(job.state.wholeProgram, undefined);
  const legacy = structuredClone(job);
  buildPolicy(legacy);
  assert.ok(!legacy.state.wholeProgram);
  job.input.features.wholeProgram = aiJobFeatures({}).wholeProgram;
  const previous = structuredClone(job);
  previous.state.workflow.contract.available = [old];
  buildPolicy(previous);
  assert.equal(previous.state.wholeProgram, 0);
  previous.state.workflow.contract.available = [modern];
  buildPolicy(previous);
  assert.equal(previous.state.wholeProgram, 0);
  peers.unshift(old);
  const compiled = new Map();
  calls.compiler = (source, flags) => {
    if (!compiled.has(source)) compiled.set(source, []);
    compiled.get(source).push(flags);
  };
  await admit("make", request.makeCode);
  assert.equal(job.state.wholeProgram, 1);
  const first = calls.requests.at(-1);
  const flag = "ai:wholeProgram:1";
  assert.ok(aiRequirements(first).includes(flag));
  assert.ok(skippedAiRequirements(old).includes(flag));
  assert.ok(!skippedAiRequirements(modern).includes(flag));
  for (const [name, profile] of Object.entries(first.profiles.roles))
    assert.equal(!!profile.wholeProgram, ["generator", "validator"].includes(name));
  const tampered = structuredClone(first.profiles);
  tampered.roles.std.wholeProgram = true;
  assert.equal(protocol.parseAiExecutionProfiles(tampered), null);
  assert.deepEqual(protocol.parseAiExecutionProfiles(first.profiles), first.profiles);
  await qualify([0, 1]);
  const profiles = aiRunProfiles(problem.type, snapshot.judgeInfo, job.state.plan, null, true).profiles;
  await workflow.runSandbox(job, { ...request, profiles }, noop);
  const optimized = [request.makeCode, request.quality.smallMakeCode, request.validatorCode];
  for (const [source, batches] of compiled) {
    const modes = batches.map(flags => flags.filter(flag => flag === "-fwhole-program").length);
    assert.deepEqual(
      modes,
      [request.makeCode, request.validatorCode].includes(source) ? [1, 0] : [Number(optimized.includes(source))]
    );
  }
  assert.equal(compiled.size, 8);
  assert.equal(calls.compiled.length, 10);
  const hashes = new Set();
  for (const profile of [profiles, request.profiles]) {
    const result = await workflow.execution.replay(
      job,
      {
        ...first,
        operationKey: undefined,
        profiles: profile,
        replay: { ...first.replay, repeat: 1 }
      },
      []
    );
    hashes.add(result.execution.builds.items[0].key);
  }
  assert.equal(hashes.size, 2);
  // Neither the optimized build nor the -O0 link check is an ordinary -O2 build.
  assert.equal(calls.compiled.length, 11);
  assert.equal(
    [...rows.values()].filter(row => row.kind === "build" && row.summary.subject.profile.wholeProgram && row.fresh)
      .length,
    3
  );
});

test("final inputs share slots across validators, oracles and slow candidates, with ordered independent measurements", async t => {
  const { calls, job, request, workflow, rows } = admissionFixture(t, true);
  job.input.features.developmentCases = 16;
  request.quality.challenges[1].kind = "slow";
  const prior = calls.transform;
  calls.transform = (role, output, input) => (role === "quality-challenge-1" ? output : prior(role, output, input));
  const groups = new Map(
    ["validator", "quality-oracle", "quality-challenge-1"].map(role => [role, Promise.withResolvers()])
  );
  const active = new Set(),
    paired = new Set();
  let delayed = false,
    retry = false;
  calls.onLaunch = async (role, input) => {
    if (Number(input) > 100) assert.equal(active.size, 0);
    if (!groups.has(role) || !["12\n", "13\n"].includes(input)) return;
    if (role === "validator" && delayed) {
      assert.equal(active.size, 0);
      retry = true;
      return;
    }
    active.add(input);
    if (active.size === 2) {
      paired.add(role);
      groups.get(role).resolve();
    }
    await groups.get(role).promise;
    if (input === "12\n") await flush();
    active.delete(input);
  };
  calls.exit = (role, input, options, outside, status) => {
    if (role !== "validator" || !["12\n", "13\n"].includes(input)) return;
    fs.writeFileSync(outside(options.stdout), "");
    fs.writeFileSync(outside(options.stderr), "");
    if (input === "12\n" && !delayed) {
      delayed = true;
      return { status: status.TimeLimitExceeded, termination: "signaled", code: 1, time: 5000000000, memory: 42 };
    }
    return {
      status: status.OK,
      termination: "exited",
      code: 0,
      time: Number(input) * 1000000,
      memory: Number(input) * 1024
    };
  };
  calls.timeout = (role, input) => role === "quality-challenge-1" && Number(input) >= 101;
  const final = await workflow.runSandbox(job, { ...request, ...verificationPolicy(job) }, noop);
  assert.deepEqual(paired, new Set(groups.keys()));
  assert.ok(retry);
  const checks = final.execution.verification.checks.filter(
    c => c.role === "validator" && [sha("12\n"), sha("13\n")].includes(c.input)
  );
  assert.deepEqual(
    checks.map(c => [c.phase, c.timeMs, c.memoryBytes]),
    [
      ["contention", 5000, 42],
      ["independent", 13, 13 * 1024],
      ["independent", 12, 12 * 1024]
    ]
  );
  const contention = [...rows.values()].filter(r => r.summary.item?.phase === "contention");
  assert.equal(contention.length, 1);
  assert.equal(contention[0].summary.credit, null);
  for (const role of ["quality-oracle", "quality-challenge-1"]) {
    const independent = final.execution.verification.checks.filter(
      c => c.phase === "independent" && !c.basis && c.role === role
    );
    assert.deepEqual(
      independent.map(c => c.input),
      Array.from({ length: 64 }, (_, i) => sha(i + 11 + "\n"))
    );
  }
});

test("a failed validator settles earlier rows and suppresses only later pending launches", async t => {
  const { calls, job, request, workflow } = admissionFixture(t, true);
  job.input.features.developmentCases = 16;
  calls.slots = 3;
  const later = Promise.withResolvers();
  let failingTask;
  const launched = [];
  calls.beforeInput = input => (input === "12\n" || input === "14\n" ? later.promise : undefined);
  calls.onLaunch = (role, input, options) => {
    if (role !== "validator") return;
    launched.push(input);
    if (input === "13\n") failingTask = path.dirname(options.tempDirectoryOutside);
  };
  calls.taskSettled = directory => {
    if (directory === failingTask) setImmediate(later.resolve);
  };
  calls.legal = input => input !== "13\n";
  await assert.rejects(workflow.runSandbox(job, { ...request, ...verificationPolicy(job) }, noop), error => {
    assert.ok(launched.includes("12\n"));
    assert.ok(!launched.includes("14\n"));
    assert.ok(launched.includes("13\n"));
    const observation = error.failure.observations[0];
    assert.equal(observation.kind, "validator_rejection");
    assert.equal(observation.scenarioIndex, 3);
    assert.equal(observation.artifacts.find(a => a.role === "input").sha256, sha("13\n"));
    assert.doesNotMatch(JSON.stringify(error.failure), /sibling run/);
    return true;
  });
});

test("an earlier reference disagreement precedes a later validator rejection in the same wave", async t => {
  const { calls, job, request, workflow } = admissionFixture(t, true);
  job.input.features.developmentCases = 16;
  const previous = calls.transform;
  calls.transform = (role, out, input) => (role === "std" && input === "12\n" ? "wrong\n" : previous(role, out, input));
  calls.legal = input => input !== "13\n";
  await assert.rejects(workflow.runSandbox(job, { ...request, ...verificationPolicy(job) }, noop), error => {
    const checks = error.partialExecution.verification.checks;
    assert(checks.some(c => c.input === sha("13\n") && c.role === "validator" && c.outcome !== "pass"));
    assert(!checks.some(c => c.input === sha("13\n") && c.role === "std"));
    const failure = error.failure.observations[0];
    assert.equal(failure.kind, "solver_disagreement");
    assert.equal(failure.role, "std");
    assert.equal(failure.scenarioIndex, 2);
    assert.equal(failure.artifacts.find(a => a.role === "input").sha256, sha("12\n"));
    return true;
  });
});

test("the evidence of a wrong answer follows its exact output across concurrent runs of the same role", async t => {
  const { calls, job, request, workflow } = admissionFixture(t, true);
  job.input.features.developmentCases = 16;
  calls.slots = 4;
  const first = Promise.withResolvers();
  let firstTask;
  calls.onLaunch = (role, input, options) => {
    if (role !== "std") return;
    if (input === "12\n") firstTask = path.dirname(options.tempDirectoryOutside);
    if (input === "13\n") return first.promise;
  };
  calls.taskSettled = directory => {
    if (directory === firstTask) setImmediate(first.resolve);
  };
  calls.exit = (role, input, options, outside, status) => {
    if (role !== "std" || !["12\n", "13\n"].includes(input)) return;
    fs.writeFileSync(outside(options.stdout), input === "12\n" ? "wrong\n" : "26\n");
    return {
      status: status.OK,
      termination: "exited",
      code: 0,
      time: Number(input) * 1000000,
      memory: Number(input) * 1024
    };
  };
  await assert.rejects(workflow.runSandbox(job, { ...request, ...verificationPolicy(job) }, noop), error => {
    const runs = error.partialExecution.verification.checks.filter(
      c => c.role === "std" && !c.basis && [sha("12\n"), sha("13\n")].includes(c.input)
    );
    assert.deepEqual(
      runs.map(c => [c.input, c.timeMs, c.memoryBytes]),
      [
        [sha("12\n"), 12, 12288],
        [sha("13\n"), 13, 13312]
      ]
    );
    const observation = error.failure.observations[0];
    assert.equal(observation.role, "std");
    assert.equal(observation.scenarioIndex, 2);
    assert.equal(observation.artifacts.find(a => a.role === "input").sha256, sha("12\n"));
    assert.deepEqual([observation.execution.timeMs, observation.execution.memoryBytes], [12, 12288]);
    return true;
  });
});

const linkMacros = ["-D__OPTIMIZE__=1", "-U__NO_INLINE__", "-D_FORTIFY_SOURCE=3"];

for (const role of ["make", "validator"])
  test("Self Eval link failure routes " + role + " to repair and replays the exact flags", async t => {
    const { calls, request, job, workflow, snapshot, problem } = admissionFixture(t, true);
    const { aiRunProfiles } = require("./ai-run-profiles.ts");
    const { decideAiRepair, repairState, failureContext, modelVisible } = require("./ai-repair.ts");
    const { routingFailure } = require("./ai-evidence-policy.ts");
    const field = role + "Code";
    request[field] = job.state[field] = "extern void missing(); void unused() { missing(); } int main() {}";
    job.state.wholeProgram = 1;
    const optimized = aiRunProfiles(problem.type, snapshot.judgeInfo, job.state.plan, null, true);
    const link = protocol.selfEvalProfiles(optimized.profiles);
    const attempts = [];
    let failure;
    const diagnostic = "undefined reference to missing()";
    calls.linkError = (source, flags) => {
      if (source !== request[field] || flags.includes("-fwhole-program")) return;
      attempts.push(flags);
      if (flags.includes("-O0")) return diagnostic;
    };
    workflow.publisher = { snapshot: async () => snapshot };
    await assert.rejects(workflow.runSandbox(job, { ...request, ...optimized }, noop), asyncError => {
      failure = protocol.parseAiRunFailure(asyncError.failure);
      const observation = failure.observations[0];
      assert.equal(observation.kind, "compile_error");
      assert.equal(observation.phase, "compile-" + role);
      assert.equal(observation.role, role);
      const artifact = observation.artifacts.find(a => a.role === "diagnostics");
      assert.match(artifact.preview, /undefined reference to missing/);
      assert.equal(modelVisible(observation, artifact), true);
      assert.equal(failureContext(observation, artifact.preview).diagnostics, diagnostic);
      const wire = calls.requests.at(-1);
      const partial = executionReceipts(wire, wire.operationKey, { execution: asyncError.partialExecution }, true);
      const failed = partial.find(r => r.summary.item?.selfEval && r.summary.item.role === role);
      assert.equal(failed.summary.item.binary, null);
      assert.equal(failed.summary.subject.profile.wholeProgram, undefined);
      assert.equal(failed.summary.subject.profile.compileAndRunOptions.O, "0");
      assert.equal(failure.profile.executionProfiles, protocol.aiContractDigest(link));
      assert.match(failure.profile.compiler, /-O0/);
      assert.deepEqual(failed.summary.subject.profile.selfEvalLinkFlags, linkMacros);
      for (const flag of linkMacros) assert.ok(failure.profile.compiler.includes(flag));
      const decision = decideAiRepair(routingFailure(observation), workflow.repairContext(job), repairState(job.state));
      assert.equal(decision.action, "repair");
      assert.equal(decision.role, role);
      assert.equal(
        calls.events.some(e => e.type === "complete"),
        false
      );
      return true;
    });
    const { plan } = require("./ai-replay.ts").replayPlan(failure.observations[0], {
      customChecker: false,
      protocol: false
    });
    const replay = await workflow.replayRequest(job, problem, plan, failure.profile.executionProfiles);
    assert.deepEqual(replay.request.profiles, link);
    assert.equal(replay.profiles, "same");
    const replayed = await workflow.execution.replay(job, replay.request, []);
    assert.equal(protocol.aiReplayOutcome("compile_error", replayed.replay.runs), "reproduced");
    assert.match(replayed.replay.runs[0].summary, /undefined reference to missing/);
    assert.equal(attempts.length, 2);
    for (const flag of linkMacros) assert.ok(attempts[0].includes(flag));
    assert.deepEqual(attempts[0], attempts[1]);
  });

test("final generation overlaps both unoptimized link checks without installing or running them", async t => {
  const fixture = admissionFixture(t, true);
  const { calls, request, job, workflow, snapshot, problem, qualify } = fixture;
  const { aiRunProfiles } = require("./ai-run-profiles.ts");
  const { aiRequirements, skippedAiRequirements } = require("../judge/ai-requirements.ts");
  const { profileDifferences, selfEvalLimits } = require("./ai-judging-contract.ts");
  await provisionDataset(t, fixture);
  job.state.wholeProgram = 1;
  job.input.features.developmentCases = 16;
  const { profiles } = aiRunProfiles(problem.type, snapshot.judgeInfo, job.state.plan, null, true);
  const helpers = new Set([request.makeCode, request.validatorCode]);
  const compiled = [];
  const options = new Map();
  const differential = Promise.withResolvers();
  const bothCompiling = Promise.withResolvers();
  let compiling = 0;
  let overlap = false;
  calls.compiler = async (source, flags) => {
    if (!helpers.has(source) || flags.includes("-fwhole-program")) return;
    compiled.push(source);
    options.set(source, flags);
    compiling++;
    if (compiling === 2) bothCompiling.resolve();
    await differential.promise;
    compiling--;
  };
  await qualify([0, 1]);
  assert.deepEqual(compiled, []);
  calls.onLaunch = async role => {
    if (role === "quality-small-make" && !overlap) {
      await bothCompiling.promise;
      overlap = compiling === 2;
      differential.resolve();
    }
  };
  const run = { ...request, profiles, ...verificationPolicy(job) };
  const final = await workflow.runSandbox(job, run, noop);
  const wire = calls.requests.at(-1);
  assert.equal(overlap, true);
  assert.deepEqual(new Set(compiled), helpers);
  assert.equal(compiled.length, 2);
  assert.ok(aiRequirements(wire).includes("ai:selfEvalProbe:1"));
  assert.ok(
    skippedAiRequirements({ ...protocol.AI_RUNNER_CAPABILITIES, selfEvalProbe: undefined }).includes(
      "ai:selfEvalProbe:1"
    )
  );
  const published = {
    ...snapshot.judgeInfo,
    selfEval: { generatorFile: "make.cpp", validatorFile: "validator.cpp", limits: selfEvalLimits(profiles) }
  };
  assert.deepEqual(profileDifferences(profiles, published, problem.type, final.validation.selfEvalProfiles), []);
  assert.ok(profileDifferences(profiles, published, problem.type).length);
  const link = protocol.selfEvalProfiles(profiles);
  assert.deepEqual(protocol.parseAiExecutionProfiles(structuredClone(link)), link);
  const plain = structuredClone(link);
  for (const role of ["generator", "validator"]) delete plain.roles[role].selfEvalLinkFlags;
  assert.notEqual(protocol.aiContractDigest(plain), final.validation.selfEvalProfiles);
  const unsafe = structuredClone(link);
  unsafe.roles.generator.selfEvalLinkFlags.push("-DOTHER=1");
  assert.equal(protocol.parseAiExecutionProfiles(unsafe), null);
  const { verification, builds: report } = final.execution;
  assert.ok(verification.checks.every(check => check.phase !== "self-eval"));
  const links = report.items.filter(item => item.selfEval);
  assert.deepEqual(
    links.map(item => item.role),
    ["make", "validator"]
  );
  const proof = executionReceipts(wire, wire.operationKey, final);
  assert.equal(verification.preparation.builds, report.items.length - 2, "link checks install no executable");
  assert.equal(calls.executed.filter(role => role === "make").length, request.cases.length * 2);
  for (const item of links) {
    assert.notEqual(item.key, report.items.find(c => c.role === item.role).key);
    const { profile } = proof.find(r => r.kind === "build" && r.summary.item.key === item.key).summary.subject;
    assert.equal(profile.wholeProgram, undefined);
    assert.deepEqual(profile.compileAndRunOptions, { compiler: "g++", std: "c++17", O: "0", m: "64" });
    const flags = options.get(item.role === "make" ? request.makeCode : request.validatorCode);
    assert.deepEqual(profile.selfEvalLinkFlags, linkMacros);
    for (const flag of linkMacros) assert.equal(flags.filter(f => f === flag).length, 1);
    assert.deepEqual(
      flags.filter(f => f && f.startsWith("-O")),
      ["-O0"]
    );
    for (const flag of ["-std=c++17", "-Wall", "-Wextra", "-Wno-unused-result", "-DONLINE_JUDGE"])
      assert.ok(flags.includes(flag));
    assert.equal(flags.includes("-m64"), process.arch === "x64");
  }
  for (const tamper of [
    r => delete r.validation.selfEvalProfiles,
    r => r.execution.builds.items.pop(),
    r => {
      const items = r.execution.builds.items;
      items.at(-1).key = items.find(item => item.role === "validator").key;
    }
  ]) {
    const bad = structuredClone(final);
    tamper(bad);
    assert.throws(() => executionReceipts(wire, wire.operationKey, bad), /INVALID_SANDBOX_RESPONSE/);
  }
  const warm = await workflow.runSandbox(job, { ...run, referenceRetryRevision: 2 }, noop);
  assert.equal(compiled.length, 2);
  assert.equal(warm.execution.work.freshBuilds, 0);
  assert.equal(warm.execution.reuse.builds, report.items.length);
  assert.deepEqual(
    warm.execution.builds.items.map(item => [item.role, item.key, item.binary, item.reused]),
    report.items.map(item => [item.role, item.key, item.binary, true])
  );
});

test("one worker must support the admitted protocol and the exact control or dialogue request", () => {
  const { requiredAiFeatures, aiRequirements } = require("../judge/ai-requirements.ts");
  const { executionCapabilityGaps } = require("./ai-execution-receipts.ts");
  const job = {
    input: { verification: { goal: "data" }, protocol: { version: 1 }, candidatePreview: true },
    state: {}
  };
  for (const request of [
    { operation: "controls", buildReceipts: {}, controls: { items: [{ reference: "std" }] } },
    { operation: "protocol", buildReceipts: {}, protocol: { example: { stages: [{ multiple: true }] } } }
  ]) {
    const required = requiredAiFeatures(request);
    assert.deepEqual(
      aiRequirements(request),
      required.map(k => "ai:" + k + ":1")
    );
    assert(required.includes(request.operation === "protocol" ? "protocolDefaults" : "verifiedTargets"));
    const worker = protocol.AI_RUNNER_CAPABILITIES;
    assert.deepEqual(executionCapabilityGaps(job, undefined, worker, required), []);
    for (const key of new Set(["semanticControls", "protocolExecution", ...required]))
      assert.deepEqual(executionCapabilityGaps(job, undefined, { ...worker, [key]: undefined }, required), [
        key + ":1"
      ]);
  }
});

test("a stored execution keeps its negotiated bundle setting across a different serving process", async t => {
  const f = admissionFixture(t, true);
  const { queued } = deliveryStorage(f);
  const service = f.workflow.execution;
  const { withSettings, parseAiEnvironment } = require("./configuration/site.ts");
  const run = (flag, fn) => withSettings(parseAiEnvironment({ LLMOJ_AI_RESULT_BUNDLE: flag }), fn);
  for (const flag of ["0", "1"]) {
    const operationKey = "a".repeat(64);
    const jobId = f.job.id;
    const input = { jobId, operationKey, operation: "generate", cases: [], buildReceipts: { version: 1 } };
    const id = await run(flag, () =>
      service.dispatch(jobId, operationKey, "generate", Buffer.from(JSON.stringify(input)), [])
    );
    const task = await run(flag === "1" ? "0" : "1", () => service.prepareTask(id, 1, queued.at(-1)));
    assert.equal(task.extraInfo.resultBundle, flag === "1" ? 1 : undefined);
    assert.deepEqual(task.extraInfo.request, input);
  }
});

test("reserve waves find a late small pass with only the missing target and checked oracle", async t => {
  const f = admissionFixture(t, true);
  const { calls, job, qualify, workflow, request } = f;
  job.input.features.developmentCases = 16;
  await provisionDataset(t, f);
  calls.slots = 3;
  const previous = calls.transform;
  calls.transform = (role, out, input) =>
    role === "quality-challenge-1" && Number(input) >= 4107 && Number(input) < 4174
      ? "wrong\n"
      : previous(role, out, input);
  await qualify([0, 1]);
  const wire = calls.requests.at(-1);
  assert.equal(wire.quality.fuzzCases.length, 256);
  assert.equal(wire.quality.fuzzCases[255].seed, 4096 + 256);
  const preflight = calls.events.filter(e => e.type === "complete").at(-1);
  assert.equal(preflight.qualification.reserveWidth, 3);
  assert.equal(preflight.qualification.fuzzPassed, 70);
  assert.deepEqual(preflight.qualification.rejected, []);
  const checks = preflight.execution.verification.checks;
  const rows = role => checks.filter(c => c.phase === "differential" && !c.basis && c.role === role);
  for (const role of ["validator", "quality-oracle", "quality-challenge-1"]) assert.equal(rows(role).length, 70);
  assert.equal(rows("quality-challenge-0").length, 16);
  for (const role of ["std", "quality-alt-0"]) assert.equal(rows(role).length, 64);
  const late = rows("validator")[67].input;
  for (const role of ["validator", "quality-oracle", "quality-challenge-1"]) {
    const bad = structuredClone(preflight);
    const report = bad.execution.verification;
    report.checks = report.checks.filter(c => c.input !== late || c.role !== role);
    assert.throws(() => executionReceipts(wire, wire.operationKey, bad), /INVALID_SANDBOX_RESPONSE/);
  }
  const final = await workflow.runSandbox(job, { ...request, ...verificationPolicy(job) }, noop);
  const development = new Set(rows("validator").map(c => c.input));
  const holdout = final.execution.verification.checks.filter(
    c => c.phase === "independent" && c.role === "validator" && !c.basis
  );
  assert.equal(holdout.length, 64);
  assert(holdout.every(item => !development.has(item.input)));
});

async function searchFixture(t, prior = false) {
  const f = admissionFixture(t, true);
  await provisionDataset(t, f);
  const { job, request, calls } = f;
  job.input.features.developmentCases = 16;
  job.state.holdoutExclusion = { version: 1, retired: [sha("201\n")] };
  request.quality.extraAttempts = 2;
  const original = calls.transform;
  calls.transform = (role, out, input) => {
    const [, seed, , redraw] = input.split(" ").map(Number);
    if (role === "quality-small-make" && seed >= 1e9) return [201, 13, 4109, 301][redraw] + "\n";
    if (role === "quality-challenge-0")
      return [4109, 13, 301].includes(Number(input)) ? "wrong\n" : 2 * Number(input) + "\n";
    return original(role, out, input);
  };
  await f.qualify([0, 1]);
  Object.assign(request, verificationPolicy(job));
  if (prior) delete job.input.features.smallGeneratorSearch;
  else request.quality.smallGeneratorSearch = job.input.features.smallGeneratorSearch;
  return f;
}

test("an older seeded request keeps full-generator search and its original wire shape", async t => {
  const f = await searchFixture(t, true);
  const { calls, request, job, workflow } = f;
  const original = calls.transform;
  calls.transform = (role, out, input) =>
    role === "make" && Number(input.split(" ")[1]) >= 1e9 ? "301\n" : original(role, out, input);
  const final = await workflow.runSandbox(job, request, noop);
  const { caseValues, operationKey, ...saved } = calls.requests.at(-1);
  assert.equal(saved.verification.smallFailures, undefined);
  const { deliver, queued } = deliveryStorage(f);
  const { wire } = await deliver(saved);
  assert.equal(wire.operationKey, operationKey);
  assert.deepEqual(wire.caseValues, caseValues);
  assert(!queued.at(-1).requirements.includes("ai:smallGeneratorSearch:1"));
  const draws = final.execution.verification.checks.filter(c => c.draw?.purpose === "search");
  assert(draws.length >= 2 && draws.every(c => c.role === "make"));
  assert.equal(final.corpus[2].origin, "adversarial");
  assert(!("generator" in final.corpus[2]));
  assert(!("generator" in final.validation.quality.replacements[0]));
  executionReceipts(wire, operationKey, final);
});

test("admission checks once, but a resumed verification waits for one judge with both extensions", async t => {
  const { aiRequirements, skippedAiRequirements, requiredAiFeatures } = require("../judge/ai-requirements.ts");
  const worker = protocol.AI_RUNNER_CAPABILITIES;
  const request = {
    dataset: {},
    quality: { smallGeneratorSearch: 1 },
    verification: { official: 1, targetMeanings: 1 }
  };
  const required = requiredAiFeatures(request);
  const old = ["smallGeneratorSearch", "targetMeanings"].map(key => {
    assert.equal(worker[key], 1);
    const prior = { ...worker, [key]: undefined };
    assert.deepEqual(
      aiRequirements(request).filter(name => skippedAiRequirements(prior).includes(name)),
      ["ai:" + key + ":1"]
    );
    return prior;
  });
  const service = new AiExecutionService({}, {}, {}, { availableAiCapabilities: async () => [...old] });
  service.mode = () => "judges";
  const job = { id: randomUUID(), step: "testdata", progress: 42, runToken: randomUUID(), state: {} };
  const contract = require("./ai-task-contract.ts").batchTaskContract();
  const needs = require("./verification/goals-plan.ts").requirements(true, true, true, true);
  const steps = [];
  service.coordinator = { progress: async (_, step) => steps.push(step), assertJob: noop };
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  assert(!(await service.admissionCapabilities()).some(c => needs.every(k => c[k] === 1)));
  assert.deepEqual(steps, []);
  const resumed = service.availableCapabilities(job, contract, needs);
  resumed.catch(noop);
  await flush();
  assert.deepEqual(steps, ["judge.queued"]);
  old.push(worker);
  t.mock.timers.tick(2000);
  assert((await resumed).includes(worker));
  assert.deepEqual(steps, ["judge.queued", "testdata"]);

  old.pop();
  const expired = assert.rejects(service.availableCapabilities(job, contract, required), error => {
    assert.equal(error.code, "AI_CAPABILITY_UNSUPPORTED");
    assert.match(error.message, /needs a newer judge/);
    return true;
  });
  await flush();
  t.mock.timers.tick(15 * 60 * 1000 - 1);
  await flush();
  assert.equal(steps.at(-1), "judge.queued");
  t.mock.timers.tick(1);
  await expired;
  assert.equal(steps.at(-1), "testdata");
});

test("a small search replay waits for a capable judge before dispatch", async t => {
  const { aiRequirements } = require("../judge/ai-requirements.ts");
  const dataset = { id: randomUUID(), version: 1 };
  const replay = {
    check: "generate",
    role: "quality-small-make",
    generatorDraw: { dataset, purpose: "search", ordinal: 0 },
    subtask: 1,
    caseIndex: 1000000000,
    files: {},
    repeat: 3,
    programs: { "quality-small-make": "int main() {}" }
  };
  assert(aiRequirements({ replay }).includes("ai:smallGeneratorSearch:1"));
  assert(!aiRequirements({ replay: { ...replay, role: "make" } }).includes("ai:smallGeneratorSearch:1"));
  const fleet = [{ ...protocol.AI_RUNNER_CAPABILITIES, smallGeneratorSearch: undefined }];
  const service = new AiExecutionService({}, {}, {}, { availableAiCapabilities: async () => fleet });
  const job = { id: randomUUID(), step: "testdata", runToken: randomUUID(), state: {} };
  service.modes.set(job.id, "judges");
  const steps = [];
  service.coordinator = { progress: async (_, step) => steps.push(step), assertJob: noop };
  service.dispatch = async (id, key, operation) => {
    steps.push(operation);
    return randomUUID();
  };
  service.waitFor = noop;
  service.removeExecution = noop;
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const pending = service.replay(job, { jobId: job.id, operation: "replay", dataset, replay }, []);
  pending.catch(noop);
  await flush();
  assert.deepEqual(steps, ["judge.queued"]);
  fleet.push(protocol.AI_RUNNER_CAPABILITIES);
  t.mock.timers.tick(2000);
  await pending;
  assert.deepEqual(steps, ["judge.queued", "testdata", "replay"]);
});

for (const engine of ["legacy", "graph"])
  test(engine + " replaces a large case with a fresh legal small witness, bound locally and on the queue", async t => {
    const f = await searchFixture(t);
    const { calls, job, request, workflow } = f;
    job.input.engine = engine;
    const run = () => workflow.runSandbox(job, request, noop);
    const graphRun = async () => {
      const { graphContext, activeNode } = require("./graph/context.ts");
      const { participants } = require("./graph/judges.ts");
      const links = {};
      for (const role of participants(request, job.state.qualityPlan.targets))
        for (const kind of ["src", "build", "qualified"]) links[kind + "." + role] = { ref: { digest: sha(role) } };
      const operation = { id: randomUUID() };
      const lease = { jobId: job.id, runToken: job.runToken };
      job.input.policy = { execution: "local", verifier: sha("policy") };
      const runner = {
        job,
        execute: async (node, work) => {
          assert.equal(node.name, "final");
          const { bytes } = await activeNode.run({ operation, lease }, work);
          return { bytes, operationId: operation.id, ref: { digest: sha(bytes) } };
        }
      };
      const result = await graphContext.run({ runner, links, source: { ref: { digest: sha("task") } } }, run);
      assert.equal(links.final.operationId, operation.id);
      return result;
    };
    const final = engine === "graph" ? await graphRun() : await run();
    const wire = calls.requests.at(-1);
    assert.deepEqual(wire.verification.smallFailures, [1, 0]);
    const checks = final.execution.verification.checks;
    const draws = checks.filter(c => c.draw?.purpose === "search");
    assert.deepEqual(
      draws.filter(c => !c.draw.repeat).map(c => c.output),
      [201, 13, 4109, 301].map(n => sha(n + "\n"))
    );
    assert.ok(draws.every(c => c.phase === "search" && c.role === "quality-small-make"));
    assert.equal(draws.filter(c => c.draw.repeat && c.output === sha("301\n")).length, 1);
    const row = checks.filter(c => c.phase === "search" && !c.draw);
    assert.ok(row.every(c => c.input === sha("301\n")));
    assert.deepEqual(
      row.filter(c => !c.basis).map(c => c.role),
      ["validator", "std", "quality-alt-0", "quality-challenge-0", "quality-challenge-1"]
    );
    const report = final.validation.quality;
    assert.deepEqual(report.search, { attempts: 1, budget: 2, promoted: 0, found: 1, unplaced: 0 });
    assert.deepEqual([report.fuzzPassed, report.fuzzDistinct, report.alternativesPassed], [64, 64, 5]);
    assert.equal(report.challengeResults[0].killedBy, 3);
    assert.equal(report.challengeResults[1].killedBy, 1);
    assert.deepEqual(
      final.corpus.map(c => c.origin),
      ["generated", "generated", "adversarial", "generated", "generated"]
    );
    assert.equal(new Set(final.corpus.map(c => c.input.sha256)).size, 5);
    const { verifiedCorpus, corpusDigest } = require("./ai-operation.ts");
    const manifest = verifiedCorpus(
      final.corpus,
      5,
      new Map(
        final.files.map(name => {
          const bytes = fs.readFileSync(path.join(final.directory, name));
          return [name, { sha256: sha(bytes), size: bytes.length }];
        })
      )
    );
    assert.equal(manifest[2].generator, "quality-small-make");
    assert.equal(manifest[2].input.sha256, sha("301\n"));
    assert.notEqual(
      corpusDigest(manifest),
      corpusDigest(manifest.map(c => (c.index === 3 ? { ...c, generator: "make" } : c)))
    );
    const accepted = executionReceipts(wire, wire.operationKey, final);
    const before = structuredClone(wire);
    delete before.quality.smallGeneratorSearch;
    assert.throws(() => executionReceipts(before, wire.operationKey, final), /INVALID_SANDBOX_RESPONSE/);
    assert.equal(accepted.at(-1).summary.counters.generatedWitnesses, 64 + 5 + 4);
    assert.deepEqual(
      new Set(
        accepted
          .filter(r => r.summary.credit && ["holdout", "search"].includes(r.summary.item.phase))
          .map(r => r.summary.item.input)
      ),
      new Set(final.corpus.map(c => c.input.sha256))
    );
    for (const tamper of [
      r => (r.corpus[2].origin = "generated"),
      r => (r.corpus[2].caseOrigin = "development"),
      r => (r.corpus[2].generator = "make"),
      r => (r.validation.quality.replacements[0].generator = "make"),
      r => (r.validation.quality.replacements[0].source = "small_counterexample"),
      r => r.validation.quality.fuzzDistinct++,
      r => r.validation.quality.search.attempts++,
      r => r.execution.verification.checks.filter(c => c.draw?.purpose === "search").forEach(c => (c.role = "make")),
      r => (r.execution.verification.checks.find(c => c.draw?.purpose === "search").draw.purpose = "holdout"),
      r =>
        (r.execution.verification.checks = r.execution.verification.checks.filter(
          c => !(c.phase === "search" && c.role === "quality-alt-0")
        ))
    ]) {
      const copy = structuredClone(final);
      tamper(copy);
      assert.throws(() => executionReceipts(wire, wire.operationKey, copy), /INVALID_SANDBOX_RESPONSE/);
    }
    if (engine === "graph") {
      const { caseValues, operationKey, ...queued } = wire;
      const storage = deliveryStorage(f);
      const { wire: task, id } = await storage.deliver(queued);
      assert(storage.queued.at(-1).requirements.includes("ai:smallGeneratorSearch:1"));
      const worker = runnerFixture(t);
      worker.calls.transform = calls.transform;
      const remote = await worker.remote(task, id);
      assert.equal(remote.status, "Complete");
      assert.deepEqual(remote.result.corpus, final.corpus);
      await require("./ai-dataset.ts").verifyDrawInputs(f.manager, task, remote.result.execution.verification.checks);
      executionReceipts(task, task.operationKey, remote.result);
      assert.equal(task.operationKey, operationKey);
      assert.deepEqual(task.caseValues, caseValues);
    }
  });

test("a validator refusal prevents even a killing small search draw being judged or exported", async t => {
  const { job, workflow, request, calls } = await searchFixture(t);
  calls.legal = (input, subtask, seed) => input !== "301\n" || subtask !== "1" || Number(seed) < 1e9;
  await assert.rejects(workflow.runSandbox(job, request, noop), error => {
    assert.match(error.message, /validator rejected/);
    const observed = protocol.parseAiRunFailure(error.failure).observations[0];
    const failure = require("./ai-evidence-policy.ts").routingFailure(observed);
    assert.equal(failure.role, "validator");
    assert.equal(failure.phase, "quality-search");
    assert.deepEqual(require("./ai-repair.ts").routeAiFailure(failure, { aiWritten: () => true }), {
      action: "repair",
      role: "quality-small-make"
    });
    return true;
  });
  assert.equal(calls.executed.at(-1), "validator");
  assert.equal(calls.events.filter(e => e.type === "complete" && e.corpus?.length).length, 0);
});

test("a late small search witness is reproducible, with bounded waves and a single receipt for misses", async t => {
  const f = await searchFixture(t);
  const { request, job, workflow, calls } = f;
  const quality = request.quality;
  Object.assign(quality, { searchBatches: 1, extraAttempts: protocol.searchBudget(quality.challenges) });
  const { aiRequirements, skippedAiRequirements } = require("../judge/ai-requirements.ts");
  const prior = { ...protocol.AI_RUNNER_CAPABILITIES, searchBatches: undefined };
  assert(aiRequirements(request).some(key => skippedAiRequirements(prior).includes(key)));
  const start = protocol.AI_SEARCH_START;
  const delayed = new Set();
  let peak = 0;
  calls.slots = 4;
  calls.onLaunch = async (name, input) => {
    const seed = Number(input.split(" ")[1]);
    if (name !== "quality-small-make" || !(seed >= start)) return;
    delayed.add(seed);
    peak = Math.max(peak, delayed.size);
    await new Promise(resolve => setTimeout(resolve, seed % 4 ? 2 : 6));
    delayed.delete(seed);
  };
  const original = calls.transform;
  calls.transform = (role, output, input) => {
    const [, seed, , redraw] = input.split(" ").map(Number);
    if (seed >= start && (role === "quality-small-make" || role === "make")) {
      if (seed === start && !redraw) return "201\n";
      if (seed === start + 1) return "101\n";
      return seed === start + 40 ? "301\n" : String(800 + seed - start) + "\n";
    }
    return original(role, output, input);
  };
  const result = await workflow.runSandbox(job, request, noop);
  const wire = calls.requests.at(-1);
  assert(peak > 1 && peak <= 4);
  const assignments = Object.entries(wire.caseValues).filter(([name]) => name.startsWith("search:"));
  assert.equal(assignments.length, 1);
  const [[, [key]]] = assignments;
  assert(!JSON.stringify([result, job, ...f.rows.values()]).includes(key));
  const replay = {
    jobId: job.id,
    operation: "replay",
    dataset: job.state.dataset,
    replay: {
      role: "quality-small-make",
      check: "generate",
      subtask: 1,
      caseIndex: start + 40,
      generatorDraw: { dataset: job.state.dataset, ordinal: 0, purpose: "search" }
    }
  };
  const { caseValues } = await drawValues(f.manager, replay);
  const value = protocol.searchValue(key, start + 40, 0);
  assert.deepEqual(Object.values(caseValues), [[value]]);
  assert(
    result.execution.verification.checks.some(
      c => c.draw?.purpose === "search" && c.input === sha(protocol.caseStdin(1, start + 40, value, 0))
    )
  );
  const invalid = {
    role: "make",
    args: ["1", String(start + 999)],
    draw: { purpose: "search", ordinal: 0, repeat: 0 }
  };
  const bytes = protocol.caseStdin(1, start + 999, protocol.searchValue(key, start + 999, 0), 0);
  await assert.rejects(
    require("./ai-dataset.ts").verifyDrawInputs(
      f.manager,
      wire,
      [{ ...invalid, input: sha(bytes), size: bytes.length }],
      true
    ),
    /INVALID_SANDBOX_RESPONSE/
  );
  assert.equal(result.validation.quality.search.attempts, 44);
  assert.equal(result.corpus[2].scenarioIndex, start + 40);
  assert.equal(result.corpus[2].generator, "quality-small-make");
  const rows = executionReceipts(wire, wire.operationKey, result);
  const receipts = rows.filter(r => r.summary.item?.phase === "search");
  const checks = result.execution.verification.checks.filter(c => c.phase === "search");
  assert(receipts.length <= 14);
  assert(!receipts.some(r => r.summary.item.output === sha("101\n") && r.summary.item.draw));
  const unused = rows.at(-1).summary.unusedSearch;
  assert.equal(unused.count, checks.length - receipts.length);
  assert(unused.cpuMs > 43);
  assert.equal(unused.digest.length, 64);
  assert.equal(new Set(result.corpus.map(c => c.input.sha256)).size, 5);
  assert(checks.filter(c => c.role === "quality-challenge-1").every(c => c.input === sha("301\n")));
  const tampered = structuredClone(result);
  tampered.execution.verification.checks.find(c => c.phase === "search" && c.role === "validator").input = sha("201\n");
  assert.throws(() => executionReceipts(wire, wire.operationKey, tampered), /INVALID_SANDBOX_RESPONSE/);
});

test("a full family exhausted inside a search wave explores the domain after all draws settle", async t => {
  const f = admissionFixture(t, true);
  const { request, calls, job, workflow } = f;
  await provisionDataset(t, f);
  const quality = request.quality;
  Object.assign(quality, {
    smallGeneratorSearch: 1,
    searchBatches: 1,
    extraAttempts: protocol.searchBudget(quality.challenges)
  });
  const value = n => String.fromCharCode(56 + n) + "\n";
  const members = Array.from({ length: 70 }, (_, i) => value(i + 1));
  calls.slots = 2;
  calls.legal = (input, subtask) => members.includes(input) || (subtask === "0" && input === "2\n");
  calls.transform = (role, out, input) => {
    const seed = Number(input.split(" ")[1]);
    if (role === "quality-small-make") return seed >= protocol.AI_SEARCH_START ? value(70) : value(seed);
    if (role === "make") return seed >= protocol.AI_SEARCH_START ? value(65) : value(64 + seed);
    return out;
  };
  await assert.rejects(workflow.runSandbox(job, request, noop), error => {
    assert.deepEqual(error.discoveredDomain?.inputs, members, error.message);
    assert.equal(error.discoveredDomain.proof.draws, 78);
    return true;
  });
  const checks = calls.discovered.verification.checks;
  const draws = checks.filter(c => c.phase === "search" && c.draw?.repeat === 0);
  assert.deepEqual(
    draws.map(c => c.role),
    [...Array(8).fill("make"), "quality-small-make"]
  );
  assert(checks.findIndex(c => c.phase === "domain") > checks.lastIndexOf(draws.at(-1)));
  const wire = calls.requests.at(-1);
  const execution = structuredClone(calls.discovered);
  const verify = () => executionReceipts(wire, wire.operationKey, { execution }, true);
  assert.doesNotThrow(verify);
  // A member discovered by a later draw cannot justify an earlier collision.
  for (const c of execution.verification.checks) if (c.input === draws[0].input) c.output = sha(value(70));
  assert.throws(verify, /INVALID_SANDBOX_RESPONSE/);
  const ordered = execution.verification.checks;
  const later = ordered.filter(c => c.input === draws.at(-1).input);
  for (const c of later) ordered.splice(ordered.indexOf(c), 1);
  ordered.splice(
    ordered.findIndex(c => c.phase === "search"),
    0,
    ...later
  );
  assert.throws(verify, /INVALID_SANDBOX_RESPONSE/);
});

async function searchWave(t) {
  const f = await searchFixture(t);
  const { calls, request } = f;
  const quality = request.quality;
  Object.assign(quality, { searchBatches: 1, extraAttempts: protocol.searchBudget(quality.challenges) });
  calls.slots = 2;
  const original = calls.transform;
  calls.transform = (role, out, input) => {
    const seed = Number(input.split(" ")[1]);
    if (role === "quality-small-make" && seed >= protocol.AI_SEARCH_START)
      return 301 + seed - protocol.AI_SEARCH_START + "\n";
    return original(role, out, input);
  };
  return f;
}

test("parallel search retries only the contended alternative and compares each result once", async t => {
  const { workflow, request, calls, job } = await searchWave(t);
  let attempts = 0;
  calls.timeout = (role, input) => role === "quality-alt-0" && input === "301\n" && attempts++ === 0;
  const result = await workflow.runSandbox(job, request, noop);
  const { checks } = result.execution.verification;
  const row = checks.filter(c => c.input === sha("301\n"));
  assert.deepEqual(
    row.filter(c => c.role === "quality-alt-0").map(c => [c.phase, c.outcome, c.basis]),
    [
      ["contention", "TLE", undefined],
      ["search", "pass", undefined],
      ["search", "pass", "reference_output"]
    ]
  );
  assert.equal(row.filter(c => c.role === "std").length, 2);
  assert.equal(row.filter(c => c.role === "validator").length, 1);
  assert.equal(checks.filter(c => c.role === "quality-alt-0" && c.input === sha("302\n")).length, 2);
  executionReceipts(calls.requests.at(-1), calls.requests.at(-1).operationKey, result);
});

test("an unused search draw must include the verdict of the assigned challenge", async t => {
  const { workflow, request, calls, job } = await searchWave(t);
  const result = await workflow.runSandbox(job, request, noop);
  const wire = calls.requests.at(-1);
  assert(executionReceipts(wire, wire.operationKey, result).at(-1).summary.unusedSearch);
  for (const mode of ["omitted", "uncompared", "other"]) {
    const copy = structuredClone(result);
    const report = copy.execution.verification;
    const target = c => c.phase === "search" && c.role === "quality-challenge-0" && c.input === sha("302\n");
    assert.equal(report.checks.filter(target).length, 2);
    if (mode === "other") report.checks.filter(target).forEach(c => (c.role = "quality-challenge-1"));
    else report.checks = report.checks.filter(c => !target(c) || (mode === "uncompared" && !c.basis));
    assert.throws(() => executionReceipts(wire, wire.operationKey, copy), /INVALID_SANDBOX_RESPONSE/, mode);
  }
});

test("every skipped search draw was excluded before its ordinal, including an exhausted family", async t => {
  const { workflow, request, calls, job } = await searchWave(t);
  const start = protocol.AI_SEARCH_START;
  const original = calls.transform;
  calls.transform = (role, out, input) => {
    const [, seed, , ordinal] = input.split(" ").map(Number);
    if (role === "quality-small-make" && seed >= start) return seed === start || !ordinal ? "101\n" : "301\n";
    return original(role, out, input);
  };
  const result = await workflow.runSandbox(job, request, noop);
  const wire = calls.requests.at(-1);
  const accept = copy => executionReceipts(wire, wire.operationKey, copy);
  assert(accept(result).at(-1).summary.unusedSearch);
  const draws = result.execution.verification.checks.filter(c => c.phase === "search" && c.draw && !c.draw.repeat);
  assert.deepEqual(
    draws.map(c => c.draw.ordinal),
    [0, 1, 2, 3, 4, 5, 6, 7, 0, 1]
  );
  for (const mode of ["seven fresh", "future", "before accepted"]) {
    const copy = structuredClone(result);
    for (const c of copy.execution.verification.checks) {
      if (c.phase !== "search" || !c.draw) continue;
      if (Number(c.args[1]) === start) {
        if (mode === "seven fresh" && c.draw.ordinal < 7) c.output = sha(800 + c.draw.ordinal + "\n");
        if (mode === "future") c.output = sha("301\n");
      } else if (mode === "before accepted" && !c.draw.ordinal) c.output = sha("901\n");
    }
    assert.throws(() => accept(copy), /INVALID_SANDBOX_RESPONSE/, mode);
  }
});

test("a qualification redraw cannot discard an eligible input before the validated one", async t => {
  const f = admissionFixture(t, true);
  await provisionDataset(t, f);
  const { job, calls } = f;
  job.input.features.developmentCases = 16;
  const original = calls.transform;
  const second = job.state.sharedQualificationOffset + 2;
  calls.transform = (role, out, input) => {
    const [, seed, , ordinal] = input.split(" ").map(Number);
    if (role === "quality-small-make" && seed === second && !ordinal) return second + 9 + "\n";
    return original(role, out, input);
  };
  await f.qualify([0, 1]);
  const wire = calls.requests.at(-1);
  const result = calls.events.filter(e => e.type === "complete").at(-1);
  executionReceipts(wire, wire.operationKey, result);
  const copy = structuredClone(result);
  const draws = copy.execution.verification.checks.filter(c => c.draw && +c.args[1] === second);
  assert.deepEqual(
    draws.filter(c => !c.draw.repeat).map(c => c.draw.ordinal),
    [0, 1]
  );
  for (const c of draws) if (!c.draw.ordinal) c.output = sha("901\n");
  assert.throws(() => executionReceipts(wire, wire.operationKey, copy), /INVALID_SANDBOX_RESPONSE/);
});

test("an earlier search row is validated before a later generator error takes precedence", async t => {
  const { workflow, request, calls, job } = await searchWave(t);
  calls.legal = input => input !== "301\n";
  calls.timeout = (role, input) =>
    role === "quality-small-make" && Number(input.split(" ")[1]) === protocol.AI_SEARCH_START + 1;
  await assert.rejects(workflow.runSandbox(job, request, noop), error => {
    const first = protocol.parseAiRunFailure(error.failure).observations[0];
    assert.equal(first.role, "validator");
    assert.equal(first.scenarioIndex, protocol.AI_SEARCH_START);
    return true;
  });
});

test("fresh seeded draws cannot skip an initial or interior ordinal, even with a matching private input", async t => {
  const f = admissionFixture(t, true);
  const { job, workflow, calls, request, manager } = f;
  await provisionDataset(t, f);
  const { verifyDrawInputs } = require("./ai-dataset.ts");
  request.boundaryCases.push({ subtask: 1, seed: 9, family: "extra" });
  const generate = calls.transform;
  calls.transform = (role, out, input) => {
    const [, seed, , ordinal] = input.split(" ").map(Number);
    if (role === "quality-small-make" && seed === 1 && ordinal < 2) return "2\n";
    return generate(role, out, input);
  };
  const final = await workflow.runSandbox(job, request, noop);
  job.input.features.developmentCases = 16;
  await f.qualify([0, 1]);
  const qualified = calls.events.filter(e => e.type === "complete").at(-1);
  for (const phase of ["differential", "boundary", "holdout", "independent"]) {
    const copy = structuredClone(phase === "differential" ? qualified : final);
    const wire = calls.requests[Number(phase === "differential")];
    const report = copy.execution.verification;
    const first = report.checks.find(c => c.phase === phase && c.draw);
    assert.equal(first.draw.ordinal, 0);
    if (phase === "independent") {
      report.checks = report.checks.filter(c => !(c.phase === phase && c.draw?.ordinal === 1));
      copy.execution.work.freshSeeds--;
    } else {
      const [subtask, seed] = first.args.map(Number);
      const value = wire.caseValues[protocol.caseCoordinate(first.draw.purpose, subtask, seed)][1];
      const bytes = protocol.caseStdin(subtask, seed, value, 1);
      const original = first.input;
      for (const c of report.checks.filter(c => c.input === original)) {
        c.draw.ordinal = 1;
        c.input = sha(bytes);
        c.size = Buffer.byteLength(bytes);
      }
    }
    copy.execution.reuse.inputs++;
    assert.throws(() => executionReceipts(wire, wire.operationKey, copy), /INVALID_SANDBOX_RESPONSE/, phase);
    await assert.rejects(verifyDrawInputs(manager, wire, report.checks), /INVALID_SANDBOX_RESPONSE/, phase);
  }
});

test("a confirmed cached collision can precede or interrupt fresh qualification draws after restart", async t => {
  const f = admissionFixture(t, true);
  const { job, calls, workflow, manager, rows } = f;
  await provisionDataset(t, f);
  job.input.features.developmentCases = 16;
  const base = job.state.sharedQualificationOffset;
  const original = calls.transform;
  calls.transform = (role, out, input) => {
    if (role !== "quality-small-make") return original(role, out, input);
    const [, seed, , ordinal] = input.split(" ").map(Number);
    if (seed === base + 1) return [5001, 5002][ordinal] + "\n";
    if (seed === base + 2) return [5001, 5003, 5004][ordinal] + "\n";
    if (seed === base + 999) return "5001\n";
    if (seed === base + 998) return "5003\n";
    return original(role, out, input);
  };
  await f.qualify([0, 1]);
  const { caseValues, operationKey, ...resumed } = structuredClone(calls.requests.at(-1));
  // A completely warm input has no launch. The second input restores its
  // accepted ordinal one after a fresh collision at zero.
  const warm = await workflow.runSandbox(job, resumed, noop);
  assert.equal(warm.execution.reuse.inputs, 16);
  assert.deepEqual(
    warm.execution.verification.checks
      .filter(c => c.draw && !c.draw.repeat)
      .map(c => [+c.args[1] - base, c.draw.ordinal]),
    [[2, 0]]
  );
  const fixed = resumed.quality.fuzzCases;
  fixed.unshift(...[999, 998].map(n => ({ subtask: 1, seed: base + n })));
  fixed.splice(-2);
  const receipt = [...rows.values()].find(r => r.kind === "operation");
  assert.equal(receipt.summary.draws.length, 17);
  const result = await workflow.runSandbox(job, resumed, noop);
  const wire = calls.requests.at(-1);
  const fresh = result.execution.verification.checks.filter(c => c.draw && !c.draw.repeat);
  assert.deepEqual(
    fresh.map(c => [+c.args[1] - base, c.draw.ordinal]),
    [
      [999, 0],
      [998, 0],
      [1, 1],
      [2, 0],
      [2, 2]
    ]
  );
  assert.equal(result.execution.reuse.inputs, 14);
  const { connect, retire } = require("./ai-job-sql.fixture.cjs");
  const { AiVerificationReceiptEntity } = require("./ai-verification-receipt.entity.ts");
  const prefix = "ft_" + randomUUID().replaceAll("-", "").slice(0, 10) + "_";
  const db = await connect({ filename: ":memory:", prefix }, [AiVerificationReceiptEntity], true);
  t.after(() => retire(db, prefix));
  const previous = [...rows.values()].filter(
    r => r.attemptId === receipt.attemptId && ["build", "run"].includes(r.kind)
  );
  for (let i = 0; i < previous.length; i += 24)
    await db.manager.insert(AiVerificationReceiptEntity, previous.slice(i, i + 24));
  manager.find = db.manager.find.bind(db.manager);
  const restarted = Object.create(AiExecutionService.prototype);
  restarted.connection = { manager };
  const confirm = (req, response) => restarted.confirmExecution(job, req, wire.operationKey, response);
  await confirm(wire, structuredClone(result));
  const saved = { ...wire };
  delete saved.caseValues;
  await require("./verification/evidence.ts").confirmedAttempt(manager, saved, result);
  const short = structuredClone(result);
  short.execution.reuse.inputs--;
  await assert.rejects(confirm(wire, short), /INVALID_SANDBOX_RESPONSE/);
  const without = { ...wire, confirmedDraws: wire.confirmedDraws.slice(1) };
  await assert.rejects(confirm(without, result), /INVALID_SANDBOX_RESPONSE/);
  const originalDraw = previous.find(r => r.summary.item.draw?.repeat === 0 && +r.summary.item.args[1] === base + 1);
  await db.manager.delete(AiVerificationReceiptEntity, originalDraw.id);
  await assert.rejects(confirm(wire, result), /INVALID_SANDBOX_RESPONSE/);
});

test("a final draw restored from an interrupted attempt can collide with a new boundary", async t => {
  const f = admissionFixture(t, true);
  const { job, workflow, calls, request } = f;
  await provisionDataset(t, f);
  const original = calls.transform;
  calls.transform = (role, out, input) => {
    const [, index, , ordinal] = input.split(" ").map(Number);
    if (role === "make" && index === 9) return "101\n";
    if (role === "make" && index === 1 && ordinal === 1) return "106\n";
    return original(role, out, input);
  };
  calls.legal = input => input !== "103\n";
  const error = await workflow.runSandbox(job, request, noop).catch(e => e);
  assert.match(error.message, /validator rejected/);
  await workflow.execution.confirmPartial(job, calls.requests.at(-1), error.partialExecution);
  delete calls.legal;
  request.boundaryCases.push({ subtask: 1, seed: 9, family: "extra" });
  const result = await workflow.runSandbox(job, request, noop);
  const first = result.execution.verification.checks.filter(c => c.phase === "holdout" && c.draw && c.args[1] === "1");
  assert.deepEqual(
    first.map(c => [c.draw.ordinal, c.draw.repeat]),
    [
      [1, 0],
      [1, 1]
    ]
  );
  assert.equal(result.corpus[0].input.sha256, sha("106\n"));
});

for (const kept of [0, 7])
  test("a restored ordinal " + kept + " counts toward the eight collisions proving a finite domain", async t => {
    const f = admissionFixture(t, true);
    const { job, workflow, calls } = f;
    await provisionDataset(t, f);
    job.input.features.developmentCases = 16;
    const base = job.state.sharedQualificationOffset;
    const values = Array.from({ length: 16 }, (_, i) => i + 1 + "\n");
    calls.legal = input => values.includes(input);
    calls.transform = (role, out, input) => {
      if (role !== "quality-small-make") return out;
      const [, seed, , ordinal] = input.split(" ").map(Number);
      if (seed === base + 16) return ordinal === kept ? "16\n" : "1\n";
      return seed === base + 999 ? "16\n" : values[seed - base - 1];
    };
    await f.qualify([0, 1]);
    const { caseValues, operationKey, ...retry } = structuredClone(calls.requests.at(-1));
    retry.verification.developmentCases = 17;
    retry.quality.fuzzCases.splice(15, 0, { subtask: 1, seed: base + 999 });
    retry.quality.fuzzCases.pop();
    await assert.rejects(workflow.runSandbox(job, retry, noop), error => {
      assert.deepEqual(error.discoveredDomain?.inputs, values, error.message);
      assert.equal(error.discoveredDomain.proof.draws, 24);
      return true;
    });
    const raw = calls.discovered.verification.checks.filter(c => c.draw && !c.draw.repeat && +c.args[1] === base + 16);
    assert.equal(raw.length, 7);
    assert(!raw.some(c => c.draw.ordinal === kept));
  });

async function cachedThirdDraw(t) {
  const f = admissionFixture(t, true);
  const { job, calls, workflow } = f;
  await provisionDataset(t, f);
  job.input.features.developmentCases = 16;
  const base = job.state.sharedQualificationOffset;
  const original = calls.transform;
  calls.transform = (role, output, input) => {
    const [, seed, , ordinal] = input.split(" ").map(Number);
    if (role === "quality-small-make" && seed === base + 3) return 5001 + ordinal + "\n";
    if (role === "quality-small-make" && seed <= base + 2) return 5000 + seed - base + "\n";
    return original(role, output, input);
  };
  await f.qualify([0, 1]);
  const { caseValues, operationKey, ...request } = structuredClone(calls.requests.at(-1));
  const restart = async (...prefix) => {
    const next = structuredClone(request);
    prefix.forEach((n, i) => (next.quality.fuzzCases[i].seed = base + n));
    const result = await workflow.runSandbox(job, next, noop);
    const checks = result.execution.verification.checks;
    const target = checks.filter(c => +c.args[1] === base + 3);
    return {
      result,
      wire: calls.requests.at(-1),
      input: target.find(c => c.role === "validator").input,
      fresh: target.filter(c => c.draw && !c.draw.repeat).map(c => c.draw.ordinal)
    };
  };
  return { ...f, restart };
}

test("an honest restart visits each ordinal before accepting a cached third draw", async t => {
  const { restart } = await cachedThirdDraw(t);
  const same = await restart();
  assert.deepEqual(same.fresh, [0, 1]);
  assert.equal(same.input, sha("5003\n"));
  const changed = await restart(1, 999, 3);
  assert.deepEqual(changed.fresh, [0, 1]);
  assert.equal(changed.input, sha("5002\n"));
  const first = await restart(3, 999, 998);
  assert.deepEqual(first.fresh, [0]);
  assert.equal(first.input, sha("5001\n"));
  const warm = await restart();
  assert.deepEqual(warm.fresh, []);
  assert.equal(warm.input, sha("5003\n"));
  assert.equal(warm.result.execution.reuse.inputs, 18);
  const earlier = await restart(1, 999, 3);
  assert.deepEqual(earlier.fresh, []);
  assert.equal(earlier.input, sha("5002\n"));
});

test("an accepted cached third draw cannot hide a now eligible second draw", async t => {
  const { restart, manager, rows } = await cachedThirdDraw(t);
  const { verifyDrawInputs } = require("./ai-dataset.ts");
  const verify = async ({ wire, result }) => {
    const cached = await verifyDrawInputs(manager, wire, result.execution.verification.checks);
    return executionReceipts(wire, wire.operationKey, result, false, undefined, cached);
  };
  const changedOrder = ({ wire, result }) => {
    const cases = wire.quality.fuzzCases;
    [cases[1], cases[2]] = [cases[2], cases[1]];
    result.qualification.cohort = protocol.aiContractDigest(cases);
    delete wire.caseValues;
    wire.operationKey = require("./ai-operation.ts").aiOperationKey(wire.jobId, wire);
    result.execution.builds.operationKey = wire.operationKey;
    result.operation.key = wire.operationKey;
    return { wire, result };
  };
  const mixed = await restart();
  await verify(mixed);
  const bad = changedOrder(structuredClone(mixed));
  const report = bad.result.execution.verification;
  report.checks = report.checks.filter(c => c.draw?.ordinal !== 1);
  bad.result.execution.work.freshSeeds--;
  bad.result.execution.reuse.inputs++;
  await assert.rejects(verify(bad), /INVALID_SANDBOX_RESPONSE/);
  await restart(1, 999, 3);
  await restart(3, 999, 998);
  const warm = await restart();
  await verify(warm);
  assert(!warm.result.execution.verification.checks.some(c => c.draw));
  await assert.rejects(verify(changedOrder(structuredClone(warm))), /INVALID_SANDBOX_RESPONSE/);
  for (const [id, row] of rows) if (row.summary.item?.draw?.ordinal === 1) rows.delete(id);
  await assert.rejects(verify(warm), /INVALID_SANDBOX_RESPONSE/);
});

async function restartedFinalRows(t) {
  const f = admissionFixture(t, true);
  const { job, workflow, calls, request, manager } = f;
  await provisionDataset(t, f);
  request.cases[3] = { subtask: 2, seed: 3 };
  request.quality.fuzzCases[0].subtask = 2;
  for (const challenge of request.quality.challenges) challenge.subtasks = [1, 2];
  const original = calls.transform;
  calls.transform = (role, output, input) => {
    const [subtask, seed, , ordinal] = input.split(" ").map(Number);
    if (role === "make" && subtask === 2 && seed === 3) return ordinal ? "104\n" : "103\n";
    return original(role, output, input);
  };
  calls.legal = input => input !== "105\n";
  const failed = await workflow.runSandbox(job, request, noop).catch(e => e);
  assert.match(failed.message, /validator rejected/);
  await workflow.execution.confirmPartial(job, calls.requests.at(-1), failed.partialExecution);
  delete calls.legal;
  const result = await workflow.runSandbox(job, request, noop);
  const wire = calls.requests.at(-1);
  const { checks } = result.execution.verification;
  const rows = () => checks.filter(c => c.phase === "holdout" && c.role === "validator").map(c => c.args.join(":"));
  assert.deepEqual(rows(), ["1:1", "1:2", "1:3", "2:3", "1:5"]);
  assert.deepEqual(
    checks.filter(c => c.draw && c.phase === "holdout" && c.args[0] === "2").map(c => c.draw.ordinal),
    [0, 0]
  );
  assert.equal(result.corpus[3].input.sha256, sha("104\n"));
  const verify = async () => {
    const cached = await require("./ai-dataset.ts").verifyDrawInputs(manager, wire, checks);
    return executionReceipts(wire, wire.operationKey, result, false, undefined, cached);
  };
  return { result, wire, checks, rows, verify };
}

test("a later final case cannot justify skipping an eligible draw after restart", async t => {
  const { wire, result, verify } = await restartedFinalRows(t);
  await verify();
  for (const values of [wire.cases, result.finalCases, result.corpus]) [values[2], values[3]] = [values[3], values[2]];
  result.corpus.forEach((c, i) => (c.index = i + 1));
  delete wire.caseValues;
  wire.operationKey = require("./ai-operation.ts").aiOperationKey(wire.jobId, wire);
  result.execution.builds.operationKey = result.operation.key = wire.operationKey;
  await assert.rejects(verify(), /INVALID_SANDBOX_RESPONSE/);
});

test("parallel final rows may arrive in reverse order across subtasks after restart", async t => {
  const { checks, rows, verify } = await restartedFinalRows(t);
  const earlier = checks.filter(c => c.phase === "holdout" && c.input === sha("103\n"));
  const later = checks.filter(c => c.phase === "holdout" && c.input === sha("104\n"));
  for (const c of earlier) checks.splice(checks.indexOf(c), 1);
  checks.splice(checks.indexOf(later.at(-1)) + 1, 0, ...earlier);
  assert.deepEqual(rows(), ["1:1", "1:2", "2:3", "1:3", "1:5"]);
  await verify();
});

test("reporting a later search draw first cannot authorize an earlier redraw", async t => {
  const { workflow, request, calls, job, manager } = await searchWave(t);
  const first = protocol.AI_SEARCH_START;
  const original = calls.transform;
  calls.transform = (role, output, input) => {
    const [, seed, , ordinal] = input.split(" ").map(Number);
    if (role === "quality-small-make" && seed >= first) return seed === first ? (ordinal ? "302\n" : "101\n") : "301\n";
    return original(role, output, input);
  };
  const result = await workflow.runSandbox(job, request, noop);
  const wire = calls.requests.at(-1);
  const { checks } = result.execution.verification;
  const draws = checks.filter(c => c.phase === "search" && c.draw);
  const later = draws.filter(c => +c.args[1] === first + 1);
  assert.equal(later.length, 2);
  for (const c of later) checks.splice(checks.indexOf(c), 1);
  checks.splice(checks.indexOf(draws[0]), 0, ...later);
  await require("./ai-dataset.ts").verifyDrawInputs(manager, wire, checks);
  executionReceipts(wire, wire.operationKey, result);
  for (const c of draws) if (+c.args[1] === first && !c.draw.ordinal) c.output = sha("301\n");
  assert.throws(() => executionReceipts(wire, wire.operationKey, result), /INVALID_SANDBOX_RESPONSE/);
});

test("interleaved search across subtasks can report draws in numeric seed order", async t => {
  const f = admissionFixture(t, true);
  await provisionDataset(t, f);
  const { calls, workflow, request, job, manager } = f;
  request.cases[3] = { subtask: 2, seed: 3 };
  const { quality } = request;
  quality.fuzzCases[0].subtask = 2;
  for (const challenge of quality.challenges) challenge.subtasks = [1, 2];
  Object.assign(quality, {
    searchBatches: 1,
    smallGeneratorSearch: 1,
    extraAttempts: protocol.searchBudget(quality.challenges)
  });
  calls.slots = 4;
  const original = calls.transform;
  const start = protocol.AI_SEARCH_START;
  calls.transform = (role, out, input) => {
    const [subtask, seed, , ordinal] = input.split(" ").map(Number);
    if (role === "quality-challenge-0") return input === "301\n" ? "wrong\n" : Number(input) * 2 + "\n";
    if (role === "make" && subtask === 2 && seed === 3) return "104\n";
    if ((role === "make" || role === "quality-small-make") && seed >= start) {
      if (seed === start + 1) return ordinal ? "301\n" : "716\n";
      return 700 + seed - start + "\n";
    }
    return original(role, out, input);
  };
  const result = await workflow.runSandbox(job, request, noop);
  const wire = calls.requests.at(-1);
  const { checks } = result.execution.verification;
  const draws = checks.filter(c => c.draw && c.phase === "search");
  assert.deepEqual(
    draws.filter(c => !c.draw.repeat).map(c => +c.args[1] - start),
    [0, 16, 1, 1, 17]
  );
  assert.equal(result.corpus[3].input.sha256, sha("301\n"));
  const sorted = [...draws].sort((a, b) => +a.args[1] - +b.args[1]);
  const begin = checks.indexOf(draws[0]);
  for (const c of draws) checks.splice(checks.indexOf(c), 1);
  checks.splice(begin, 0, ...sorted);
  await require("./ai-dataset.ts").verifyDrawInputs(manager, wire, checks);
  executionReceipts(wire, wire.operationKey, result);
});
