/* Exercise the actual local socket parser and the remote gateway without binding a listener. */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const net = require("node:net");
const { EventEmitter } = require("node:events");
const { setImmediate: nextTurn } = require("node:timers/promises");

require("../redis/register-typescript.cjs");
require("@nestjs/common").Logger.overrideLogger(false);
const protocol = require("@libreoj/judge-protocol");
const { AiProgressWindow, AI_PROGRESS_PHASE_LIMIT, AI_PROGRESS_INTERVAL_MS } = protocol;
const { AiExecutionService } = require("./ai-execution.service.ts");
const { saveGenerationProgress } = require("./ai-generation-progress.ts");
const { withAiRuntime } = require("./ai-runtime.ts");
const { AiError } = require("./ai.types.ts");
const { JudgeGateway } = require("../judge/judge.gateway.ts");

const counter = (phase, completed, total) => ({ phase, completed, total });
const receipts = fresh => ({ executions: 1, comparisons: 2, legality: 3, fresh, reusedTiming: 4 });

// Each of the 20 cases runs the challenge check and exports a pair. The
// validator variant covers the other counter interleaved with generation.
function burst(alternating = "quality-adversarial") {
  const events = [];
  for (let i = 1; i <= 64; i++) events.push(counter("quality-differential", i, 64));
  for (let i = 1; i <= 20; i++) {
    events.push(
      alternating === "quality-adversarial" ? counter(alternating, Math.floor(i / 5), 4) : counter(alternating, i, 20)
    );
    events.push({ ...counter("generate", i, 20), receipts: receipts(i) });
  }
  assert.equal(events.length, 104);
  return events;
}

function local(t, report, checkJob = async () => {}, verified = false) {
  const socket = Object.assign(new EventEmitter(), {
    setEncoding: encoding => assert.equal(encoding, "utf8"),
    write: line => {
      socket.sent = JSON.parse(line);
    },
    end: () => {
      socket.ended = true;
    },
    destroy: () => {
      socket.destroyed = true;
    }
  });
  t.mock.method(net, "createConnection", () => socket);
  const controller = new AbortController();
  const service = Object.create(AiExecutionService.prototype);
  const job = { id: "generation" };
  const request = { operation: "generate", jobId: job.id, cases: [], ...(verified && { verification: { version: 1 } }) };
  const run = withAiRuntime({ jobId: job.id, signal: controller.signal }, () =>
    service.runLocal(job, request, report, checkJob)
  );
  run.catch(() => {});
  t.after(() => controller.abort());
  const send = (...frames) => socket.emit("data", frames.map(frame => JSON.stringify(frame) + "\n").join(""));
  assert.equal(socket.sent, undefined);
  send({
    type: "capabilities",
    protocolVersion: protocol.AI_EXECUTION_PROTOCOL_VERSION,
    aiCapabilities: protocol.AI_RUNNER_CAPABILITIES,
    aiQualityPolicyVersions: [protocol.AI_QUALITY_POLICY_VERSION],
    aiReceiptVersions: [protocol.AI_RECEIPT_VERSION]
  });
  assert.deepEqual(socket.sent, request);
  return { socket, controller, send, run };
}

for (const terminal of [
  { type: "complete", files: ["1.in", "1.out"] },
  { type: "error", candidateFailure: true, message: "sample mismatch" }
]) {
  test("legacy local runner flushes its 104-event burst before " + terminal.type, async t => {
    const slow = Promise.withResolvers();
    const observed = [];
    let leases = 0;
    const { send, socket, run } = local(
      t,
      async event => {
        observed.push(event);
        await slow.promise;
      },
      async () => {
        leases++;
      }
    );
    const events = burst(terminal.type === "error" ? "validate-inputs" : "quality-adversarial").map(value => ({
      type: "progress",
      ...value
    }));
    send(...events.slice(0, 65));
    send(...events.slice(65), events[65], terminal, { type: "error", message: "late frame" });
    socket.emit("close");
    assert.deepEqual(observed, [events[0]]);
    slow.resolve();
    if (terminal.type === "complete") {
      assert.deepEqual(await run, terminal);
      assert.equal(socket.ended, true);
    } else {
      await assert.rejects(
        run,
        error =>
          error.code === "SANDBOX_GENERATION_FAILED" && error.candidateFailure && error.message === "SANDBOX_GENERATION_FAILED"
      );
      assert.equal(socket.destroyed, true);
    }
    assert.equal(leases, 1);
    assert.deepEqual(observed, [events[0], events[63], events[102], events[103]]);
  });
}

test("local cancellation overtakes the blocked callback even after the peer closes", async t => {
  const slow = Promise.withResolvers();
  const seen = [];
  const { send, controller, socket, run } = local(t, async event => {
    seen.push(event);
    await slow.promise;
  });
  send(...burst().map(value => ({ ...value, type: "progress" })), { type: "complete" });
  socket.emit("close");
  controller.abort();
  await assert.rejects(run, /JOB_CANCELLED/);
  assert.equal(socket.destroyed, true);
  slow.resolve();
  await nextTurn();
  assert.equal(seen.length, 1);
});

test("a local progress write that loses its run token stops the burst before the result", async t => {
  let attempts = 0;
  const { send, run } = local(t, async () => {
    attempts++;
    throw new AiError("JOB_LEASE_LOST");
  });
  send(...burst().map(value => ({ ...value, type: "progress" })), { type: "complete" });
  await assert.rejects(run, /JOB_LEASE_LOST/);
  assert.equal(attempts, 1);
});

test("new phases and completion flush without a timer, repeated counters share a bounded trailing update", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const seen = [];
  const window = new AiProgressWindow(async event => {
    seen.push(event);
    return true;
  });
  await window.push(counter("queued", 0, 0));
  await window.push(counter("compile-make", 0, 20));
  await window.push(counter("compile-std", 0, 20));
  await window.push(counter("generate", 1, 20));
  const counts = receipts(5);
  const pending = window.push(counter("generate", 2, 20));
  assert.equal(window.push({ ...counter("generate", 5, 20), receipts: counts }), pending);
  counts.fresh++;
  assert.equal(window.push(counter("generate", 4, 20)), pending);
  t.mock.timers.tick(AI_PROGRESS_INTERVAL_MS - 1);
  assert.equal(seen.length, 4);
  t.mock.timers.tick(1);
  await pending;
  assert.deepEqual(seen.at(-1), { ...counter("generate", 5, 20), receipts: receipts(5) });
  window.push(counter("generate", 10, 20));
  await window.push(counter("quality-search", 1, 2));
  window.push(counter("quality-search", 2, 2));
  assert.equal(await window.finish(), true);
  assert.equal(await window.push(counter("generate", 20, 20)), false);
  t.mock.timers.tick(1000);
  assert.deepEqual(
    seen.map(({ phase, completed }) => [phase, completed]),
    [
      ["queued", 0],
      ["compile-make", 0],
      ["compile-std", 0],
      ["generate", 1],
      ["generate", 5],
      ["generate", 10],
      ["quality-search", 1],
      ["quality-search", 2]
    ]
  );
});

test("the generation projection stays monotonic across a replay of counters and never exceeds its case plan", async () => {
  const range = { base: 0, share: 100, quality: true, count: 20 };
  const job = { state: {}, progress: 45 };
  const counts = [];
  const coordinator = {
    progress: async (current, _step, value) => {
      assert(value >= current.progress);
      current.progress = value;
      counts.push(current.state.caseProgress?.generated);
    }
  };
  const update = event => saveGenerationProgress(coordinator, job, range, event);
  await update({ ...counter("generate", 10, 20), receipts: receipts(10) });
  await update(counter("queued", 0, 20));
  await update(counter("generate", 1, 20));
  await update(counter("generate", 13, 20));
  await update(counter("generate", 30, 20));
  assert.deepEqual(counts, [10, 10, 10, 13, 20]);
  assert.deepEqual(job.state.workflow.receipts, receipts(10));
});

test("unexpected phase names cannot exceed the bound of 33 writes ahead of a terminal", async () => {
  const slow = Promise.withResolvers();
  let calls = 0;
  const window = new AiProgressWindow(async () => {
    calls++;
    await slow.promise;
    return true;
  });
  for (let i = 0; i < 100; i++) {
    window.push(counter("phase-" + i, 1, 2));
    window.push(counter("phase-" + i, 2, 2));
  }
  const done = window.finish();
  assert.equal(calls, 1);
  slow.resolve();
  assert.equal(await done, true);
  assert.equal(calls, AI_PROGRESS_PHASE_LIMIT + 1);
  assert.equal(calls, 33);
});

function remote(write) {
  const taskMeta = { taskId: "generation", type: "AiExecution" };
  const gateway = Object.assign(Object.create(JudgeGateway.prototype), {
    judgeQueueService: { onTaskProgress: write },
    mapTaskIdToSocket: new Map(),
    mapSessionIdToJudgeClient: new Map()
  });
  const connect = fence => {
    const emitted = [];
    const client = { id: "worker-" + fence, connected: true, emit: (...args) => emitted.push(args) };
    // This legacy worker never promises a separate cleanup callback.
    const assignment = { task: taskMeta, fence, judgeRuntimeId: 5, waitForCleanupAck: false };
    gateway.mapTaskIdToSocket.set(taskMeta.taskId, client);
    gateway.mapSessionIdToJudgeClient.set(client.id, {
      assignedTasks: new Map([[taskMeta.taskId, assignment]])
    });
    return {
      assignment,
      emitted,
      drop: () => gateway.mapSessionIdToJudgeClient.delete(client.id),
      send: progress => gateway.onProgress(client, { taskMeta, progress })
    };
  };
  return { connect, cancel: () => gateway.onCancelTask(taskMeta.taskId) };
}

for (const final of [
  { finished: true, status: "Complete", result: {}, files: [] },
  { finished: true, status: "Failed", message: "rejected" }
]) {
  test("old remote worker burst and slow SQL preserve the durable " + final.status + " ACK", async () => {
    const writes = [];
    const slow = Promise.withResolvers();
    const terminal = Promise.withResolvers();
    const { connect } = remote(async (_meta, lease, value) => {
      assert.deepEqual(lease, { connectionId: "worker-1", fence: 1, judgeRuntimeId: 5 });
      writes.push(value);
      await (value.finished ? terminal.promise : slow.promise);
      return true;
    });
    const { send, assignment } = connect(1);
    const events = burst().map(value => ({ ...value, finished: false }));
    const acks = events.map(send);
    let acknowledged = false;
    const result = send(final).then(ok => {
      acknowledged = ok;
    });
    assert.equal(writes.length, 1);
    slow.resolve();
    assert((await Promise.all(acks)).every(Boolean));
    await nextTurn();
    assert.deepEqual(writes, [events[0], events[63], events[102], events[103], final]);
    assert.equal(acknowledged, false);
    assert(!assignment.finished);
    terminal.resolve();
    await result;
    assert.equal(acknowledged, true);
    assert.equal(assignment.finished, true);
    assert.equal(assignment.cleanupWatchdog, undefined);
    assert.equal(await send(events[0]), false, "a counter never follows completion");
    assert.equal(await send(final), true, "a retried result still reaches the durable idempotence check");
    assert.deepEqual(writes.slice(-2), [final, final]);
  });
}

test("a cancel drops buffered remote counters immediately and never delivers the queued terminal", async () => {
  const slow = Promise.withResolvers();
  let calls = 0;
  const { connect, cancel } = remote(async () => {
    calls++;
    await slow.promise;
    return false;
  });
  const { send, emitted } = connect(1);
  const acks = burst().map(send);
  const result = send({ finished: true, status: "Failed", message: "canceled" });
  cancel();
  assert.deepEqual(emitted, [["cancel", "generation"]]);
  slow.resolve();
  assert((await Promise.all(acks)).every(ok => !ok));
  assert.equal(await result, false);
  assert.equal(calls, 1);
});

test("a reconnected judge's assignment is independent of the old burst and response", async () => {
  const slow = Promise.withResolvers();
  const writes = [];
  const { connect } = remote(async (_meta, lease, value) => {
    writes.push([lease.fence, value.completed ?? value.status]);
    if (lease.fence === 1) await slow.promise;
    return true;
  });
  const previous = connect(1);
  const oldAcks = burst().map(previous.send);
  previous.drop();
  const active = connect(2);
  assert.equal(await active.send(counter("generate", 7, 20)), true);
  assert.equal(await active.send({ finished: true, status: "Complete", files: [], result: {} }), true);
  slow.resolve();
  assert((await Promise.all(oldAcks)).includes(false));
  assert.equal(await previous.send(counter("generate", 19, 20)), false);
  assert.deepEqual(writes, [
    [1, 1],
    [2, 7],
    [2, "Complete"]
  ]);
});

test("lost ownership while polling a terminal leaves it uncollected for the new owner", async () => {
  const service = Object.assign(Object.create(AiExecutionService.prototype), {
    connection: {
      getRepository: () => ({
        findOneBy: async () => ({
          state: "Complete",
          progress: { ...counter("generate", 20, 20), highWater: [["generate", 20]] }
        })
      })
    },
    cancelExecution: async () => assert.fail("the new lease still owns this execution")
  });
  const seen = [];
  await assert.rejects(
    service.waitFor(
      "task",
      { cases: [] },
      undefined,
      async () => {
        throw new AiError("JOB_LEASE_LOST");
      },
      async value => seen.push(value),
      async () => assert.fail("must not collect a result under a lost lease")
    ),
    /JOB_LEASE_LOST/
  );
  assert.deepEqual(seen, [{ type: "progress", ...counter("generate", 20, 20) }]);
});

test("the local receiver scans only arriving bytes and joins one terminal frame across UTF-8 splits", async t => {
  const { socket, run } = local(t, async () => {}, undefined, true);
  const output = "界".repeat(800000);
  const bytes = Buffer.from(JSON.stringify({ type: "complete", output }) + "\n");
  const scan = Buffer.prototype.indexOf;
  let scans = 0;
  const spied = t.mock.method(Buffer.prototype, "indexOf", function (what, start, ...rest) {
    if (what === 10) scans += this.length - (start || 0);
    return scan.call(this, what, start, ...rest);
  });
  for (let i = 0; i < bytes.length; i += 1021) socket.emit("data", bytes.subarray(i, i + 1021));
  spied.mock.restore();
  assert.equal(scans, bytes.length);
  assert.equal((await run).output, output);
});

test("both frame directions bound bytes per line even for fragmented multi-byte input", async t => {
  const { socket, run } = local(t, async () => {});
  socket.emit("data", Buffer.from("界".repeat(350000)));
  await assert.rejects(run, /INVALID_SANDBOX_RESPONSE/);
  assert.equal(socket.destroyed, true);
  const reader = new protocol.AiFrames();
  const read = chunk => [...reader.read(chunk, () => 6)];
  assert.deepEqual(read(Buffer.from("界")), []);
  assert.deepEqual(read(Buffer.from("界\n123456\nq")), ["界界", "123456"]);
  assert.throws(() => read(Buffer.from("界界")), /size limit/);
});
