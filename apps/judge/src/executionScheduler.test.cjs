// Admission of execution slots by memory: the reservations of running work never exceed the budget.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");

const loaded = { exports: {} };
new Function(
  "require",
  "module",
  "exports",
  ts.transpileModule(fs.readFileSync(path.join(__dirname, "executionScheduler.ts"), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true }
  }).outputText
)(require, loaded, loaded.exports);
const { ExecutionScheduler, defaultMemoryBudget, defaultAiSlots, DEFAULT_RESERVATION, MAX_BYPASSES, AGING_MS } =
  loaded.exports;

const flush = () => new Promise(resolve => setImmediate(resolve));

// Starts an acquisition and records when it is admitted
function request(scheduler, reservation, log, name) {
  const entry = { name, release: null };
  scheduler.acquire(reservation).then(release => {
    entry.release = release;
    log.push(name);
  });
  return entry;
}

test("work waits until its memory fits the budget, and at most `slots` run", async () => {
  const scheduler = new ExecutionScheduler(3, 1000, 3);
  const log = [];
  const a = request(scheduler, { memory: 600 }, log, "a");
  const b = request(scheduler, { memory: 600 }, log, "b");
  await flush();
  assert.deepEqual(log, ["a"]);
  assert.deepEqual(scheduler.status, {
    slots: 3,
    freeSlots: 2,
    memoryBudget: 1000,
    freeMemory: 400,
    aiSlots: 2,
    runningAi: 0,
    waiting: 1
  });
  a.release();
  await flush();
  assert.deepEqual(log, ["a", "b"]);
  const small = [1, 2, 3].map(i => request(scheduler, { memory: 100 }, log, `small${i}`));
  await flush();
  assert.deepEqual(log, ["a", "b", "small1", "small2"], "three slots in all");
  b.release();
  await flush();
  assert.deepEqual(log.at(-1), "small3");
  small.forEach(entry => entry.release());
  await flush();
  assert.equal(scheduler.status.freeMemory, 1000);
  assert.equal(scheduler.status.freeSlots, 3);
});

test("work larger than the whole budget runs alone, and nothing overtakes it", async () => {
  const scheduler = new ExecutionScheduler(4, 1000);
  const log = [];
  const running = request(scheduler, { memory: 100 }, log, "running");
  const huge = request(scheduler, { memory: 5000 }, log, "huge");
  const later = request(scheduler, { memory: 100 }, log, "later");
  await flush();
  assert.deepEqual(log, ["running"], "a small request behind the large one waits too");
  running.release();
  await flush();
  assert.deepEqual(log, ["running", "huge"]);
  assert.equal(scheduler.status.freeMemory, 0);
  huge.release();
  await flush();
  assert.deepEqual(log, ["running", "huge", "later"]);
  later.release();
});

test("AI work uses at most its share of slots without blocking judging behind it", async () => {
  const scheduler = new ExecutionScheduler(3, 10000, 2);
  const log = [];
  const ai = [1, 2, 3].map(i => request(scheduler, { memory: 100, ai: true }, log, `ai${i}`));
  const judging = request(scheduler, { memory: 100 }, log, "judging");
  await flush();
  assert.deepEqual(log, ["ai1", "ai2", "judging"]);
  assert.equal(scheduler.status.runningAi, 2);
  judging.release();
  await flush();
  assert.deepEqual(log, ["ai1", "ai2", "judging"], "the free slot stays for judging");
  ai[0].release();
  await flush();
  assert.deepEqual(log.at(-1), "ai3");
  ai[1].release();
  ai[2].release();
  ai[2].release();
  await flush();
  assert.equal(scheduler.status.runningAi, 0);
  assert.equal(scheduler.status.freeSlots, 3, "releasing twice frees once");
});

test("defaults: undeclared work reserves the old per-slot estimate; budgets leave room for the host", async () => {
  const scheduler = new ExecutionScheduler(2, 1000);
  const log = [];
  request(scheduler, undefined, log, "undeclared");
  await flush();
  assert.equal(scheduler.status.freeMemory, 1000 - DEFAULT_RESERVATION);
  assert.equal(defaultMemoryBudget(8 * 1024 ** 3), 6451);
  assert.equal(defaultMemoryBudget(3396 * 1024 ** 2), 2374);
  assert.equal(defaultMemoryBudget(256 * 1024 ** 2), DEFAULT_RESERVATION);
  assert.deepEqual([defaultAiSlots(1), defaultAiSlots(2), defaultAiSlots(7)], [1, 1, 6]);
  assert.equal(new ExecutionScheduler(3, 1000, 10).aiSlots, 2);
});

// Review Part III, H09: an AI run's canceled work leaves the queue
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

test("canceled work leaves the queue at once, and what waited behind it goes", async () => {
  const scheduler = new ExecutionScheduler(1, 1000, 1);
  const log = [];
  const running = request(scheduler, { memory: 100, ai: true }, log, "running");
  await flush();
  const run = scope();
  let rejected = null;
  scheduler.acquire({ memory: 100, ai: true }, run).then(
    () => log.push("canceled one admitted"),
    error => (rejected = error)
  );
  request(scheduler, { memory: 100, ai: true }, log, "next");
  await flush();
  assert.equal(scheduler.status.waiting, 2);
  run.cancel();
  await flush();
  assert.equal(rejected?.canceled, true);
  assert.equal(scheduler.status.waiting, 1, "out of the queue before any slot is free");
  running.release();
  await flush();
  assert.deepEqual(log, ["running", "next"]);
});

test("an already canceled scope is never admitted; admitted work stops listening", async () => {
  const scheduler = new ExecutionScheduler(2, 1000, 2);
  const canceled = scope();
  canceled.cancel();
  await assert.rejects(scheduler.acquire({ memory: 100 }, canceled), error => error.canceled);
  assert.equal(scheduler.status.freeSlots, 2);
  assert.equal(scheduler.status.waiting, 0);
  const live = scope();
  const release = await scheduler.acquire({ memory: 100 }, live);
  assert.equal(live.listening(), 0, "the queue no longer listens once it's admitted");
  // Canceling afterwards changes nothing here: the caller releases its slot
  live.cancel();
  assert.equal(scheduler.status.freeSlots, 1);
  release();
  assert.equal(scheduler.status.freeSlots, 2);
});

test("small official work uses the idle slot before an oversized AI request, then AI runs alone", async () => {
  const scheduler = new ExecutionScheduler(2, 1024, 1);
  assert.equal(scheduler.officialMemoryReserve, 512);
  const log = [];
  const first = await scheduler.acquire({ memory: 512 });
  const huge = request(scheduler, { memory: 1024, ai: true }, log, "huge");
  const small = request(scheduler, { memory: 128 }, log, "small");
  await flush();
  assert.deepEqual(log, ["small"]);
  assert.equal(scheduler.status.freeMemory, 384);
  assert.equal(scheduler.status.waiting, 1);
  first();
  await flush();
  assert.deepEqual(log, ["small"]);
  small.release();
  await flush();
  assert.deepEqual(log, ["small", "huge"]);
  assert.equal(scheduler.status.freeMemory, 0);
  assert.equal(scheduler.snapshot().classes.background.exclusiveStarts, 1);
  const later = request(scheduler, { memory: 0 }, log, "later");
  await flush();
  assert.equal(later.release, null, "zero-memory checks also wait during an exclusive execution");
  huge.release();
  await flush();
  later.release();
  assert.equal(scheduler.status.freeMemory, 1024);
});

test("reserve is aggregate across background and AI verification, and only AI usage is charged against its share", async () => {
  const s = new ExecutionScheduler(4, 1024, 4, 384);
  assert.equal(s.aiSlots, 3);
  assert.throws(() => new ExecutionScheduler(2, 1024, 1, 1025), /officialMemoryReserve/);
  const release = await s.acquire({ ai: true, memory: 512 });
  const log = [];
  const next = request(s, { ai: true, workClass: "verification", memory: 129 }, log, "verification");
  const official = request(s, { workClass: "live_contest", memory: 384 }, log, "live");
  await flush();
  assert.deepEqual(log, ["live"]);
  assert.equal(s.snapshot().aiMemoryMiB, 512);
  release();
  await flush();
  assert.deepEqual(log, ["live", "verification"]);
  assert.equal(s.snapshot().aiMemoryMiB, 129);
  const rest = await s.acquire({ ai: true, memory: 511 });
  assert.equal(s.status.freeMemory, 0);
  rest();
  next.release();
  official.release();
  assert.equal(s.snapshot().aiMemoryMiB, 0);
  assert.equal(s.status.freeSlots, 4);
});

test("a steady stream cannot keep either of two waiting AI requests behind more than the maximum bypass", async () => {
  const s = new ExecutionScheduler(2, 1024, 1, 512, () => 0);
  const release = await s.acquire({ memory: 256 });
  const log = [];
  const large = [0, 1].map(i => request(s, { ai: true, memory: 2048 }, log, "large-" + i));
  const waiting = [];
  for (let i = 0; i <= MAX_BYPASSES; i++) {
    const live = request(s, { memory: 128, workClass: "live_contest" }, log, i);
    await flush();
    if (i < MAX_BYPASSES) live.release();
    else waiting.push(live);
  }
  assert.deepEqual(log, Array.from({ length: MAX_BYPASSES }, (_, i) => i));
  assert.equal(s.snapshot().classes.background.bypassed, MAX_BYPASSES);
  assert.equal(s.status.freeSlots, 1);
  release();
  for (const item of large) {
    await flush();
    assert.equal(s.status.freeMemory, 0);
    item.release();
  }
  await flush();
  assert.deepEqual(log.slice(-3), ["large-0", "large-1", MAX_BYPASSES]);
  assert.equal(s.snapshot().classes.background.protectedStarts, 2);
  waiting[0].release();
  assert.equal(s.status.freeMemory, 1024);
});

test("age forces a quiet window before the count limit and canceling a protected head unblocks the queue", async () => {
  for (const cancel of [false, true]) {
    let now = 0;
    const s = new ExecutionScheduler(2, 1024, 1, 512, () => now);
    const first = await s.acquire({ memory: 256 });
    const owner = scope();
    const huge = s.acquire({ memory: 600, ai: true }, owner);
    now = AGING_MS;
    const log = [];
    const live = request(s, { memory: 100, workClass: "live_contest" }, log, "live");
    await flush();
    assert.deepEqual(log, []);
    assert.equal(s.snapshot().classes.background.oldestWaitMs, AGING_MS);
    if (cancel) {
      owner.cancel();
      await assert.rejects(huge, error => error.canceled);
      await flush();
      assert.equal(s.status.freeSlots, 0);
      first();
    } else {
      first();
      const release = await huge;
      assert.equal(s.snapshot().classes.background.waitMs, AGING_MS);
      assert.deepEqual(log, []);
      release();
    }
    await flush();
    assert.deepEqual(log, ["live"]);
    live.release();
    assert.equal(s.status.freeSlots, 2);
  }
});

test("unaged class order and FIFO apply on a single-slot judge with no artificial memory deduction", async () => {
  const s = new ExecutionScheduler(1, 1024);
  assert.equal(s.officialMemoryReserve, 0);
  const release = await s.acquire({ memory: 1 });
  const order = [];
  const classes = ["background", "verification", "ordinary", "live_contest", "ordinary"];
  const pending = classes.map(async (workClass, index) => {
    const done = await s.acquire({ workClass, memory: 128 });
    order.push(index);
    assert.equal(s.status.freeMemory, 896);
    done();
  });
  release();
  await Promise.all(pending);
  assert.deepEqual(order, [3, 2, 4, 1, 0]);
});

test("compiler peaks retain their own limits separately from worst utilization and estimate misses", () => {
  const s = new ExecutionScheduler(2, 1024);
  const mib = 1048576;
  s.recordCompiler(768 * mib, 2048 * mib, false);
  s.recordCompiler(512 * mib, 512 * mib, true);
  const stats = require("@libreoj/judge-protocol").parseExecutionSnapshot(s.snapshot());
  assert.equal(stats.compilerSamples, 2);
  assert.equal(stats.compilerMemoryFailures, 1);
  assert.equal(stats.compilerOverEstimate, 1);
  assert.equal(stats.compilerPeakBytes, 768 * mib);
  assert.equal(stats.compilerLimitAtPeakBytes, 2048 * mib);
  assert.equal(stats.compilerMaxLimitRatio, 1);
});

for (const workClass of ["ordinary", "live_contest", "verification"])
  test("long AI streams leave a continuously busy official slot for " + workClass, async () => {
    let now = 0;
    const s = new ExecutionScheduler(2, 1024, 1, 512, () => now);
    const log = [];
    const each = { ai: true, memory: 512 };
    const first = await s.acquire(each);
    const second = request(s, each, log, "second");
    const third = request(s, each, log, "third");
    const work = [];
    const duration = 500;
    const count = 2 * (Math.ceil(AGING_MS / duration) + MAX_BYPASSES + 1);
    for (let i = 0; i < count; i++) work.push(request(s, { memory: 512, workClass }, log, i));
    for (let i = 0; i < count; i++) {
      await flush();
      assert.ok(work[i].release, "official work starts as soon as its own previous job finishes");
      assert.equal(s.status.freeSlots, 0);
      assert.equal(s.status.runningAi, 1);
      assert.equal(s.snapshot().classes[workClass].maxWaitMs, i * duration);
      if (i === count / 2) {
        first();
        await flush();
        assert.ok(second.release);
        assert.equal(third.release, null);
      }
      now += duration;
      work[i].release();
    }
    assert.equal(s.snapshot().classes.background.bypassed, 0);
    assert.equal(s.snapshot().classes.background.protectedStarts, 1);
    second.release();
    await flush();
    assert.ok(third.release);
    third.release();
    assert.equal(s.status.freeMemory, 1024);
    assert.equal(s.status.waiting, 0);
  });

test("an AI-only memory wait consumes no bypasses, then an aged head gets the released memory", async () => {
  for (const aged of [false, true]) {
    let now = 0;
    const s = new ExecutionScheduler(4, 1024, 3, 384, () => now);
    const log = [];
    const running = await s.acquire({ ai: true, memory: 512 });
    const waiting = request(s, { ai: true, memory: 384 }, log, "waiting");
    if (aged) now = AGING_MS;
    const younger = aged && request(s, { ai: true, workClass: "verification", memory: 128 }, log, "younger");
    for (let i = 0; i < MAX_BYPASSES * 3; i++) {
      const task = request(s, { workClass: i % 2 ? "ordinary" : "live_contest", memory: 384 }, log, i);
      await flush();
      assert.ok(task.release);
      assert.equal(waiting.release, null);
      if (aged) assert.equal(younger.release, null);
      task.release();
    }
    assert.equal(s.snapshot().classes.background.bypassed, 0);
    running();
    await flush();
    assert.ok(waiting.release);
    assert.equal(s.snapshot().classes.background.protectedStarts, Number(aged));
    if (aged) {
      assert.deepEqual(log.slice(-2), ["waiting", "younger"]);
      younger.release();
    }
    waiting.release();
    assert.equal(s.status.freeSlots, 4);
  }
});

test("official pressure still drains for protected shared-memory and exclusive requests", async () => {
  for (const memory of [512, 513]) {
    let now = 0;
    const s = new ExecutionScheduler(3, 1024, 2, 512, () => now);
    const log = [];
    const running = await s.acquire({ memory: 640 });
    const ai = request(s, { ai: true, memory }, log, "ai");
    now = AGING_MS;
    const live = request(s, { workClass: "live_contest", memory: 128 }, log, "live");
    await flush();
    assert.deepEqual(log, []);
    running();
    await flush();
    assert.equal(log[0], "ai");
    assert.equal(s.snapshot().classes.background.protectedStarts, 1);
    assert.equal(s.snapshot().classes.background.exclusiveStarts, Number(memory > 512));
    assert.equal(!!live.release, memory === 512);
    ai.release();
    await flush();
    live.release();
    assert.equal(s.status.freeSlots, 3);
  }
});

test("continuous live arrivals yield to every class on a single slot and on a reserved judge", async () => {
  for (const slots of [1, 2]) {
    const s = new ExecutionScheduler(slots, 1024, 1, 512, () => 0);
    const initial = await s.acquire({memory: 1025});
    const log = [];
    const reservations = [{workClass:"ordinary"}, {workClass:"verification"},
      {workClass:"verification", ai:true}, {workClass:"background", ai:true}];
    const queued = reservations.map((value, i) => request(s, {...value,memory:128}, log, "other-" + i));
    const live = Array.from({length: 4 * MAX_BYPASSES}, (_,i) =>
      request(s, {workClass:"live_contest", memory: 128}, log, i));
    initial();
    const finished = new Set();
    while (finished.size < live.length + queued.length) {
      await flush();
      const ready = [...queued, ...live].filter(item => item.release && !finished.has(item));
      assert.ok(ready.length, "no idle deadlock");
      for (const item of ready) {
        finished.add(item);
        item.release();
      }
    }
    assert.deepEqual(log.slice(0, MAX_BYPASSES), Array.from({length:MAX_BYPASSES}, (_,i)=>i));
    for (const entry of queued) assert.ok(log.includes(entry.name) && log.indexOf(entry.name) <= 2 * MAX_BYPASSES + queued.length);
    assert.equal(s.status.freeSlots, slots);
  }
});

test("a returned AI share goes to the older waiter before a newer AI verification", async () => {
  const s = new ExecutionScheduler(2, 1024, 1, 512, () => 0);
  const running = await s.acquire({ai: true, memory: 512});
  const log = [];
  const ordinary = await s.acquire({workClass: "ordinary", memory: 512});
  const first = request(s, {ai: true, memory: 512}, log, "first");
  const later = request(s, {ai: true, workClass: "verification", memory: 512}, log, "later");
  running();
  await flush();
  assert.deepEqual(log, ["first"]);
  first.release();
  await flush();
  assert.deepEqual(log, ["first", "later"]);
  assert.equal(s.snapshot().classes.background.bypassed, 0);
  assert.equal(s.snapshot().classes.background.protectedStarts, 0);
  ordinary();
  later.release();
});

for (const workClass of ["live_contest", "ordinary", "verification"]) {
  test("a returned AI share preserves " + workClass + " priority after a shared-memory wait", async () => {
    let now = 0;
    const s = new ExecutionScheduler(3, 1024, 1, 512, () => now);
    const log = [];
    const ai = await s.acquire({ ai: true, memory: 128 });
    const keep = await s.acquire({ memory: 128 });
    const busy = await s.acquire({ memory: 768 });
    const waiting = request(s, { ai: true, memory: 512 }, log, "ai");
    now++;
    ai();
    await flush();
    const official = request(s, { workClass, memory: 768 }, log, "official");
    await flush();
    assert.deepEqual(log, []);
    now++;
    busy();
    await flush();
    assert.deepEqual(log, ["official"]);
    assert.equal(s.snapshot().classes[workClass].protectedStarts, 0);
    assert.equal(s.snapshot().classes.background.bypassed, 1);
    official.release();
    await flush();
    assert.deepEqual(log, ["official", "ai"]);
    waiting.release();
    keep();
    assert.equal(s.status.freeMemory, 1024);
  });
}
