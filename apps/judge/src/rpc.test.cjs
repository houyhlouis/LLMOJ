/* Run with the judge's installed dependencies: node --test apps/judge/src/rpc.test.cjs. */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");
const lodashDebounce = require("lodash.debounce");

class CanceledError extends Error {}
const noop = () => {};
const runtime = {
  judgeProgram: "a".repeat(64),
  sandboxImage: "b".repeat(64),
  node: "v24.0.0",
  os: "Ubuntu 26.04",
  kernel: "Linux 7.0.0",
  arch: "x64",
  cpu: "Intel Core i7"
};

function loadRpc(taskHandler) {
  const source = ts.transpileModule(fs.readFileSync(path.join(__dirname, "rpc.ts"), "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true }
  }).outputText;
  const sockets = [];
  const overrides = {
    "socket.io-client": {
      __esModule: true,
      default: () => {
        const handlers = new Map();
        const socket = {
          sent: [],
          get volatile() { return this; },
          on: (event, handler) => handlers.set(event, [...(handlers.get(event) || []), handler]),
          off: (event, handler) =>
            handlers.set(
              event,
              (handlers.get(event) || []).filter(h => h !== handler)
            ),
          emit: (...args) => socket.sent.push(args),
          receive: (event, ...args) => (handlers.get(event) || []).forEach(handler => handler(...args)),
          removeAllListeners: noop,
          close: noop
        };
        sockets.push(socket);
        return socket;
      }
    },
    winston: { info: noop, error: noop, verbose: noop, warn: noop },
    "lodash.debounce": lodashDebounce,
    "socket.io-msgpack-parser": {},
    "./config": {
      __esModule: true,
      default: { serverUrl: "http://judge.invalid/", key: "k", rpcTimeout: 20000, taskConsumingThreads: 3 },
      updateServerSideConfig: noop
    },
    "./task": { __esModule: true, default: taskHandler, supportedTaskTypes: ["Submission", "Hack"] },
    "./taskQueue": { executionScheduler: { slots: 7, memoryBudget: 2374, aiSlots: 6, snapshot: () => ({ runningAi: 2 }) } },
    "@libreoj/judge-protocol": require("@libreoj/judge-protocol"),
    "./systemInfo": { __esModule: true, default: async () => ({}) },
    "./runtimeIdentity": { __esModule: true, default: async () => runtime },
    "./architecture": { C_ARCHITECTURES: ["64"] },
    "./error": { CanceledError }
  };
  const loaded = { exports: {} };
  new Function("require", "module", "exports", source)(
    name => {
      if (!(name in overrides)) throw new Error(`Unexpected runtime import ${name}`);
      return overrides[name];
    },
    loaded,
    loaded.exports
  );
  return { rpc: new loaded.exports.RPC(), sockets };
}

const until = async condition => {
  for (let i = 0; i < 200 && !condition(); i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert(condition());
};

test("offline qualification owns a submission only while dispatching it and never connects", async () => {
  const task = { taskId: "qualification", type: "Submission" };
  const { rpc, sockets } = loadRpc(async received => {
    assert.equal(received, task);
    rpc.ensureNotCanceled(received.taskId);
    await assert.rejects(rpc.runOfflineSubmission(received), /offline judge/);
    if (received.fail) throw new Error("fixture failed");
  });
  await rpc.runOfflineSubmission(task);
  assert.equal(rpc.isCanceled(task.taskId), true);
  task.fail = true;
  await assert.rejects(rpc.runOfflineSubmission(task), /fixture failed/);
  assert.equal(rpc.isCanceled(task.taskId), true);
  await assert.rejects(rpc.runOfflineSubmission({ ...task, type: "Hack" }), /offline judge/);
  assert.deepEqual(sockets, []);
  const connected = rpc.connect();
  sockets[0].receive("ready", "judge", {});
  await connected;
  await assert.rejects(rpc.runOfflineSubmission(task), /offline judge/);
});

async function runOneTask(capabilities) {
  const { rpc, sockets } = loadRpc(async task => {
    task.reportProgressRaw({ step: 1 });
    task.reportProgressRaw({ step: 2, finished: true });
  });
  const connected = rpc.connect();
  const [socket] = sockets;
  socket.receive("ready", "judge", {}, ...(capabilities === undefined ? [] : [capabilities]));
  await connected;

  let acknowledged = false;
  rpc.startTaskConsumerThread(0);
  socket.receive("task", 0, { taskId: "t", type: "Submission", extraInfo: {} }, () => (acknowledged = true));
  return { socket, isAcknowledged: () => acknowledged };
}

test("the final progress is sent without waiting for the debounce and stored before the task is acknowledged", async () => {
  const { socket, isAcknowledged } = await runOneTask({ progressAck: true });
  await until(() => socket.sent.some(([event]) => event === "progress"));
  const progress = socket.sent.filter(([event]) => event === "progress");
  // The debounced intermediate progress is superseded by the final result.
  assert.equal(progress.length, 1);
  const [, message, storedCallback] = progress[0];
  assert.deepEqual(message, { taskMeta: { taskId: "t", type: "Submission" }, progress: { step: 2, finished: true } });
  assert.equal(typeof storedCallback, "function");

  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(isAcknowledged(), false, "The task must not be acknowledged before the server stored its result.");
  storedCallback(true);
  await until(isAcknowledged);
});

test("with a server that does not acknowledge progress, the final progress is flushed before the task ack", async () => {
  for (const capabilities of [undefined, {}, "unexpected"]) {
    const { socket, isAcknowledged } = await runOneTask(capabilities);
    await until(isAcknowledged);
    const progress = socket.sent.filter(([event]) => event === "progress");
    assert.equal(progress.length, 1);
    assert.equal(progress[0].length, 2, "Older servers never receive an acknowledgement callback.");
    assert.deepEqual(progress[0][1].progress, { step: 2, finished: true });
  }
});

for (const final of [
  { finished: true, status: "Complete", files: [], result: { validation: { inputsPassed: 20 } } },
  { finished: true, status: "Failed", message: "rejected" }
]) {
  test("a lost interim ACK cannot delay an AI " + final.status + " or release its task before storage", async () => {
    const { rpc, sockets } = loadRpc(async task => {
      const report = (phase, completed, total) => task.reportProgressRaw({ finished: false, phase, completed, total });
      for (let i = 1; i <= 64; i++) report("quality-differential", i, 64);
      for (let i = 1; i <= 20; i++) {
        report("quality-adversarial", Math.floor(i / 5), 4);
        report("generate", i, 20);
      }
      task.reportProgressRaw(final);
    });
    const connected = rpc.connect();
    const [socket] = sockets;
    socket.receive("ready", "judge", {}, { progressAck: true });
    await connected;
    let acknowledged = false;
    rpc.startTaskConsumerThread(0);
    socket.receive("task", 0, { taskId: "generation", type: "AiExecution" }, () => (acknowledged = true));
    await new Promise(setImmediate);
    const frames = socket.sent.filter(([event]) => event === "progress");
    try {
      assert.deepEqual(frames.slice(0, -1).map(([, { progress }]) => [progress.phase, progress.completed]), [
        ["quality-differential", 1], ["quality-differential", 64], ["quality-adversarial", 4], ["generate", 20]
      ]);
      assert.deepEqual(frames.at(-1)[1].progress, final);
      assert.equal(acknowledged, false);
      // Only the last frame gets an ACK. The other callbacks can arrive late or never.
    } finally {
      frames.at(-1)?.[2]?.(true);
    }
    await until(() => acknowledged);
    frames[0][2](true);
    await new Promise(setImmediate);
    assert.equal(socket.sent.filter(([event]) => event === "progress").length, 5);
  });
}

test("AI cancellation stops a burst even with an outstanding socket ACK", async () => {
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const { rpc, sockets } = loadRpc(async task => {
    for (let completed = 1; completed <= 64; completed++)
      task.reportProgressRaw({ finished: false, phase: "quality-differential", completed, total: 64 });
    started.resolve();
    await resume.promise;
    task.reportProgressRaw({ finished: true, status: "Complete", result: {}, files: [] });
  });
  const connected = rpc.connect();
  const [socket] = sockets;
  socket.receive("ready", "judge", {}, { progressAck: true });
  await connected;
  let acknowledged = false;
  rpc.startTaskConsumerThread(0);
  socket.receive("task", 0, { taskId: "generation", type: "AiExecution" }, () => (acknowledged = true));
  await started.promise;
  socket.receive("cancel", "generation");
  resume.resolve();
  await until(() => acknowledged);
  const frames = socket.sent.filter(([event]) => event === "progress");
  assert.equal(frames.length, 1);
  assert.equal(frames[0][1].progress.completed, 1);
});

test("after connecting, the judge client announces what it can judge, its capacity, runtime and architectures", async () => {
  const { socket, isAcknowledged } = await runOneTask({ progressAck: true });
  // Finish the task, so nothing waits for the server afterwards
  await until(() => socket.sent.some(([event]) => event === "progress"));
  socket.sent.find(([event]) => event === "progress")[2](true);
  await until(isAcknowledged);
  const announced = socket.sent.filter(([event]) => event === "capabilities");
  assert.deepEqual(announced, [
    [
      "capabilities",
      {
        protocolVersion: 9,
        exactSubmissionScoring: true,
        executionScheduling: 1,
        aiCleanupAck: 1,
        aiQualityPolicyVersions: [2],
        aiReceiptVersions: [1],
        aiCapabilities: require("@libreoj/judge-protocol").AI_RUNNER_CAPABILITIES,
        taskTypes: ["Submission", "Hack"],
        consumerThreads: 3,
        executionSlots: 7,
        memoryBudget: 2374,
        aiExecutionSlots: 6,
        runtime,
        architectures: ["64"]
      }
    ]
  ]);
  const events = socket.sent.map(([event]) => event);
  assert(events.indexOf("capabilities") < events.indexOf("consumeTask"), "announced before consuming tasks");
});

test("execution reports require a supporting server and follow the capabilities announcement", async () => {
  for (const version of [undefined, 1, 2]) {
    const { rpc, sockets } = loadRpc(noop);
    const connected = rpc.connect();
    const [socket] = sockets;
    socket.receive("ready", "judge", {}, { executionScheduling: version });
    await connected;
    const messages = socket.sent.filter(([event]) => event === "executionStatus");
    assert.deepEqual(messages, version === 1 ? [["executionStatus", { runningAi: 2 }]] : []);
    if (version === 1) assert.equal(socket.sent.at(-2)[0], "capabilities");
  }
});

test("a stored AI result can precede both worker cleanup and its next consumer request", async () => {
  const cleanup = Promise.withResolvers();
  const reported = Promise.withResolvers();
  const acknowledged = Promise.withResolvers();
  const { rpc, sockets } = loadRpc(async task => {
    task.reportProgressRaw({ finished: true, status: "Complete", result: {}, files: [] });
    reported.resolve();
    await cleanup.promise;
  });
  const connected = rpc.connect();
  const [socket] = sockets;
  socket.receive("ready", "judge", {}, { progressAck: true });
  await connected;
  const events = [];
  const emit = socket.emit;
  socket.emit = (event, ...args) => {
    events.push(event);
    return emit(event, ...args);
  };
  rpc.startTaskConsumerThread(0);
  socket.receive("task", 0, { taskId: "first", type: "AiExecution" }, () => {
    events.push("ack");
    acknowledged.resolve();
  });
  await reported.promise;
  const stored = socket.sent.find(([event]) => event === "progress")[2];
  stored(true);
  await new Promise(setImmediate);
  assert.deepEqual(events, ["consumeTask", "progress"]);
  cleanup.resolve();
  await acknowledged.promise;
  assert.deepEqual(events, ["consumeTask", "progress", "ack", "consumeTask"]);
});
