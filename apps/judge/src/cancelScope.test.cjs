// Review Part III, H09: an AI run's cancellation scope reaches every sandbox it starts, through calls and awaits, and
// its canceled work fails as "canceled", never as a program's verdict.
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");

function load(file, stubs = {}) {
  const loaded = { exports: {} };
  new Function(
    "require",
    "module",
    "exports",
    ts.transpileModule(fs.readFileSync(path.join(__dirname, file), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }
    }).outputText
  )(name => stubs[name] || require(name), loaded, loaded.exports);
  return loaded.exports;
}
const { withCancelScope, currentCancelScope, runInTurn } = load("cancelScope.ts");

test("the scope is the run's in everything it awaits, and no one else's", async () => {
  const scope = { isCanceled: () => false, onCancel: () => () => undefined, error: () => new Error("x") };
  assert.equal(currentCancelScope(), null);
  const seen = await withCancelScope(scope, async () => {
    await new Promise(resolve => setTimeout(resolve, 1));
    const nested = await Promise.all([1, 2].map(async () => currentCancelScope()));
    return [currentCancelScope(), ...nested];
  });
  assert.deepEqual(seen, [scope, scope, scope]);
  assert.equal(currentCancelScope(), null, "outside the run");
  const other = { ...scope };
  const both = await Promise.all([
    withCancelScope(scope, async () => currentCancelScope()),
    withCancelScope(other, async () => currentCancelScope())
  ]);
  assert.equal(both[0], scope);
  assert.equal(both[1], other);
});

test("a canceled run's failure is canceled: its evidence isn't kept and it's no verdict", async () => {
  const aiFailure = load("aiFailure.ts", { "@libreoj/judge-protocol": require("@libreoj/judge-protocol") });
  // As the runner makes it (aiRunner.ts canceledRun)
  const error = aiFailure.describe(new Error("Generation canceled"), { kind: "canceled" });
  // Passed through the places a program's failure passes, it stays canceled
  const described = aiFailure.describe(error, { role: "std", phase: "generate", subject: "case 3" });
  assert.equal(aiFailure.detailsOf(described).kind, "canceled");
  assert.equal(aiFailure.detailsOf(described).verdict, undefined);
});

// A scope the test cancels
function scope() {
  let canceled = false;
  const callbacks = new Set();
  return {
    isCanceled: () => canceled,
    onCancel(callback) {
      if (canceled) {
        callback();
        return () => undefined;
      }
      callbacks.add(callback);
      return () => callbacks.delete(callback);
    },
    error: () => Object.assign(new Error("Generation canceled"), { canceled: true }),
    cancel() {
      canceled = true;
      for (const callback of [...callbacks]) callback();
      callbacks.clear();
    },
    listening: () => callbacks.size
  };
}
const flush = () => new Promise(resolve => setImmediate(resolve));

test("a run canceled while it waits for its turn leaves at once, and its turn does nothing", async () => {
  const Queue = require("promise-queue");
  const queue = new Queue(1);
  const add = run => queue.add(run);
  let finishFirst;
  const first = scope();
  const running = runInTurn(add, first, () => new Promise(resolve => (finishFirst = resolve)));
  const waiting = scope();
  let ran = false;
  const left = runInTurn(add, waiting, async () => {
    ran = true;
  });
  await flush();
  waiting.cancel();
  await assert.rejects(left, error => error.canceled, "out before the first one ends");
  finishFirst("done");
  assert.equal(await running, "done");
  await flush();
  assert.equal(ran, false, "the canceled run never started");
  assert.equal(queue.getQueueLength() + queue.getPendingLength(), 0);
  assert.equal(first.listening() + waiting.listening(), 0, "nothing listens any more");
});

test("a started run ends as its work does, in its scope", async () => {
  const Queue = require("promise-queue");
  const queue = new Queue(1);
  const run = scope();
  let stop;
  const result = runInTurn(
    work => queue.add(work),
    run,
    () =>
      new Promise((resolve, reject) => {
        assert.equal(currentCancelScope(), run, "its programs see the run's scope");
        // As a sandbox does: stopped on cancellation, it rejects with the scope's error
        stop = currentCancelScope().onCancel(() => reject(run.error()));
      })
  );
  await flush();
  run.cancel();
  await assert.rejects(result, error => error.canceled);
  assert.equal(typeof stop, "function");
  // A run already canceled when it asks for a turn never starts
  let started = false;
  await assert.rejects(
    runInTurn(
      work => queue.add(work),
      run,
      async () => {
        started = true;
      }
    ),
    error => error.canceled
  );
  await flush();
  assert.equal(started, false);
});

test("local and queued compilers stop together, reclaim their slots after reaping and never launch waiting work", async t => {
  const { runnerFixture, requestFor, esm } = require("../../backend/src/ai/ai-runner-contract.fixture.cjs");
  const loadWorker = require("./task/ai-execution/ai-execution-worker.fixture.cjs");
  const run = scope();
  const reaped = Promise.withResolvers();
  const started = Promise.withResolvers();
  const waiting = Promise.withResolvers();
  const sandboxes = [];
  let scheduler, directories, modules;
  const { runner, layout, root } = runnerFixture(t, (stubs, directory, _calls, get) => {
    modules = get;
    directories = [0, 1, 2].map(i => path.join(directory, "slot-" + i));
    Object.assign(stubs["./config"].default, {
      taskWorkingDirectories: [...directories],
      maxConcurrentTasks: 3,
      aiExecutionSlots: 2,
      memoryBudget: 2048,
      sandbox: { environments: {} }
    });
    Object.assign(stubs["./utils"], {
      merge: Object.assign,
      safelyJoinPath: path.join,
      async ensureDirectoryEmpty(folder) {
        await fs.promises.rm(folder, { recursive: true, force: true });
        await fs.promises.mkdir(folder, { recursive: true });
      }
    });
    stubs["./posixUtils"].Disposer = class {
      dispose() {}
    };
    stubs["./rpc"] = {};
    stubs["./fsNative"] = {};
    stubs["./safeFile"] = { openBeneathSync: (base, name, flags) => fs.openSync(path.join(base, name), flags) };
    // Keep the real scheduler, task directories, sandbox adapter and stop listeners.
    delete stubs["./taskQueue"];
    delete stubs["./executionScheduler"];
    delete stubs["./sandbox"];
    scheduler = get("taskQueue.ts").executionScheduler;
    const acquire = scheduler.acquire.bind(scheduler);
    scheduler.acquire = (...args) => {
      const slot = acquire(...args);
      if (scheduler.status.waiting) waiting.resolve();
      return slot;
    };
    stubs["./launcherClient"].launcher = () => ({
      async startSandbox(request) {
        assert.equal(request.strategy, "Compiler");
        return {
          stopped: 0,
          stop() {
            this.stopped++;
          },
          waitForStop() {
            sandboxes.push(this);
            if (sandboxes.length === 2) started.resolve();
            return reaped.promise;
          }
        };
      }
    });
  });
  const { CanceledError } = modules("error.ts");
  const worker = loadWorker({
    winston: esm({ error() {}, warn() {} }),
    "../../config": esm({ dataStore: root }),
    "../../rpc": esm({
      isCanceled: run.isCanceled,
      onCancel: (_id, stop) => run.onCancel(stop),
      ensureNotCanceled() {}
    }),
    "../../error": { CanceledError },
    "../../aiRunner": runner,
    "../../file": { ensureFiles: async () => {} },
    "../../utils": { safelyJoinPath: path.join }
  });
  const job = requestFor("generate");
  const admission = i => ({
    jobId: job.jobId,
    operation: "replay",
    operationKey: String(i).repeat(64),
    profiles: job.profiles,
    cases: [],
    buildReceipts: { version: 1, admission: true },
    replay: { role: "std", check: "compile", repeat: 1, programs: { std: job.stdCode + i }, files: {} }
  });
  const launch = request => runner.runGeneration(request, () => {}, run, layout, crypto.randomUUID());
  const active = [
    launch(job),
    worker({ taskId: crypto.randomUUID(), extraInfo: { request: admission(1) }, reportProgressRaw() {} })
  ];
  let settled;
  try {
    await Promise.race([started.promise, ...active]);
    const queued = [launch(admission(2)), launch(admission(3))];
    settled = Promise.allSettled([...active, ...queued]);
    await Promise.race([waiting.promise, ...queued]);
    run.cancel();
    assert.deepEqual(
      sandboxes.map(s => s.stopped),
      [1, 1],
      "both stop messages were sent synchronously"
    );
    assert.equal(scheduler.status.waiting, 0);
    assert.equal(scheduler.status.runningAi, 2, "slots still owned until the launcher returns the mounts");
  } finally {
    reaped.resolve({ status: 3, code: 9, termination: "signaled", time: 1, memory: 1 });
  }
  for (const result of await settled) {
    assert.equal(result.status, "rejected");
    assert(result.reason instanceof CanceledError);
  }
  assert.equal(sandboxes.length, 2);
  assert.equal(run.listening(), 0);
  assert.equal(scheduler.status.freeSlots, 3);
  assert.equal(scheduler.status.freeMemory, 2048);
  for (const dir of [...directories, layout.outputRoot, path.join(root, "ai-work")])
    if (fs.existsSync(dir)) assert.deepEqual(fs.readdirSync(dir), []);
  assert.equal(fs.existsSync(path.join(root, "ai-builds", job.jobId)), false);
});

test("a shared compilation survives one caller leaving and stops when its last caller leaves", async () => {
  const binaries = new Map();
  const { AiBuilds } = load("aiBuilds.ts", {
    "./cancelScope": { withCancelScope, currentCancelScope, runInTurn },
    "./aiProfile": { roleProfile: () => ({}) },
    "./aiTelemetry": load("aiTelemetry.ts"),
    "./aiCheckpoint": {
      buildKey: ({ source }) => source,
      JobBuilds: class {
        take(key) {
          return binaries.get(key);
        }
        keep(key, bytes) {
          binaries.set(key, bytes);
        }
      }
    }
  });
  const request = { jobId: crypto.randomUUID(), profiles: { roles: {} } };
  const original = await AiBuilds.create(request, {});
  const other = await AiBuilds.create(request, {});
  for (const last of ["finish", "cancel"]) {
    const launched = Promise.withResolvers();
    const release = Promise.withResolvers();
    const owner = scope(),
      waiter = scope();
    let stops = 0;
    const first = withCancelScope(owner, () =>
      original.prepare(
        "std",
        last,
        async () => {
          const active = currentCancelScope();
          const off = active.onCancel(() => {
            stops++;
          });
          launched.resolve();
          await release.promise;
          off();
          return Buffer.from("binary");
        },
        () => assert.fail("a canceled caller cannot install the build")
      )
    );
    await launched.promise;
    let installed = false;
    const second = withCancelScope(waiter, () =>
      other.prepare(
        "std",
        last,
        () => assert.fail("the second assignment must reuse the shared compiler"),
        () => {
          installed = true;
        }
      )
    );
    owner.cancel();
    assert.equal(stops, 0);
    if (last === "cancel") {
      waiter.cancel();
      assert.equal(stops, 1);
      await assert.rejects(second, /canceled/);
    }
    release.resolve();
    await assert.rejects(first, /canceled/);
    if (last === "finish") await second;
    assert.equal(installed, last === "finish");
    assert.equal(binaries.has(last), last === "finish");
  }
});
