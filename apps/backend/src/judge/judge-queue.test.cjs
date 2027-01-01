/* The durable judge queue on a disposable MariaDB database and a temporary redis-server; never a production database.
 * A "backend crash" is a queue instance dropped at some point: everything it knew lives in the database. */
const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const crypto = require("node:crypto");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const ts = require("typescript");

require("reflect-metadata");
require.extensions[".ts"] = (module, filename) =>
  module._compile(
    ts.transpileModule(fs.readFileSync(filename, "utf8"), {
      compilerOptions: {
        target: ts.ScriptTarget.ES2019,
        module: ts.ModuleKind.CommonJS,
        esModuleInterop: true,
        experimentalDecorators: true,
        emitDecoratorMetadata: true
      }
    }).outputText,
    filename
  );
require("@nestjs/common").Logger.overrideLogger(false);
const Redis = require("ioredis");
const { DataSource } = require("typeorm");
const { JudgeJobEntity, JudgeJobAttemptEntity } = require("./judge-job.entity.ts");
const { JudgeQueueService, isFinalProgress } = require("./judge-queue.service.ts");

const configPath = process.env.LLMOJ_JUDGE_QUEUE_TEST_DB_CONFIG;
const redisAvailable = spawnSync("redis-server", ["--version"], { stdio: "ignore" }).status === 0;
const skip = (!configPath || !redisAvailable) && "needs LLMOJ_JUDGE_QUEUE_TEST_DB_CONFIG and redis-server";

test("a task cannot override an immutable registry hash",async()=>{
  const uuid=crypto.randomUUID();
  const queue=Object.assign(Object.create(JudgeQueueService.prototype),{
    fileService:{getContentHashes:async()=>({[uuid]:"a".repeat(64)})}
  });
  const task={...meta("hash"),extraInfo:{testData:{"1.in":uuid}},fileHashes:{[uuid]:"b".repeat(64)}};
  await assert.rejects(queue.attachFileHashes(task),/hash differs from the registry/);
});

test("the paired clock observes the real enqueue and fenced lease insert builders", async () => {
  const { queueClock } = await import("../../../../deploy/benchmark/queue-clock.mjs");
  const db = new DataSource({ type: "mariadb", database: "queue_clock", entities: [JudgeJobEntity, JudgeJobAttemptEntity] });
  await db.buildMetadatas();
  const runner = db.createQueryRunner();
  db.createQueryRunner = () => runner;
  runner.release = async () => {};
  const inserted = [];
  runner.query = async (sql, values = []) => {
    if (sql.startsWith("INSERT")) inserted.push({ sql, values });
    return { raw: { insertId: 1, affectedRows: 1 }, affected: 1, records: [] };
  };
  let time = 1000n;
  const events = [];
  db.subscribers.push(queueClock(row => events.push(row), () => time));
  const queue = new JudgeQueueService(db, { getClient: () => ({}) }, metrics());
  const taskId = crypto.randomUUID();
  await db.transaction(manager => queue.enqueue(taskId, "Submission", 0, manager));
  time += 3190123n;
  assert.equal(await queue.lease({ taskId }, 1, { connectionId: "socket", judgeClientId: 1 }), true);
  assert.equal(inserted.length, 2);
  assert.match(inserted[0].sql, /INTO `judge_job`/);
  assert.match(inserted[1].sql, /INTO `judge_job_attempt`/);
  assert.ok(inserted.every(row => row.values.includes(taskId)));
  assert.deepEqual(events, [{ taskId, fence: 1, queueUs: 3190 }]);
});

test("enqueue and a fenced incompatibility release write sorted requirements in the job statement", async () => {
  const db = new DataSource({ type: "mariadb", database: "queue_writes", entities: [JudgeJobEntity, JudgeJobAttemptEntity] });
  await db.buildMetadatas();
  const runner = db.createQueryRunner();
  db.createQueryRunner = () => runner;
  runner.release = async () => {};
  const job = { taskId: crypto.randomUUID(), type: "Submission", priority: 1, fence: 2, requirements: "runner-y,runner-z" };
  const writes = [];
  let current = true;
  runner.query = async (sql, values = []) => {
    writes.push({ sql, values });
    if (sql.startsWith("SELECT taskId")) return [job];
    const affected = current ? 1 : 0;
    return { raw: { insertId: 1, affectedRows: affected }, affected, records: [] };
  };
  const sent = [];
  const queue = new JudgeQueueService(db, { getClient: () => ({ publish: async channel => sent.push(channel) }) }, metrics());
  await db.transaction(manager => queue.enqueue(job.taskId, job.type, 1, manager, ["runner-z", "64", "runner-y", "runner-z"]));
  const inserted = writes.find(row => row.sql.startsWith("INSERT"));
  assert.match(inserted.sql, /`requirements`/);
  assert.ok(inserted.values.includes("runner-y,runner-z"));
  await assert.rejects(queue.enqueue(job.taskId, job.type, 1, undefined, ["a,b"]), /requirements/);
  await assert.rejects(queue.enqueue(job.taskId, job.type, 1, undefined, ["x".repeat(256)]), /requirements/);
  queue.registerTaskType(job.type, {
    getTaskToBeSentToJudgeByTaskId: async taskId => ({ ...meta(taskId),
      extraInfo: { submissionContent: { language: "cpp", compileAndRunOptions: { m: "32" } } } })
  });
  const owner = { connectionId: "arm", judgeClientId: 4 };
  writes.length = 0;
  const lease = await queue.select(owner, [job.type], { skipRequirements: ["32"] });
  assert.equal(writes.length, 6, "one SELECT and five lease statements");
  assert.equal(await queue.prepare(lease), null);
  assert.equal(writes.length, 8, "one job update and its attempt");
  const update = writes[6];
  assert.match(update.sql, /^UPDATE `judge_job` SET .*?`requirements` = \?.* WHERE .*taskId.*fence.*state.*leaseOwner/);
  assert.deepEqual(update.values.slice(-4), [job.taskId, 3, "Leased", owner.connectionId]);
  assert.ok(update.values.includes("32,runner-y,runner-z") && update.values.includes("Queued"));
  assert.ok(writes[7].values.includes("Incompatible"));
  assert.deepEqual(sent, ["judge-jobs-available"]);
  current = false;
  writes.length = 0;
  assert.equal(await queue.prepare(lease), null);
  assert.equal(writes.length, 1, "a lost fence cannot end the current attempt");
  assert.equal(sent.length, 1, "a lost fence cannot publish an arrival");
});

test("a notification during a poll cannot be lost before a consumer sleeps", { timeout: 1000 }, async () => {
  const redis = Object.assign(new EventEmitter(), {
    subscribe: async () => {}, disconnect: () => {}, zrange: async () => [], publish: async () => 1
  });
  const queue = new JudgeQueueService({}, { getClient: () => redis }, metrics());
  await queue.onModuleInit();
  await queue.onApplicationBootstrap();
  const before = queue.availabilityVersion;
  queue.notifyJobsAvailable();
  await queue.waitForJobs(before);
  const remote = queue.waitForJobs();
  const afterEnqueue = queue.availabilityVersion;
  redis.emit("message", "judge-jobs-available", "ai-finished:" + crypto.randomUUID());
  assert.equal(queue.availabilityVersion, afterEnqueue, "an AI result cannot grant a selection turn");
  assert.equal(queue.jobsAvailable.listenerCount("available"), 1);
  redis.emit("message", "judge-jobs-available", "1");
  await remote;
  const capacity = new AbortController();
  const waiting = queue.waitForJobs(queue.availabilityVersion, capacity.signal);
  capacity.abort();
  await waiting;
  queue.onModuleDestroy();
  assert.equal(queue.jobsAvailable.listenerCount("available"), 0);
});

// Run admission and judging with the submission writes in memory. Only the job
// builder needs a real database for the MariaDB selection measurement below.
async function submitProgram(queue, content, writes = {}) {
  const { SubmissionService } = require("../submission/submission.service.ts");
  const { SubmissionJudgingService } = require("../submission/submission-judging.service.ts");
  const manager = { save: async row => { if (!row.submissionId) row.id = 101; }, ...writes };
  const statisticsOutboxService = { record: async () => [], apply: async () => {} };
  const judging = Object.assign(Object.create(SubmissionJudgingService.prototype), {
    judgeQueueService: queue, statisticsOutboxService, dataVersionToPin: async () => ({ id: 7 }),
    configService: { config: { preference: { serverSideOnly: { dynamicTaskPriority: false } } } }
  });
  const service = Object.assign(Object.create(SubmissionService.prototype), {
    connection: { transaction: async (_, run) => run(manager) },
    submissionJudgingService: judging, judgeQueueService: queue, statisticsOutboxService,
    problemTypeFactoryService: { type: () => ({
      shouldUploadAnswerFile: () => false,
      getCodeLanguageAndAnswerSizeFromSubmissionContentAndFile: async () => ({ language: content.language, answerSize: 1 })
    }) }
  });
  const [error, submission] = await service.createSubmission({ id: 3 }, { id: 5 }, content);
  assert.equal(error, null);
  return { manager, submission, judging };
}

test("submission admission and rejudging include known architecture without another read", async () => {
  for (const [language, m, expected] of [["cpp", "32", ["32"]], ["c", "32", ["32"]], ["cpp", "64", []], ["java", "32", []]]) {
    const content = { language, compileAndRunOptions: { m } };
    const jobs = [];
    const { submission, judging, manager } = await submitProgram({
      enqueue: async (...args) => jobs.push(args), notifyJobsAvailable() {}, cancel: async () => {}
    }, content);
    assert.deepEqual(jobs[0].slice(3), [manager, expected]);
    let reads = 0;
    manager.findOneBy = async (_type, where) => {
      assert.deepEqual(where, { submissionId: submission.id });
      reads++;
      return { content, result: null };
    };
    await judging.queuePinnedSubmission(manager, submission, 8, true);
    assert.equal(reads, 1, "reuse the detail loaded for the previous result");
    assert.deepEqual(jobs[1].slice(3), [manager, expected]);
    assert.notEqual(jobs[0][0], jobs[1][0]);
  }
});

// Exercise the candidate SQL against shared durable rows. The lease and release
// doubles enforce the fence and count the corresponding driver statements.
function waitingJobs(t) {
  const { DatabaseSync } = require("node:sqlite");
  const rows = new DatabaseSync(":memory:");
  t.after(() => rows.close());
  let now = 2000000;
  rows.function("NOW", { deterministic: true }, precision => {
    assert.equal(precision, 3);
    return now;
  });
  rows.exec(`CREATE TABLE judge_job(taskId TEXT PRIMARY KEY, state, type, priority, createdAt, fence DEFAULT 0,
    availableAt DEFAULT 1, requirements TEXT, leaseOwner, leaseUntil, preparationFailures DEFAULT 0, unfinishedLeases DEFAULT 0);
    CREATE INDEX waiting ON judge_job(state, priority, createdAt, taskId)`);
  const insert = rows.prepare("INSERT INTO judge_job(taskId, state, type, priority, createdAt, requirements) VALUES (?, 'Queued', ?, ?, ?, ?)");
  const add = (id, priority, created, requirements = null, type = "Submission") => insert.run(id, type, priority, created, requirements);
  const stats = { searches: 0, leases: 0, requeues: 0, statements: 0 };
  const prepared = new Map();
  const job = id => rows.prepare("SELECT * FROM judge_job WHERE taskId=?").get(id);
  const hooks = {};
  const queries = new Map();
  const db = {
    transaction: async (_level, run) => run(db),
    query: async (sql, args) => {
      stats.statements++;
      const candidate = sql.startsWith("SELECT taskId, type, priority");
      if (candidate) stats.searches++;
      const query = sql.replaceAll("IN (?)", "IN (SELECT value FROM json_each(?))")
        .replace("TIMESTAMPDIFF(MICROSECOND, NOW(6), leaseUntil)", "(leaseUntil - NOW(3)) * 1000")
        .replace("NOW(3) - INTERVAL ? SECOND", "(NOW(3) - ? * 1000)")
        .replaceAll("FIND_IN_SET(?, requirements)", "instr(',' || requirements || ',', ',' || ? || ',')");
      if (!queries.has(query)) queries.set(query, rows.prepare(query));
      const result = queries.get(query).all(...args.map(x => Array.isArray(x) ? JSON.stringify(x) : x instanceof Date ? +x : x));
      if (candidate) await hooks.search?.();
      if (sql.startsWith("SELECT TIMESTAMPDIFF")) await hooks.delivery?.(args[1]);
      return result;
    }
  };
  const lease = rows.prepare("UPDATE judge_job SET state='Leased',fence=?,leaseOwner=?,leaseUntil=NOW(3)+90000 WHERE taskId=? AND fence=? AND state='Queued'");
  const release = rows.prepare(`UPDATE judge_job SET state=?,requirements=coalesce(?, requirements),leaseOwner=NULL,
    availableAt=?,preparationFailures=coalesce(?,preparationFailures)
    WHERE taskId=? AND fence=? AND leaseOwner=? AND state='Leased'`);
  const backend = () => {
    const queue = new JudgeQueueService(db, { getClient: () => ({ publish: async () => 1 }) }, metrics());
    queue.lease = async ({ taskId }, fence, owner) => {
      stats.statements += 5;
      const changed = lease.run(fence, owner.connectionId, taskId, fence - 1).changes;
      if (changed) {
        stats.leases++;
        await hooks.lease?.(taskId);
      }
      return !!changed;
    };
    queue.endLease = async (_, taskId, fence, owner, state, outcome, fields = {}) => {
      stats.statements += 2;
      const delay = Number(fields.availableAt?.().match(/INTERVAL (\d+) SECOND/)?.[1] ?? 0);
      const changed = release.run(state, fields.requirements ?? null, now + delay * 1000,
        fields.preparationFailures ?? null, taskId, fence, owner).changes;
      if (changed && state === "Queued") stats.requeues++;
      return !!changed;
    };
    for (const type of ["Submission", "AiExecution"]) queue.registerTaskType(type, {
      getTaskToBeSentToJudgeByTaskId: async (taskId, priority) => {
        prepared.set(taskId, (prepared.get(taskId) || 0) + 1);
        await hooks.prepare?.(taskId);
        return { taskId, type, priority, priorityType: Math.round(priority),
          extraInfo: taskId.startsWith("skip") ? { submissionContent: { language: "cpp", compileAndRunOptions: { m: "32" } } } : {} };
      }
    });
    return queue;
  };
  const incompatible = (count, known = 0) => {
    for (let i = 0; i < count; i++) add("skip-" + String(i).padStart(5, "0"), 1, 10 + Math.floor(i / 3), i < known ? "32" : null);
  };
  return { add, job, queue: backend(), backend, rows, stats, incompatible, prepared, hooks, advance: ms => { now += ms; } };
}

function waitingConsumers(queue, count, options = {}) {
  const { JudgeGateway } = require("./judge.gateway.ts");
  const protocol = require("@libreoj/judge-protocol");
  const sent = [];
  const client = { id: "arm", connected: true, emit: (name, _thread, task) => { if (name === "task") sent.push(task.taskId); } };
  const state = {
    socket: client, judgeClient: { id: 1 }, assignedTasks: new Map(), preparing: new Map(), empty: new Map(), pendingReleases: new Map(),
    claimFinished: Promise.resolve(),
    capabilities: { taskTypes: ["Submission", "AiExecution"], architectures: ["64"], consumerThreads: 32, executionSlots: 32, aiExecutionSlots: 1,
      protocolVersion: protocol.AI_EXECUTION_PROTOCOL_VERSION, aiCapabilities: protocol.AI_RUNNER_CAPABILITIES,
      aiQualityPolicyVersions: [protocol.AI_QUALITY_POLICY_VERSION], aiReceiptVersions: [protocol.AI_RECEIPT_VERSION],
      memoryBudget: 1000, ...options }
  };
  const gateway = Object.assign(Object.create(JudgeGateway.prototype), {
    mapSessionIdToJudgeClient: new Map([[client.id, state]]), mapTaskIdToSocket: new Map(),
    judgeClientService: { getFleetArchitectures: async () => ["32", "64"], checkJudgeClientSession: async () => true,
      updateJudgeClientCapabilities: async () => {} },
    judgeQueueService: queue
  });
  const requests = [];
  const consume = () => requests.push(gateway.onConsumeTask(client, requests.length));
  for (let i = 0; i < count; i++) consume();
  return { sent, gateway, client, state, consume, stop: async () => {
    client.connected = false;
    queue.notifyJobsAvailable();
    await Promise.all(requests);
  } };
}

const idle = () => new Promise(setImmediate);

test("renewal protects a slow preparation and an assignment on the same connection", async t => {
  const { queue, rows, add, hooks, advance, job } = waitingJobs(t);
  const db = new DataSource({ type: "mariadb", database: "queue_renewals", entities: [JudgeJobEntity] });
  await db.buildMetadatas();
  const runner = db.createQueryRunner();
  runner.query = async (sql, args) => {
    const update = sql.replace("NOW(3) + INTERVAL 90 SECOND", "NOW(3) + 90000");
    return { affected: rows.prepare(update).run(...args).changes, records: [] };
  };
  queue.connection.createQueryBuilder = () => db.createQueryBuilder(runner);
  const slow = Promise.withResolvers();
  hooks.prepare = id => id === "slow" && slow.promise;
  add("slow", 1, 1);
  add("ready", 1, 2);
  const workers = waitingConsumers(queue, 2, { consumerThreads: 2 });
  try {
    await idle();
    assert.deepEqual(workers.sent, ["ready"]);
    advance(60000);
    await workers.gateway.renewLeases();
    advance(31000);
    queue.recoverActiveTasks = queue.deleteOldJobs = async () => {};
    await queue.reconcile(true);
    assert.deepEqual(["slow", "ready"].map(id => job(id).state), ["Leased", "Leased"]);
    slow.resolve();
    await idle();
    assert.deepEqual(workers.sent, ["ready", "slow"]);
    assert.equal(job("slow").fence, 1);
  } finally {
    slow.resolve();
    await workers.stop();
  }
});

for (const resume of ["before replacement delivery", "after replacement delivery", "after a delayed ownership reply"]) {
  test("an expired preparation cannot deliver " + resume, async t => {
    const { queue, add, hooks, advance, job, prepared } = waitingJobs(t);
    const old = Promise.withResolvers(), replacement = Promise.withResolvers();
    const delayedReply = resume === "after a delayed ownership reply";
    hooks.prepare = id => {
      if (prepared.get(id) === 1) return delayedReply ? undefined : old.promise;
      return replacement.promise;
    };
    hooks.delivery = fence => fence === 1 && old.promise;
    add("same", 1, 1);
    const workers = waitingConsumers(queue, 2, { consumerThreads: 2 });
    try {
      await idle();
      advance(91000);
      queue.recoverActiveTasks = queue.deleteOldJobs = async () => {};
      await queue.reconcile(true);
      await idle();
      assert.equal(job("same").fence, 2);
      const first = resume === "before replacement delivery";
      if (!first) replacement.resolve();
      await idle();
      old.resolve();
      await idle();
      assert.deepEqual(workers.sent, first ? [] : ["same"]);
      replacement.resolve();
      await idle();
      assert.deepEqual(workers.sent, ["same"]);
      assert.equal(workers.state.assignedTasks.get("same").fence, 2);
      assert.equal(workers.state.preparing.size, 0);
      assert.equal(job("same").state, "Leased");
      let accepted;
      queue.onTaskProgress = async (_task, lease) => { accepted = lease.fence; return true; };
      await workers.gateway.onProgress(workers.client, { taskMeta: meta("same"), progress: {} });
      assert.equal(accepted, 2);
    } finally {
      old.resolve();
      replacement.resolve();
      await workers.stop();
    }
  });
}

for (const committed of [true, false]) {
  test("a lost lease transaction reply blocks the next selection until fenced release, committed " + committed, async t => {
    const { queue, add, stats, job } = waitingJobs(t);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    add("first", 1, 1);
    add("second", 1, 2);
    const lease = queue.lease.bind(queue);
    queue.lease = async (...args) => {
      queue.lease = lease;
      if (committed) await lease(...args);
      throw new Error("lost COMMIT acknowledgement");
    };
    const release = queue.release.bind(queue);
    const attempts = [];
    queue.release = async (...args) => {
      attempts.push(args.slice(0, 3));
      if (attempts.length === 1) throw new Error("release unavailable");
      return release(...args);
    };
    const workers = waitingConsumers(queue, 2, { consumerThreads: 1 });
    try {
      await idle();
      assert.equal(stats.searches, 1);
      assert.deepEqual(workers.sent, []);
      assert.deepEqual(attempts, [["first", 1, "arm"]]);
      assert.equal(workers.state.pendingReleases.size, 1);
      t.mock.timers.tick(1000);
      await idle();
      assert.deepEqual(attempts[1], ["first", 1, "arm"]);
      assert.equal(workers.state.pendingReleases.size, 0);
      assert.deepEqual(workers.sent, ["first"]);
      assert.equal(job("first").fence, committed ? 2 : 1);
      assert.equal(job("second").state, "Queued");
    } finally {
      workers.client.connected = false;
      workers.state.capacity?.abort();
      t.mock.timers.tick(1000);
      await workers.stop();
    }
  });
}

test("a delayed live retry leads the next search while ordinary jobs remain", async t => {
  const { queue, add, advance, hooks, job, prepared } = waitingJobs(t);
  add("live", 0, 1);
  add("one", 1, 2);
  add("two", 1, 3);
  hooks.prepare = id => {
    if (id === "live" && prepared.get(id) === 1) throw new Error("temporary failure");
  };
  const workers = waitingConsumers(queue, 1);
  try {
    await idle();
    assert.deepEqual(workers.sent, ["one"]);
    assert.equal(job("live").availableAt, 2001000);
    advance(1000);
    workers.consume();
    await idle();
    assert.deepEqual(workers.sent, ["one", "live"]);
    assert.equal(job("live").fence, 2);
    assert.equal(job("two").state, "Queued");
  } finally {
    await workers.stop();
  }
});

test("lower-priority arrivals during every SELECT cannot starve live jobs or spend their aging turns", async t => {
  const { queue, add, hooks, stats } = waitingJobs(t);
  for (let i = 0; i < 6; i++) add("live-" + i, 0, 1999000 + i);
  add("old", 1, 5);
  // End the burst after a bounded number of reads so a broken selector can finish.
  hooks.search = () => {
    if (stats.searches > 20) return;
    add("new-" + stats.searches, 1, 2000000);
    queue.notifyJobsAvailable();
  };
  const workers = waitingConsumers(queue, 0);
  workers.gateway.judgePolicyService = { current: async () => ({ contestReservedThreads: 0, agingMinutes: 1 }) };
  try {
    for (let i = 0; i < 6; i++) {
      workers.consume();
      await idle();
    }
    assert.equal(stats.searches, 7);
    assert.deepEqual(workers.sent, ["live-0", "live-1", "live-2", "live-3", "old", "live-4"]);
  } finally {
    await workers.stop();
  }
});

for (const type of ["AiExecution", "Submission"]) for (const architectures of [["64"], ["64", "32"]]) {
  test("live work arrives during slow " + type + " preparation on " + architectures.join("/") + "-bit judge", async t => {
    const { queue, add, hooks, job } = waitingJobs(t);
    add("slow", 4, 1, null, type);
    const finish = Promise.withResolvers();
    hooks.prepare = id => id === "slow" && finish.promise;
    const workers = waitingConsumers(queue, 0, { consumerThreads: 2, architectures });
    workers.gateway.judgePolicyService = { current: async () => ({ contestReservedThreads: 1, agingMinutes: 0 }) };
    queue.liveContestRunning = async () => true;
    try {
      workers.consume();
      await idle();
      assert.equal(job("slow").state, "Leased");
      add("other-background", 4, 2);
      add("practice", 1, 3);
      workers.consume();
      await idle();
      assert.equal(job("practice").state, "Queued");
      add("live", 0, 4);
      queue.notifyJobsAvailable();
      await idle();
      assert.deepEqual(workers.sent, ["live"]);
      finish.resolve();
      await idle();
      assert.deepEqual(workers.sent, ["live", "slow"]);
      assert.equal(job("other-background").state, "Queued");
    } finally {
      finish.resolve();
      await workers.stop();
    }
  });
}

for (const phase of ["lease", "prepare"]) {
  test("a capability change during " + phase + " gives the fenced lease back before delivery", async t => {
    const { queue, add, hooks, job } = waitingJobs(t);
    add("old", 1, 1);
    const finish = Promise.withResolvers();
    hooks[phase] = () => finish.promise;
    const workers = waitingConsumers(queue, 1);
    try {
      await idle();
      assert.equal(job("old").state, "Leased");
      await workers.gateway.onCapabilities(workers.client, { ...workers.state.capabilities, taskTypes: ["Hack"] });
      finish.resolve();
      await idle();
      assert.deepEqual(workers.sent, []);
      const row = job("old");
      assert.deepEqual([row.state, row.fence, row.leaseOwner], ["Queued", 1, null]);
      await workers.gateway.onCapabilities(workers.client, { ...workers.state.capabilities, taskTypes: ["Submission"] });
      await idle();
      assert.deepEqual(workers.sent, ["old"]);
      assert.equal(job("old").fence, 2);
    } finally {
      finish.resolve();
      await workers.stop();
    }
  });
}

for (const count of [80, 10008]) for (const aging of [false, true]) {
  test(count + " incompatible jobs are learned once across backends and restarts, aging " + (aging ? "on" : "off"), async t => {
    const { queue, backend, add, stats, incompatible, prepared, job } = waitingJobs(t);
    const other = backend();
    const claim = (service, id) => service.claim({ connectionId: "arm-" + id, judgeClientId: id }, ["Submission"],
      { skipRequirements: ["32"], agingSeconds: aging ? 60 : 0 });
    // The first compatible job should come on a fifth opportunity.
    const warm = aging ? 4 - count % 5 : 0;
    for (let i = 0; i < warm; i++) {
      add("warm-" + i, 1, 1);
      await claim(queue, 1);
    }
    incompatible(count);
    add("oldest", 2, 4000);
    add("first", 1, 5000);
    add("second", 1, 5001);
    const start = stats.statements;
    assert.equal((await claim(queue, 1)).task.taskId, aging ? "oldest" : "first");
    assert.equal(stats.requeues, count);
    assert.equal(job("skip-00000").requirements, "32");
    assert.equal((await claim(other, 2)).task.taskId, aging ? "first" : "second");
    const restarted = backend();
    assert.equal((await claim(restarted, 3)).task.taskId, aging ? "second" : "oldest");
    assert.equal(await claim(restarted, 3), null);
    assert.equal(stats.requeues, count);
    assert.equal([...prepared.values()].every(times => times === 1), true);
    assert.equal(stats.statements - start, count * 8 + (aging ? Math.floor((warm + count + 1) / 5) : 0) + 19);
    t.diagnostic(JSON.stringify(stats));
    const compatible = await other.claim({ connectionId: "x86", judgeClientId: 4 }, ["Submission"]);
    assert.deepEqual([compatible.task.taskId, compatible.fence], ["skip-00000", 2]);
  });
}

test("a producer can declare optional requirements and fenced discovery preserves all names", async t => {
  const { queue, add, job, prepared } = waitingJobs(t);
  add("already-known", 0, 0, "32,runner-x");
  add("skip-discovered", 0, 1, "runner-y");
  add("substring", 1, 2, "132,runner-xy");
  const select = skipRequirements => queue.claim({ connectionId: "worker", judgeClientId: 9 }, ["Submission"], { skipRequirements });
  assert.equal((await select(["runner-x", "32"])).task.taskId, "substring");
  assert.equal(job("skip-discovered").requirements, "32,runner-y");
  assert.equal(prepared.has("already-known"), false);
  assert.equal(await select(["runner-x", "runner-y"]), null);
  assert.equal((await select([])).task.taskId, "already-known");
  assert.equal((await select([])).task.taskId, "skip-discovered");
});

test("32 consumers poll once each interval over a minute with 10008 incompatible jobs", async t => {
  const { queue, stats, incompatible, add } = waitingJobs(t);
  incompatible(10008, 10000);
  t.mock.method(Math, "random", () => 0.5);
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
  const workers = waitingConsumers(queue, 32);
  try {
    for (let poll = 1; poll <= 12; poll++) {
      await idle();
      assert.equal(stats.requeues, 8);
      assert.equal(stats.searches, 8 + poll);
      assert.equal(stats.statements, 8 * 8 + poll);
      t.mock.timers.tick(5000);
    }
    t.diagnostic(JSON.stringify(stats));
    add("arrival", 0, 5000);
    queue.notifyJobsAvailable();
    await idle();
    assert.deepEqual(workers.sent, ["arrival"]);
  } finally {
    await workers.stop();
  }
  assert.equal(queue.jobsAvailable.listenerCount("available"), 0);
});

for (const timing of ["select", "before wait", "after wait"]) {
  test("two consumers see an arrival during " + timing + " without another notification", async t => {
    const { queue, hooks, add, stats } = waitingJobs(t);
    const arrive = () => {
      add("arrival", 1, 1);
      queue.notifyJobsAvailable();
    };
    if (timing === "select") hooks.search = () => { if (stats.searches === 1) arrive(); };
    if (timing === "before wait") {
      const wait = queue.waitForJobs.bind(queue);
      queue.waitForJobs = (...args) => {
        if (stats.searches === 1) arrive();
        return wait(...args);
      };
    }
    const workers = waitingConsumers(queue, 2, { consumerThreads: 2 });
    try {
      await idle();
      if (timing === "after wait") {
        assert.equal(stats.searches, 1);
        arrive();
        await idle();
      }
      assert.deepEqual(workers.sent, ["arrival"]);
      assert.equal(stats.searches, 3);
    } finally {
      await workers.stop();
    }
  });
}

test("a shared miss only covers consumers with the same fleet exclusions", async t => {
  const { queue, add, stats } = waitingJobs(t);
  add("skip-known", 1, 0, "32");
  const workers = waitingConsumers(queue, 1);
  try {
    await idle();
    assert.equal(stats.searches, 1);
    // The last x86 worker has gone away. The remaining judge must report
    // the normal compiler diagnostic instead of waiting for a peer.
    workers.gateway.judgeClientService.getFleetArchitectures = async () => ["64"];
    workers.consume();
    await idle();
    assert.deepEqual(workers.sent, ["skip-known"]);
  } finally {
    await workers.stop();
  }
});

test("a freed slot with unchanged eligibility cannot repeat an empty search", async t => {
  const { queue, add, stats } = waitingJobs(t);
  add("practice", 1, 1);
  const workers = waitingConsumers(queue, 3);
  try {
    await idle();
    assert.equal(stats.searches, 2);
    queue.onTaskProgress = async () => true;
    await workers.gateway.onProgress(workers.client, {
      taskMeta: { taskId: "practice", type: "Submission" }, progress: { progressType: "Finished" }
    });
    await idle();
    assert.equal(stats.searches, 2);
    add("next", 1, 2);
    queue.notifyJobsAvailable();
    await idle();
    assert.deepEqual(workers.sent, ["practice", "next"]);
  } finally {
    await workers.stop();
  }
});

test("32 consumers share one search on empty, on arrival and across incompatible work", { timeout: 5000 }, async t => {
  const { queue, add, stats, incompatible } = waitingJobs(t);
  const { sent, stop } = waitingConsumers(queue, 32);
  try {
    await idle();
    const empty = { ...stats };
    add("practice", 1, 2);
    queue.notifyJobsAvailable();
    await idle();
    const arrival = { ...stats };
    incompatible(80);
    queue.notifyJobsAvailable();
    await idle();
    t.diagnostic(JSON.stringify({ empty, arrival, backlog: stats }));
    assert.equal(empty.statements, 1);
    assert.deepEqual(sent, ["practice"]);
    assert.equal(arrival.searches - empty.searches, 2, "one assignment then one empty search");
    assert.equal(arrival.statements - empty.statements, 8, "includes the final ownership check");
    assert.equal(stats.requeues, 80);
    assert.equal(stats.statements - arrival.statements, 80 * 8 + 1);
    assert.equal(queue.jobsAvailable.listenerCount("available"), 1);
  } finally {
    await stop();
  }
});

test("results are recognized in both progress formats", () => {
  assert.equal(isFinalProgress({ progressType: "Finished", status: "Accepted" }), true);
  assert.equal(isFinalProgress({ progressType: "Running" }), false);
  assert.equal(isFinalProgress({ status: "Success", finished: true }), true);
  assert.equal(isFinalProgress({ status: "Running", finished: false }), false);
  assert.equal(isFinalProgress(null), false);
});

test("the assignment determines required samples and incomplete evidence ends the lease exactly once", async () => {
  const samples = [
    { inputData: "  ", outputData: "" }, { inputData: "", outputData: "answer" },
    { hidden: true, inputFileUuid: "hidden-in", outputFileUuid: "hidden-out" }, { inputData: "last" }
  ];
  const info = { runSamples: true, subtasks: [{ testcases: [{}] }] };
  const message = {
    ...result("Accepted"), score: 100,
    samples: ["first", "hidden", "last"].map(testcaseHash => ({ testcaseHash })),
    subtasks: [{ testcases: [{ testcaseHash: "first" }] }],
    testcaseResult: Object.fromEntries(["first", "hidden", "last"].map(hash => [hash, { status: "Accepted", score: 100 }]))
  };
  const submit = async (change, expected) => {
    const task = { ...meta("samples"), extraInfo: structuredClone({ judgeInfo: info, samples, submissionContent: {} }) };
    const wire = structuredClone(message);
    change(wire, task.extraInfo, task);
    const lease = { fence: 7, connectionId: "current" };
    const job = { state: "Leased", fence: 7, leaseOwner: "current", type: task.type };
    const accepted = [], failed = [], attempts = [];
    const queue = Object.assign(Object.create(JudgeQueueService.prototype), {
      connection: { query: async () => [job], transaction: async (_level, run) => run({}) },
      async endLease(_manager, taskId, fence, owner, state, outcome, fields) {
        assert.deepEqual([taskId, fence, owner, job.state], [task.taskId, 7, "current", "Leased"]);
        Object.assign(job, { state }, fields);
        attempts.push(outcome);
        return true;
      },
      taskServices: new Map([[task.type, {
        async onTaskProgress(_id, progress, completion) {
          assert.ok(await completion.confirm({}));
          accepted.push([progress, completion.scoring]);
          return true;
        },
        async onTaskFailed(id, reason) { failed.push([id, reason]); }
      }]])
    });
    const original = structuredClone(wire);
    for (let i = 0; i < 2; i++)
      assert.equal(await queue.onTaskProgress(task, lease, wire), !(expected instanceof RegExp));
    if (expected instanceof RegExp) {
      assert.deepEqual(attempts, ["Failed"]);
      assert.equal(job.state, "Failed");
      assert.match(job.lastError, expected);
      assert.deepEqual(failed, [[task.taskId, job.lastError]]);
      assert.deepEqual(accepted, []);
      assert.equal(await queue.onTaskProgress(task, lease, message), false);
    } else {
      assert.deepEqual(attempts, ["Finished"]);
      assert.equal(accepted.length, 1);
      const [[progress, evidence]] = accepted;
      assert.deepEqual([progress.status, progress.score, !!evidence], expected);
      assert.equal(await queue.onTaskProgress(task, lease, { ...wire, score: 39 }), false);
      assert.deepEqual(failed, []);
    }
    assert.deepEqual(wire, original);
  };
  const full = ["Accepted", 100, true];
  await submit(() => {}, full);
  await submit((_p, _assignment, task) => delete task.extraInfo, /Missing assignment/);
  await submit(p => delete p.samples, /sample references/);
  await submit(p => p.samples.pop(), /sample references/);
  await submit(p => { p.samples[0] = {}; }, /sample 1/);
  await submit(p => delete p.testcaseResult.hidden, /sample 2/);
  await submit(p => delete p.testcaseResult.last.score, /sample 3/);
  await submit(p => { p.testcaseResult.first.score = 0; }, /sample 1/);
  await submit(p => delete p.subtasks[0].testcases[0].testcaseHash, /subtask 1, testcase 1/);
  await submit(p => delete p.subtasks, /subtask results/);
  await submit(p => { p.status = "SystemError"; }, /failure diagnostic/);
  await submit((p, task) => { delete p.samples; task.submissionContent.skipSamples = true; }, full);
  await submit((p, task) => { delete p.samples; task.judgeInfo.runSamples = false; }, full);
  await submit((p, task) => { delete p.samples; task.samples.length = 1; }, full);
  await submit(p => {
    p.testcaseResult.hidden = {status: "JudgementFailed", score: 0};
    p.samples[2] = {};
    p.subtasks[0].testcases = [{}];
  }, ["JudgementFailed", 0, true]);
  for (const status of ["CompilationError", "SystemError", "ConfigurationError", "Canceled"]) {
    await submit(p => {
      p.status = status;
      p.score = 0;
      if (status === "SystemError" || status === "ConfigurationError") {
        p.systemMessage = "preparation or execution failed";
        p.samples[1] = { running: true };
        p.subtasks[0].testcases = [{waiting:true}];
      } else {
        delete p.samples; delete p.subtasks; delete p.testcaseResult;
      }
    }, [status, 0, false]);
  }
});

async function startRedis(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llmoj-judge-queue-redis-"));
  const server = net.createServer();
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  const child = spawn(
    "redis-server",
    ["--port", String(port), "--bind", "127.0.0.1", "--save", "", "--appendonly", "no", "--dir", directory],
    { stdio: "ignore" }
  );
  t.after(() => {
    child.kill();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  for (let attempt = 0; ; attempt++) {
    const listening = await new Promise(resolve => {
      const socket = net.connect(port, "127.0.0.1", () => {
        socket.end();
        resolve(true);
      });
      socket.on("error", () => resolve(false));
    });
    if (listening) break;
    if (attempt > 50) throw new Error("redis-server did not start");
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  const clients = [];
  t.after(() => clients.forEach(client => client.disconnect()));
  return {
    getClient() {
      const client = new Redis({ port, host: "127.0.0.1" });
      clients.push(client);
      return client;
    }
  };
}

const metrics = () => {
  const observed = [], waits=[];
  const histogram = name => ({ observe: (labels, value) => {
    observed.push(value);
    if(name==="libreoj_judge_task_queue_time_seconds")waits.push({labels,value});
  }});
  histogram.BUCKETS_TIME_10M_30 = [];
  return { histogram, gauge: () => ({ set() {} }), observed, waits };
};

/**
 * Stands in for a task service: a task is active while `active` has it, and its result is stored in
 * `qa_judge_result` by the transaction that confirms the job.
 */
function fakeTaskService(ds) {
  const service = {
    active: new Map(),
    failed: [],
    prepare: taskId => ({ taskId, type: "Submission", priorityType: 1, priority: 1, extraInfo: { taskId } }),
    async getTaskToBeSentToJudgeByTaskId(taskId) {
      return service.active.has(taskId) ? service.prepare(taskId) : null;
    },
    async onTaskProgress(taskId, progress, completion) {
      if (!service.active.has(taskId)) return false;
      if (!completion) return true;
      return await ds.transaction(async manager => {
        if (!(await completion.confirm(manager))) return false;
        await manager.query("INSERT INTO qa_judge_result (taskId, result) VALUES (?, ?)", [taskId, progress.status]);
        service.active.delete(taskId);
        return true;
      });
    },
    async listActiveTasks() {
      return [...service.active].map(([taskId, priority]) => ({ taskId, priority }));
    },
    async onTaskFailed(taskId, message) {
      if (service.active.delete(taskId)) service.failed.push([taskId, message]);
    }
  };
  return service;
}

const result = status => {
  const score = status === "Accepted" ? 100 : 0;
  return { progressType: "Finished", status, score, totalOccupiedTime: 1,
    subtasks: [{ score, fullScore: 100, testcases: [{testcaseHash:"one"}] }], testcaseResult:{one:{status,score}} };
};
const meta = taskId => ({ taskId, type: "Submission", extraInfo: { judgeInfo: { subtasks: [{testcases: [{}]}] } } });

test(
  "durable judge queue: ordering, single lease, fenced results, recovery after crashes",
  { skip, timeout: 120000 },
  async t => {
    const database = JSON.parse(fs.readFileSync(configPath, "utf8")).services.database;
    assert.match(database.database, /^llmoj_test_judge_queue$/, "Use only the dedicated disposable test database");
    const redisService = await startRedis(t);
    const ds = new DataSource({
      ...database,
      entities: [JudgeJobEntity, JudgeJobAttemptEntity],
      synchronize: false,
      logging: false
    });
    await ds.initialize();
    assert.equal((await ds.query("SHOW TABLES")).length, 0, "Test database must be empty; no table is removed");
    t.after(async () => {
      for (const table of ["judge_job", "judge_job_attempt", "qa_judge_result"])
        await ds.query(`DROP TABLE IF EXISTS \`${table}\``);
      await ds.destroy();
    });
    await ds.synchronize();
    await ds.query("CREATE TABLE qa_judge_result (taskId char(36) NOT NULL, result varchar(32) NOT NULL)");

    const observations = [];
    const { queueClock } = await import("../../../../deploy/benchmark/queue-clock.mjs");
    ds.subscribers.push(queueClock(row => observations.push(row)));
    const tasks = fakeTaskService(ds);
    const instances = [];
    const backend = async () => {
      const metric = metrics();
      const queue = new JudgeQueueService(ds, redisService, metric);
      queue.registerTaskType("Submission", tasks);
      queue.registerTaskType("Hack", tasks);
      await queue.onModuleInit();
      await queue.onApplicationBootstrap();
      instances.push(queue);
      return Object.assign(queue, { observed: metric.observed });
    };
    t.after(() => instances.forEach(queue => queue.onModuleDestroy()));
    const job = async taskId => (await ds.query("SELECT * FROM judge_job WHERE taskId = ?", [taskId]))[0];
    const attempts = async taskId =>
      (await ds.query("SELECT fence, outcome FROM judge_job_attempt WHERE taskId = ? ORDER BY fence", [taskId])).map(
        row => [Number(row.fence), row.outcome]
      );
    const results = async taskId =>
      (await ds.query("SELECT result FROM qa_judge_result WHERE taskId = ?", [taskId])).map(row => row.result);
    const newTask = async (queue, priority = 1, manager = undefined) => {
      const taskId = crypto.randomUUID();
      tasks.active.set(taskId, priority);
      await queue.enqueue(taskId, "Submission", priority, manager);
      return taskId;
    };
    const owner = id => ({ connectionId: `socket-${id}`, judgeClientId: id });
    const lease = (claimed, id) => ({ fence: claimed.fence, connectionId: `socket-${id}` });
    const report = async (queue, taskId, claimed, id, progress) =>
      await queue.onTaskProgress(meta(taskId), lease(claimed, id), progress);

    // The old Redis sorted set is moved to the durable queue when a backend starts.
    const legacy = crypto.randomUUID();
    tasks.active.set(legacy, 0.25);
    const redis = redisService.getClient();
    await redis.zadd("judge-queue", 0.25, JSON.stringify({ taskId: legacy, type: "Submission" }));
    await redis.zadd("judge-queue", 0.3, "not json");
    const a = await backend();
    assert.equal(await redis.exists("judge-queue"), 0);
    assert.equal((await job(legacy)).state, "Queued");
    assert.equal(Number((await job(legacy)).priority), 0.25);

    // Order: priority, then creation time. A claim leases the job with fence 1 and records the attempt.
    const later = await newTask(a, 2);
    const sooner = await newTask(a, 1);
    let claimed = await a.claim(owner(1));
    assert.equal(claimed.task.taskId, legacy);
    claimed = await a.claim(owner(1));
    assert.equal(claimed.task.taskId, sooner);
    assert.equal(claimed.fence, 1);
    assert.equal(a.observed.length, 2, "queue time is observed per claim");
    const soonerJob = await job(sooner);
    assert.equal(soonerJob.state, "Leased");
    assert.equal(soonerJob.leaseOwner, "socket-1");
    assert.equal(Number(soonerJob.judgeClientId), 1);
    assert.deepEqual(await attempts(sooner), [[1, null]]);
    assert.deepEqual(observations.map(({ taskId, fence }) => [taskId, fence]), [[legacy, 1], [sooner, 1]]);
    assert.ok(observations.every(row => Number.isSafeInteger(row.queueUs) && row.queueUs > 0));

    // The lease holder's result is stored with the job's completion. Sent again, it's acknowledged again but
    // stored once; a different result for the finished job is refused.
    assert.equal(await report(a, sooner, claimed, 1, { progressType: "Running" }), true);
    assert.equal(await report(a, sooner, claimed, 1, result("Accepted")), true);
    assert.equal((await job(sooner)).state, "Finished");
    assert.match((await job(sooner)).resultHash, /^[0-9a-f]{64}$/);
    assert.deepEqual(await attempts(sooner), [[1, "Finished"]]);
    assert.equal(await report(a, sooner, claimed, 1, result("Accepted")), true);
    assert.equal(await report(a, sooner, claimed, 1, result("WrongAnswer")), false);
    assert.deepEqual(await results(sooner), ["Accepted"]);

    // The runtime the judge client announced is recorded with its lease and passed on with the result. A task is
    // sent with the recorded content hashes of the files it uses.
    const hashedTask = await newTask(a, 0.1);
    const [pinned, recorded, unrecorded] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
    const prepare = tasks.prepare;
    tasks.prepare = taskId => ({
      ...prepare(taskId),
      extraInfo: { taskId, testData: { "1.in": pinned, "2.in": recorded, "3.in": unrecorded } },
      fileHashes: { [pinned]: "a".repeat(64) }
    });
    const lookups = [];
    a.fileService = {
      getContentHashes: async uuids => {
        lookups.push(uuids);
        return { [pinned]: "a".repeat(64), [recorded]: "b".repeat(64) };
      }
    };
    const hashedClaim = await a.claim({ ...owner(5), judgeRuntimeId: 9 });
    tasks.prepare = prepare;
    delete a.fileService;
    assert.equal(hashedClaim.task.taskId, hashedTask);
    assert.deepEqual(hashedClaim.task.fileHashes, { [pinned]: "a".repeat(64), [recorded]: "b".repeat(64) });
    assert.deepEqual(new Set(lookups[0]), new Set([pinned, recorded, unrecorded]));
    const [hashedAttempt] = await ds.query("SELECT judgeRuntimeId FROM judge_job_attempt WHERE taskId = ?", [
      hashedTask
    ]);
    assert.equal(Number(hashedAttempt.judgeRuntimeId), 9);
    const onTaskProgress = tasks.onTaskProgress;
    let completionRuntime;
    tasks.onTaskProgress = async (taskId, progress, completion) => {
      completionRuntime = completion?.judgeRuntimeId;
      return await onTaskProgress(taskId, progress, completion);
    };
    assert.equal(
      await a.onTaskProgress(meta(hashedTask), { ...lease(hashedClaim, 5), judgeRuntimeId: 9 }, result("Accepted")),
      true
    );
    tasks.onTaskProgress = onTaskProgress;
    assert.equal(completionRuntime, 9);
    assert.equal((await job(hashedTask)).state, "Finished");
    // Without an announced runtime, none is recorded
    assert.equal(
      (await ds.query("SELECT judgeRuntimeId FROM judge_job_attempt WHERE taskId = ?", [sooner]))[0].judgeRuntimeId,
      null
    );

    // A judge client disconnects: its job is queued again. A second backend judges it with fence 2, and the old
    // connection's result is refused.
    claimed = await a.claim(owner(1));
    assert.equal(claimed.task.taskId, later);
    await a.release(later, claimed.fence, "socket-1", "Disconnected");
    assert.equal((await job(later)).state, "Queued");
    assert.equal(Number((await job(later)).unfinishedLeases), 1);
    const b = await backend();
    const second = await b.claim(owner(2));
    assert.equal(second.task.taskId, later);
    assert.equal(second.fence, 2);
    assert.equal(await report(a, later, claimed, 1, result("Accepted")), false);
    assert.equal(await report(b, later, second, 2, result("WrongAnswer")), true);
    assert.deepEqual(await results(later), ["WrongAnswer"]);
    assert.deepEqual(await attempts(later), [
      [1, "Disconnected"],
      [2, "Finished"]
    ]);
    // Releasing a finished lease (e.g. on a late disconnect) changes nothing
    await b.release(later, second.fence, "socket-2", "Disconnected");
    assert.equal((await job(later)).state, "Finished");

    // The lease changes after the result was checked but before its transaction commits: nothing is stored.
    const raced = await newTask(a);
    claimed = await a.claim(owner(1));
    assert.equal(claimed.task.taskId, raced);
    const originalProgress = tasks.onTaskProgress;
    tasks.onTaskProgress = async (taskId, progress, completion) => {
      await ds.query("UPDATE judge_job SET leaseUntil = NOW(3) - INTERVAL 1 SECOND WHERE taskId = ?", [taskId]);
      await a.release(taskId, claimed.fence, "socket-1", "Expired", (await job(taskId)).leaseUntil);
      return await originalProgress(taskId, progress, completion);
    };
    assert.equal(await report(a, raced, claimed, 1, result("Accepted")), false);
    tasks.onTaskProgress = originalProgress;
    assert.deepEqual(await results(raced), []);
    assert.equal((await job(raced)).state, "Queued");
    await a.cancel(raced);
    tasks.active.delete(raced);

    // Many consumers at once: every job is leased exactly once.
    const many = [];
    for (let i = 0; i < 25; i++) many.push(await newTask(a, 1 + i / 100));
    const claims = await Promise.all(Array.from({ length: 30 }, (_, i) => (i % 2 ? a : b).claim(owner(100 + i))));
    const leased = claims.filter(Boolean).map(value => value.task.taskId);
    assert.equal(leased.length, 25);
    assert.deepEqual([...leased].sort(), [...many].sort());
    assert.equal(
      Number((await ds.query("SELECT COUNT(*) AS n FROM judge_job_attempt WHERE taskId IN (?)", [many]))[0].n),
      25
    );
    for (const taskId of many) {
      await a.cancel(taskId);
      tasks.active.delete(taskId);
    }

    // A backend crashes after granting leases: they aren't renewed, expire, and another backend reclaims them.
    // Renewal only extends the precise preparations or assignments still held by this process.
    const crashed = await newTask(a);
    const orphan = await newTask(a, 1.5);
    claimed = await a.claim(owner(7));
    assert.equal(claimed.task.taskId, crashed);
    assert.equal((await a.claim(owner(7))).task.taskId, orphan);
    await ds.query("UPDATE judge_job SET leaseUntil = NOW(3) - INTERVAL 1 SECOND WHERE taskId = ?", [orphan]);
    await a.renewLeases([
      { taskId: crashed, connectionId: "socket-7", fence: claimed.fence },
      { taskId: orphan, connectionId: "socket-7", fence: 1 }
    ]);
    await b.reconcile(true);
    assert.equal((await job(crashed)).state, "Leased", "a renewed lease stays");
    assert.equal((await job(orphan)).state, "Queued", "an expired lease is reclaimed");
    assert.deepEqual(await attempts(orphan), [[1, "Expired"]]);
    await ds.query("UPDATE judge_job SET leaseUntil = NOW(3) - INTERVAL 1 SECOND WHERE taskId = ?", [crashed]);
    await b.reconcile(true);
    const reclaimed = await b.claim(owner(8));
    assert.equal(reclaimed.task.taskId, crashed);
    assert.equal(reclaimed.fence, 2);
    assert.equal(await report(b, crashed, reclaimed, 8, result("Accepted")), true);
    const orphanLease = await b.claim(owner(8));
    assert.equal(orphanLease.task.taskId, orphan);
    assert.equal(await report(b, orphan, orphanLease, 8, result("Accepted")), true);

    // A backend crashes while its judge client runs a job; the judge client connects again (to another backend):
    // the job is queued again at once, not when its lease expires. Another judge client's lease stays.
    const interrupted = await newTask(a);
    const elsewhere = await newTask(a, 1.5);
    const interruptedLease = await a.claim(owner(10));
    assert.equal(interruptedLease.task.taskId, interrupted);
    assert.equal((await a.claim(owner(11))).task.taskId, elsewhere);
    await b.releaseEarlierLeases(10, "socket-10");
    assert.equal((await job(interrupted)).state, "Leased", "its current connection's lease stays");
    await b.releaseEarlierLeases(10, "socket-10-again");
    assert.equal((await job(interrupted)).state, "Queued");
    assert.deepEqual(await attempts(interrupted), [[1, "Disconnected"]]);
    assert.equal((await job(elsewhere)).state, "Leased");
    assert.equal(await report(a, interrupted, interruptedLease, 10, result("Accepted")), false, "the old lease can't report");
    const again = await b.claim(owner(10));
    assert.deepEqual([again.task.taskId, again.fence], [interrupted, 2]);
    assert.equal(await report(b, interrupted, again, 10, result("Accepted")), true);
    await b.releaseEarlierLeases(11, "socket-11-again");
    const elsewhereLease = await b.claim(owner(11));
    assert.equal(await report(b, elsewhere, elsewhereLease, 11, result("Accepted")), true);

    // A backend crashes after the result commits, before the judge client's acknowledgement: not judged again.
    const committed = await newTask(a);
    claimed = await a.claim(owner(9));
    assert.equal(await report(a, committed, claimed, 9, result("Accepted")), true);
    const c = await backend();
    await c.reconcile(true);
    await a.release(committed, claimed.fence, "socket-9", "Disconnected");
    assert.equal(await c.claim(owner(10)), null);
    assert.equal((await job(committed)).state, "Finished");
    assert.deepEqual(await results(committed), ["Accepted"]);
    await c.cancel(legacy);
    tasks.active.delete(legacy);

    // A task that is no longer active is canceled when it would be sent.
    const gone = await newTask(a);
    tasks.active.delete(gone);
    assert.equal(await a.claim(owner(11)), null);
    assert.equal((await job(gone)).state, "Canceled");

    // Canceling a queued or a leased job; the result of a canceled job is refused.
    const queuedCancel = await newTask(a);
    await a.cancel(queuedCancel);
    assert.equal((await job(queuedCancel)).state, "Canceled");
    const leasedCancel = await newTask(a);
    claimed = await a.claim(owner(12));
    assert.equal(claimed.task.taskId, leasedCancel);
    await a.cancel(leasedCancel);
    assert.deepEqual(await attempts(leasedCancel), [[1, "Canceled"]]);
    assert.equal(await report(a, leasedCancel, claimed, 12, result("Accepted")), false);
    assert.deepEqual(await results(leasedCancel), []);
    tasks.active.delete(queuedCancel);
    tasks.active.delete(leasedCancel);

    // Preparing a task fails: it's retried after a delay, then given up on with a terminal error for its resource.
    const flaky = await newTask(a);
    const originalPrepare = tasks.prepare;
    tasks.prepare = () => {
      throw new Error("database briefly unavailable");
    };
    assert.equal(await a.claim(owner(13)), null);
    let flakyJob = await job(flaky);
    assert.equal(flakyJob.state, "Queued");
    assert.equal(Number(flakyJob.preparationFailures), 1);
    assert.match(flakyJob.lastError, /database briefly unavailable/);
    assert(new Date(flakyJob.availableAt) > new Date(flakyJob.createdAt), "retried after a delay");
    assert.deepEqual(await attempts(flaky), [[1, "NotPrepared"]]);
    assert.equal(await a.claim(owner(13)), null, "not available during the delay");
    assert.equal(Number((await job(flaky)).fence), 1);
    await ds.query("UPDATE judge_job SET availableAt = NOW(3), preparationFailures = 8 WHERE taskId = ?", [flaky]);
    assert.equal(await a.claim(owner(13)), null);
    assert.equal((await job(flaky)).state, "Queued");
    await ds.query("UPDATE judge_job SET availableAt = NOW(3) WHERE taskId = ?", [flaky]);
    assert.equal(await a.claim(owner(13)), null);
    flakyJob = await job(flaky);
    assert.equal(flakyJob.state, "Failed");
    assert.deepEqual(tasks.failed.at(-1), [flaky, flakyJob.lastError]);
    tasks.prepare = originalPrepare;

    // A task whose judging keeps being interrupted is given up on after 5 leases without a result.
    const poison = await newTask(a);
    for (let i = 1; i <= 5; i++) {
      claimed = await a.claim(owner(20 + i));
      assert.equal(claimed.task.taskId, poison);
      await a.release(poison, claimed.fence, `socket-${20 + i}`, "Abandoned");
    }
    assert.equal((await job(poison)).state, "Failed");
    assert.match((await job(poison)).lastError, /interrupted 5 times/);
    assert.equal(tasks.failed.at(-1)[0], poison);

    // Recovery: an active task without a job (e.g. after a crash before it was queued) is queued once it's still
    // missing in the next scan; a resource still waiting for a failed job gets its terminal error again.
    const unqueued = crypto.randomUUID();
    tasks.active.set(unqueued, 1);
    await b.recoverActiveTasks();
    assert.equal(await job(unqueued), undefined, "a task saved just before its job isn't queued twice");
    await b.recoverActiveTasks();
    assert.equal((await job(unqueued)).state, "Queued");
    tasks.active.set(poison, 1);
    await b.recoverActiveTasks(true);
    assert.equal(tasks.active.has(poison), false);
    assert.match(tasks.failed.at(-1)[1], /interrupted 5 times/);

    // A job added in a transaction commits with it, or not at all.
    await assert.rejects(
      ds.transaction(async manager => {
        tasks.active.delete(await newTask(a, 1, manager));
        throw new Error("the resource's transaction failed");
      })
    );
    assert.equal(Number((await ds.query("SELECT COUNT(*) AS n FROM judge_job WHERE state = 'Queued'"))[0].n), 1);

    // A judge client is only sent the task types it can judge.
    const hackTask = crypto.randomUUID();
    tasks.active.set(hackTask, 0.5);
    await a.enqueue(hackTask, "Hack", 0.5);
    assert.equal(await a.claim(owner(30), []), null);
    const submissionOnly = await a.claim(owner(30), ["Submission"]);
    assert.equal(submissionOnly.task.taskId, unqueued, "the Hack task is skipped although it comes first");
    const hackCapable = await a.claim(owner(31), ["Submission", "Hack"]);
    assert.equal(hackCapable.task.taskId, hackTask);
    for (const [taskId, claimed, id] of [
      [unqueued, submissionOnly, 30],
      [hackTask, hackCapable, 31]
    ])
      await a.release(taskId, claimed.fence, `socket-${id}`, "Disconnected");
    await a.cancel(hackTask);
    tasks.active.delete(hackTask);

    // Waiting consumers in other backend processes are woken up by notifications.
    const started = Date.now();
    const woken = c.waitForJobs();
    setTimeout(() => a.notifyJobsAvailable(), 100);
    await woken;
    assert(Date.now() - started < 2000, "woken up before the polling interval");

    // Old finished jobs and attempts are deleted, active ones are kept.
    await ds.query("UPDATE judge_job SET finishedAt = NOW(3) - INTERVAL 31 DAY WHERE taskId = ?", [sooner]);
    await ds.query("UPDATE judge_job_attempt SET startedAt = NOW(3) - INTERVAL 31 DAY WHERE taskId = ?", [sooner]);
    await c.reconcile(true);
    assert.equal(await job(sooner), undefined);
    assert.deepEqual(await attempts(sooner), []);
    assert.equal((await job(unqueued)).state, "Queued");

    // The site administrators' view
    const status = await c.getStatus();
    assert.equal(status.queued, 1);
    assert.equal(status.leased, 0);
    assert.equal(status.failedRecently, 2);
    assert(status.oldestQueuedAt instanceof Date);
    assert(status.jobs.some(value => value.taskId === unqueued && value.state === "Queued"));
    assert(
      status.jobs.some(value => value.taskId === poison && value.state === "Failed" && value.unfinishedLeases === 4)
    );

    const incomplete = await newTask(c, 0.1);
    const assigned = await c.claim(owner(32));
    assert.equal(assigned.task.taskId, incomplete);
    assigned.task.extraInfo = { judgeInfo: { runSamples: true, subtasks: [{testcases: [{}]}] },
      samples: [{inputData:"required"}], submissionContent: {} };
    const invalid = { ...result("Accepted"), score: 100, subtasks: [{ testcases: [{ testcaseHash:"case" }] }],
      testcaseResult: { case: {status:"Accepted", score:100} } };
    for (let i = 0; i < 2; i++)
      assert.equal(await c.onTaskProgress(assigned.task, lease(assigned,32), invalid), false);
    await c.reconcile(true);
    const rejected = await job(incomplete);
    assert.equal(rejected.state, "Failed");
    assert.match(rejected.lastError, /sample references/);
    assert.deepEqual(tasks.failed.filter(([id]) => id === incomplete), [[incomplete, rejected.lastError]]);
    assert.deepEqual(await attempts(incomplete), [[1, "Failed"]]);
    assert.deepEqual(await results(incomplete), []);
  }
);

test("job classes follow their priority, including live contests", () => {
  const { judgeTaskPriorityTypeOf, JudgeTaskPriorityType: T } = require("./judge-queue.service.ts");
  const { makeSubmissionPriority } = require("../submission/submission-priority.ts");
  for (const type of [T.LiveContest, T.High, T.Medium, T.Low, T.Lowest]) {
    assert.equal(judgeTaskPriorityTypeOf(makeSubmissionPriority(123456, 9, 900, 10, 3, type)), type);
    assert.equal(judgeTaskPriorityTypeOf(makeSubmissionPriority(1, 0, 0, 0, 0, type)), type);
  }
  // Hacks and self-evaluation add a fraction of their ID
  assert.equal(judgeTaskPriorityTypeOf(T.Low + 987654 / 1e9), T.Low);
  assert.equal(judgeTaskPriorityTypeOf(NaN), T.LiveContest);
  assert.equal(judgeTaskPriorityTypeOf(99), T.Lowest);
});

test("a continuous live stream still leaves every fifth shared opportunity for old practice",async()=>{
  const claim=agingFixture({type:"Submission",priority:1},0);
  for(let i=0;i<4;i++)assert.equal(await claim(),"new");
  assert.equal(await claim({liveContestOnly:true}),"new");
  assert.equal(await claim(),"old");
  assert.equal(await claim(),"new");
});

test("an AI-ineligible consumer cannot spend the AI-capable consumer's aged turn",async()=>{
  const claim=agingFixture({type:"AiExecution",priority:4},1);
  for(let i=0;i<4;i++)assert.equal(await claim(),"new");
  assert.equal(await claim({excludeBackground:true},["Submission"]),"new");
  assert.equal(await claim(),"old");
});

function agingFixture(old,priority){
  const query=async(sql,[,types])=>{
    if(!sql.includes("createdAt <= NOW(3)"))return [{taskId:"new",type:"Submission",priority,fence:0,readAt:new Date()}];
    return types.includes(old.type)?[{taskId:"old",fence:0,...old}]:[];
  };
  const queue=new JudgeQueueService({query},{getClient:()=>({})},metrics());
  queue.lease=async()=>true;
  queue.prepare=async ({job, fence})=>({task:job, fence});
  return async(options={},types=["Submission","AiExecution"])=>
    (await queue.claim({},types,{agingSeconds:60,...options})).task.taskId;
}

test(
  "judge queue classes: threads kept for live contests, and aged jobs get every fifth task",
  { skip, timeout: 120000 },
  async t => {
    const database = JSON.parse(fs.readFileSync(configPath, "utf8")).services.database;
    assert.match(database.database, /^llmoj_test_judge_queue$/, "Use only the dedicated disposable test database");
    const redisService = await startRedis(t);
    const ds = new DataSource({
      ...database,
      entities: [JudgeJobEntity, JudgeJobAttemptEntity],
      synchronize: false,
      logging: false
    });
    await ds.initialize();
    assert.equal((await ds.query("SHOW TABLES")).length, 0, "Test database must be empty; no table is removed");
    t.after(async () => {
      for (const table of ["judge_job", "judge_job_attempt", "contest"])
        await ds.query(`DROP TABLE IF EXISTS \`${table}\``);
      await ds.destroy();
    });
    await ds.synchronize();
    // Only what the queue reads of contests
    await ds.query(
      "CREATE TABLE contest (id int NOT NULL PRIMARY KEY, startTime datetime NOT NULL, endTime datetime NOT NULL)"
    );

    const tasks = fakeTaskService(ds);
    const measured=metrics();
    const queue = new JudgeQueueService(ds, redisService, measured);
    tasks.prepare=taskId=>({taskId,type:"Submission",priority:tasks.active.get(taskId),
      priorityType:Math.round(tasks.active.get(taskId))||0,extraInfo:{}});
    queue.registerTaskType("Submission", tasks);
    await queue.onModuleInit();
    await queue.onApplicationBootstrap();
    t.after(() => queue.onModuleDestroy());
    const owner = { connectionId: "socket-1", judgeClientId: 1 };
    const add = async (name, priority, minutesAgo = 0) => {
      const taskId = crypto.randomUUID();
      tasks.active.set(taskId, priority);
      await queue.enqueue(taskId, "Submission", priority);
      if (minutesAgo)
        await ds.query("UPDATE judge_job SET createdAt = NOW(3) - INTERVAL ? MINUTE WHERE taskId = ?", [
          minutesAgo,
          taskId
        ]);
      return { name, taskId };
    };
    const names = new Map();
    const enqueue = async (name, priority, minutesAgo) => {
      const { taskId } = await add(name, priority, minutesAgo);
      names.set(taskId, name);
    };
    const next = async options => {
      const claimed = await queue.claim(owner, ["Submission"], options);
      return claimed && names.get(claimed.task.taskId);
    };

    // Live contest submissions come before practice, whatever their age
    await enqueue("practice", 1 - 1e-7, 5);
    await enqueue("contest", -1e-7);
    assert.equal(await next(), "contest");
    assert.equal(await next(), "practice");

    // A thread kept for live contests gets nothing else
    await enqueue("rejudge", 2 - 1e-7);
    assert.equal(await next({ liveContestOnly: true }), null);
    await enqueue("contest-2", -1e-7);
    assert.equal(await next({ liveContestOnly: true }), "contest-2");
    assert.equal(await next(), "rejudge");

    assert.deepEqual(measured.waits.map(({labels})=>labels.priority_type),[0,1,0,2]);
    assert.ok(measured.waits.every(({labels,value})=>labels.type==="Submission" && value>=0));

    // With aging, every fifth task goes to the job waiting longest once it has waited long enough; the others follow
    // the classes. Without aging, the old rejudge waits behind every practice submission.
    queue.agingTurns.clear();
    await enqueue("old-rejudge", 2 - 1e-7, 120);
    for (let i = 0; i < 6; i++) await enqueue(`practice-${i}`, 1 - 1e-7);
    const order = [];
    for (let i = 0; i < 7; i++) order.push(await next({ agingSeconds: 3600 }));
    assert.equal(order.indexOf("old-rejudge"), 4, order.join(" "));
    // Continuous live arrivals keep priority except on the shared capacity's aged turn.
    queue.agingTurns.clear();
    await enqueue("old-practice", 1, 120);
    for (let i = 0; i < 6; i++) await enqueue(`live-${i}`, -1e-7);
    for (let i = 0; i < 4; i++) assert.match(await next({ agingSeconds: 3600 }), /^live-/);
    assert.match(await next({ liveContestOnly:true, agingSeconds:3600 }), /^live-/);
    assert.equal(await next({ agingSeconds: 3600 }), "old-practice");
    assert.match(await next({ agingSeconds: 3600 }), /^live-/);
    await enqueue("old-rejudge-2", 2 - 1e-7, 120);
    await enqueue("practice-new", 1 - 1e-7);
    assert.equal(await next({ agingSeconds: 0 }), "practice-new");
    assert.equal(await next({ agingSeconds: 0 }), "old-rejudge-2");

    // A shadow comparison uses the submission handler but must not take the reserved consumer, even when aged.
    await enqueue("shadow", 4, 120);
    assert.equal(await next({ excludeBackground: true }), null);
    queue.agingTurns.clear();
    for(let i=0;i<5;i++){
      await enqueue("official", 1 - 1e-7);
      assert.equal(await next({ excludeBackground: true, agingSeconds: 3600 }), "official");
    }
    assert.equal(await next(), "shadow");

    // Whether a contest is running now
    assert.equal(await queue.liveContestRunning(), false);
    await ds.query("INSERT INTO contest VALUES (1, NOW() - INTERVAL 1 HOUR, NOW() + INTERVAL 1 HOUR)");
    queue.liveContest = null;
    assert.equal(await queue.liveContestRunning(), true);
    await ds.query("UPDATE contest SET endTime = NOW() - INTERVAL 1 MINUTE");
    assert.equal(await queue.liveContestRunning(), true, "read again only after a few seconds");
    queue.liveContest = null;
    assert.equal(await queue.liveContestRunning(), false);
  }
);

test("MariaDB selection behind 10008 submissions admitted with a 32-bit requirement", {
  skip: !configPath && "needs LLMOJ_JUDGE_QUEUE_TEST_DB_CONFIG", timeout: 120000
}, async t => {
  const database = JSON.parse(fs.readFileSync(configPath, "utf8")).services.database;
  assert.equal(database.database, "llmoj_test_judge_queue");
  const ds = new DataSource({ ...database, entities: [JudgeJobEntity, JudgeJobAttemptEntity], synchronize: false, logging: false });
  await ds.initialize();
  assert.equal((await ds.query("SHOW TABLES")).length, 0, "Test database must be empty; no table is removed");
  t.after(async () => {
    for (const table of ["judge_job", "judge_job_attempt"]) await ds.query(`DROP TABLE IF EXISTS \`${table}\``);
    await ds.destroy();
  });
  await ds.synchronize();
  const queue = new JudgeQueueService(ds, { getClient: () => ({ publish: async () => 1 }) }, metrics());
  const content = { language: "cpp", compileAndRunOptions: { m: "32" } };
  const { submission } = await submitProgram(queue, content, { createQueryBuilder: () => ds.createQueryBuilder() });
  // Copy the producer's row, including its actual requirements, to avoid timing
  // ten thousand transactions. The last submission is the only eligible one.
  await ds.query(`INSERT INTO judge_job
    (taskId, type, priority, state, createdAt, availableAt, fence, unfinishedLeases, preparationFailures, requirements)
    SELECT UUID(), type, priority, state, createdAt, availableAt, fence, unfinishedLeases, preparationFailures, requirements
    FROM judge_job CROSS JOIN seq_1_to_10007 WHERE taskId = ?`, [submission.taskId]);
  const compatible = crypto.randomUUID();
  await queue.enqueue(compatible, "Submission", 2);
  const [count] = await ds.query("SELECT COUNT(*) AS n FROM judge_job WHERE priority < 2 AND requirements = '32'");
  assert.equal(Number(count.n), 10008);
  const prepared = [];
  queue.registerTaskType("Submission", {
    getTaskToBeSentToJudgeByTaskId: async taskId => {
      prepared.push(taskId);
      return { taskId, type: "Submission", priorityType: 2, priority: 2, extraInfo: taskId === compatible ? {} : content };
    }
  });
  const query = ds.query.bind(ds);
  const candidates = [];
  ds.query = async (sql, ...args) => {
    const start = performance.now();
    const rows = await query(sql, ...args);
    if (sql.startsWith("SELECT taskId, type, priority")) candidates.push({ sql, args, ms: performance.now() - start });
    return rows;
  };
  const start = performance.now();
  const lease = await queue.select({ connectionId: "arm", judgeClientId: 1 }, ["Submission"], { skipRequirements: ["32"] });
  const selectionMs = performance.now() - start;
  const ready = await queue.prepare(lease);
  assert.equal(ready?.task.taskId, compatible);
  assert.equal(candidates.length, 1);
  // Restore the candidate before replaying the exact query with MariaDB's
  // execution counters. The timings above exclude the release and ANALYZE.
  await queue.release(compatible, lease.fence, "arm", "Disconnected");
  const [{ sql, args, ms }] = candidates;
  const [analysis] = await query("ANALYZE FORMAT=JSON " + sql, ...args);
  let examined;
  JSON.parse(Object.values(analysis)[0], (_key, value) => {
    if (value?.table_name === "judge_job") examined = value.r_rows * value.r_loops;
    return value;
  });
  t.diagnostic(JSON.stringify({ incompatible: 10008, rowsExamined: examined, candidateMs: ms,
    selectionMs, vainPreparations: prepared.filter(id => id !== compatible).length }));
  assert.ok(examined > 0 && examined <= 10009, "at most one pass through the waiting rows");
  assert.deepEqual(prepared, [compatible]);
  assert.equal(Number((await query("SELECT COUNT(*) AS n FROM judge_job_attempt"))[0].n), 1);
});

test(
  "judge clients that build no 32-bit programs leave those tasks to the ones that do, without waiting behind them",
  { skip, timeout: 120000 },
  async t => {
    const database = JSON.parse(fs.readFileSync(configPath, "utf8")).services.database;
    assert.match(database.database, /^llmoj_test_judge_queue$/, "Use only the dedicated disposable test database");
    const redisService = await startRedis(t);
    const ds = new DataSource({
      ...database,
      entities: [JudgeJobEntity, JudgeJobAttemptEntity],
      synchronize: false,
      logging: false
    });
    await ds.initialize();
    assert.equal((await ds.query("SHOW TABLES")).length, 0, "Test database must be empty; no table is removed");
    t.after(async () => {
      for (const table of ["judge_job", "judge_job_attempt"]) await ds.query(`DROP TABLE IF EXISTS \`${table}\``);
      await ds.destroy();
    });
    await ds.synchronize();

    const tasks = fakeTaskService(ds);
    // Each task's programs: the submission's architecture, and for some a 32-bit checker
    const programs = new Map();
    const program = m => ({ language: "cpp", code: "", compileAndRunOptions: { compiler: "g++", std: "c++17", O: "2", m } });
    tasks.prepare = taskId => {
      const { m, checker } = programs.get(taskId);
      return {
        taskId,
        type: "Submission",
        priorityType: 1,
        priority: 1,
        extraInfo: {
          submissionContent: program(m),
          judgeInfo: checker ? { checker: { type: "custom", interface: "testlib", ...program(checker) } } : {}
        }
      };
    };
    const metric = metrics();
    const queue = new JudgeQueueService(ds, redisService, metric);
    queue.registerTaskType("Submission", tasks);
    await queue.onModuleInit();
    await queue.onApplicationBootstrap();
    t.after(() => queue.onModuleDestroy());
    const names = new Map();
    let priority = 1;
    const add = async (name, m, checker) => {
      const taskId = crypto.randomUUID();
      programs.set(taskId, { m, checker });
      names.set(taskId, name);
      tasks.active.set(taskId, priority);
      await queue.enqueue(taskId, "Submission", (priority += 1e-6));
      return taskId;
    };
    const arm = { connectionId: "socket-arm", judgeClientId: 1 };
    const x86 = { connectionId: "socket-x86", judgeClientId: 2 };
    const next = async (owner, options) => {
      const claimed = await queue.claim(owner, ["Submission"], options);
      return claimed && names.get(claimed.task.taskId);
    };
    const incompatible = async () =>
      Number(
        (await ds.query("SELECT COUNT(*) AS count FROM judge_job_attempt WHERE outcome = 'Incompatible'"))[0].count
      );

    // More 32-bit tasks than one claim reads ahead of the 64-bit ones, one 64-bit with a 32-bit checker
    const thirtyTwo = [];
    for (let i = 0; i < 12; i++) thirtyTwo.push(await add(`32-${i}`, "32"));
    await add("64-checker-32", "64", "32");
    await add("64-a", "64");
    await add("64-b", "64");
    const skip = { skipRequirements: ["32"] };
    assert.equal(await next(arm, skip), "64-a");
    // Each was leased once, seen to need 32 bits and queued again at once, not as an interruption
    assert.equal(await incompatible(), 13);
    for (const taskId of thirtyTwo) {
      const [row] = await ds.query("SELECT state, fence, unfinishedLeases, leaseOwner, requirements FROM judge_job WHERE taskId = ?", [
        taskId
      ]);
      assert.deepEqual(
        [row.state, Number(row.fence), Number(row.unfinishedLeases), row.leaseOwner, row.requirements],
        ["Queued", 1, 0, null, "32"]
      );
    }
    assert.equal(metric.observed.length, 1, "queue time is observed only for the task that was sent");
    // Known now: not leased again
    assert.equal(await next(arm, skip), "64-b");
    assert.equal(await next(arm, skip), null);
    assert.equal(await incompatible(), 13);

    // An x86-64 judge client takes them in order; with no judge client that builds them, any judge client does
    const durable = async () => Number((await ds.query("SELECT COUNT(*) AS n FROM judge_job WHERE requirements='32'"))[0].n);
    assert.equal(await durable(), 13);
    assert.equal(await next(x86), "32-0");
    assert.equal(await next(x86, {}), "32-1");
    assert.equal(await next(arm), "32-2");
    assert.equal(await incompatible(), 13);
    // A lease by another backend cannot erase the requirements of a pinned task.
    assert.equal(await durable(), 13);
    await queue.release(thirtyTwo[0], 2, x86.connectionId, "Disconnected");
    assert.equal(await next(arm, skip), null);
    assert.equal(await next(x86), "32-0");
    assert.equal(await incompatible(), 13);
  }
);

test("AI requirements route before leasing, with fenced rediscovery for older queued requests", async t => {
  const { aiRequirements, skippedAiRequirements } = require("./ai-requirements.ts");
  const { AI_RUNNER_CAPABILITIES } = require("@libreoj/judge-protocol");
  const { queue, add, job, stats, prepared, backend } = waitingJobs(t);
  const request = { dataset: {}, buildReceipts: {}, verification: { developmentCases: 16 },
    profiles: {roles: {generator: {wholeProgram:true}, validator: {wholeProgram:true}}}, selfEvalProbe: 1,
    sharedQualification: 1, holdoutExclusion: {} };
  const required = aiRequirements(request).sort();
  assert.deepEqual(required, ["buildReceipts","datasetSeeds","filteredQualification","holdoutExclusion",
    "protectedSamples","selfEvalProbe","sharedQualification","verificationReceipts","wholeProgram"].map(k => "ai:"+k+":1"));
  assert.ok(("32," + required.join(",")).length <= 255);
  add("known", 4, 0, required.join(","), "AiExecution");
  const claim = (q, caps) => q.claim({connectionId:"peer",judgeClientId:1},["AiExecution"],
    { skipRequirements: skippedAiRequirements(caps) });
  for (const name of required)
    assert.equal(await claim(queue, {...AI_RUNNER_CAPABILITIES,[name.split(":")[1]]:undefined}),null);
  assert.equal(stats.leases,0);
  add("carried",4,1,null,"AiExecution");
  queue.taskServices.set("AiExecution", {
    getTaskToBeSentToJudgeByTaskId: async (taskId,priority) => ({type:"AiExecution",taskId,priority,priorityType:4,
      extraInfo:{request:taskId==="legacy"?{}:request,resultBundle:1}})
  });
  assert.equal(await claim(queue,{}),null);
  assert.equal(job("carried").requirements,required.join(","));
  assert.equal(await claim(backend(),{}),null);
  assert.equal(stats.leases,1);
  assert.equal(prepared.size,0);
  add("legacy",4,2,null,"AiExecution");
  assert.deepEqual((await claim(queue,{})).task.extraInfo,{request:{}});
  assert.equal((await claim(queue,AI_RUNNER_CAPABILITIES)).task.taskId,"known");
  assert.equal((await claim(queue,AI_RUNNER_CAPABILITIES)).task.taskId,"carried");
});

test("a fully featured seeded final fits the queue and skips every incompatible worker", async t => {
  const { aiRequirements, requiredAiFeatures, skippedAiRequirements } = require("./ai-requirements.ts");
  const { AI_RUNNER_CAPABILITIES } = require("@libreoj/judge-protocol");
  const { queue, add, stats } = waitingJobs(t);
  const request = {
    dataset: {},
    buildReceipts: {},
    verification: { official: 1, targetMeanings: 1, developmentCases: 16 },
    quality: { smallGeneratorSearch: 1 },
    checkerCode: "custom",
    profiles: { subtaskLimits: [{timeLimitMs:500,memoryLimitMiB:64}], roles: { generator: { wholeProgram: true } } },
    selfEvalProbe: 1,
    sharedQualification: 1,
    holdoutExclusion: {}
  };
  const required = aiRequirements(request);
  assert.ok(("32," + required.join(",")).length <= 255);
  assert(required.includes("ai:smallGeneratorSearch:1"));
  assert(required.includes("ai:targetMeanings:1"));
  add("final", 4, 0, required.join(","), "AiExecution");
  queue.taskServices.set("AiExecution", {
    getTaskToBeSentToJudgeByTaskId: async taskId => ({ type: "AiExecution", taskId, extraInfo: { request } })
  });
  const claim = caps =>
    queue.claim({ connectionId: "peer", judgeClientId: 1 }, ["AiExecution"], {
      skipRequirements: skippedAiRequirements(caps)
    });
  for (const key of requiredAiFeatures(request))
    assert.equal(await claim({ ...AI_RUNNER_CAPABILITIES, [key]: undefined }), null, key);
  assert.equal(stats.leases, 0);
  assert.equal((await claim(AI_RUNNER_CAPABILITIES)).task.taskId, "final");
});

test("only a judge supporting case values may prepare a seeded prediction set, including a legacy row", async t => {
  const { queue, add, job, stats } = waitingJobs(t);
  const type = "SelfEvalPrepare";
  queue.registerTaskType(type, {
    async getTaskToBeSentToJudgeByTaskId(taskId, priority) {
      const selfEval = taskId === "manual" ? {} : { caseValueVersion: 1 };
      return { taskId, type, priority, priorityType: 2, extraInfo: { judgeInfo: { selfEval } } };
    }
  });
  const claim = skipRequirements => queue.claim({ connectionId: "predict", judgeClientId: 7 }, [type], { skipRequirements });
  const skip = ["ai:datasetSeeds:1"];
  add("current", 2, 1, skip[0], type);
  assert.equal(await claim(skip), null);
  assert.equal(stats.leases, 0);
  add("missing", 2, 2, null, type);
  assert.equal(await claim(skip), null);
  assert.equal(job("missing").requirements, skip[0]);
  assert.equal(job("missing").unfinishedLeases, 0);
  add("manual", 2, 3, null, type);
  assert.equal((await claim(skip)).task.taskId, "manual");
  assert.equal((await claim([])).task.taskId, "current");
  assert.equal((await claim([])).task.taskId, "missing");
});

test("expired preparations cannot renew and stale expiry never requeues or fails a changed deadline", async t => {
  const { queue, rows, add, job, advance } = waitingJobs(t);
  const db = new DataSource({ type: "mariadb", database: "queue_expiration", entities: [JudgeJobEntity] });
  await db.buildMetadatas();
  const runner = db.createQueryRunner();
  runner.query = async (sql, args) => {
    const update = sql.replace("NOW(3) + INTERVAL 90 SECOND", "NOW(3) + 90000");
    return { affected: rows.prepare(update).run(...args).changes, records: [] };
  };
  queue.connection.createQueryBuilder = () => db.createQueryBuilder(runner);
  delete queue.endLease;
  const ended = [], failed = [], leases = [];
  queue.endAttempt = async (_, taskId) => ended.push(taskId);
  queue.notifyTaskFailed = async taskId => failed.push(taskId);
  rows.exec("ALTER TABLE judge_job ADD COLUMN finishedAt; ALTER TABLE judge_job ADD COLUMN lastError");
  queue.recoverActiveTasks = queue.deleteOldJobs = async () => {};
  for (const taskId of ["requeue", "fail", "expired", "alive"]) {
    add(taskId, 1, 1);
    const owner = { connectionId: "one", judgeClientId: 1 };
    const lease = await queue.select(owner, ["Submission"]);
    assert.equal(lease.job.taskId, taskId);
    leases.push({ taskId, connectionId: owner.connectionId, fence: lease.fence });
  }
  rows.exec("UPDATE judge_job SET unfinishedLeases = 4 WHERE taskId='fail'");
  rows.exec("UPDATE judge_job SET leaseUntil = leaseUntil + 1 WHERE taskId='alive'");
  advance(90000);
  await queue.renewLeases(leases);
  assert.equal(job("alive").leaseUntil, 2180000);
  assert.equal(job("expired").leaseUntil, 2090000);
  const scanned = Promise.withResolvers(), proceed = Promise.withResolvers();
  const query = queue.connection.query;
  queue.connection.query = async (sql, args) => {
    const result = await query(sql, args);
    if (sql.includes("leaseUntil FROM judge_job")) {
      scanned.resolve();
      await proceed.promise;
    }
    return result;
  };
  const reconciliation = queue.reconcile(true);
  await scanned.promise;
  // An older backend could still renew while reconciliation is paused.
  rows.exec("UPDATE judge_job SET leaseUntil = leaseUntil + 500 WHERE taskId IN ('requeue','fail')");
  // The changed deadlines have expired too. Only a new scan may end them.
  advance(501);
  proceed.resolve();
  await reconciliation;
  assert.deepEqual(ended, ["expired"]);
  assert.deepEqual(failed, []);
  assert.deepEqual(["requeue", "fail", "expired", "alive"].map(id => job(id).state), ["Leased", "Leased", "Queued", "Leased"]);
  await queue.reconcile(true);
  assert.deepEqual(failed, ["fail"]);
  assert.deepEqual(["requeue", "fail", "alive"].map(id => job(id).state), ["Queued", "Failed", "Leased"]);
});

test("legacy jobs migrate after all module registrations and before accepting work", async () => {
  const ids = ["Submission", "AiExecution"].map(type => ({ type, taskId: crypto.randomUUID() }));
  const operations = [];
  const redis = Object.assign(new EventEmitter(), {
    subscribe: async () => {}, disconnect() {},
    zrange: async () => ids.flatMap(job => [JSON.stringify(job), "2"]),
    del: async () => operations.push("removed")
  });
  const queue = new JudgeQueueService({}, { getClient: () => redis }, metrics());
  queue.enqueue = async (taskId, type, priority) => operations.push({ type, taskId, priority });
  try {
    await queue.onModuleInit();
    assert.deepEqual(operations, []);
    for (const { type } of ids) queue.registerTaskType(type, {});
    await queue.onApplicationBootstrap();
    assert.deepEqual(operations, [...ids.map(job => ({ ...job, priority: 2 })), "removed"]);
  } finally {
    queue.onModuleDestroy();
  }
});

for (const priority of [0, 1]) test("a committed AI result awaiting worker acknowledgement leaves a consumer for priority " + priority, async t => {
  const { queue, add, job, rows } = waitingJobs(t);
  add("first-ai", 4, 1, null, "AiExecution");
  add("next-ai", 4, 2, null, "AiExecution");
  const workers = waitingConsumers(queue, 0, { consumerThreads: 2, executionSlots: 2, aiCleanupAck: 1 });
  const { client, gateway, sent, consume } = workers;
  const callbacks = new Map();
  client.emit = (name, thread, task, done) => {
    if (name !== "task") return;
    callbacks.set(task.taskId, { thread, done });
    sent.push(task.taskId);
  };
  queue.onTaskProgress = async ({taskId}, lease) => {
    const result = rows.prepare("UPDATE judge_job SET state='Finished' WHERE taskId=? AND state='Leased' AND fence=? AND leaseOwner=?")
      .run(taskId, lease.fence, lease.connectionId);
    return result.changes === 1;
  };
  try {
    consume();
    consume();
    await idle();
    assert.deepEqual(sent, ["first-ai"]);
    // The worker has sent its final frame. It is still cleaning up its files
    // and cannot acknowledge the assignment or start another consume loop.
    const report = () => gateway.onProgress(client, {
      taskMeta: { taskId: "first-ai", type: "AiExecution" },
      progress: { finished: true, status: "Complete", result: {}, files: [] }
    });
    assert.equal(await report(), true);
    assert.equal(job("first-ai").state, "Finished");
    await idle();
    add("official", priority, 3);
    queue.notifyJobsAvailable();
    await idle();
    assert.equal(job("official").state, "Leased");
    assert.equal(job("next-ai").state, "Queued");
    assert.deepEqual(sent, ["first-ai", "official"]);
    assert.equal(callbacks.get("official").thread, 1);
    callbacks.get("first-ai").done();
    await gateway.onConsumeTask(client, 0);
    assert.deepEqual(sent, ["first-ai", "official", "next-ai"]);
    assert.equal(callbacks.get("next-ai").thread, 0);
  } finally {
    await workers.stop();
  }
});

test("a long compile under load leaves a turn for submissions between consecutive AI leases", async t => {
  const { queue, add, rows, advance } = waitingJobs(t);
  const workers = waitingConsumers(queue, 0, { consumerThreads: 2, executionSlots: 2, aiCleanupAck: 1 });
  const { gateway, client } = workers;
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const events = [];
  const leases = [];
  const arrivals = new Map();
  const requests = [];
  let elapsed = 0;
  t.mock.method(performance, "now", () => elapsed);
  const consume = thread => requests.push(gateway.onConsumeTask(client, thread));
  const enqueue = (id, priority) => {
    add(id, priority, elapsed, null, priority === 4 ? "AiExecution" : "Submission");
    rows.prepare("UPDATE judge_job SET availableAt=NOW(3) WHERE taskId=?").run(id);
    arrivals.set(id, elapsed);
    queue.notifyJobsAvailable();
  };
  queue.onTaskProgress = async ({ taskId }, { fence }) =>
    rows.prepare("UPDATE judge_job SET state='Finished' WHERE taskId=? AND fence=?").run(taskId, fence).changes === 1;
  client.emit = (name, thread, task, ack) => {
    if (name !== "task") return;
    const { taskId, type } = task;
    const ai = type === "AiExecution";
    leases.push({ taskId, at: elapsed, wait: elapsed - arrivals.get(taskId) });
    // A single compiler invocation, or grading plus the consumer's final round trip.
    events.push({
      at: elapsed + (ai ? 2700 : 540),
      run: async () => {
        const progress = ai ? { finished: true, status: "Complete" } : { progressType: "Finished" };
        assert.equal(await gateway.onProgress(client, { taskMeta: { taskId, type }, progress }), true);
        ack();
        consume(thread);
      }
    });
  };
  try {
    enqueue("make-a", 4);
    enqueue("make-b", 4);
    consume(0);
    consume(1);
    await idle();
    for (let i = 0; i < 13; i++)
      events.push({ at: 75 + Math.round((6000 * i) / 13), run: () => enqueue(String(i), i % 2) });
    while (events.length) {
      const { at, run } = events.sort((a, b) => a.at - b.at).shift();
      advance(at - elapsed);
      t.mock.timers.tick(at - elapsed);
      elapsed = at;
      await run();
      await idle();
    }
    const ordinary = leases.filter(row => !row.taskId.startsWith("make-"));
    assert.equal(ordinary.length, 13);
    assert.equal(ordinary[6].wait, 0, "the next arrival gets the newly available consumer");
    assert.equal(Math.max(...ordinary.map(row => row.wait)), 392);
    assert.deepEqual(
      leases.filter(row => row.taskId.startsWith("make-")).map(row => row.at),
      [0, 3240]
    );
  } finally {
    await workers.stop();
    await Promise.all(requests);
  }
});

test("a submission turn expires without a new arrival and never delays a canceled worker's replacement", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let elapsed = 0;
  let wall = 1_000_000;
  t.mock.method(performance, "now", () => elapsed);
  t.mock.method(Date, "now", () => wall);
  for (const [duration, canceled, bound, adjustment] of [
    [400, false, 100, -60000],
    [400, false, 100, 60000],
    [5000, false, 1000, 0],
    [5000, true, 0, 0]
  ]) {
    const { queue, add, advance, job } = waitingJobs(t);
    const workers = waitingConsumers(queue, 0, { consumerThreads: 2, executionSlots: 2, aiCleanupAck: 1 });
    const { gateway, client } = workers;
    let ack;
    client.emit = (name, thread, task, done) => {
      if (name === "task" && task.taskId === "first") ack = done;
    };
    queue.onTaskProgress = async () => true;
    queue.acknowledgeStopped = async () => true;
    try {
      add("first", 4, 1, null, "AiExecution");
      add("second", 4, 2, null, "AiExecution");
      await gateway.onConsumeTask(client, 0);
      advance(duration);
      elapsed += duration;
      wall += duration + adjustment;
      t.mock.timers.tick(duration);
      add("delayed", 1, 3);
      await gateway.onConsumeTask(client, 1);
      if (canceled) gateway.onCancelTask("first");
      else
        await gateway.onProgress(client, {
          taskMeta: { taskId: "first", type: "AiExecution" },
          progress: { finished: true, status: "Complete" }
        });
      ack();
      workers.consume();
      await idle();
      if (bound) {
        t.mock.timers.tick(bound - 1);
        await idle();
        assert.equal(job("second").state, "Queued");
        t.mock.timers.tick(1);
        await idle();
      }
      assert.equal(job("second").state, "Leased");
    } finally {
      await workers.stop();
    }
  }
});

test("older judges cannot take linked submissions, cost aggregation or per-group budgets", async t => {
  const { skippedAiRequirements, aiRequirements, linkedSubmission, submissionRequirements } = require("./ai-requirements.ts");
  const { AI_RUNNER_CAPABILITIES } = require("@libreoj/judge-protocol");
  const { queue, add, job } = waitingJobs(t);
  const extraInfo = { problemType:"Interaction",judgeInfo:{grader:{filename:"bridge.cpp"}} };
  const required = aiRequirements({ taskContract:{ linked:{cost:{}} }, profiles:{ subtaskLimits:[{}] } });
  assert(required.includes(linkedSubmission));
  for (const feature of ["groupLimits","linkedCpp","groupCost"]) {
    const old = skippedAiRequirements({...AI_RUNNER_CAPABILITIES,[feature]:undefined});
    assert(old.some(key => required.includes(key)), feature);
  }
  assert.deepEqual(submissionRequirements({ ...extraInfo,problemType:"Communication" }),[]);
  add("linked", 4, 0, null, "Submission");
  queue.taskServices.set("Submission", {
    getTaskToBeSentToJudgeByTaskId: async taskId => ({type:"Submission",taskId,priority:1,priorityType:4,extraInfo})
  });
  const claim = skipRequirements => queue.claim({connectionId:"peer",judgeClientId:1},["Submission"],{skipRequirements});
  assert.equal(await claim([linkedSubmission]), null);
  assert.equal(job("linked").requirements, linkedSubmission);
  assert.equal((await claim([])).task.taskId,"linked");
});
