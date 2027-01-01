/* On a disposable MariaDB database (never a production one): an AI job's programs run on a judge machine through the
 * judge queue and give the job the same result as the local AI runner, with the generated files checked against
 * what the judge reported; and the local runner's socket client. The retry case uses the durable queue. */
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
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
String.prototype.format ||= function format(...args) {
  return require("node:util").format(String(this), ...args);
};
require("@nestjs/common").Logger.overrideLogger(false);
const { DataSource } = require("typeorm");
const { AiVerificationReceiptEntity } = require("./ai-verification-receipt.entity.ts");
const { AiDatasetSeedEntity } = require("./ai-dataset-seed.entity.ts");
const { AiJobEntity } = require("./ai.entity.ts");
const { AiExecutionEntity } = require("./ai-execution.entity.ts");
const { AiExecutionService, aiExecutionBudget } = require("./ai-execution.service.ts");
const { JudgeQueueService } = require("../judge/judge-queue.service.ts");
const { JudgeJobEntity, JudgeJobAttemptEntity } = require("../judge/judge-job.entity.ts");
const { AiJobEventEntity } = require("./observability/ai-job-event.entity.ts");
const { traceWriter } = require("./observability/writer.ts");
const { jobMeasurements } = require("./observability/measurements.ts");
const loadWorker = require("../../../judge/src/task/ai-execution/ai-execution-worker.fixture.cjs");
const { describe } = require("../../../judge/src/aiFailure.ts");
const { keepFailure, profileOf } = require("../../../judge/src/aiEvidence.ts");
const { aiOperationKey } = require("./ai-operation.ts");
const { AiError } = require("./ai.types.ts");
const { withAiRuntime } = require("./ai-runtime.ts");
const { AI_EXECUTION_PROTOCOL_VERSION } = require("@libreoj/judge-protocol");

const configPath = process.env.LLMOJ_OPERATIONS_TEST_DB_CONFIG;
const skip = !configPath && "needs LLMOJ_OPERATIONS_TEST_DB_CONFIG";
const sha256 = data => crypto.createHash("sha256").update(data).digest("hex");
const until = async (condition, what) => {
  // A progress-only update may wait for the slow, jittered fallback poll.
  for (let i = 0; i < (what.includes("progress") ? 700 : 400); i++) {
    const value = await condition();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
};

const localRedis = {
  takeTurn: async () => true,
  getClient: () => ({ on() {}, subscribe: async () => {}, publish: async () => {}, disconnect() {} })
};

async function fixture(t, durableQueue = false, recordEvents = false) {
  const { database } = JSON.parse(fs.readFileSync(configPath, "utf8")).services;
  const entities = durableQueue ? [AiExecutionEntity, JudgeJobEntity, JudgeJobAttemptEntity] : [AiExecutionEntity];
  entities.push(AiVerificationReceiptEntity,AiDatasetSeedEntity,AiJobEntity,
    require("./operation/operation.entity.ts").AiOperationEntity);
  if (recordEvents) entities.push(AiJobEventEntity);
  const ds = new DataSource({ ...database, entities, synchronize: true, dropSchema: true, logging: false });
  await ds.initialize();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "llmoj-ai-execution-"));
  const savedTmp = process.env.TMPDIR;
  process.env.TMPDIR = tmp;
  process.env.LLMOJ_AI_EXECUTION = "judges";
  t.after(async () => {
    if (ds.isInitialized) await ds.destroy();
    fs.rmSync(tmp, { recursive: true, force: true });
    if (savedTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = savedTmp;
    delete process.env.LLMOJ_AI_EXECUTION;
  });
  const objects = new Map();
  const modified = new Map();
  const files = {
    putTemporaryObject: async (name, data) => objects.set(name, Buffer.from(data)),
    readObject: async name => {
      if (!objects.has(name)) throw Object.assign(new Error("Not Found"), { code: "NoSuchKey" });
      return objects.get(name);
    },
    listTemporaryObjects: async prefix =>
      [...objects.keys()]
        .filter(name => name.startsWith(prefix))
        .map(name => ({ name, lastModified: modified.get(name) ?? new Date() })),
    removeTemporaryObjects: async names => names.forEach(name => objects.delete(name)),
    signDownloadLink: async ({ uuid, signFor, expiresSeconds }) => `https://storage.invalid/${uuid}?for=${signFor}&expires=${expiresSeconds}`,
    signJudgeUpload: async (name, size) => ({
      uuid: name,
      method: "POST",
      url: "https://storage.invalid/upload",
      extraFormData: { key: name, size: String(size) },
      fileFieldName: "file"
    }),
    downloadFileToPath: async (name, destination, maximumBytes) => {
      const data = objects.get(name);
      if (!data) throw new Error("The specified key does not exist.");
      if (data.length > maximumBytes) throw new Error("FILE_SIZE_LIMIT");
      fs.writeFileSync(destination, data, { flag: "wx" });
      return data.length;
    }
  };
  // Claims and fences live in MariaDB. This single backend polls for work directly.
  const notifications = { getClient: () => ({ publish: async () => 0 }) };
  const metrics = { histogram: () => ({ observe() {} }), gauge() {} };
  const queue = durableQueue ? new JudgeQueueService(ds, notifications, metrics) : {
    services: new Map(),
    enqueued: [],
    registerTaskType(type, service) {
      this.services.set(type, service);
    },
    enqueue: async (taskId, type, priority) => queue.enqueued.push({ taskId, type, priority }),
    cancel: async (_taskId, manager) => assert.ok(manager.queryRunner.isTransactionActive),
    notifyJobsAvailable() {}
  };
  const gateway = { canceled: [], notifyCancellation: taskId => gateway.canceled.push(taskId) };
  const service = new AiExecutionService(ds, files, queue, gateway, localRedis);
  service.coordinator = { assertJob: async () => {}, assertReplayAccess: async () => {} };
  service.onModuleInit();
  t.after(() => service.onModuleDestroy());
  const row = async taskId => await ds.getRepository(AiExecutionEntity).findOneBy({ taskId });
  return { ds, service, objects, modified, queue, gateway, row, tmp, files, notifications, metrics };
}

const sampleUuids = [crypto.randomUUID(), crypto.randomUUID()];
const request = jobId => ({
  operation: "generate",
  jobId,
  cases: [{ subtask: 1, seed: 7 }],
  makeCode: "int main(){}",
  stdCode: "int main(){}",
  stdTimeLimitMs: 1000,
  sampleFiles: [{ inputFile: "1.in", outputFile: "1.out", inputUuid: sampleUuids[0], outputUuid: sampleUuids[1] }]
});
const complete = (contents, overrides = {}) => ({
  finished: true,
  status: "Complete",
  result: { validation: { samplesPassed: 1, inputsPassed: 1 }, requestHash: "h" },
  files: Object.entries(contents).map(([name, data]) => ({ name, size: Buffer.byteLength(data), sha256: sha256(data) })),
  ...overrides
});

test("generated upload forms sign only the current files in order and retain evidence in the manifest", async () => {
  const taskId = crypto.randomUUID();
  const execution = { taskId, state: "Running", uploads: [] };
  const repo = {
    findOneBy: async () => execution,
    update: async (_where, patch) => Object.assign(execution, patch)
  };
  const signed = [];
  const storage = {
    signJudgeUpload: async (key, size) => {
      signed.push([key, size]);
      return { url: "https://storage.invalid/upload", extraFormData: { key, size: String(size) }, fileFieldName: "file" };
    }
  };
  const service = new AiExecutionService({ getRepository: () => repo }, storage, { registerTaskType() {} });
  const evidence = { name: "0.input", size: 3 };
  const generated = [{ name: "7.out", size: 2 }, { name: "7.in", size: 4 }];
  const prefix = `temporary/ai-execution/${taskId}/`;
  const earlier = await service.signUploads(taskId, [evidence], true);
  assert.deepEqual(earlier.map(target => target.name), [evidence.name]);
  const targets = await service.signUploads(taskId, generated);
  assert.deepEqual(targets.map(target => target.name), generated.map(file => file.name));
  assert.deepEqual(signed, [
    [`${prefix}evidence/0.input`, 3],
    [`${prefix}files/7.out`, 2],
    [`${prefix}files/7.in`, 4]
  ]);
  assert.deepEqual(execution.uploads, [{ name: "evidence/0.input", size: 3 }, ...generated]);
});

test("execution cancellation survives loss of the worker announcement", { skip }, async t => {
  const { ds, service, gateway, row } = await fixture(t, true);
  const jobId = crypto.randomUUID();
  const payload = Buffer.from(JSON.stringify({ ...request(jobId), sampleFiles: [] }));
  const taskId = await service.dispatch(jobId, "b".repeat(64), "generate", payload, []);
  gateway.notifyCancellation = async () => { throw new Error("lost announcement"); };
  await assert.rejects(service.cancelExecution(taskId), /lost announcement/);
  assert.equal((await row(taskId)).state, "Canceled");
  assert.equal((await ds.getRepository(JudgeJobEntity).findOneByOrFail({ taskId })).state, "Canceled");
  await service.removeExecution(taskId);
  assert.equal(await row(taskId), null);
});

test("a fresh backend measures the second queue interval from the durable requeue time", { skip }, async t => {
  const { ds, service, queue, files, notifications, metrics, gateway } = await fixture(t, true, true);
  const jobId = crypto.randomUUID();
  const payload = Buffer.from(JSON.stringify({ ...request(jobId), sampleFiles: [] }));
  const taskId = await service.dispatch(jobId, "a".repeat(64), "generate", payload, []);
  const deliver = async (backend, id) => {
    const assignment = await backend.claim({ connectionId: "worker-" + id, judgeClientId: id }, ["AiExecution"], {
      agingSeconds: 1
    });
    assert.equal(assignment.fence, id);
    assignment.observation.delivered();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(await traceWriter.flush(3000), true);
  };
  const initial = await ds.getRepository(JudgeJobEntity).findOneByOrFail({ taskId });
  await deliver(queue, 1);
  await new Promise(resolve => setTimeout(resolve, 25));
  await queue.release(taskId, 1, "worker-1", "Disconnected");
  const requeued = await ds.getRepository(JudgeJobEntity).findOneByOrFail({ taskId });
  assert.ok(+requeued.availableAt > +initial.availableAt);
  assert.equal(+requeued.createdAt, +initial.createdAt);
  // Select the retry through the aged branch as well as exercising the normal first claim.
  await ds.query("UPDATE judge_job SET createdAt = NOW(3) - INTERVAL 5 MINUTE WHERE taskId=?", [taskId]);
  await ds.destroy();
  const restarted = new DataSource({ ...ds.options, dropSchema: false, synchronize: false });
  await restarted.initialize();
  t.after(() => restarted.destroy());
  const next = new JudgeQueueService(restarted, notifications, metrics);
  const resumed = new AiExecutionService(restarted, files, next, gateway, localRedis);
  resumed.coordinator = { assertJob: async () => {}, assertReplayAccess: async () => {} };
  resumed.onModuleInit();
  t.after(() => resumed.onModuleDestroy());
  // The turns are counted per kind of judge: this one takes AI tasks, on every architecture
  const kind = JSON.stringify([["AiExecution"], [], false]);
  next.agingTurns.set(kind, 4);
  await deliver(next, 2);
  assert.equal(next.agingTurns.get(kind), 0);
  const report = await jobMeasurements(restarted, 1, jobId, { includeSpans: true });
  const intervals = report.spans.filter(span => span.kind === "remoteQueue");
  assert.deepEqual(
    intervals.map(span => [span.leaseFence, span.startedAt]),
    [
      [1, +initial.availableAt],
      [2, +requeued.availableAt]
    ]
  );
  assert.equal(
    report.durationsMs.remoteQueue,
    intervals[0].endedAt - initial.availableAt + (intervals[1].endedAt - requeued.availableAt)
  );
});

test("a disconnect after evidence upload requeues the execution and publishes the retried result once", { skip }, async t => {
  const { ds, service, queue, row, tmp, objects, files } = await fixture(t, true);
  const job = { id: crypto.randomUUID() };
  const firstOwner = { connectionId: "first-connection", judgeClientId: 1 };
  const nextOwner = { connectionId: "next-connection", judgeClientId: 2 };
  const worker = runGeneration => loadWorker({
    winston: { error() {}, warn() {} },
    "../../config": { dataStore: tmp },
    "../../error": { CanceledError: class extends Error {} },
    "../../file": { ensureFiles: async () => {}, hashFileAtPath: async file => sha256(await fs.promises.readFile(file)) },
    "../../rpc": {
      ensureNotCanceled() {},
      isCanceled: () => false,
      requestUploads: ({ taskId, files, evidence }) => queue.signTaskUploads({ taskId, type: "AiExecution" }, files, evidence)
    },
    "../../utils": {
      safelyJoinPath: path.join,
      uploadWithForm: async (form, data) => {
        assert.equal(Number(form.extraFormData.size), data.length);
        await files.putTemporaryObject(form.extraFormData.key, data);
      }
    },
    "../../aiRunner": { validate() {}, runGeneration }
  });
  const stop = new AbortController();
  const running = withAiRuntime({ ownerId: 1, jobId: job.id, signal: stop.signal, record: async () => {} }, () =>
    service.run(job, { ...request(job.id), sampleFiles: [] }, async () => {}, async () => {})
  );
  running.catch(() => {});
  try {
    const first = await until(() => queue.claim(firstOwner), "the first lease");
    const meta = first.task.getMeta();
    const prefix = `temporary/ai-execution/${meta.taskId}/`;
    const put = t.mock.method(files, "putTemporaryObject");
    const failed = worker(async (input, _emit, _cancel, layout) => {
      const error = describe(new Error("Output mismatch"), {
        kind: "solver_disagreement",
        data: { input: Buffer.from("17\n") }
      });
      const limit = { timeLimitMs: 1000, memoryLimitMiB: 64 };
      error.failure = await keepFailure(error, "generate", {
        directory: layout.evidenceDirectory,
        share: async () => {},
        attemptId: layout.attemptId,
        operation: input.operation,
        sourceHashes: { std: sha256(input.stdCode) },
        profile: profileOf({ auxiliary: limit, solution: limit, oracle: limit }, "test-compiler", "tokens"),
        comparison: null
      });
      throw error;
    });
    let undelivered;
    const disconnect = new Error("Judge connection closed");
    await assert.rejects(
      failed({
        ...first.task,
        reportProgressRaw: progress => {
          undelivered = progress;
          throw disconnect;
        }
      }),
      error => error === disconnect
    );
    assert.equal(undelivered.status, "Failed");
    assert.equal(undelivered.message, "AI execution failed");
    const [observation] = undelivered.failure.observations;
    assert.deepEqual(
      observation.artifacts.map(({ name, sha256 }) => [name, sha256]),
      [["0.input", sha256("17\n")]],
      observation.evidenceError
    );
    assert.deepEqual(objects.get(`${prefix}evidence/0.input`), Buffer.from("17\n"));
    const interrupted = await row(meta.taskId);
    assert.deepEqual(interrupted.uploads, [{ name: "evidence/0.input", size: 3 }]);
    assert.equal(interrupted.result, null);
    const counter = completed => ({ finished: false, phase: "generate", completed, total: 20 });
    const oldLease = { ...firstOwner, fence: first.fence };
    assert.equal(await queue.onTaskProgress(meta, oldLease, counter(12)), true);
    await queue.release(meta.taskId, first.fence, firstOwner.connectionId, "Disconnected");

    const retry = await queue.claim(nextOwner);
    assert.equal(retry.task.taskId, meta.taskId);
    assert.equal(retry.fence, first.fence + 1);
    assert.equal(await queue.onTaskProgress(meta, { ...firstOwner, fence: first.fence }, undelivered), false);
    assert.equal(await queue.onTaskProgress(meta, oldLease, counter(19)), false, "the old lease cannot flush late counters");
    const newLease = { ...nextOwner, fence: retry.fence };
    assert.equal(await queue.onTaskProgress(meta, newLease, counter(1)), true);
    assert.equal((await row(meta.taskId)).progress.completed, 12, "a restarted worker cannot move progress backwards");
    assert.equal(await queue.onTaskProgress(meta, newLease, counter(14)), true);
    assert.equal((await row(meta.taskId)).progress.completed, 14);
    const contents = { "7.out": "34\n", "7.in": "17\n" };
    const signed = t.mock.method(queue, "signTaskUploads");
    const succeeded = worker(async (_request, emit, _cancel, layout) => {
      for (const [name, data] of Object.entries(contents)) fs.writeFileSync(path.join(layout.outputRoot, name), data);
      emit({
        type: "complete",
        directory: layout.outputRoot,
        files: Object.keys(contents),
        execution: executionRecord({ attemptId: layout.attemptId })
      });
    });
    const reports = [];
    await succeeded({ ...retry.task, reportProgressRaw: progress => reports.push(progress) });
    assert.equal(reports.length, 1);
    assert.equal(reports[0].status, "Complete", reports[0].message);
    assert.equal(signed.mock.callCount(), 1);
    const retryTargets = await signed.mock.calls[0].result;
    assert.deepEqual(retryTargets.map(target => target.name), Object.keys(contents));
    const lease = { ...nextOwner, fence: retry.fence };
    const finish = t.mock.method(service, "onTaskProgress");
    const download = t.mock.method(files, "downloadFileToPath");
    assert.equal(await queue.onTaskProgress(meta, lease, reports[0]), true);
    assert.equal(await queue.onTaskProgress(meta, lease, reports[0]), true, "the repeated final report is acknowledged");
    assert.equal(finish.mock.callCount(), 1);
    const collected = await running;
    assert.deepEqual(collected.files, Object.keys(contents));
    const downloaded = download.mock.calls.map(call => call.arguments[0]);
    assert.deepEqual(downloaded, collected.files.map(name => `${prefix}files/${name}`));
    assert.deepEqual(
      put.mock.calls.map(call => call.arguments[0]).sort(),
      [`${prefix}evidence/0.input`, ...downloaded].sort(),
      "both attempts together uploaded one copy of each artifact"
    );
    for (const [name, data] of Object.entries(contents))
      assert.equal(fs.readFileSync(path.join(collected.directory, name), "utf8"), data);
    assert.deepEqual((await row(meta.taskId)).uploads.map(file => file.name), ["evidence/0.input", ...collected.files]);
    assert.deepEqual(objects.get(`${prefix}evidence/0.input`), Buffer.from("17\n"), "evidence survives collection");
    const attempts = await ds.getRepository(JudgeJobAttemptEntity).find({ where: { taskId: meta.taskId }, order: { fence: "ASC" } });
    assert.deepEqual(attempts.map(attempt => attempt.outcome), ["Disconnected", "Finished"]);
    await service.acknowledge(job.id);
    assert.equal(await row(meta.taskId), null);
    assert.equal(objects.size, 0);
  } finally {
    stop.abort();
    await running.catch(() => {});
  }
});

test("a job's programs run on a judge machine and give the same result as the local runner", { skip }, async t => {
  const { service, objects, queue, row } = await fixture(t);
  const job = { id: crypto.randomUUID() };
  const progress = [];
  const running = service.run(job, request(job.id), async value => progress.push(value), async () => {});
  const { taskId, type, priority } = await until(() => queue.enqueued[0], "the task");
  assert.equal(type, "AiExecution");
  assert.equal(priority, 4, "after submissions");
  assert.equal(queue.services.get("AiExecution"), service);
  assert.deepEqual(await service.listActiveTasks(), [{ taskId, priority: 4 }]);

  // What the judge machine is sent: the request as the local runner takes it, and the stored sample files
  const task = await service.getTaskToBeSentToJudgeByTaskId(taskId, 4);
  assert.deepEqual(task.extraInfo.request.sampleFiles, [{ inputFile: "1.in", outputFile: "1.out" }]);
  assert.equal(task.extraInfo.request.jobId, job.id);
  // The logical operation it's an attempt of (review Part III, W03), whose key covers the stored sample files
  const key = aiOperationKey(job.id, request(job.id));
  assert.equal(task.extraInfo.request.operationKey, key);
  assert.deepEqual([(await row(taskId)).operationKey, (await row(taskId)).operation], [key, "generate"]);
  assert.deepEqual(task.extraInfo.sampleFiles, [
    { name: "1.in", uuid: sampleUuids[0] },
    { name: "1.out", uuid: sampleUuids[1] }
  ]);
  assert.equal((await row(taskId)).state, "Running");

  assert.equal(await service.onTaskProgress(taskId, { finished: false, phase: "generate", completed: 1, total: 1 }), true);
  await until(() => progress.length, "progress");
  assert.deepEqual(progress, [{ type: "progress", phase: "generate", completed: 1, total: 1 }]);

  // Upload forms only for generated test data, each for its exact size
  for (const refused of [
    [{ name: "../escape", size: 1 }],
    [{ name: "1.in", size: 32 * 1024 * 1024 + 1 }],
    [{ name: "1.out", size: 16 * 1024 * 1024 + 1 }],
    [
      { name: "1.in", size: 1 },
      { name: "1.in", size: 1 }
    ],
    [{ name: "result.json", size: 1 }],
    [{ name: "a/b", size: 1 }],
    []
  ])
    assert.deepEqual(await service.signUploads(taskId, refused), []);
  const targets = await service.signUploads(taskId, [
    { name: "1.in", size: 4 },
    { name: "1.out", size: 2 }
  ]);
  assert.deepEqual(
    targets.map(target => [target.name, target.extraFormData.key, target.extraFormData.size]),
    [
      ["1.in", `temporary/ai-execution/${taskId}/files/1.in`, "4"],
      ["1.out", `temporary/ai-execution/${taskId}/files/1.out`, "2"]
    ]
  );
  objects.set(`temporary/ai-execution/${taskId}/files/1.in`, Buffer.from("1 2\n"));
  objects.set(`temporary/ai-execution/${taskId}/files/1.out`, Buffer.from("3\n"));

  // The result is stored with the job's completion, and the runtime the backend recorded for the judge machine
  let confirmed = 0;
  const result = complete({ "1.in": "1 2\n", "1.out": "3\n" });
  assert.equal(
    await service.onTaskProgress(taskId, result, { confirm: async () => ++confirmed > 0, judgeRuntimeId: 7 }),
    true
  );
  assert.equal(confirmed, 1);
  const message = await running;
  assert.deepEqual(message, {
    validation: { samplesPassed: 1, inputsPassed: 1 },
    requestHash: "h",
    type: "complete",
    directory: service.outputDirectory(job.id),
    files: ["1.in", "1.out"],
    operation: { key, origin: "judge", result: "new", task: taskId, judgeRuntimeId: 7 }
  });
  assert.equal(fs.readFileSync(path.join(message.directory, "1.in"), "utf8"), "1 2\n");
  // Collected, and kept until the job acknowledges it
  assert((await row(taskId)).collectedAt);
  assert.equal([...objects.keys()].filter(name => name.includes(taskId)).length, 3);
  await service.acknowledge(job.id);
  assert.equal(await row(taskId), null);
  assert.equal([...objects.keys()].filter(name => name.includes(taskId)).length, 0);
  assert.equal(fs.existsSync(message.directory), false);
});

test("files that aren't what the judge reported, or that it had no form for, are refused", { skip }, async t => {
  const { service, objects, queue } = await fixture(t);
  for (const [tamper, error] of [
    [objects => objects.set("1.in", "1 3\n"), /INVALID_SANDBOX_FILE/],
    [(objects, result) => result.files.push({ name: "2.in", size: 1, sha256: sha256("x") }), /INVALID_SANDBOX_RESPONSE/],
    [(objects, result) => (result.files[0].sha256 = "nonsense"), /INVALID_SANDBOX_RESPONSE/]
  ]) {
    const job = { id: crypto.randomUUID() };
    const running = service.run(job, request(job.id), async () => {}, async () => {});
    const index = queue.enqueued.length;
    const { taskId } = await until(() => queue.enqueued[index], "the task");
    await service.getTaskToBeSentToJudgeByTaskId(taskId, 4);
    await service.signUploads(taskId, [{ name: "1.in", size: 4 }]);
    const stored = new Map([["1.in", "1 2\n"]]);
    const result = complete({ "1.in": "1 2\n" });
    tamper(stored, result);
    for (const [name, data] of stored) objects.set(`temporary/ai-execution/${taskId}/files/${name}`, Buffer.from(data));
    await service.onTaskProgress(taskId, result, { confirm: async () => true });
    await assert.rejects(running, error);
  }
});

test("failures, cancellation, restarts and obsolete leases", { skip }, async t => {
  const { service, queue, gateway, row } = await fixture(t);
  const start = async (job, checkJob = async () => {}) => {
    const index = queue.enqueued.length;
    const running = service.run(job, request(job.id), async () => {}, checkJob);
    running.catch(() => null);
    const { taskId } = await until(() => queue.enqueued[index], "the task");
    return { running, taskId };
  };

  // The program under test failed: as from the local runner
  let job = { id: crypto.randomUUID() };
  let { running, taskId } = await start(job);
  await service.onTaskProgress(
    taskId,
    { finished: true, status: "Failed", message: "Reference solution failed sample 1", candidateFailure: true },
    { confirm: async () => true }
  );
  await assert.rejects(running, error => {
    assert.equal(error.code, "SANDBOX_GENERATION_FAILED");
    assert.equal(error.message, "SANDBOX_GENERATION_FAILED");
    assert.equal(error.candidateFailure, true);
    return true;
  });

  // A result the judge client no longer holds the lease for is ignored
  job = { id: crypto.randomUUID() };
  ({ running, taskId } = await start(job));
  assert.equal(await service.onTaskProgress(taskId, complete({}), { confirm: async () => false }), false);
  assert.equal((await row(taskId)).state, "Queued");

  // An invalid result counts as a failure
  assert.equal(await service.onTaskProgress(taskId, { finished: true, status: "Weird" }, { confirm: async () => true }), true);
  await assert.rejects(running, /SANDBOX_GENERATION_FAILED: The judge machine sent an invalid result/);

  // The queue gave up on it
  job = { id: crypto.randomUUID() };
  ({ running, taskId } = await start(job));
  await service.onTaskFailed(taskId, "Judging was interrupted 5 times");
  await assert.rejects(running, /Judging was interrupted 5 times/);

  // The job is canceled: so is its run, also on the judge machine
  job = { id: crypto.randomUUID() };
  let canceled = false;
  ({ running, taskId } = await start(job, async () => {
    if (canceled) throw new Error("JOB_CANCELLED");
  }));
  canceled = true;
  await assert.rejects(running, /JOB_CANCELLED/);
  assert.equal((await row(taskId)).state, "Canceled");
  assert(gateway.canceled.includes(taskId));
  assert.equal(await service.getTaskToBeSentToJudgeByTaskId(taskId, 4), null, "not sent any more");
  assert.equal(await service.onTaskProgress(taskId, { finished: false, phase: "generate" }), false);

  // Review Part III, H09: the job's cancellation (its AbortSignal) cancels its run on the judge machine at once, not at
  // the next poll of the run
  job = { id: crypto.randomUUID() };
  const controller = new AbortController();
  const index = queue.enqueued.length;
  const aborted = withAiRuntime({ ownerId: 1, jobId: job.id, signal: controller.signal, record: async () => {} }, () =>
    service.run(job, request(job.id), async () => {}, async () => {})
  );
  aborted.catch(() => null);
  ({ taskId } = await until(() => queue.enqueued[index], "the task"));
  // Waiting between polls
  await new Promise(resolve => setTimeout(resolve, 100));
  const abortedAt = Date.now();
  controller.abort();
  await assert.rejects(aborted, /JOB_CANCELLED/);
  assert(gateway.canceled.includes(taskId), "canceled on the judge machine");
  assert(Date.now() - abortedAt < 400, `within a poll interval (${Date.now() - abortedAt} ms)`);
  assert.equal((await row(taskId)).state, "Canceled");

  // A job that stops waiting because another backend runs it now leaves its run to it
  job = { id: crypto.randomUUID() };
  let lost = false;
  const first = await start(job, async () => {
    if (lost) throw new AiError("JOB_LEASE_LOST");
  });
  lost = true;
  await assert.rejects(first.running, /JOB_LEASE_LOST/);
  assert.equal((await row(first.taskId)).state, "Queued", "not canceled");
  await service.release(job.id);
  assert.equal((await row(first.taskId)).state, "Canceled", "a job that stops without publishing stops its runs");
});

test("old runs and the objects nothing refers to are cleaned up", { skip }, async t => {
  const { ds, service, objects, modified, gateway, row } = await fixture(t);
  const repository = ds.getRepository(AiExecutionEntity);
  const hour = 60 * 60 * 1000;
  const now = Date.now();
  const add = async (taskId, state, createdAgo, finishedAgo) =>
    await repository.insert({
      taskId,
      jobId: crypto.randomUUID(),
      state,
      sampleFiles: [],
      createdAt: new Date(now - createdAgo),
      finishedAt: finishedAgo == null ? null : new Date(now - finishedAgo)
    });
  const [stale, active, oldFinished, recentFinished, keptComplete, oldComplete] = Array.from({ length: 6 }, () =>
    crypto.randomUUID()
  );
  await add(stale, "Running", 6 * hour);
  await add(active, "Running", hour);
  await add(oldFinished, "Canceled", 3 * hour, 2 * hour);
  await add(recentFinished, "Failed", hour, 0.5 * hour);
  // A completed run stays for its job to collect again, for a day
  await add(keptComplete, "Complete", 3 * hour, 2 * hour);
  await add(oldComplete, "Complete", 26 * hour, 25 * hour);
  const orphanOld = `temporary/ai-execution/${crypto.randomUUID()}/request.json`;
  const orphanNew = `temporary/ai-execution/${crypto.randomUUID()}/request.json`;
  for (const [name, age] of [
    [orphanOld, 2 * hour],
    [orphanNew, 0],
    [`temporary/ai-execution/${active}/request.json`, 2 * hour],
    [`temporary/ai-execution/${oldFinished}/1.in`, 2 * hour]
  ]) {
    objects.set(name, Buffer.from("x"));
    modified.set(name, new Date(now - age));
  }
  await service.sweep(now);
  assert.equal((await row(stale)).state, "Canceled");
  assert.deepEqual(gateway.canceled, [stale]);
  assert.equal((await row(active)).state, "Running");
  assert.equal(await row(oldFinished), null);
  assert(await row(recentFinished));
  assert(await row(keptComplete));
  assert.equal(await row(oldComplete), null);
  assert.deepEqual([...objects.keys()].sort(), [orphanNew, `temporary/ai-execution/${active}/request.json`].sort());
});

// Execution metadata reported by a judge using the current AI contract.
const executionRecord = (overrides = {}) => ({
  contract: AI_EXECUTION_PROTOCOL_VERSION,
  qualityPolicy: require("@libreoj/judge-protocol").AI_QUALITY_POLICY_VERSION,
  receiptVersion: require("@libreoj/judge-protocol").AI_RECEIPT_VERSION,
  attemptId: crypto.randomUUID(),
  runtime: { judgeProgram: "a".repeat(64), sandboxImage: "bbe9c69b2027", arch: "x64" },
  startedAt: new Date().toISOString(),
  finishedAt: new Date().toISOString(),
  reuse: { builds: 0, inputs: 0 },
  ...overrides
});

test(
  "a job that restarts waits for its run again or collects its completed result, and never another operation's",
  { skip },
  async t => {
    const { service, objects, queue, gateway, row } = await fixture(t);
    const job = { id: crypto.randomUUID() };
    // Before the restart: the run is on a judge machine, and its backend stops waiting
    let stopped = false;
    const first = service.run(
      job,
      request(job.id),
      async () => {},
      async () => {
        if (stopped) throw new AiError("JOB_LEASE_LOST");
      }
    );
    const { taskId } = await until(() => queue.enqueued[0], "the task");
    await service.getTaskToBeSentToJudgeByTaskId(taskId, 4);
    stopped = true;
    await assert.rejects(first, /JOB_LEASE_LOST/);

    // After it, the same operation waits for the same run: no new task
    const progress = [];
    const second = service.run(job, request(job.id), async value => progress.push(value), async () => {});
    await service.onTaskProgress(taskId, { finished: false, phase: "generate", completed: 1, total: 1 });
    await until(() => progress.length, "the same run's progress");
    await service.signUploads(taskId, [
      { name: "1.in", size: 4 },
      { name: "1.out", size: 2 }
    ]);
    objects.set(`temporary/ai-execution/${taskId}/files/1.in`, Buffer.from("1 2\n"));
    objects.set(`temporary/ai-execution/${taskId}/files/1.out`, Buffer.from("3\n"));
    const made = complete({ "1.in": "1 2\n", "1.out": "3\n" });
    made.result.execution = executionRecord();
    await service.onTaskProgress(taskId, made, { confirm: async () => true });
    const resumed = await second;
    assert.deepEqual([resumed.operation.result, resumed.operation.task], ["resumed", taskId]);
    assert.equal(queue.enqueued.length, 1);

    // The job stops before it publishes (it restarts again, or its publication fails): its completed result stays,
    // and the same operation collects it again instead of making new test data
    await service.release(job.id);
    assert.equal((await row(taskId)).state, "Complete");
    const again = await service.run(job, request(job.id), async () => {}, async () => {});
    assert.equal(again.operation.result, "collected-again");
    assert.deepEqual(again.execution, made.result.execution);
    assert.equal(fs.readFileSync(path.join(again.directory, "1.in"), "utf8"), "1 2\n");
    assert.equal(queue.enqueued.length, 1, "not made again");

    // Another operation of the job (e.g. a retry with a new reference solution) never takes it: it's removed
    const other = service.run(job, { ...request(job.id), stdCode: "int main(){return 1;}" }, async () => {}, async () => {});
    other.catch(() => {});
    const next = await until(() => queue.enqueued[1], "a new task");
    assert.equal(await row(taskId), null);
    assert.equal([...objects.keys()].filter(name => name.includes(taskId)).length, 0);
    // And back: the other operation's unfinished run is stopped, not attached to
    const back = service.run(job, request(job.id), async () => {}, async () => {});
    back.catch(() => {});
    await until(() => queue.enqueued[2], "another new task");
    assert.equal((await row(next.taskId)).state, "Canceled");
    assert(gateway.canceled.includes(next.taskId));
    // A canceled job keeps nothing
    await service.discard(job.id);
    await assert.rejects(back, /SANDBOX_DISCONNECTED/);
    assert.equal((await service.workflowRuns(job.id)).length, 0);
  }
);

test("a result made under an older contract, or a run from before logical operations, is never collected", { skip }, async t => {
  const { ds, service, queue, gateway, row } = await fixture(t);
  const job = { id: crypto.randomUUID() };
  const repository = ds.getRepository(AiExecutionEntity);
  const [older, legacy] = [crypto.randomUUID(), crypto.randomUUID()];
  const now = new Date();
  await repository.insert({
    taskId: older,
    jobId: job.id,
    state: "Complete",
    sampleFiles: [],
    result: { ...complete({}), result: { execution: executionRecord({ contract: AI_EXECUTION_PROTOCOL_VERSION - 1 }) } },
    createdAt: now,
    finishedAt: now,
    operationKey: aiOperationKey(job.id, request(job.id)),
    operation: "generate"
  });
  await repository.insert({ taskId: legacy, jobId: job.id, state: "Running", sampleFiles: [], createdAt: now });
  const running = service.run(job, request(job.id), async () => {}, async () => {});
  running.catch(() => {});
  await until(() => queue.enqueued[0], "a new task");
  assert.equal(await row(older), null);
  assert.equal((await row(legacy)).state, "Canceled");
  assert(gateway.canceled.includes(legacy));
  await service.discard(job.id);
});

test("a replay runs on a judge machine beside the job's runs, with links to the kept files signed when it's sent", { skip }, async t => {
  const { service, queue, row, objects, gateway } = await fixture(t);
  const job = { id: crypto.randomUUID() };
  const transfers = [
    { name: "replay.input", object: "temporary/ai-evidence/x/input", size: 4, sha256: "a".repeat(64) },
    { name: "replay.expected", object: "temporary/ai-evidence/x/expected", size: 2, sha256: "b".repeat(64) }
  ];
  const replayRequest = {
    operation: "replay",
    jobId: job.id,
    stdTimeLimitMs: 1000,
    replay: {
      check: "compare",
      role: "std",
      against: "expected",
      files: { input: "replay.input", expected: "replay.expected" },
      repeat: 3,
      programs: { std: "int main(){}" }
    }
  };
  const runs = [
    { outcome: "failed", kind: "solver_disagreement", verdict: "WA", summary: "" },
    { outcome: "failed", kind: "solver_disagreement", verdict: "WA", summary: "" },
    { outcome: "failed", kind: "solver_disagreement", verdict: "WA", summary: "" }
  ];
  const replaying = service.replay(job, replayRequest, transfers);
  const { taskId } = await until(() => queue.enqueued[0], "the replay");
  assert.equal((await row(taskId)).operation, "replay");
  const sign=t.mock.method(service.fileService,"signDownloadLink");
  let read=false;
  service.coordinator={assertReplayAccess:async id=>{
    assert.equal(id,job.id);
    if(!read) throw new Error("PERMISSION_DENIED");
  }};
  await assert.rejects(service.getTaskToBeSentToJudgeByTaskId(taskId,4),/PERMISSION_DENIED/);
  assert.equal(sign.mock.callCount(),0);
  assert.equal((await row(taskId)).state,"Queued");
  read=true;
  const task = await service.getTaskToBeSentToJudgeByTaskId(taskId, 4);
  assert.deepEqual(task.extraInfo.request.cases, []);
  assert.deepEqual(task.extraInfo.transfers, [
    { name: "replay.input", size: 4, sha256: "a".repeat(64), url: "https://storage.invalid/temporary/ai-evidence/x/input?for=Judge&expires=21600" },
    { name: "replay.expected", size: 2, sha256: "b".repeat(64), url: "https://storage.invalid/temporary/ai-evidence/x/expected?for=Judge&expires=21600" }
  ]);
  // The job's own run doesn't stop it
  const own = service.run(job, request(job.id), async () => {}, async () => {});
  own.catch(() => {});
  await until(() => queue.enqueued[1], "the job's run");
  assert.equal((await row(taskId)).state, "Running");
  await service.onTaskProgress(
    taskId,
    { finished: true, status: "Complete", result: { replay: { runs }, execution: executionRecord() }, files: [] },
    { confirm: async () => true, judgeRuntimeId: 3 }
  );
  const message = await replaying;
  assert.deepEqual(message.replay.runs, runs);
  assert.deepEqual(
    [message.operation.origin, message.operation.result, message.operation.task, message.operation.judgeRuntimeId],
    ["judge", "new", taskId, 3]
  );
  assert.equal(await row(taskId), null, "a replay leaves nothing");
  assert.equal([...objects.keys()].filter(name => name.includes(taskId)).length, 0);
  // A replay that fails itself
  const failing = service.replay(job, replayRequest, transfers);
  const failed = await until(() => queue.enqueued[2], "another replay");
  await service.onTaskFailed(failed.taskId, "Judging was interrupted 5 times");
  await assert.rejects(failing, /Judging was interrupted 5 times/);
  assert.equal(await row(failed.taskId), null);
  // Review Part III, H09: the job's own replay (testing a repair) is cancelled with the job, at once
  const controller = new AbortController();
  const cancelled = withAiRuntime({ ownerId: 1, jobId: job.id, signal: controller.signal, record: async () => {} }, () =>
    service.replay(job, replayRequest, transfers)
  );
  cancelled.catch(() => null);
  const waiting = await until(() => queue.enqueued[3], "the job's replay");
  await new Promise(resolve => setTimeout(resolve, 100));
  const abortedAt = Date.now();
  controller.abort();
  await assert.rejects(cancelled, /JOB_CANCELLED/);
  assert(gateway.canceled.includes(waiting.taskId), "canceled on the judge machine");
  assert(Date.now() - abortedAt < 400, `within a poll interval (${Date.now() - abortedAt} ms)`);
  assert.equal(await row(waiting.taskId), null, "and removed");
  await service.discard(job.id);
});

test("the local runner is used where it is; each job keeps its mode until it's cleaned up", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llmoj-ai-runner-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const socketPath = path.join(directory, "ai-runner.sock");
  process.env.HYHOJ_AI_RUNNER_SOCKET = socketPath;
  t.after(() => delete process.env.HYHOJ_AI_RUNNER_SOCKET);
  const service = Object.create(AiExecutionService.prototype);
  Object.assign(service, { modes: new Map() });
  assert.equal(service.mode("a"), "judges", "no local runner");
  const received = [];
  let reply = request => [
    { type: "progress", phase: "compile-make", completed: 0, total: 1 },
    { type: "complete", directory: "/opt/LLMOJ/data/ai-generated/b", files: ["1.in", "1.out"], requestHash: request.jobId }
  ];
  const protocol = require("@libreoj/judge-protocol");
  let announced = protocol.AI_RUNNER_CAPABILITIES;
  const server = net.createServer(socket => {
      socket.write(JSON.stringify({ type: "capabilities", protocolVersion: protocol.AI_EXECUTION_PROTOCOL_VERSION,
        aiCapabilities: announced, aiQualityPolicyVersions: [protocol.AI_QUALITY_POLICY_VERSION], aiReceiptVersions: [protocol.AI_RECEIPT_VERSION] }) + "\n");
    let buffer = "";
    socket.on("data", chunk => {
      buffer += chunk;
      if (!buffer.includes("\n")) return;
      const message = JSON.parse(buffer.slice(0, buffer.indexOf("\n")));
      received.push(message);
      for (const line of message.operation === "cleanup" ? [{ type: "complete", cleaned: true }] : reply(message))
        socket.write(`${JSON.stringify(line)}\n`);
      socket.end();
    });
  });
  await new Promise(resolve => server.listen(socketPath, resolve));
  t.after(() => server.close());
  assert.equal(service.mode("a"), "judges", "kept for the job");
  assert.equal(service.mode("b"), "local");
  process.env.LLMOJ_AI_EXECUTION = "judges";
  assert.equal(service.mode("c"), "judges", "chosen explicitly");
  delete process.env.LLMOJ_AI_EXECUTION;
  assert.equal(service.outputDirectory("b"), path.join(process.env.HYHOJ_AI_GENERATED_DIR || "/opt/LLMOJ/data/ai-generated", "b"));

  const progress = [];
  const job = { id: "b" };
  const message = await service.run(
    job,
    { ...request("b"), sampleFiles: [{ inputFile: "1.in", outputFile: "1.out", inputUuid: "x", outputUuid: "y" }] },
    async value => progress.push(value),
    async () => {}
  );
  assert.deepEqual(received[0].sampleFiles, [{ inputFile: "1.in", outputFile: "1.out" }], "only names, as before");
  assert.deepEqual(progress, [{ type: "progress", phase: "compile-make", completed: 0, total: 1 }]);
  assert.deepEqual(message.files, ["1.in", "1.out"]);

  announced = { ...protocol.AI_RUNNER_CAPABILITIES, buildReceipts: undefined };
  await assert.rejects(
    service.run(job, { ...request("b"), buildReceipts: { version: 1 } }, async () => {}, async () => {}),
    error => error.code === "AI_CAPABILITY_UNSUPPORTED"
  );
  assert.equal(received.length, 1, "no unsupported request bytes were sent");

  reply = () => [{ type: "error", message: "Reference solution failed sample 1", candidateFailure: true }];
  await assert.rejects(service.run(job, request("b"), async () => {}, async () => {}), error => {
    assert.equal(error.code, "SANDBOX_GENERATION_FAILED");
    assert.equal(error.candidateFailure, true);
    return true;
  });
  await service.cleanup("b");
  assert.deepEqual(received.at(-1), { operation: "cleanup", jobId: "b" });
  assert.equal(service.modes.has("b"), false);
});

test("a run's time limit follows its number of program runs, as the AI runner's own", () => {
  assert.equal(aiExecutionBudget({ cases: [1, 2], stdTimeLimitMs: 1000 }), 180000 + 2 * 20000);
  assert.equal(aiExecutionBudget({ cases: [1], stdTimeLimitMs: 10000, problemType: "Communication" }), 180000 + 35000);
  assert.equal(aiExecutionBudget({ cases: Array(10000).fill(0), stdTimeLimitMs: 10000 }), 4 * 60 * 60 * 1000);
});

test("for a run on a judge machine, hidden samples are sent as the stored files they are, not downloaded", async () => {
  const { aiServices, bareAiServices } = require("./ai-test-services.cjs");
  const service = bareAiServices();
  const downloads = [];
  Object.assign(service, {
    execution: { mode: () => "judges" },
    db:{manager:{findBy:async()=>[]}},
    problems: {
      getProblemFiles: async () => [
        { filename: "sample.in", uuid: "input-uuid" },
        { filename: "sample.out", uuid: "output-uuid" }
      ]
    },
    files: { getFileSizes: async uuids=>uuids.map(uuid=>uuid.length),
      getContentHashes: async uuids => Object.fromEntries(uuids.map(uuid => [uuid, sha256(uuid)])),
      downloadFileToPath: async (...args) => downloads.push(args) },
    assertJob: async () => ({})
  });
  const job = { id: crypto.randomUUID() };
  const snapshot = hiddenSamples => ({ judgeInfo: { hiddenSamples } });
  const lease = await service.prepareSampleFiles(job, {}, snapshot([{ inputFile: "sample.in", outputFile: "sample.out" }]));
  assert.deepEqual(lease.files, [{ inputFile: "1.in", outputFile: "1.out", inputUuid: "input-uuid", outputUuid: "output-uuid" }]);
  assert.deepEqual(lease.snapshot.hashes, { "1.in": sha256("input-uuid"), "1.out": sha256("output-uuid") });
  await lease.release();
  assert.deepEqual(downloads, []);
  await assert.rejects(
    service.prepareSampleFiles(job, {}, snapshot([{ inputFile: "sample.in", outputFile: "missing.out" }])),
    /HIDDEN_SAMPLE_FILE_MISSING/
  );
  assert.deepEqual(await service.prepareSampleFiles(job, {}, snapshot([])), { files: [] });
});

test("older consumers leave admission for a compatible worker and collection stores immutable receipts", { skip }, async t => {
  const { ds, service, queue } = await fixture(t, true);
  const protocol = require("@libreoj/judge-protocol");
  const { resolveAiProfiles } = require("./ai-judging-contract.ts");
  const { executionReceipts, storeExecutionReceipts } = require("./ai-execution-receipts.ts");
  const jobId = crypto.randomUUID();
  const profiles = resolveAiProfiles({ problemType: "Traditional", judgeInfo: {}, timeLimitMs: 2000, memoryLimitMiB: 256 });
  const source = "int main(){}";
  const replay = {
    operation: "replay", jobId, cases: [], profiles, buildReceipts: { version: 1, admission: true },
    replay: { check: "compile", role: "std", files: {}, repeat: 1, programs: { std: source } }
  };
  const operationKey = aiOperationKey(jobId, { ...replay, transfers: [] });
  const taskId = await service.dispatch(jobId, operationKey, "replay",
    Buffer.from(JSON.stringify({ ...replay, operationKey })), [], []);
  const old = { connectionId: "older-worker", judgeClientId: 1 };
  for (let i = 0; i < 2; i++)
    assert.equal(await queue.claim(old, ["AiExecution"], { skipRequirements: ["ai:buildReceipts:1"] }), null);
  const attempts = await ds.manager.findBy(JudgeJobAttemptEntity, { taskId });
  assert.deepEqual(attempts, []);
  assert.equal((await ds.manager.findOneByOrFail(JudgeJobEntity,{taskId})).requirements,"ai:buildReceipts:1");
  const worker = { connectionId: "current-worker", judgeClientId: 2 };
  const { task, fence } = await queue.claim(worker, ["AiExecution"]);
  assert.equal(task.taskId, taskId);
  assert.equal(task.extraInfo.request.operationKey, operationKey);
  assert.equal(fence, 1);

  const runtime = { judgeProgram: sha256("judge"), sandboxImage: sha256("image"), arch: "x64", environment: sha256("cpu") };
  const testlib = sha256("testlib");
  const subject = protocol.aiBuildSubject(replay, "std", source, runtime, AI_EXECUTION_PROTOCOL_VERSION, testlib);
  const item = { role: "std", key: protocol.aiContractDigest(subject), binary: sha256("binary"), reused: false,
    steps: 1, timeMs: 1.5, memoryBytes: 24000 };
  const result = {
    validation: { profiles: protocol.aiContractDigest(profiles) }, replay: { runs: [{ outcome: "passed", summary: "" }] },
    execution: executionRecord({ runtime, builds: { version: 1, operationKey, testlib, items: [item] },
      work: { freshBuilds: 1, freshSeeds: 0 } })
  };
  const rows = executionReceipts(replay, operationKey, result);
  await storeExecutionReceipts(ds.manager, rows);
  await storeExecutionReceipts(ds.manager, executionReceipts(replay, operationKey, result));
  assert.equal(await ds.manager.countBy(AiVerificationReceiptEntity, { jobId }), 2);
  const lookup = () => ds.manager.findOneByOrFail(AiVerificationReceiptEntity, { jobId, kind: "build", subjectDigest: item.key });
  assert.equal((await lookup()).summary.item.timeMs, 1.5);
  item.timeMs++;
  await assert.rejects(storeExecutionReceipts(ds.manager, executionReceipts(replay, operationKey, result)),
    error => error.code === "INVALID_SANDBOX_RESPONSE");
  assert.equal((await lookup()).summary.item.timeMs, 1.5);
});

test(
  "a shared runner persists check receipts atomically and verifies prior successes from the database",
  { skip },
  async t => {
    const { ds } = await fixture(t, true);
    const { admissionFixture } = require("./ai-runner-contract.fixture.cjs");
    const { job, workflow, qualify, calls } = admissionFixture(t, true);
    workflow.execution.connection = ds;
    const receipts = ds.getRepository(AiVerificationReceiptEntity);
    await qualify([0, 1]);
    const first = calls.events.filter(e => e.type === "complete").at(-1).execution;
    const completed = await receipts.findBy({ jobId: job.id, attemptId: first.attemptId });
    const credits = new Set(completed.filter(row => row.summary.credit).map(row => row.id));
    assert.equal(credits.size, 9 + 64 * 11);
    await qualify([0, 1]);
    const second = calls.events.filter(e => e.type === "complete").at(-1).execution;
    const repeated = await receipts.findBy({ jobId: job.id, attemptId: second.attemptId });
    assert.deepEqual(
      new Set(repeated.filter(row => row.summary.observation).map(row => row.summary.observation)),
      credits
    );
    assert.equal(repeated.filter(row => row.summary.credit).length, 0);
    const { storeExecutionReceipts } = require("./ai-execution-receipts.ts");
    await storeExecutionReceipts(ds.manager, repeated);
    assert.equal(await receipts.countBy({ jobId: job.id }), completed.length + repeated.length);
  }
);

test("concurrent admissions and delivery after restart bind an encrypted row to one fenced revision", { skip }, async t=>{
  const {ds,tmp,service,gateway,objects}=await fixture(t,true);
  const {admitDataset,drawValues}=require("./ai-dataset.ts");
  const {AI_RUNNER_CAPABILITIES}=require("@libreoj/judge-protocol");
  const before=process.env.HYHOJ_AI_STATE_DIR;
  process.env.HYHOJ_AI_STATE_DIR=tmp;
  t.after(()=>{
    if(before===undefined)delete process.env.HYHOJ_AI_STATE_DIR;
    else process.env.HYHOJ_AI_STATE_DIR=before;
  });
  const job={id:crypto.randomUUID(),ownerId:5,status:"running",action:"testdata",runToken:crypto.randomUUID(),
    input:{count:1,features:{datasetSeeds:1}},state:{workflow:{contract:{available:[AI_RUNNER_CAPABILITIES]}}}};
  await ds.manager.insert(AiJobEntity,job);
  const admit=attempt=>admitDataset(ds,attempt,async manager=>{
    const row=await manager.findOneOrFail(AiJobEntity,{where:{id:job.id},lock:{mode:"pessimistic_write"}});
    if(row.runToken!==attempt.runToken)throw new AiError("JOB_LEASE_LOST");
    return {id:row.ownerId};
  });
  await assert.rejects(admit({...job,runToken:crypto.randomUUID()}),/JOB_LEASE_LOST/);
  assert.equal(await ds.manager.count(AiDatasetSeedEntity),0);
  const attempts=[structuredClone(job),structuredClone(job)];
  await Promise.all(attempts.map(admit));
  const restored=await ds.manager.findOneByOrFail(AiJobEntity,{id:job.id});
  assert.deepEqual(attempts.map(a=>a.state.dataset),[restored.state.dataset,restored.state.dataset]);
  assert.equal(await ds.manager.count(AiDatasetSeedEntity),1);
  const wire={...request(job.id),sampleFiles:[],dataset:restored.state.dataset};
  const expected=await drawValues(ds.manager,wire);
  const operationKey=aiOperationKey(job.id,wire);
  const task=await service.dispatch(job.id,operationKey,"generate",Buffer.from(JSON.stringify({...wire,operationKey})),[]);
  assert.equal([...objects.values()].some(data=>data.includes("caseValues")),false);
  assert.equal((await ds.manager.findOneByOrFail(JudgeJobEntity,{taskId:task})).requirements,"ai:datasetSeeds:1");
  gateway.availableAiCapabilities=async()=>[{...AI_RUNNER_CAPABILITIES,datasetSeeds:undefined},AI_RUNNER_CAPABILITIES];
  for(let i=0;i<2;i++){
    const delivery=await service.getTaskToBeSentToJudgeByTaskId(task,4);
    assert.deepEqual(delivery.extraInfo.request.caseValues,expected.caseValues);
  }
  const progress={finished:false,storage:require("@libreoj/judge-protocol").storageCounts(),
    telemetry:{version:1,attemptId:crypto.randomUUID(),startedAt:1,series:[]}};
  progress.storage.download={requests:2,bytes:64};
  for(let i=0;i<2;i++)await ds.transaction(manager=>service.onTaskProgress(task,progress,undefined,manager));
  progress.storage.upload={requests:1,bytes:8};
  assert.equal(await service.onTaskProgress(task,{...progress,finished:true,status:"Failed"}),true);
  const transfers=await ds.manager.findBy(AiVerificationReceiptEntity,{jobId:job.id,kind:"storage"});
  assert.equal(transfers.length,2);
  assert.equal(transfers.reduce((n,t)=>n+t.summary.counts.download.requests,0),2);
  assert.equal(transfers.reduce((n,t)=>n+t.summary.counts.upload.bytes,0),8);
});
