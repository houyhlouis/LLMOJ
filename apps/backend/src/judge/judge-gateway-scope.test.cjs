const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const util = require("node:util");
const ts = require("typescript");
const protocol = require("@libreoj/judge-protocol");
require("../redis/register-typescript.cjs");

// Installed globally by main.ts.
// eslint-disable-next-line no-extend-native
String.prototype.format = function format(...args) {
  return util.format(String(this), ...args);
};

const noop = () => {};
const decorator = () => noop;
function load(file, overrides) {
  const source = ts.transpileModule(fs.readFileSync(path.join(__dirname, file), "utf8"), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
      experimentalDecorators: true
    }
  }).outputText;
  const loaded = { exports: {} };
  new Function("require", "module", "exports", source)(
    name => {
      if (!(name in overrides)) throw new Error(`Unexpected runtime import ${name}`);
      return overrides[name];
    },
    loaded,
    loaded.exports
  );
  return loaded.exports;
}

const warnings = [];
const gatewayLogger = { log: noop, verbose: noop, error: noop, warn: message => warnings.push(message) };
const judgeRuntimeModule = load("judge-runtime.service.ts", {
  crypto: require("node:crypto"),
  "@nestjs/common": { Injectable: decorator },
  "@nestjs/typeorm": { InjectRepository: decorator },
  typeorm: { In: values => values },
  "./judge-runtime.entity": {},
  "./judge-client.entity": {},
  "./dto/judge-runtime.dto": {}
});
const judgeArchitectureModule = load("judge-architecture.ts", {});
const { JudgeGateway, aiExecutionLimit } = load("judge.gateway.ts", {
  "@nestjs/common": { forwardRef: x => x, Inject: decorator, Optional: decorator },
  "@nestjs/websockets": {
    ConnectedSocket: decorator,
    MessageBody: decorator,
    SubscribeMessage: decorator,
    WebSocketGateway: decorator,
    WebSocketServer: decorator
  },
  "socket.io-msgpack-parser": {},
  "proxy-addr": () => "127.0.0.1",
  "@libreoj/judge-protocol": protocol,
  "./judge-queue.service": { isFinalProgress: progress => progress?.finished === true || progress?.progressType === "Finished", LEASE_RENEW_INTERVAL: 30000, judgeTaskPriorityTypeOf: Math.round, nextJudgePoll: () => Date.now() + 5000 },
  "../settings/judge-policy.service": { JudgePolicyService: class JudgePolicyService {} },
  "./judge-client.service": { REDIS_CHANNEL_JUDGE_CLIENT_CHANGED: "judge-client-changed" },
  "../redis/lock-lease": require("../redis/lock-lease.ts"),
  "../redis/lease-redis-command": require("../redis/lease-redis-command.ts"),
  "./judge-job.entity": {
    JudgeJobAttemptOutcome: { Disconnected: "Disconnected", Abandoned: "Abandoned", Expired: "Expired" }
  },
  "./judge-runtime.service": judgeRuntimeModule,
  "./judge-architecture": judgeArchitectureModule,
  "./ai-requirements": load("ai-requirements.ts", {}),
  "./judge-task-files": require("./judge-task-files.ts"),
  "./judge-execution-metrics": require("./judge-execution-metrics.ts"),
  "../logger": { logger: gatewayLogger },
  "../file/file.service": { MinioSignFor: { Judge: "Judge" }, JUDGE_FILE_DOWNLOAD_EXPIRE_TIME: 21600 },
  "../event-report/event-report.service": { EventReportType: { Success: "Success", Warning: "Warning" } },
  "../socket-io.constants": { SOCKET_IO_MAX_MESSAGE_SIZE: 64 * 1024 * 1024 },
  "../metrics/metrics.service": { MetricsService: class MetricsService {} }
});

const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function fixture() {
  // Tasks to lease next (an Error makes the claim fail once)
  const queue = [];
  // The judge clients whose leases through earlier connections were released when they connected
  const releasedEarlier = [];
  const progress = [];
  const signed = [];
  const released = [];
  const renewed = [];
  const canceled = [];
  const claims = [];
  const claimOptions = [];
  const contest = { running: false };
  const owners = [];
  const stored = [];
  const recorded = [];
  const signedUploads = [];
  const clients = new Map();
  let fence = 0;
  let waits = 0;
  let notified = 0;
  const redis = { on: noop, subscribe: noop, publish: noop, del: async () => 1, setex: async () => "OK" };
  const gateway = new JudgeGateway(
    {
      findJudgeClientByKey: async key => {
        const judgeClient = { id: Number(key), name: `judge-${key}`, draining: false };
        clients.set(judgeClient.id, judgeClient);
        return judgeClient;
      },
      findJudgeClientById: async id => (clients.has(id) ? { ...clients.get(id) } : null),
      updateJudgeClientCapabilities: async (judgeClient, capabilities, sessionId) => {
        assert.equal(sessionId, `socket-${judgeClient.id}`);
        stored.push([judgeClient.id, capabilities]);
      },
      setJudgeClientOnlineSessionId: async judgeClient => stored.push([judgeClient.id, null]),
      checkJudgeClientSession: async () => true,
      disconnectJudgeClient: async () => {},
      isJudgeClientOnline: async () => true
    },
    {
      prepare: async ({ job, fence }) => ({ task: job, fence }),
      ownsLease: async () => true,
      select: async (owner, taskTypes, options) => {
        claims.push([owner.connectionId, taskTypes]);
        claimOptions.push(options);
        owners.push(owner);
        const next = queue.shift();
        if (next instanceof Error) throw next;
        return next ? { job: next, owner, fence: ++fence } : null;
      },
      liveContestRunning: async () => contest.running,
      waitForJobs: async () => {
        waits++;
        if (waits > 1000) throw new Error("waiting forever");
        await new Promise(resolve => setTimeout(resolve, 2));
      },
      notifyJobsAvailable: () => notified++,
      acknowledgeStopped: async () => false,
      release: async (...args) => released.push(args),
      releaseEarlierLeases: async (...args) => releasedEarlier.push(args),
      renewLeases: async leases => renewed.push(leases),
      cancel: async taskId => canceled.push(taskId),
      onTaskProgress: async (taskMeta, lease, value) => {
        progress.push([taskMeta.taskId, lease, value]);
        return true;
      },
      signTaskUploads: async (taskMeta, files) => {
        signedUploads.push([taskMeta, files]);
        return files.map(file => ({
          name: file.name,
          url: "https://storage.invalid/",
          extraFormData: {},
          fileFieldName: "file"
        }));
      }
    },
    {
      signDownloadLink: async options => {
        signed.push(options);
        return `https://storage.invalid/${options.uuid}`;
      }
    },
    { config: { judge: { limit: {} }, server: { trustProxy: false } } },
    { report: noop },
    { getClient: () => redis },
    { lock: async (name, callback) => await callback() }
  );
  // Each runtime announced is recorded once; the next ID for a new one
  const runtimeIds = new Map();
  gateway.judgeRuntimeService = {
    record: async (judgeClientId, runtime) => {
      await new Promise(resolve => setTimeout(resolve, 5));
      const key = JSON.stringify([judgeClientId, runtime]);
      recorded.push([judgeClientId, runtime]);
      if (!runtimeIds.has(key)) runtimeIds.set(key, 40 + runtimeIds.size + 1);
      return runtimeIds.get(key);
    }
  };
  async function connect(key) {
    const emitted = [];
    const client = {
      id: `socket-${key}`,
      connected: true,
      disconnected: false,
      handshake: { query: { key: String(key) } },
      request: {},
      emit: (...args) => emitted.push(args),
      disconnect() {
        client.disconnected = true;
        client.connected = false;
      }
    };
    await gateway.handleConnection(client);
    return { client, emitted };
  }
  return {
    gateway,
    queue,
    progress,
    signed,
    released,
    releasedEarlier,
    renewed,
    canceled,
    claims,
    claimOptions,
    contest,
    owners,
    stored,
    recorded,
    signedUploads,
    clients,
    connect,
    waits: () => waits,
    notified: () => notified
  };
}

const submissionTask = (taskId, files) => ({
  taskId,
  type: "Submission",
  priorityType: 1,
  priority: 1,
  extraInfo: { testData: Object.fromEntries(files.map((file, i) => [`${i}.in`, file])), submissionContent: {} }
});

test("judge clients learn that the server acknowledges processed progress", async () => {
  const { connect } = fixture();
  const { emitted } = await connect(1);
  const ready = emitted.find(([event]) => event === "ready");
  assert.deepEqual(ready.slice(1), ["judge-1", { limit: {} }, { progressAck: true, executionScheduling: 1 }]);
});

test("progress is only accepted from the client the task was leased to, with that lease", async () => {
  const { gateway, queue, progress, connect, releasedEarlier } = fixture();
  const a = await connect(1);
  const b = await connect(2);
  // What each one leased through an earlier connection ended with it (review Part III, W03)
  assert.deepEqual(releasedEarlier, [
    [1, a.client.id],
    [2, b.client.id]
  ]);
  queue.push(submissionTask("task-a", [uuid(1)]));
  await gateway.onConsumeTask(a.client, 0);
  assert(a.emitted.some(([event, , task]) => event === "task" && task.taskId === "task-a"));

  const meta = { taskId: "task-a", type: "Submission" };
  assert.equal(await gateway.onProgress(b.client, { taskMeta: meta, progress: { forged: true } }), false);
  assert.equal(await gateway.onProgress(a.client, { taskMeta: { ...meta, type: "Hack" }, progress: {} }), false);
  assert.equal(
    await gateway.onProgress(a.client, { taskMeta: { taskId: "other", type: "Submission" }, progress: {} }),
    false
  );
  for (const invalid of [null, {}, { taskMeta: { taskId: 1, type: "Submission" } }, { taskMeta: { taskId: "x" } }])
    assert.equal(await gateway.onProgress(a.client, invalid), false);
  assert.deepEqual(progress, []);

  // The returned value is the Socket.IO acknowledgement, sent once the progress has been processed.
  assert.equal(await gateway.onProgress(a.client, { taskMeta: meta, progress: { done: true } }), true);
  assert.deepEqual(progress, [
    ["task-a", { fence: 1, connectionId: "socket-1", judgeRuntimeId: null }, { done: true }]
  ]);
});

test("final scoring uses the server's assigned weights even if the worker supplies different metadata", async () => {
  const { gateway, queue, connect } = fixture();
  const { client } = await connect(1);
  const task = submissionTask("task-a", [uuid(1)]);
  task.extraInfo.judgeInfo = { subtasks: [{points: 66.6}, {}] };
  queue.push(task);
  await gateway.onConsumeTask(client, 0);
  gateway.judgeQueueService.onTaskProgress = async assigned => {
    assert.equal(assigned, task);
    return true;
  };
  assert.ok(await gateway.onProgress(client, {
    taskMeta: { taskId: task.taskId, type: task.type, extraInfo: { judgeInfo: {subtasks: [{points: 100}]} } },
    progress: { progressType: "Finished" }
  }));
});

test("older workers can collect cases past an underflow without changing the assigned scoring settings", async () => {
  for (const exact of [false, true]) {
    const { gateway, queue, connect } = fixture();
    const { client, emitted } = await connect(1);
    if (exact) await gateway.onCapabilities(client, capabilities({exactSubmissionScoring: true}));
    const task = submissionTask("fractional", [uuid(1)]);
    const original = [
      {scoringType:"GroupMul", testcases:[{}, {}, {}]},
      {scoringType:"Sum", testcases:[{points:99.9}, {points:0.09999999999999999}, {points:0}, {}]},
      {scoringType:"Sum", dependencies:[0,1], testcases:[{}]}
    ];
    task.extraInfo.judgeInfo = {subtasks: structuredClone(original)};
    queue.push(task);
    await gateway.onConsumeTask(client, 0);
    const sent = emitted.find(([event]) => event === "task")[2].extraInfo.judgeInfo.subtasks;
    if (exact) assert.deepEqual(sent, original);
    else {
      assert.equal(sent[0].scoringType, "GroupMin");
      assert.equal(1e-200 * 1e-200, 0);
      assert.ok(Math.min(1e-200, 1e-200) > 0);
      assert.equal(99.9 + 0.09999999999999999, 100);
      assert.deepEqual(sent[1].testcases.map(c => c.points), [undefined,undefined,0,undefined]);
      assert.deepEqual(sent[2].dependencies, [0,1]);
    }
    assert.deepEqual(task.extraInfo.judgeInfo.subtasks, original);
  }
});

test("an acknowledged task stays assigned for late progress from older clients, then its lease is released", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { gateway, queue, progress, released, connect } = fixture();
  const a = await connect(1);
  queue.push(submissionTask("task-a", [uuid(1)]));
  await gateway.onConsumeTask(a.client, 0);
  const [, , , acknowledge] = a.emitted.find(([event]) => event === "task");
  acknowledge();

  const message = { taskMeta: { taskId: "task-a", type: "Submission" }, progress: { late: true } };
  assert.equal(await gateway.onProgress(a.client, message), true);
  t.mock.timers.tick(10 * 1000);
  await new Promise(setImmediate);
  assert.equal(await gateway.onProgress(a.client, message), false);
  assert.equal(progress.length, 1);
  // A no-op in the queue if the result was stored; otherwise the task is judged again
  assert.deepEqual(released, [["task-a", 1, "socket-1", "Abandoned"]]);
});

test("the renewal tick reports only connected judges and binds each heartbeat to its socket", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { gateway, connect } = fixture();
  const samples = [];
  gateway.judgeClientService.noteConnected = async sessions => samples.push(sessions);
  gateway.onModuleInit();
  t.after(() => gateway.onModuleDestroy());
  await connect(1);
  const other = await connect(2);
  other.client.connected = false;
  t.mock.timers.tick(30000);
  assert.deepEqual(samples, [[{ id: 1, sessionId: "socket-1" }]]);
});

test("a disconnected client's leases are released, and only connected tasks are renewed", async t => {
  // The disconnect report waits a minute
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { gateway, queue, released, renewed, connect } = fixture();
  const a = await connect(1);
  const b = await connect(2);
  queue.push(submissionTask("task-a", []), submissionTask("task-b", []), submissionTask("task-c", []));
  await gateway.onConsumeTask(a.client, 0);
  await gateway.onConsumeTask(a.client, 1);
  await gateway.onConsumeTask(b.client, 0);
  await gateway.renewLeases();
  assert.deepEqual(renewed.at(-1), [
    { taskId: "task-a", connectionId: "socket-1", fence: 1 },
    { taskId: "task-b", connectionId: "socket-1", fence: 2 },
    { taskId: "task-c", connectionId: "socket-2", fence: 3 }
  ]);
  a.client.connected = false;
  await gateway.handleDisconnect(a.client);
  assert.deepEqual(released, [
    ["task-a", 1, "socket-1", "Disconnected"],
    ["task-b", 2, "socket-1", "Disconnected"]
  ]);
  await gateway.renewLeases();
  assert.deepEqual(renewed.at(-1), [{ taskId: "task-c", connectionId: "socket-2", fence: 3 }]);
});

test("canceling a task also cancels its job", async () => {
  const { gateway, canceled } = fixture();
  await gateway.notifyCancellation("task-b");
  assert.deepEqual(canceled, []);
  await gateway.cancelTask("task-a");
  assert.deepEqual(canceled, ["task-a"]);
});

test("a lost connection or disconnection lock clears only that judge session and releases its assignments", async t => {
  const errors = t.mock.method(gatewayLogger, "error", noop);
  const { LockLeaseLostError } = require("../redis/lock-lease.ts");
  const { gateway, queue, released, connect } = fixture();
  const ordinary = gateway.lockService.lock;
  gateway.lockService.lock = async (name, work) => {
    await ordinary(name, work);
    throw new LockLeaseLostError(new Error("lost while returning from the lock"));
  };
  const forgotten = [];
  gateway.judgeClientService.forgetDisconnectedSession = async (judge, session) => forgotten.push([judge.id, session]);
  const a = await connect(1);
  assert.equal(a.client.disconnected, true);
  assert.equal(a.emitted.some(([event]) => event === "ready"), false);
  assert.equal(gateway.mapSessionIdToJudgeClient.size, 0);

  gateway.lockService.lock = ordinary;
  const b = await connect(2);
  queue.push(submissionTask("outstanding", []));
  await gateway.onConsumeTask(b.client, 0);
  b.client.connected = false;
  gateway.lockService.lock = async () => { throw new LockLeaseLostError(new Error("Redis unavailable")); };
  await gateway.handleDisconnect(b.client);
  assert.deepEqual(forgotten, [[1, "socket-1"], [2, "socket-2"]]);
  assert.deepEqual(released, [["outstanding", 1, "socket-2", "Disconnected"]]);
  assert.equal(gateway.mapTaskIdToSocket.size, 0);
  assert.equal(errors.mock.callCount(), 2);
  assert.match(errors.mock.calls[0].arguments[0], /initialize judge client 1.*LockLeaseLostError/);
  assert.match(errors.mock.calls[1].arguments[0], /clear judge client 2.*LockLeaseLostError/);
});

test("intentional lock shutdown during judge connect and disconnect cleans up quietly", async t => {
  const { EventEmitter } = require("node:events");
  const { LockService } = require("../redis/lock.service.ts");
  const { assertLockLeasesHeld } = require("../redis/lock-lease.ts");
  const errors = t.mock.method(gatewayLogger, "error", noop);
  const { gateway, connect, released, queue } = fixture();
  const locks = new LockService({
    getClient: () => Object.assign(new EventEmitter(), { defineCommand: noop, disconnect: noop, callLock: async () => true })
  });
  gateway.lockService = locks;
  const forgotten = [];
  gateway.judgeClientService.forgetDisconnectedSession = async (_judge, session) => forgotten.push(session);
  const a = await connect(1);
  queue.push(submissionTask("still-assigned", []));
  await gateway.onConsumeTask(a.client, 0);

  gateway.judgeQueueService.releaseEarlierLeases = async () => {
    locks.onModuleDestroy();
    assertLockLeasesHeld();
  };
  const b = await connect(2);
  assert.equal(b.client.disconnected, true);
  assert.equal(b.emitted.some(([event]) => event === "ready"), false);
  a.client.connected = false;
  await gateway.handleDisconnect(a.client);
  assert.deepEqual(forgotten, ["socket-2", "socket-1"]);
  assert.deepEqual(released, [["still-assigned", 1, "socket-1", "Disconnected"]]);
  assert.equal(gateway.mapTaskIdToSocket.size, 0);
  assert.equal(errors.mock.callCount(), 0);

  gateway.judgeClientService.forgetDisconnectedSession = async () => { throw new Error("session cleanup failed"); };
  await connect(3);
  assert.equal(errors.mock.callCount(), 1);
  assert.match(errors.mock.calls[0].arguments[0], /session cleanup failed/);
});

test("files are only signed when referenced by the requesting client's tasks, with a bounded lifetime", async () => {
  const { gateway, queue, signed, connect } = fixture();
  const a = await connect(1);
  const b = await connect(2);
  const assigned = submissionTask("task-a", [uuid(1), uuid(2)]);
  assigned.extraInfo.submissionContent.code = uuid(3);
  assigned.extraInfo.file = { uuid: uuid(4) };
  queue.push(assigned);
  await gateway.onConsumeTask(a.client, 0);

  assert.deepEqual(await gateway.onRequestFiles(a.client, [uuid(1), uuid(2)]), [
    `https://storage.invalid/${uuid(1)}`,
    `https://storage.invalid/${uuid(2)}`
  ]);
  assert.deepEqual(
    signed.map(options => options.expiresSeconds),
    [21600, 21600]
  );
  assert(signed.every(options => !("noExpire" in options)));

  assert.deepEqual(await gateway.onRequestFiles(a.client,[uuid(4)]), [`https://storage.invalid/${uuid(4)}`]);
  signed.length = 0;
  assert.deepEqual(await gateway.onRequestFiles(a.client, [uuid(1), uuid(3)]), []);
  assert.deepEqual(await gateway.onRequestFiles(b.client, [uuid(1)]), []);
  for (const invalid of [null, "x", [1], new Array(10001).fill(uuid(1))])
    assert.deepEqual(await gateway.onRequestFiles(a.client, invalid), []);
  assert.deepEqual(signed, []);
});

test("a queue error does not drop the client's request for a task", async () => {
  const { gateway, queue, connect } = fixture();
  const a = await connect(1);
  queue.push(new Error("database unavailable"), submissionTask("task-a", []));
  await gateway.onConsumeTask(a.client, 3);
  assert(a.emitted.some(([event, threadId, task]) => event === "task" && threadId === 3 && task.taskId === "task-a"));
});

const capabilities = (overrides = {}) => ({
  aiQualityPolicyVersions: [2], aiReceiptVersions: [1],
  protocolVersion: 2,
  taskTypes: ["Submission", "Hack", "SelfEval", "SelfEvalPrepare"],
  consumerThreads: 3,
  executionSlots: 7,
  memoryBudget: 2374,
  aiExecutionSlots: 6,
  ...overrides
});

test("judge clients are sent only the task types they announce; ones that announce nothing get submissions", async () => {
  const { gateway, queue, claims, stored, connect } = fixture();
  const a = await connect(1);
  queue.push(submissionTask("task-a", []));
  await gateway.onConsumeTask(a.client, 0);
  assert.deepEqual(claims.at(-1), ["socket-1", ["Submission"]]);
  assert.deepEqual(stored, [[1, null]], "stale capabilities are cleared on connect");

  await gateway.onCapabilities(a.client, capabilities({ taskTypes: ["Submission", "Hack", "FutureType", "Hack"] }));
  assert.deepEqual(stored.at(-1), [1, capabilities({ taskTypes: ["Submission", "Hack"] })]);
  queue.push(submissionTask("task-b", []));
  await gateway.onConsumeTask(a.client, 1);
  assert.deepEqual(claims.at(-1), ["socket-1", ["Submission", "Hack"]]);

  for (const invalid of [
    null,
    "x",
    capabilities({ protocolVersion: 1 }),
    capabilities({ taskTypes: "Submission" }),
    capabilities({ consumerThreads: -1 }),
    capabilities({ memoryBudget: 1.5 })
  ])
    await gateway.onCapabilities(a.client, invalid);
  assert.equal(stored.length, 2, "invalid announcements are ignored");
});

test("a worker without advertised capacity still finishes preparation before selecting again", async () => {
  const { gateway, queue, connect, claims } = fixture();
  const { client, emitted } = await connect(1);
  queue.push(submissionTask("first", []), submissionTask("second", []));
  const finish = Promise.withResolvers();
  const prepare = gateway.judgeQueueService.prepare;
  gateway.judgeQueueService.prepare = async lease => {
    if (lease.job.taskId === "first") await finish.promise;
    return prepare(lease);
  };
  const consumers = [0, 1].map(id => gateway.onConsumeTask(client, id));
  try {
    await new Promise(setImmediate);
    assert.equal(claims.length, 1);
    assert.equal(emitted.some(([name]) => name === "task"), false);
  } finally {
    finish.resolve();
    await Promise.all(consumers);
  }
  assert.deepEqual(emitted.filter(([event]) => event === "task").map(([, , task]) => task.taskId), ["first", "second"]);
});

test("a draining client gives its preparing lease back and resumes with a free slot", async () => {
  const f = fixture();
  const { client, emitted } = await f.connect(1);
  await f.gateway.onCapabilities(client, capabilities({ consumerThreads: 1 }));
  const queue = f.gateway.judgeQueueService;
  const prepare = queue.prepare;
  const finish = Promise.withResolvers();
  queue.prepare = async lease => {
    await finish.promise;
    return prepare(lease);
  };
  f.queue.push(submissionTask("first", []), submissionTask("next", []));
  const pending = f.gateway.onConsumeTask(client, 0);
  await new Promise(setImmediate);
  f.clients.get(1).draining = true;
  await f.gateway.onJudgeClientChanged(JSON.stringify({ id: 1 }));
  finish.resolve();
  await new Promise(setImmediate);
  const state = f.gateway.mapSessionIdToJudgeClient.get(client.id);
  try {
    assert.deepEqual(f.released, [["first", 1, client.id, "Disconnected"]]);
    assert.equal(state.preparing.size, 0);
    assert.equal(state.pendingReleases.size, 0);
    assert.equal(state.assignedTasks.size, 0);
    assert.equal(emitted.some(([name]) => name === "task"), false);
  } finally {
    f.clients.get(1).draining = false;
    await f.gateway.onJudgeClientChanged(JSON.stringify({ id: 1 }));
    await pending;
  }
  assert.deepEqual([...state.assignedTasks.keys()], ["next"]);
});

test("a draining judge client gets no new task until it is resumed, in every backend process", async () => {
  const { gateway, queue, claims, clients, connect, waits, notified } = fixture();
  const a = await connect(1);
  clients.get(1).draining = true;
  await gateway.onJudgeClientChanged(JSON.stringify({ id: 1, revoked: false }));
  queue.push(submissionTask("task-a", []));
  const consuming = gateway.onConsumeTask(a.client, 0);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(claims.length, 0, "no claim while draining");
  assert(waits() > 0);
  clients.get(1).draining = false;
  await gateway.onJudgeClientChanged(JSON.stringify({ id: 1, revoked: false }));
  assert.equal(notified(), 1, "waiting consumers are woken up on resume");
  await consuming;
  assert.equal(claims.length, 1);
  assert(a.emitted.some(([event, , task]) => event === "task" && task.taskId === "task-a"));
});

test("resetting a judge client's key disconnects it at once, releasing its tasks", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { gateway, queue, released, connect } = fixture();
  const a = await connect(1);
  const b = await connect(2);
  queue.push(submissionTask("task-a", []));
  await gateway.onConsumeTask(a.client, 0);
  await gateway.onJudgeClientChanged(JSON.stringify({ id: 1, revoked: true }));
  assert.equal(a.client.disconnected, true);
  assert.equal(b.client.disconnected, false, "other judge clients stay connected");
  await gateway.handleDisconnect(a.client);
  assert.deepEqual(released, [["task-a", 1, "socket-1", "Disconnected"]]);
  await gateway.onJudgeClientChanged("not json");
  await gateway.onJudgeClientChanged(JSON.stringify({ id: 99, revoked: true }));
});

const runtime = (overrides = {}) => ({
  judgeProgram: "a".repeat(64),
  sandboxImage: "b".repeat(64),
  node: "v24.21.0",
  os: "Ubuntu 26.04",
  kernel: "Linux 7.0.0-38-generic",
  arch: "x64",
  cpu: "Intel Core i7-11370H @ 4x 4.8GHz",
  ...overrides
});

test("a judge client's announced runtime is recorded, and its leases and results refer to it", async () => {
  const { gateway, queue, progress, owners, stored, recorded, connect } = fixture();
  const a = await connect(1);
  // Announced just before the consumer asks for a task: the claim waits for the runtime to be recorded
  const announced = gateway.onCapabilities(a.client, capabilities({ protocolVersion: 3, runtime: runtime() }));
  queue.push(submissionTask("task-a", []));
  await gateway.onConsumeTask(a.client, 0);
  await announced;
  assert.deepEqual(recorded, [[1, runtime()]]);
  assert.deepEqual(stored.at(-1), [1, capabilities({ protocolVersion: 3, runtime: runtime() })]);
  assert.equal(owners.at(-1).judgeRuntimeId, 41);
  assert.equal(
    await gateway.onProgress(a.client, { taskMeta: { taskId: "task-a", type: "Submission" }, progress: {} }),
    true
  );
  assert.deepEqual(progress.at(-1)[1], { fence: 1, connectionId: "socket-1", judgeRuntimeId: 41 });

  // Another judge machine with the same software is another runtime
  const b = await connect(2);
  await gateway.onCapabilities(b.client, capabilities({ protocolVersion: 3, runtime: runtime() }));
  queue.push(submissionTask("task-b", []));
  await gateway.onConsumeTask(b.client, 0);
  assert.equal(owners.at(-1).judgeRuntimeId, 42);
});

test("an invalid runtime is left out of the capabilities, and the judge client's results have none", async () => {
  const { gateway, queue, owners, stored, recorded, connect } = fixture();
  const a = await connect(1);
  for (const invalid of [
    "x",
    runtime({ judgeProgram: "not a digest" }),
    runtime({ sandboxImage: "B".repeat(64) }),
    runtime({ kernel: 7 }),
    runtime({ cpu: "x".repeat(201) })
  ]) {
    await gateway.onCapabilities(a.client, capabilities({ protocolVersion: 3, runtime: invalid }));
    assert.deepEqual(stored.at(-1), [1, capabilities({ protocolVersion: 3 })]);
  }
  // Extra fields aren't kept
  await gateway.onCapabilities(a.client, capabilities({ protocolVersion: 3, runtime: { ...runtime(), secret: "x" } }));
  assert.deepEqual(stored.at(-1)[1].runtime, runtime());
  assert.deepEqual(recorded, [[1, runtime()]]);

  // If recording fails, judging goes on without
  const b = await connect(2);
  gateway.judgeRuntimeService = { record: async () => Promise.reject(new Error("database unavailable")) };
  await gateway.onCapabilities(b.client, capabilities({ protocolVersion: 3, runtime: runtime() }));
  queue.push(submissionTask("task-b", []));
  await gateway.onConsumeTask(b.client, 0);
  assert.equal(owners.at(-1).judgeRuntimeId, null);
});

const aiTask = taskId => ({ taskId, type: "AiExecution", priorityType: 4, priority: 4, extraInfo: { request: {} } });

test("generated files are only signed for a task assigned to the requesting judge client", async () => {
  const { gateway, queue, signedUploads, connect } = fixture();
  const a = await connect(1);
  const b = await connect(2);
  await gateway.onCapabilities(
    a.client,
    capabilities({ protocolVersion: protocol.AI_EXECUTION_PROTOCOL_VERSION, aiCapabilities: protocol.AI_RUNNER_CAPABILITIES, taskTypes: ["Submission", "AiExecution"] })
  );
  queue.push(aiTask("ai-1"));
  await gateway.onConsumeTask(a.client, 0);
  const files = [{ name: "1.in", size: 4 }];
  assert.deepEqual(await gateway.onRequestUploads(b.client, { taskId: "ai-1", files }), [], "not its task");
  for (const invalid of [
    null,
    { taskId: "ai-1" },
    { taskId: "ai-1", files: [{ name: 1, size: 4 }] },
    { taskId: "ai-1", files: [{ name: "1.in", size: 1.5 }] }
  ])
    assert.deepEqual(await gateway.onRequestUploads(a.client, invalid), []);
  assert.deepEqual(signedUploads, []);
  const targets = await gateway.onRequestUploads(a.client, {
    taskId: "ai-1",
    files: [{ name: "1.in", size: 4, extra: "dropped" }]
  });
  assert.deepEqual(
    targets.map(target => target.name),
    ["1.in"]
  );
  assert.deepEqual(signedUploads, [[{ taskId: "ai-1", type: "AiExecution" }, files]]);
});

test("AI runs leave a judge client's other threads to other work", async () => {
  const { gateway, queue, claims, connect } = fixture();
  const a = await connect(1);
  await gateway.onCapabilities(
    a.client,
    capabilities({
      protocolVersion: protocol.AI_EXECUTION_PROTOCOL_VERSION,
      aiCapabilities: protocol.AI_RUNNER_CAPABILITIES,
      taskTypes: ["Submission", "AiExecution"],
      consumerThreads: 3,
      aiExecutionSlots: 6
    })
  );
  for (let i = 0; i < 3; i++) {
    queue.push(aiTask(`ai-${i}`));
    await gateway.onConsumeTask(a.client, i);
  }
  assert.deepEqual(
    claims.map(([, taskTypes]) => taskTypes),
    [["Submission", "AiExecution"], ["Submission", "AiExecution"], ["Submission"]],
    "two of three threads at most"
  );
  assert.equal(aiExecutionLimit(null), 0);
  const current = { protocolVersion: protocol.AI_EXECUTION_PROTOCOL_VERSION, aiCapabilities: protocol.AI_RUNNER_CAPABILITIES };
  assert.equal(
    aiExecutionLimit(capabilities({ ...current, consumerThreads: 1, aiExecutionSlots: 4 })),
    0,
    "a single thread runs none"
  );
  assert.equal(
    aiExecutionLimit(capabilities({ ...current, consumerThreads: 8, aiExecutionSlots: 2 })),
    2,
    "nor more than its AI slots"
  );
  assert.equal(aiExecutionLimit(capabilities({ ...current, consumerThreads: 3, aiExecutionSlots: 0 })), 1);
});

test("judge clients that can't run AI programs with their execution profiles are sent no AI runs", async () => {
  const { gateway, queue, claims, connect } = fixture();
  const a = await connect(1);
  // Protocol version 6 runs AiExecution tasks, but every program with the same settings and seeing the others' binaries;
  // version 7 doesn't report how it made a result or run replays (review Part III, W03)
  await gateway.onCapabilities(
    a.client,
    capabilities({ protocolVersion: 7, taskTypes: ["Submission", "AiExecution"], consumerThreads: 8 })
  );
  queue.push(aiTask("ai-0"));
  await gateway.onConsumeTask(a.client, 0);
  assert.deepEqual(claims.at(-1)[1], ["Submission"]);
  assert.equal(aiExecutionLimit(capabilities({ protocolVersion: 6, consumerThreads: 8 })), 0);
  assert.equal(aiExecutionLimit(capabilities({ protocolVersion: 7, consumerThreads: 8 })), 0);
  assert.equal(aiExecutionLimit(capabilities({ protocolVersion: 8, consumerThreads: 8 })), 0);
  assert.equal(aiExecutionLimit(capabilities({ protocolVersion: protocol.AI_EXECUTION_PROTOCOL_VERSION, consumerThreads: 8 })), 0, "version alone does not assert the task capabilities");
  assert.equal(aiExecutionLimit(capabilities({ protocolVersion: protocol.AI_EXECUTION_PROTOCOL_VERSION, aiCapabilities: protocol.AI_RUNNER_CAPABILITIES, consumerThreads: 8 })), 6);
  assert.equal(aiExecutionLimit(capabilities({ protocolVersion: protocol.AI_EXECUTION_PROTOCOL_VERSION, aiCapabilities: { ...protocol.AI_RUNNER_CAPABILITIES, compileLink: false }, consumerThreads: 8 })), 0);
  assert.equal(aiExecutionLimit(capabilities({ protocolVersion: 9, aiCapabilities: protocol.AI_RUNNER_CAPABILITIES, consumerThreads: 8, aiQualityPolicyVersions: [] })), 0);
  assert.equal(aiExecutionLimit(capabilities({ protocolVersion: 9, aiCapabilities: protocol.AI_RUNNER_CAPABILITIES, consumerThreads: 8, aiReceiptVersions: [] })), 0);
});

test("while a contest runs, judge machines keep the policy's task threads for its submissions", async () => {
  const { gateway, queue, claimOptions, contest, connect } = fixture();
  gateway.judgePolicyService = { current: async () => ({ contestReservedThreads: 1, agingMinutes: 30 }) };
  const options = liveContestOnly => ({ liveContestOnly, agingSeconds: 1800, skipRequirements: ["ai:datasetSeeds:1", "ai:linkedCpp:1"] });
  const a = await connect(1);
  await gateway.onCapabilities(a.client, capabilities({ consumerThreads: 3 }));
  contest.running = true;
  // Two of the three threads take other work; the third is kept for the contest
  queue.push(submissionTask("practice-1", []), submissionTask("practice-2", []));
  await gateway.onConsumeTask(a.client, 0);
  await gateway.onConsumeTask(a.client, 1);
  queue.push({ ...submissionTask("contest-1", []), priorityType: 0, priority: -1e-7 });
  await gateway.onConsumeTask(a.client, 2);
  assert.deepEqual(claimOptions, [options(false), options(false), options(true)]);
  assert(
    a.emitted.some(([event, threadId, task]) => event === "task" && threadId === 2 && task.taskId === "contest-1")
  );

  // No thread is kept while no contest runs, or on a judge machine with no more threads than the policy keeps
  claimOptions.length = 0;
  contest.running = false;
  const b = await connect(2);
  await gateway.onCapabilities(b.client, capabilities({ consumerThreads: 2 }));
  queue.push(submissionTask("practice-3", []), submissionTask("practice-4", []));
  await gateway.onConsumeTask(b.client, 0);
  await gateway.onConsumeTask(b.client, 1);
  contest.running = true;
  const c = await connect(3);
  await gateway.onCapabilities(c.client, capabilities({ consumerThreads: 1 }));
  const legacy = await connect(4);
  queue.push(submissionTask("practice-5", []), submissionTask("practice-6", []));
  await gateway.onConsumeTask(c.client, 0);
  await gateway.onConsumeTask(legacy.client, 0);
  assert.deepEqual(claimOptions, [options(false), options(false), options(false), { liveContestOnly: false, agingSeconds: 1800, skipRequirements: ["ai:linkedCpp:1"] }]);
});

async function consumeThreeThreads({ gateway, queue }, { client, emitted }, nextArrival) {
  const leases = [];
  const gate = Promise.withResolvers();
  gateway.judgeQueueService.select = async (owner, types, { liveContestOnly, excludeBackground }) => {
    await gate.promise;
    const index = queue.findIndex(task => types.includes(task.type) && (!liveContestOnly || task.priorityType === 0)
      && (!excludeBackground || task.priorityType < 4));
    if (index < 0) return null;
    const [task] = queue.splice(index, 1);
    leases.push(task.taskId);
    return { job: task, owner, fence: 1 };
  };
  // A reserved thread with no eligible job can finish when new work arrives.
  let arrivals = 0;
  gateway.judgeQueueService.waitForJobs = async () => {
    assert.ok(++arrivals <= 3, "eligible work should wake each waiting thread");
    queue.push(nextArrival(arrivals));
  };
  const consumers = [0, 1, 2].map(thread => gateway.onConsumeTask(client, thread));
  // Release the first lease on the next turn, after all three consume requests have started.
  await new Promise(setImmediate);
  gate.resolve();
  await Promise.all(consumers);
  const sent = emitted.filter(([event]) => event === "task").map(([, , task]) => task.taskId);
  const assigned = gateway.mapSessionIdToJudgeClient.get(client.id).assignedTasks;
  assert.deepEqual(sent.sort(), leases.toSorted());
  assert.deepEqual([...assigned.keys()].sort(), leases.toSorted());
  return leases.toSorted();
}

test("concurrent consumers leave one thread for a live contest and can take its next arrival", async () => {
  const f = fixture();
  const judge = await f.connect(1);
  await f.gateway.onCapabilities(judge.client, capabilities({ consumerThreads: 3 }));
  f.gateway.judgePolicyService = { current: async () => ({ contestReservedThreads: 1, agingMinutes: 30 }) };
  f.contest.running = true;
  f.queue.push(...[1, 2, 3].map(i => submissionTask(`practice-${i}`, [])));
  const leases = await consumeThreeThreads(f, judge, i => ({
    ...submissionTask(`contest-${i}`, []), priorityType: 0, priority: -1e-7
  }));
  assert.deepEqual(leases, ["contest-1", "practice-1", "practice-2"]);
});

test("two overlapping requests share the empty search and cannot miss an ordinary arrival", { timeout: 5000 }, async () => {
  const f = fixture();
  const { client, emitted } = await f.connect(1);
  const gateway = f.gateway;
  await gateway.onCapabilities(client, capabilities({ consumerThreads: 2 }));
  gateway.judgePolicyService = { current: async () => ({ contestReservedThreads: 1, agingMinutes: 30 }) };
  f.contest.running = true;
  const queue = gateway.judgeQueueService;
  queue.availabilityVersion = 0;
  const waiters = new Set();
  queue.waitForJobs = async (since, signal) => {
    if (since !== queue.availabilityVersion || signal?.aborted) return;
    await new Promise(resolve => {
      const wake = () => {
        waiters.delete(wake);
        signal?.removeEventListener("abort", wake);
        resolve();
      };
      waiters.add(wake);
      signal?.addEventListener("abort", wake, { once: true });
    });
  };
  const polls = [], gates = Array.from({ length: 2 }, () => Promise.withResolvers());
  let ordinary = false;
  queue.select = async (owner, _types, { liveContestOnly }) => {
    const index = polls.push(liveContestOnly) - 1;
    if (gates[index]) await gates[index].promise;
    if (!liveContestOnly && ordinary) {
      ordinary = false;
      return { job: submissionTask("practice", []), owner, fence: 1 };
    }
    return null;
  };
  const turn = () => new Promise(setImmediate);
  const consumers = [0, 1].map(thread => gateway.onConsumeTask(client, thread));
  try {
    await turn();
    assert.deepEqual(polls, [false], "a second poll cannot reserve capacity or duplicate the first");
    gates[0].resolve();
    await turn();
    assert.equal(waiters.size, 1);
    assert.equal(polls.length, 1);
    ordinary = true;
    queue.availabilityVersion++;
    for (const wake of waiters) wake();
    await turn();
    assert.deepEqual(polls, [false, false], "the new version gets a full search");
    gates[1].resolve();
    await turn();
    assert.deepEqual(emitted.filter(([event]) => event === "task").map(([, , task]) => task.taskId), ["practice"]);
    assert.deepEqual(polls, [false, false, true], "only an assigned task reserves ordinary capacity");
    assert.equal(waiters.size, 1);
  } finally {
    client.connected = false;
    for (const gate of gates) gate.resolve();
    for (const wake of waiters) wake();
    await Promise.all(consumers);
  }
});

test("an ordinary lease in preparation leaves the background slot immediately available", { timeout: 5000 }, async () => {
  const f = fixture();
  const judge = await f.connect(1);
  await f.gateway.onCapabilities(judge.client, capabilities({
    protocolVersion: protocol.AI_EXECUTION_PROTOCOL_VERSION,
    aiCapabilities: protocol.AI_RUNNER_CAPABILITIES,
    taskTypes: ["Submission", "AiExecution"],
    consumerThreads: 2, aiExecutionSlots: 1
  }));
  const first = Promise.withResolvers(), release = Promise.withResolvers();
  const options = [];
  f.gateway.judgeQueueService.select = async (owner, types, { excludeBackground }) => {
    options.push([types.includes("AiExecution"), !!excludeBackground]);
    const job = options.length === 1 ? submissionTask("practice", []) : aiTask("next");
    return excludeBackground ? null : { job, owner, fence: 1 };
  };
  f.gateway.judgeQueueService.prepare = async ({ job, fence }) => {
    if (job.taskId === "practice") {
      first.resolve();
      await release.promise;
    }
    return { task: job, fence };
  };
  const pending = f.gateway.onConsumeTask(judge.client, 0);
  await first.promise;
  const assigned = f.gateway.mapSessionIdToJudgeClient.get(judge.client.id).assignedTasks;
  try {
    await f.gateway.onConsumeTask(judge.client, 1);
    assert.deepEqual(options, [[true, false], [true, false]]);
    assert.deepEqual([...assigned.keys()], ["next"]);
  } finally {
    release.resolve();
    await pending;
  }
  assert.deepEqual([...assigned.keys()], ["next", "practice"]);
});

test("the search covers arrivals during policy lookup without repeating the same empty version", async () => {
  const { gateway, connect, claims } = fixture();
  const { client } = await connect(1);
  const queue = gateway.judgeQueueService;
  queue.availabilityVersion = 0;
  const started = Promise.withResolvers(), ready = Promise.withResolvers(), stop = Promise.withResolvers();
  gateway.judgePolicyService = {
    current: async () => {
      started.resolve();
      await ready.promise;
      return { contestReservedThreads: 0, agingMinutes: 0 };
    }
  };
  queue.waitForJobs = async since => {
    if (since === queue.availabilityVersion) await stop.promise;
  };
  const waiting = gateway.onConsumeTask(client, 0);
  try {
    await started.promise;
    queue.availabilityVersion++;
    ready.resolve();
    await new Promise(setImmediate);
    assert.equal(claims.length, 1);
  } finally {
    client.connected = false;
    stop.resolve();
    await waiting;
  }
});

test("a lease changing from preparation to assignment occupies only one slot", { timeout: 5000 }, async () => {
  const { gateway, connect } = fixture();
  const { client, emitted } = await connect(1);
  await gateway.onCapabilities(client, capabilities({ consumerThreads: 2 }));
  const queue = gateway.judgeQueueService;
  const tasks = ["first", "second"].map(id => submissionTask(id, []));
  queue.select = async owner => ({ job: tasks.shift(), owner, fence: 1 });
  const first = gateway.onConsumeTask(client, 0);
  await new Promise(setImmediate);
  const second = gateway.onConsumeTask(client, 1);
  try {
    await new Promise(setImmediate);
    assert.deepEqual(emitted.filter(([event]) => event === "task").map(([, , task]) => task.taskId), ["first", "second"]);
  } finally {
    client.connected = false;
    await Promise.all([first, second]);
  }
});

test("one restricted search wakes on a real ordinary slot release without another arrival", { timeout: 5000 }, async () => {
  const f = fixture();
  const { client, emitted } = await f.connect(1);
  await f.gateway.onCapabilities(client, capabilities({ consumerThreads: 2 }));
  f.gateway.judgePolicyService = { current: async () => ({ contestReservedThreads: 1, agingMinutes: 0 }) };
  f.contest.running = true;
  const polls = [];
  f.gateway.judgeQueueService.select = async (owner, _types, { liveContestOnly }) => {
    polls.push(liveContestOnly);
    return liveContestOnly ? null : { job: submissionTask(polls.length === 1 ? "first" : "ready", []), owner, fence: 1 };
  };
  f.gateway.judgeQueueService.waitForJobs = async (_version, signal) => {
    if (!signal.aborted) await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
  };
  await f.gateway.onConsumeTask(client, 0);
  const waiting = f.gateway.onConsumeTask(client, 1);
  await new Promise(setImmediate);
  assert.deepEqual(polls, [false, true]);
  await f.gateway.onProgress(client, {
    taskMeta: { taskId: "first", type: "Submission" }, progress: { progressType: "Finished" }
  });
  await waiting;
  assert.deepEqual(polls, [false, true, false]);
  assert.deepEqual(emitted.filter(([event]) => event === "task").map(([, , task]) => task.taskId), ["first", "ready"]);
});

test("three concurrent consumers admit one AI lease and two ordinary leases", async () => {
  const f = fixture();
  const judge = await f.connect(1);
  await f.gateway.onCapabilities(judge.client, capabilities({
    protocolVersion: protocol.AI_EXECUTION_PROTOCOL_VERSION,
    aiCapabilities: protocol.AI_RUNNER_CAPABILITIES,
    taskTypes: ["Submission", "AiExecution"],
    consumerThreads: 3, aiExecutionSlots: 1
  }));
  f.queue.push(...[1, 2, 3].map(i => aiTask(`ai-${i}`)));
  const leases = await consumeThreeThreads(f, judge, i => submissionTask(`practice-${i}`, []));
  assert.deepEqual(leases, ["ai-1", "practice-1", "practice-2"]);
});

test("cancellation frees the AI slot at worker acknowledgement even without final progress", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { gateway, connect, claims, queue, claimOptions, released } = fixture();
  const { client, emitted } = await connect(1);
  await gateway.onCapabilities(client, capabilities({
    protocolVersion: protocol.AI_EXECUTION_PROTOCOL_VERSION,
    aiCapabilities: protocol.AI_RUNNER_CAPABILITIES,
    taskTypes: ["Submission", "AiExecution"],
    consumerThreads: 2, aiExecutionSlots: 1
  }));
  const stops = [];
  gateway.judgeQueueService.acknowledgeStopped = async (...args) => stops.push(args);
  queue.push(aiTask("stopping"));
  await gateway.onConsumeTask(client, 0);
  const acknowledge = emitted.find(([event]) => event === "task")[3];
  gateway.onCancelTask("stopping");
  assert.deepEqual(stops, []);
  assert.deepEqual(emitted.at(-1), ["cancel", "stopping"]);
  const state = gateway.mapSessionIdToJudgeClient.get(client.id);
  let waiting;
  const asleep = new Promise(resolve => { waiting = resolve; });
  gateway.judgeQueueService.waitForJobs = async (_, signal) => {
    waiting();
    await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
  };
  const next = gateway.onConsumeTask(client, 1);
  await asleep;
  assert.ok(!claims.at(-1)[1].includes("AiExecution"));
  assert.equal(claimOptions.at(-1).excludeBackground, true);
  queue.push(aiTask("next"));
  acknowledge();
  assert.deepEqual(stops, [["stopping", 1, client.id]]);
  await next;
  assert.ok(claims.at(-1)[1].includes("AiExecution"));
  assert.ok(!claimOptions.at(-1).excludeBackground);
  assert.ok(state.assignedTasks.has("next"));
  assert.deepEqual(released, []);
  t.mock.timers.tick(10000);
  await new Promise(setImmediate);
  assert.deepEqual(released, [["stopping", 1, client.id, "Abandoned"]]);
  assert.ok(!state.assignedTasks.get("next").finished);
});

test("judge clients that build no 32-bit programs leave those tasks to ones that do, while the site has any", async () => {
  const { gateway, queue, claimOptions, stored, connect } = fixture();
  let fleet = ["64", "32"];
  let fleetReads = 0;
  gateway.judgeClientService.getFleetArchitectures = async () => {
    fleetReads++;
    return fleet;
  };
  const consume = async (judge, taskId) => {
    queue.push(submissionTask(taskId, []));
    await gateway.onConsumeTask(judge.client, 0);
    return claimOptions.at(-1);
  };

  // An arm64 judge client (protocol version 5) announces only 64-bit; unknown values are dropped
  const arm = await connect(1);
  await gateway.onCapabilities(arm.client, capabilities({ protocolVersion: 5, architectures: ["64", "x32", 64] }));
  assert.deepEqual(stored.at(-1), [1, capabilities({ protocolVersion: 5, architectures: ["64"] })]);
  gateway.judgeQueueService.waitForJobs = async () => {
    assert.deepEqual(claimOptions, [{ skipRequirements: ["32", "ai:datasetSeeds:1", "ai:linkedCpp:1"] }]);
    queue.push(submissionTask("task-1", []));
  };
  await gateway.onConsumeTask(arm.client, 0);
  assert.deepEqual(claimOptions.at(-1), { skipRequirements: ["32", "ai:datasetSeeds:1", "ai:linkedCpp:1"] });
  // With no judge client that builds them, it's sent them too
  fleet = ["64"];
  assert.deepEqual(await consume(arm, "task-2"), { skipRequirements: ["ai:datasetSeeds:1", "ai:linkedCpp:1"] });

  // x86-64 ones build everything: nothing to skip, and the site's judge clients aren't even read
  fleet = ["64", "32"];
  const reads = fleetReads;
  const x86 = await connect(2);
  await gateway.onCapabilities(x86.client, capabilities({ protocolVersion: 5, architectures: ["32", "64"] }));
  assert.deepEqual(stored.at(-1), [2, capabilities({ protocolVersion: 5, architectures: ["64", "32"] })]);
  assert.deepEqual(await consume(x86, "task-3"), { skipRequirements: ["ai:datasetSeeds:1", "ai:linkedCpp:1"] });
  const legacy = await connect(3);
  await gateway.onCapabilities(legacy.client, capabilities({ protocolVersion: 4, runtime: runtime() }));
  assert.deepEqual(await consume(legacy, "task-4"), { skipRequirements: ["ai:datasetSeeds:1", "ai:linkedCpp:1"] });
  assert.equal(fleetReads, reads);

  // An older judge client on arm64 is known by its runtime; an invalid announcement of architectures is left out
  const oldArm = await connect(4);
  await gateway.onCapabilities(oldArm.client, capabilities({ protocolVersion: 4, runtime: runtime({ arch: "arm64" }), architectures: "64" }));
  assert.deepEqual(stored.at(-1), [4, capabilities({ protocolVersion: 4, runtime: runtime({ arch: "arm64" }) })]);
  assert.deepEqual(await consume(oldArm, "task-5"), { skipRequirements: ["32", "ai:datasetSeeds:1", "ai:linkedCpp:1"] });

  // Together with the live contest policy
  gateway.judgePolicyService = { current: async () => ({ contestReservedThreads: 0, agingMinutes: 30 }) };
  assert.deepEqual(await consume(arm, "task-6"), { skipRequirements: ["32", "ai:datasetSeeds:1", "ai:linkedCpp:1"], liveContestOnly: false, agingSeconds: 1800 });
  assert.deepEqual(await consume(x86, "task-7"), { skipRequirements: ["ai:datasetSeeds:1", "ai:linkedCpp:1"], liveContestOnly: false, agingSeconds: 1800 });
});

test("admission caps a fourth simultaneous request and releases capacity after confirmed final progress", async () => {
  const f = fixture(), judge = await f.connect(1);
  await f.gateway.onCapabilities(judge.client, capabilities({ consumerThreads: 3 }));
  f.queue.push(...[1, 2, 3, 4].map(n => submissionTask("p" + n, [])));
  const waiting = Promise.withResolvers(), wake = Promise.withResolvers();
  f.gateway.judgeQueueService.waitForJobs = () => { waiting.resolve(); return wake.promise; };
  const requests = [0, 1, 2, 3].map(thread => f.gateway.onConsumeTask(judge.client, thread));
  await waiting.promise;
  assert.equal(f.claims.length, 3);
  const first = judge.emitted.find(([event]) => event === "task");
  const meta = { taskId: first[2].taskId, type: "Submission" };
  await f.gateway.onProgress(judge.client, { taskMeta: meta, progress: { progressType: "Finished" } });
  wake.resolve();
  await Promise.all(requests);
  const assigned = f.gateway.mapSessionIdToJudgeClient.get(judge.client.id).assignedTasks;
  assert.equal([...assigned.values()].filter(value => !value.finished).length, 3);
  assert.deepEqual(judge.emitted.filter(([event]) => event === "task").map(([, , task]) => task.taskId), ["p1","p2","p3","p4"]);
});

test("a stale acknowledgement cannot release or unroute a re-leased assignment on the same socket", async () => {
  const f = fixture(), judge = await f.connect(1);
  const task = submissionTask("repeat", []);
  f.queue.push(task);
  await f.gateway.onConsumeTask(judge.client, 0);
  const oldAck = judge.emitted.find(([event]) => event === "task")[3];
  f.queue.push(task);
  await f.gateway.onConsumeTask(judge.client, 1);
  oldAck();
  const active = f.gateway.mapSessionIdToJudgeClient.get(judge.client.id).assignedTasks.get("repeat");
  assert.equal(active.fence, 2);
  assert.ok(!active.finished);
  assert.equal(f.gateway.mapTaskIdToSocket.get("repeat"), judge.client);
  assert.deepEqual(f.released, []);
});

for (const failure of ["preparation", "connection recheck", "ownership check", "socket emit"]) {
  test(`a post-claim ${failure} failure keeps its SQL slot until the fenced release succeeds`, { timeout: 5000 }, async () => {
    const f = fixture(), judge = await f.connect(1);
    await f.gateway.onCapabilities(judge.client, capabilities({ consumerThreads: 1 }));
    const live = new Set(), claimed = [];
    const retryRelease = Promise.withResolvers(), allowRelease = Promise.withResolvers(), delivered = Promise.withResolvers();
    let peak = 0, inject = true, releaseAttempts = 0;
    f.gateway.judgeQueueService.select = async owner => {
      const task = submissionTask("lease-" + (claimed.length + 1), []);
      claimed.push(task.taskId);
      live.add(task.taskId);
      peak = Math.max(peak, live.size);
      return { job: task, owner, fence: claimed.length };
    };
    const prepare = f.gateway.judgeQueueService.prepare;
    f.gateway.judgeQueueService.prepare = async lease => {
      if (failure === "preparation" && inject) {
        inject = false;
        throw new Error("failed to persist a preparation retry");
      }
      return prepare(lease);
    };
    f.gateway.judgeClientService.checkJudgeClientSession = async () => {
      if (failure === "connection recheck" && live.has("lease-1") && inject) {
        inject = false;
        throw new Error("Redis GET unavailable after claim");
      }
      return true;
    };
    f.gateway.judgeQueueService.ownsLease = async () => {
      if (failure === "ownership check" && inject) {
        inject = false;
        throw new Error("database unavailable before delivery");
      }
      return true;
    };
    const emit = judge.client.emit;
    judge.client.emit = (event, ...args) => {
      if (event === "task" && failure === "socket emit" && inject) {
        inject = false;
        throw new Error("socket transport unavailable after claim");
      }
      if (event === "task") delivered.resolve();
      return emit(event, ...args);
    };
    f.gateway.judgeQueueService.release = async (taskId, fence, connectionId) => {
      assert.deepEqual([taskId, fence, connectionId], ["lease-1", 1, judge.client.id]);
      if (++releaseAttempts === 1) throw new Error("uncertain SQL release acknowledgement");
      retryRelease.resolve();
      await allowRelease.promise;
      live.delete(taskId);
    };
    const requests = [0, 1].map(thread => f.gateway.onConsumeTask(judge.client, thread));
    await retryRelease.promise;
    assert.deepEqual([...live], ["lease-1"]);
    assert.deepEqual(claimed, ["lease-1"]);
    assert.equal(f.gateway.mapTaskIdToSocket.size, 0);
    assert.equal(f.gateway.mapSessionIdToJudgeClient.get(judge.client.id).assignedTasks.size, 0);
    allowRelease.resolve();
    await delivered.promise;
    judge.client.connected = false;
    await Promise.all(requests);
    assert.deepEqual(claimed, ["lease-1", "lease-2"]);
    assert.deepEqual([...live], ["lease-2"]);
    const state = f.gateway.mapSessionIdToJudgeClient.get(judge.client.id);
    assert.equal(state.pendingReleases.size, 0);
    assert.equal(state.preparing.size, 0);
    assert.deepEqual([...state.assignedTasks.keys()], ["lease-2"]);
    assert.equal(peak, 1);
  });
}

test("reconnection cannot open new capacity while a previous connection's durable leases cannot be released", async () => {
  const f = fixture();
  const original = f.gateway.judgeQueueService.releaseEarlierLeases;
  f.gateway.judgeQueueService.releaseEarlierLeases = async () => { throw new Error("database temporarily unavailable"); };
  f.gateway.judgeClientService.forgetDisconnectedSession = async () => {};
  const refused = await f.connect(1);
  assert.equal(refused.client.connected, false);
  assert.equal(refused.emitted.some(([event]) => event === "ready"), false);
  assert.equal(f.gateway.mapSessionIdToJudgeClient.size, 0);
  f.gateway.judgeQueueService.releaseEarlierLeases = original;
  const ready = await f.connect(1);
  assert.equal(ready.emitted.some(([event]) => event === "ready"), true);
  assert.deepEqual(f.releasedEarlier, [[1, ready.client.id]]);
});

test("AI shadow submissions and remote executions share the capacity of a two-slot judge", async () => {
  for (const first of ["shadow", "remote"]) {
    const f = fixture();
    const judge = await f.connect(1);
    await f.gateway.onCapabilities(judge.client, capabilities({
      protocolVersion: 9, aiCapabilities: protocol.AI_RUNNER_CAPABILITIES,
      taskTypes: ["Submission", "AiExecution"], consumerThreads: 3, executionSlots: 2, aiExecutionSlots: 2
    }));
    const shadow = { ...submissionTask("shadow", []), priorityType: 4, priority: 4 };
    const remote = aiTask("remote");
    f.queue.push(...(first === "shadow" ? [shadow, remote] : [remote, shadow]));
    const leases = await consumeThreeThreads(f, judge, i => submissionTask("practice-" + i, []));
    assert.deepEqual(leases, [first, "practice-1", "practice-2"].sort());
  }
});

test("gateway metrics pair assignments with negotiated, bounded, expiring execution readings", async t => {
  const { ExecutionScheduler } = load("../../../judge/src/executionScheduler.ts", {
    os: require("node:os"), "@libreoj/judge-protocol": protocol
  });
  const s = new ExecutionScheduler(2, 1024);
  const release = await s.acquire({ workClass: "live_contest", memory: 512 });
  const pending = s.acquire({ ai: true, memory: 1024 });
  const f = fixture();
  const collect = new Map();
  f.gateway.metricsService = { gauge: (name, labels, read) => collect.set(name, read) };
  f.gateway.onModuleInit();
  t.after(() => f.gateway.onModuleDestroy());
  const read = name => {
    const rows = [];
    collect.get("libreoj_judge_" + name)({ reset: () => rows.splice(0), set: (labels, value) => rows.push({ ...labels, value }) });
    return rows;
  };
  const { client } = await f.connect(1);
  const state = f.gateway.mapSessionIdToJudgeClient.get(client.id);
  await f.gateway.onCapabilities(client, capabilities({ protocolVersion: 9 }));
  f.gateway.onExecutionStatus(client, s.snapshot());
  assert.equal(state.execution, undefined);
  await f.gateway.onCapabilities(client, capabilities({
    protocolVersion: 9, executionScheduling: 1, executionSlots: 2, memoryBudget: 1024, aiExecutionSlots: 1
  }));
  f.queue.push({ ...submissionTask("contest", []), priorityType: 0, priority: 0 });
  await f.gateway.onConsumeTask(client, 0);
  const snapshot = s.snapshot();
  snapshot.classes.live_contest.extra = "discard";
  snapshot.extra = "discard";
  f.gateway.onExecutionStatus(client, snapshot);
  const value = (metric, work) => read(metric).find(labels => labels.judge === "1" && labels.class === work)?.value;
  assert.equal(value("assigned_tasks", "live_contest"), 1);
  assert.equal(value("execution_waiting", "background"), 1);
  assert.equal(value("execution_reserved_mib", "live_contest"), 512);
  assert.equal(value("execution_official_reserve_mib"), 512);
  assert.equal(value("execution_slots"), 2);
  assert.equal(state.execution.snapshot.extra, undefined);
  assert.equal(state.execution.snapshot.classes.live_contest.extra, undefined);
  const valid = state.execution;
  for (const invalid of [null, {}, { ...snapshot, classes: {} }, { ...snapshot, compilerSamples: Infinity }]) {
    f.gateway.onExecutionStatus(client, invalid);
    assert.equal(state.execution, valid);
  }
  release();
  const done = await pending;
  f.gateway.onExecutionStatus(client, s.snapshot());
  assert.equal(value("execution_exclusive_starts", "background"), 1);
  assert.equal(value("execution_ai_memory_mib"), 1024);
  state.execution.at -= 16000;
  assert.deepEqual(read("execution_running"), []);
  assert.equal(value("assigned_tasks", "live_contest"), 1);
  done();
  await f.gateway.handleDisconnect(client);
  assert.deepEqual(read("assigned_tasks"), []);
});

test("a protocol 9 consumer without the build capability still takes legacy AI work", async () => {
  const { gateway, queue, claims, claimOptions, connect } = fixture();
  for (const version of [undefined, 2, 1]) {
    const { client } = await connect(claims.length + 1);
    const features = { ...protocol.AI_RUNNER_CAPABILITIES, buildReceipts: version };
    await gateway.onCapabilities(client, capabilities({
      protocolVersion: 9, aiCapabilities: features, taskTypes: ["Submission", "AiExecution"]
    }));
    queue.push(aiTask("legacy-" + version));
    await gateway.onConsumeTask(client, 0);
    assert.ok(claims.at(-1)[1].includes("AiExecution"));
    assert.equal(!!claimOptions.at(-1).skipRequirements?.includes("ai:buildReceipts:1"), version !== 1);
  }
});

test("a single-thread judge independently negotiates seeded Self Eval preparation", async () => {
  const { gateway, queue, claimOptions, connect } = fixture();
  for (const enabled of [false, true]) {
    const judge = await connect(enabled ? 2 : 1);
    await gateway.onCapabilities(judge.client, capabilities({
      consumerThreads: 1, taskTypes: ["Submission", "SelfEvalPrepare"],
      aiCapabilities: { ...protocol.AI_RUNNER_CAPABILITIES, datasetSeeds: enabled ? 1 : undefined }
    }));
    queue.push(submissionTask("prepare-" + enabled, []));
    await gateway.onConsumeTask(judge.client, 0);
    assert.deepEqual(claimOptions.at(-1).skipRequirements || [], enabled ? [] : ["ai:datasetSeeds:1"]);
  }
});

test("a waiting AI preparation cannot hold the official consumer or the connection claim chain", async () => {
  const f = fixture();
  const judge = await f.connect(1);
  await f.gateway.onCapabilities(judge.client, capabilities({
    protocolVersion: protocol.AI_EXECUTION_PROTOCOL_VERSION,
    aiCapabilities: protocol.AI_RUNNER_CAPABILITIES,
    taskTypes: ["Submission", "AiExecution"],
    consumerThreads: 2, executionSlots: 2, aiExecutionSlots: 1
  }));
  const preparing = Promise.withResolvers(), release = Promise.withResolvers();
  let calls = 0;
  f.gateway.judgeQueueService.select = async (owner, types, { excludeBackground }) => {
    calls++;
    assert.equal(types.includes("AiExecution"), calls === 1);
    assert.equal(!!excludeBackground, calls !== 1);
    assert.ok(types.includes("Submission"));
    return { job: calls === 1 ? aiTask("waiting") : submissionTask("ready", []), owner, fence: 1 };
  };
  f.gateway.judgeQueueService.prepare = async ({ job, fence }) => {
    if (job.taskId === "waiting") {
      preparing.resolve();
      await release.promise;
    }
    return { task: job, fence };
  };
  const blocked = f.gateway.onConsumeTask(judge.client, 0);
  await preparing.promise;
  const state = f.gateway.mapSessionIdToJudgeClient.get(judge.client.id);
  try {
    await f.gateway.onConsumeTask(judge.client, 1);
    assert.deepEqual([...state.assignedTasks.keys()], ["ready"]);
    assert.equal(state.preparing.size, 1);
  } finally {
    release.resolve();
    await blocked;
  }
  assert.deepEqual([...state.assignedTasks.keys()], ["ready", "waiting"]);
});

test("a stored terminal AI result bounds cleanup even when the worker stays connected", async t => {
  const f = fixture();
  const { client, emitted } = await f.connect(1);
  await f.gateway.onCapabilities(client, capabilities({
    protocolVersion: protocol.AI_EXECUTION_PROTOCOL_VERSION, aiCapabilities: protocol.AI_RUNNER_CAPABILITIES, aiCleanupAck: 1,
    taskTypes: ["Submission", "AiExecution"], consumerThreads: 2, executionSlots: 2, aiExecutionSlots: 1
  }));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const limit = 5 * 60 * 1000;
  const meta = { taskId: "cleaning", type: "AiExecution" };
  f.queue.push(aiTask(meta.taskId));
  await f.gateway.onConsumeTask(client, 0);
  const stored = Promise.withResolvers();
  const committing = Promise.withResolvers();
  f.gateway.judgeQueueService.onTaskProgress = async () => {
    committing.resolve();
    return stored.promise;
  };
  const report = () => f.gateway.onProgress(client, { taskMeta: meta, progress: {
    finished: true, status: "Complete", result: {}, files: []
  } });
  const pending = report();
  await committing.promise;
  t.mock.timers.tick(limit);
  assert.equal(client.connected, true, "no watchdog before the commit");
  stored.resolve(true);
  assert.equal(await pending, true);
  t.mock.timers.tick(limit - 1);
  await f.gateway.renewLeases();
  assert.equal(await report(), true, "a duplicate result cannot extend the deadline");
  assert.equal(client.connected, true);
  const state = f.gateway.mapSessionIdToJudgeClient.get(client.id);
  assert.equal(!!state.assignedTasks.get(meta.taskId).finished, false);
  let disconnecting;
  const disconnect = client.disconnect;
  client.disconnect = force => {
    assert.equal(force, true);
    disconnect();
    disconnecting = f.gateway.handleDisconnect(client);
  };
  t.mock.timers.tick(1);
  assert.equal(client.disconnected, true);
  await disconnecting;
  assert.ok(!f.gateway.mapSessionIdToJudgeClient.has(client.id));
  assert.deepEqual(f.released, [[meta.taskId, 1, client.id, "Disconnected"]]);
  // A late callback from this connection cannot consume its successor's capacity.
  emitted.find(([event]) => event === "task")[3]();
});

test("an AI cleanup acknowledgement or a newer fence disarms the disconnect watchdog", async t => {
  const f = fixture();
  const { client, emitted } = await f.connect(1);
  await f.gateway.onCapabilities(client, capabilities({
    protocolVersion: protocol.AI_EXECUTION_PROTOCOL_VERSION, aiCapabilities: protocol.AI_RUNNER_CAPABILITIES, aiCleanupAck: 1,
    taskTypes: ["Submission", "AiExecution"], consumerThreads: 3, executionSlots: 3, aiExecutionSlots: 2
  }));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const id of ["acknowledged", "replaced"]) {
    f.queue.push(aiTask(id));
    await f.gateway.onConsumeTask(client, 0);
    await f.gateway.onProgress(client, {taskMeta:{type:"AiExecution",taskId:id},progress:{finished:true,status:"Failed"}});
    if (id === "acknowledged") emitted.find(([event])=>event==="task")[3]();
    else {
      f.queue.push(aiTask(id));
      await f.gateway.onConsumeTask(client, 1);
    }
  }
  t.mock.timers.tick(6 * 60 * 1000);
  assert.equal(client.connected, true);
  assert.equal(f.gateway.mapSessionIdToJudgeClient.get(client.id).assignedTasks.get("replaced").fence, 3);
});

test("a legacy AI worker keeps the terminal ACK without an assignment callback or cleanup deadline", async t => {
  const f = fixture();
  const { client } = await f.connect(1);
  const announce = aiCleanupAck => f.gateway.onCapabilities(client, capabilities({
    protocolVersion: 9, aiCapabilities: protocol.AI_RUNNER_CAPABILITIES, aiCleanupAck, taskTypes: ["Submission", "AiExecution"],
    consumerThreads: 2, executionSlots: 2, aiExecutionSlots: 1
  }));
  await announce(undefined);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const state = f.gateway.mapSessionIdToJudgeClient.get(client.id);
  const taskId = "legacy-cleanup";
  f.queue.push(aiTask(taskId));
  await f.gateway.onConsumeTask(client, 0);
  // A later announcement cannot change the contract of an existing assignment.
  await announce(1);
  const stored = await f.gateway.onProgress(client, {
    taskMeta: {taskId, type:"AiExecution"},
    progress: {finished:true,status:"Complete",result:{},files:[]}
  });
  assert.equal(stored, true);
  assert.equal(state.assignedTasks.get(taskId).finished, true);
  t.mock.timers.tick(10 * 60 * 1000);
  assert.equal(client.connected, true);
  f.queue.push(aiTask("next-ai"));
  await f.gateway.onConsumeTask(client, 1);
  assert.equal(f.claims.at(-1)[1].includes("AiExecution"), true);
});

for (const reason of ["canceled", "expired"]) {
  test("a rejected terminal AI report bounds cleanup after " + reason + " work", async t => {
    const f = fixture();
    const { client } = await f.connect(1);
    await f.gateway.onCapabilities(client, capabilities({
      protocolVersion: protocol.AI_EXECUTION_PROTOCOL_VERSION, aiCapabilities: protocol.AI_RUNNER_CAPABILITIES,
      aiCleanupAck: 1, taskTypes: ["Submission", "AiExecution"], consumerThreads: 2,
      executionSlots: 2, aiExecutionSlots: 1
    }));
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const taskMeta = { taskId: reason, type: "AiExecution" };
    f.queue.push(aiTask(taskMeta.taskId));
    await f.gateway.onConsumeTask(client, 0);
    let terminals = 0;
    f.gateway.judgeQueueService.onTaskProgress = async (_task, _lease, progress) => {
      if (progress.finished) terminals++;
      return !progress.finished;
    };
    const send = progress => f.gateway.onProgress(client, { taskMeta, progress });
    assert.equal(await send({ finished: false, phase: "generate", completed: 1, total: 5 }), true);
    if (reason === "canceled") f.gateway.onCancelTask(taskMeta.taskId);
    const terminal = { finished: true, status: "Failed", message: "stopped" };
    assert.equal(await send(terminal), false);
    assert.equal(terminals, reason === "canceled" ? 0 : 1, "canceled counters bypass the SQL result write");
    t.mock.timers.tick(5 * 60 * 1000 - 1);
    assert.equal(client.connected, true);
    await f.gateway.renewLeases();
    assert.equal(await send(terminal), false);
    t.mock.timers.tick(1);
    assert.equal(client.disconnected, true);
  });
}

test("linked interactive dispatch includes its C++ bridge, interactor and mapped header only", () => {
  const { judgeTaskFiles } = require("./judge-task-files.ts");
  const judgeInfo = {
    interactor: { filename: "manager.cpp", language: "cpp" },
    grader: { filename: "linked.cpp" },
    extraSourceFiles: { cpp: { "task.h": "public.h" }, java: { "Task.java": "other.java" } },
    subtasks: [{ testcases: [{ inputFile: "1.in" }] }]
  };
  const testData = { "manager.cpp": "1", "linked.cpp": "2", "public.h": "3", "1.in": "4", "other.java": "5", "unused.cpp":"6" };
  const work = { kind: "submission", problemType: "Interaction", content: { language: "cpp" } };
  const projected = judgeTaskFiles({ judgeInfo, testData }, work);
  assert.deepEqual(projected.testData, { "manager.cpp":"1", "linked.cpp":"2", "public.h":"3", "1.in":"4" });
  assert.deepEqual(projected.judgeInfo.extraSourceFiles, { cpp: { "task.h":"public.h" } });
  assert.equal(judgeTaskFiles({ judgeInfo: { ...judgeInfo, grader: undefined }, testData }, work).testData["linked.cpp"], undefined);
  assert.equal(Object.keys(testData).length, 6);
});
