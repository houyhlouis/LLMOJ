import assert from "node:assert/strict";
import {
  bootstrap,
  verdict,
  admissionReading,
  admissionDelta,
  comparison,
  schedule
} from "../benchmark/judge-comparison.mjs";
import { queueClock, applyQueueClock } from "../benchmark/queue-clock.mjs";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  aiLeaseSamples,
  waitForAiStart,
  capacityFailure,
  capacityStack,
  compareWindows,
  pairOptions,
  pairedWindows,
  eventLoop,
  latency,
  measureWindow,
  optionsFor,
  resourceDelta,
  sampleJudge,
  schedulerReading,
  submitWork
} from "../benchmark/judge-load.mjs";
import { benchmarkProblemTitle, seedManifest, seedPlan } from "../benchmark/seed.mjs";
import { recordScheduler, sampleBytes } from "../dev/judge-sampler.mjs";
import { OwnershipError } from "../dev/ownership.mjs";
import { parseOptions as stackOptions } from "../dev/stack.mjs";
import { problem } from "../benchmark/ai/fixtures/index.mjs";
import { responder } from "../benchmark/ai/provider.mjs";

const unit = "llmoj-dev-judge-" + "0".repeat(24) + ".service";
const runner = { unit, group: "/system.slice/" + unit };
const metrics = "http://127.0.0.1:28401/metrics";
const session = randomBytes(16).toString("hex");
const challenge = () => ({ id: "challenge", randomData: "random", expiresAt: Date.now() + 30000, difficulty: 1 });

test("capacity diagnostics name the failed phase and private log without forwarding raw errors", () => {
  const error = new Error("private driver details");
  const dir = "/var/tmp/fixture";
  assert.equal(capacityFailure(error, "warmup", dir), "WARMUP_FAILED. Inspect /var/tmp/fixture/judge.log");
  error.code = "QUERY_FAILED";
  assert.equal(capacityFailure(error, "ordinary", dir), "QUERY_FAILED. Inspect /var/tmp/fixture/judge.log");
  const ownership = new OwnershipError("private connection details", 28870);
  assert.equal(
    capacityFailure(ownership, "ordinary", dir, { proofs: 17, retried: 3 }),
    "SOCKET_OWNERSHIP_NOT_PROVEN (phase=ordinary, port=28870, retried=3/17). Inspect /var/tmp/fixture/judge.log"
  );
});

test("capacity defaults to fast and scales scripted delays without changing token counts", () => {
  const input = { rootfs: "/image", account: "testworker" };
  assert.equal(optionsFor(input).timingPreset, "fast");
  assert.equal(optionsFor(input).timeScale, 1);
  for (const invalid of [{ timing: "unknown" }, { "time-scale": "0" }, { "time-scale": "NaN" }])
    assert.throws(() => optionsFor({ ...input, ...invalid }));
  const sample = scale => {
    const options = optionsFor({ ...input, timing: "realistic", "time-scale": String(scale) });
    const provider = responder({ fixture: problem("ledger"), ...options });
    return provider.request("POST", "/responses", { input: "Generate ONLY make.cpp" });
  };
  const normal = sample(1);
  const quick = sample(8);
  assert.ok(normal.row.reasoning > 0);
  assert.equal(normal.row.output, quick.row.output);
  assert.equal(normal.waitMs, 8 * quick.waitMs);
});

test("scheduler telemetry keeps one fixed-size reading and refuses stale or linked data", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "judge-load-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "judge-output", "scheduler");
  fs.mkdirSync(path.dirname(file));
  const fd = fs.openSync(file, "wx", 0o640);
  const status = { slots: 2, freeSlots: 2, memoryBudget: 1024, freeMemory: 1024, runningAi: 0, waiting: 0 };
  try {
    recordScheduler(fd, { status }, 10);
    recordScheduler(fd, { status: { ...status, freeSlots: 1, freeMemory: 512, runningAi: 1, waiting: 2 } }, 20);
  } finally {
    fs.closeSync(fd);
  }
  assert.equal(fs.statSync(file).size, sampleBytes);
  assert.deepEqual(schedulerReading(dir, 100), { slots: 1, reservedMiB: 512, runningAi: 1, waiting: 2 });
  assert.equal(schedulerReading(dir, 600), null);
  fs.renameSync(file, file + ".old");
  fs.symlinkSync(file + ".old", file);
  assert.equal(schedulerReading(dir, 100), null);
});

test("judge cgroup snapshots count CPU and memory separately and report missing or reset counters", () => {
  const reading = (n, fail = false) =>
    sampleJudge(runner, path => {
      assert.ok(path.startsWith("/sys/fs/cgroup" + runner.group + "/"));
      if (fail) throw new Error("unavailable");
      return {
        "cpu.stat": "usage_usec " + n * 1000 + "\nuser_usec 0",
        "memory.current": String(n * 100),
        "memory.peak": "999",
        "pids.current": "8",
        "memory.events": "low 0\noom_kill " + n + "\n"
      }[path.split("/").at(-1)];
    });
  const first = reading(2),
    last = reading(4);
  const actual = resourceDelta([first, reading(7), last]);
  assert.equal(actual.cpuMs, 2);
  assert.equal(actual.oomKills, 2);
  assert.equal(actual.sampledPeakMemoryBytes, 700);
  assert.equal(actual.unitLifetimePeakBytes, 999);
  assert.equal(resourceDelta([last, first]).cpuMs, null);
  assert.equal(resourceDelta([first, reading(0, true)]).oomKills, null);
  assert.throws(() => sampleJudge({ ...runner, group: "/system.slice/production.service" }));
  assert.deepEqual(eventLoop("nodejs_eventloop_lag_p99_seconds 1.1e-2\nnodejs_eventloop_lag_max_seconds NaN"), {
    p50Ms: null,
    p90Ms: null,
    p99Ms: 11,
    maxMs: null
  });
});

test("practice and contest submissions get distinct compiled source and separate acknowledgement and verdict latency", async () => {
  const sources = new Set();
  for (const contest of [false, true]) {
    let time = 0,
      polls = 0;
    const api = async (route, params, options) => {
      assert.equal(options.token, session);
      if (route === "proofOfWork/issueChallenge") {
        assert.equal(params.action, "submit_problem");
        time += 2;
        return challenge();
      }
      if (route.endsWith("/submit")) {
        assert.equal(route, contest ? "contest/submit" : "submission/submit");
        assert.equal(params.problemId, contest ? 7 : 8);
        assert.equal(options.proof.id, "challenge");
        const content = contest ? params.data.content : params.content;
        assert.equal(content.language, "cpp");
        sources.add(content.code);
        time += 5;
        return { submissionId: 8 };
      }
      assert.equal(route, contest ? "contest/submission" : "submission/getSubmissionDetail");
      const result = { status: polls++ ? "Accepted" : "Pending", score: 100 };
      return contest ? { submission: result } : { meta: result };
    };
    const result = await submitWork(
      api,
      session,
      { problemId: 8, slotId: contest ? 7 : null },
      { seconds: 1, submissions: 1 },
      String(contest),
      {
        now: () => time,
        wait: async ms => {
          time += ms;
        }
      }
    );
    assert.deepEqual(
      [result.accepted, result.proof.p95Ms, result.submit.p95Ms, result.untilVerdict.p95Ms],
      [1, 2, 5, 155]
    );
  }
  assert.equal(sources.size, 2);
});

test("seeded page workload, window scrapes and ordinary lease SQL produce one comparable report without credentials", async () => {
  const manifest = seedManifest(
    seedPlan({ scale: 0.005, contests: 2 }),
    { hostname: "127.0.0.1", port: 28400 },
    randomBytes(12).toString("hex")
  );
  let snapshot = 0,
    reading = 0,
    calls = 0;
  const stack = {
    ownership: { proofs: 20, retried: 3 },
    assertOwnership: port => assert.equal(port, 28400),
    metricsUrls: [metrics],
    runner,
    ordinary: { problemId: 9 },
    async query(sql, args) {
      if (sql.includes("MAX(id)")) return [{ marker: 8 }];
      assert.match(sql, /j.type='Submission' AND a\.id>\?/);
      assert.match(sql, /ORDER BY j\.createdAt,j\.taskId/);
      assert.deepEqual(args, [8]);
      return [{ attempts: 2, queueMs: "12.125", gradingMs: "70" }];
    }
  };
  const fetchImpl = async (url, init, verify) => {
    assert.equal(verify, stack.assertOwnership);
    stack.ownership.proofs++;
    if (String(url) === metrics) {
      stack.ownership.retried++;
      const current = ++snapshot;
      return new Response(
        [
          "process_resident_memory_bytes 123",
          "nodejs_eventloop_lag_p99_seconds " + current / 100,
          'libreoj_judge_task_queue_time_seconds_count{priority_type="Normal"} ' + current
        ].join("\n")
      );
    }
    const route = new URL(url).pathname;
    if (route.endsWith("/problem/getProblem") && JSON.parse(init.body).localizedContentsTitleOnly)
      return Response.json({
        meta: { id: 1, isPublic: true },
        localizedContentsOfLocale: { locale: "en_US", title: benchmarkProblemTitle(1) }
      });
    if (route.endsWith("/proofOfWork/issueChallenge")) return Response.json(challenge());
    if (route.endsWith("/auth/login")) return Response.json({ token: session });
    if (route.endsWith("/auth/getSessionInfo"))
      return Response.json({
        userMeta: { id: manifest.ids.firstUser, username: manifest.login.username },
        serverPreference: {
          pagination: { problemSet: 5, submissions: 5, discussionReplies: 8, discussionRepliesHead: 4 }
        }
      });
    if (route.endsWith("/submission/submit")) return Response.json({ submissionId: 25 });
    if (route.endsWith("/submission/getSubmissionDetail"))
      return Response.json({ meta: { status: "Accepted", score: 100 } });
    calls++;
    return Response.json({});
  };
  const result = await measureWindow(
    stack,
    manifest,
    { seed: 1, rate: 10, seconds: 0.2, submissions: 1, samples: { pageMs: [] } },
    "concurrent",
    {
      fetchImpl,
      sample: () => ({
        at: ++reading,
        cpuUsec: reading * 1000,
        memoryBytes: reading * 2,
        oomKills: 0,
        slots: 2,
        reservedMiB: 512,
        runningAi: 1,
        waiting: 1
      })
    }
  );
  assert.equal(result.pages.count, 2);
  assert.equal(result.samples.pageMs.length, 2);
  assert.deepEqual(result.samples.queueMs, [12.125]);
  assert.deepEqual(result.samples.submitMs, [result.submissions.submit.p95Ms]);
  assert.deepEqual(result.samples.verdictMs, [result.submissions.untilVerdict.p95Ms]);
  assert.equal(result.ownership.proofs, stack.ownership.proofs - 20);
  assert.equal(result.ownership.retried, 2);
  assert.equal(result.submissions.accepted, 1);
  assert.equal(result.submissions.queueWait.p95Ms, 12.125);
  assert.equal(result.submissions.grading.p95Ms, 70);
  assert.equal(result.submissions.attempts, 2);
  assert.equal(result.eventLoop.p99Ms, 20);
  assert.ok(result.judge.cpuMs >= 1);
  assert.equal(result.judge.reservedMiBPeak, 512);
  assert.ok(result.judge.samplesWithAi >= 1);
  assert.ok(calls > 0);
  assert.deepEqual(result.unknown, []);
  for (const secret of [session, manifest.login.password]) assert.ok(!JSON.stringify(result).includes(secret));
});

test("comparison withholds a clean result for missing work, failed jobs or missing overlap", () => {
  const observed = { planned: 2, accepted: 2, submitted: 2, submit: latency([50, 100]), untilVerdict: latency([120]) };
  const baseline = {
    unknown: [],
    submissions: observed,
    pages: { p95Ms: 20 },
    requests: {},
    arrival: {},
    judge: { samplesWithAi: 0 }
  };
  const active = { requested: 2, runningBefore: 2, runningAfter: 1, failures: 0 };
  const measure = (value, overrides = {}, ai = {}) =>
    compareWindows(
      baseline,
      {
        ...baseline,
        judge: { samplesWithAi: 1 },
        submissions: { ...observed, submit: latency([value]) },
        ...overrides
      },
      { ...active, ...ai }
    );
  assert.equal(measure(105).withinTarget, true);
  assert.equal(measure(106).withinTarget, false);
  assert.equal(measure(null).withinTarget, null);
  assert.equal(measure(90, {}, { failures: 1 }).withinTarget, null);
  assert.equal(measure(90, {}, { runningAfter: 0 }).withinTarget, null);
  assert.equal(measure(90, { judge: { samplesWithAi: 0 } }).withinTarget, null);
  assert.equal(measure(90, { submissions: { ...observed, accepted: 1 } }).withinTarget, null);
  assert.equal(measure(90, { unknown: ["missing lease"] }).withinTarget, null);
  const input = { rootfs: "/image", account: "testworker" };
  assert.equal(optionsFor(input).rate, 20);
  assert.throws(() => optionsFor({ ...input, jobs: "4" }));
});

test("standalone capacity remains unbound and a verified plan accepts only known settings", () => {
  const input = { rootfs: "/image", account: "testworker" };
  const provider = { url: "http://127.0.0.1:28771" };
  const local = capacityStack(optionsFor(input), provider);
  assert.equal(local.identity, undefined);
  assert.deepEqual(local.env, { HYHOJ_AI_PRIVATE_HOSTS: "127.0.0.1:28771" });
  for (const invalid of [
    { arm: "B1" },
    { variant: "B1" },
    { build: "" },
    { build: "/snapshot", variant: "unsafe" },
    { build: "/snapshot", arm: "unknown" },
    { adapter: "unknown" },
    { execution: "other" },
    { slots: "1", "ai-slots": "2" },
    { "memory-mib": "0" }
  ])
    assert.throws(() => optionsFor({ ...input, ...invalid }));
  const frozen = optionsFor({ ...input, build: "/snapshot", tree: "/base", arm: "B1" });
  assert.equal(frozen.arm, "B1");
  assert.equal(stackOptions(["seed"]).tree, undefined);
  assert.equal(stackOptions(["seed", "--tree", frozen.build]).tree, "/snapshot");
  assert.throws(() => stackOptions(["reset", "--tree", "/snapshot"]));
});

test("paired windows use only the matching fenced observation from this window", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "judge-load-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const record = event => fs.appendFileSync(path.join(dir, "observations.ndjson"), JSON.stringify(event) + "\n");
  record({ taskId: "job", fence: 1, queueUs: 4000 });
  const stack = {
    dir,
    query: async sql =>
      sql.includes("MAX(id)") ? [{ marker: 1 }] : [{ taskId: "job", fence: 1, attempts: 1, queueMs: 5, gradingMs: 70 }]
  };
  const measure = events =>
    measureWindow(stack, {}, { submissions: 1, paired: true, samples: {} }, "live", {
      load: async () => {
        events.forEach(record);
        return {};
      }
    });
  const result = await measure([{ taskId: "job", fence: 1, queueUs: 5031 }]);
  assert.equal(result.submissions.queueWait.p95Ms, 5.031);
  assert.deepEqual(result.samples.queueMs, [5.031]);
  const missing = await measure([]);
  assert.deepEqual(missing.samples.queueMs, []);
  assert.ok(missing.unknown.includes("incomplete ordinary leases"));
});

test("paired windows require both generators and live judge work before the deadline", async () => {
  const running = { status: "running" };
  const make = { role: "make", status: 200, elapsedMs: 0 };
  const ready = async (overrides = {}) => {
    let time = 0;
    return waitForAiStart(
      { jobs: 2, states: async () => [running, running], calls: () => [make, make], busy: () => 1, ...overrides },
      { now: () => time, wait: async ms => (time += ms) }
    );
  };
  assert.equal(await ready(), true);
  assert.equal(await ready({ busy: () => 0 }), false);
  assert.equal(await ready({ calls: () => [make, { ...make, status: 429 }] }), false);
  assert.equal(await ready({ calls: () => [make, { ...make, elapsedMs: null }] }), false);
  assert.equal(await ready({ calls: () => [make, { ...make, aborted: true }] }), false);
  let polls = 0;
  assert.equal(await ready({ calls: () => [make, { ...make, elapsedMs: ++polls === 1 ? null : 100 }] }), true);
  assert.equal(polls, 2);
  assert.equal(await ready({ states: async () => [running, { status: "queued" }] }), false);
  let clock = 0;
  assert.equal(
    await waitForAiStart(
      {
        jobs: 1,
        states: async () => {
          clock += 30000;
          return [running];
        },
        calls: () => [make],
        busy: () => 1
      },
      { now: () => clock }
    ),
    false
  );
});

test("paired AI leases span the initial compile, retries and cancellation without exposing task ids", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "judge-load-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "observations.ndjson");
  const record = event => fs.appendFileSync(file, JSON.stringify(event) + "\n");
  record({ taskId: "previous", operation: "replay" });
  const offset = fs.statSync(file).size;
  record({ taskId: "compile", operation: "replay" });
  record({ taskId: "ordinary", queueUs: 500 });
  record({ taskId: "later", operation: "qualify" });
  const stack = {
    dir,
    async query(sql, ids) {
      assert.deepEqual(ids, ["compile", "later"]);
      assert.match(sql, /TIMESTAMPDIFF\(MICROSECOND,startedAt,endedAt\)/);
      assert.match(sql, /ORDER BY id/);
      return [
        { taskId: "compile", startMs: "920", heldMs: "2700.000", outcome: "Finished" },
        { taskId: "later", startMs: "4000", heldMs: 30, outcome: "Disconnected" },
        { taskId: "later", startMs: "4190", heldMs: 2300, outcome: "Canceled" },
        { taskId: "later", startMs: "6600", heldMs: null, outcome: null }
      ];
    }
  };
  assert.deepEqual(await aiLeaseSamples(stack, offset, 1000), [
    { operation: "replay", startMs: -80, heldMs: 2700, outcome: "Finished" },
    { operation: "qualify", startMs: 3000, heldMs: 30, outcome: "Disconnected" },
    { operation: "qualify", startMs: 3190, heldMs: 2300, outcome: "Canceled" },
    { operation: "qualify", startMs: 5600, heldMs: null, outcome: null }
  ]);
});

test("the backend clock records only the first committed attempt for an ordinary job", () => {
  const events = [],
    queryRunner = { isTransactionActive: true };
  let now = 1700000000000000000n;
  const clock = queueClock(
    row => events.push(row),
    () => now
  );
  const insert = (tableName, taskId, extra) =>
    clock.beforeInsert({ metadata: { tableName }, entity: { taskId, ...extra }, queryRunner });
  const commit = () => {
    queryRunner.isTransactionActive = false;
    clock.afterTransactionCommit({ queryRunner });
    queryRunner.isTransactionActive = true;
  };
  insert("judge_job", "rolled-back", { type: "Submission" });
  clock.afterTransactionRollback({ queryRunner });
  insert("judge_job", "job", { type: "Submission" });
  insert("judge_job", "duplicate", { type: "Submission" });
  commit();
  insert("judge_job", "duplicate", { type: "Submission" });
  commit();
  insert("judge_job", "other", { type: "AiExecution" });
  commit();
  now += 2000100n;
  insert("judge_job_attempt", "job", { fence: 1 });
  clock.afterTransactionRollback({ queryRunner });
  now += 1031701n;
  insert("judge_job_attempt", "job", { fence: 1 });
  commit();
  insert("judge_job_attempt", "job", { fence: 2 });
  insert("judge_job_attempt", "other", { fence: 1 });
  insert("judge_job_attempt", "rolled-back", { fence: 1 });
  insert("judge_job_attempt", "duplicate", { fence: 1 });
  commit();
  assert.deepEqual(events, [{ taskId: "job", fence: 1, queueUs: 3031 }]);
  const leases = ["other", "job", "job"].map((taskId, i) => ({ taskId, fence: i === 2 ? 2 : 1, queueMs: 3 }));
  applyQueueClock(leases, events);
  assert.deepEqual(
    leases.map(row => row.queueMs),
    [null, 3.031, null]
  );
  applyQueueClock(leases, events.concat(events));
  assert.equal(leases[1].queueMs, null);
});

test("queue p95 requires the estimate and interval within the absolute allowance or the relative target", () => {
  const arm = n => ({
    samples: Object.fromEntries(
      ["pageMs", "queueMs", "submitMs", "verdictMs", "gradingMs"].map(key => [key, Array(13).fill(n)])
    ),
    admission: {},
    errors: []
  });
  const compare = (value, baseline = 4) => {
    const windows = schedule(8, 1).map(meta => ({ ...meta, baseline: arm(baseline), current: arm(value(meta.index)) }));
    return comparison([
      {
        version: 2,
        profile: { submissions: 13, rate: 13, seconds: 1 },
        runs: [{ id: "r", seed: 1, pairs: 8, windows }]
      }
    ]).summary.liveWithoutAi;
  };
  const close = compare(() => 5.5);
  assert.equal(close.metrics.queueMs.relativePercent, 37.5);
  assert.equal(close.metrics.queueMs.absoluteDifference, 1.5);
  assert.deepEqual(close.metrics.queueMs.absoluteInterval95, [1.5, 1.5]);
  assert.equal(close.metrics.queueMs.verdict, "within 2 ms");
  assert.equal(close.queueWithinTarget, true);
  assert.equal(close.submitWithinTarget, false);
  assert.equal(compare(() => 6).queueWithinTarget, false);
  assert.equal(compare(() => 18).metrics.queueMs.verdict, "worse");
  assert.equal(compare(() => 3).metrics.queueMs.verdict, "within 2 ms");
  const noisy = compare(index => (index ? 5 : 7));
  assert.deepEqual(noisy.metrics.queueMs.absoluteInterval95, [1, 3]);
  assert.equal(noisy.metrics.queueMs.verdict, "undecided");
  assert.equal(noisy.queueWithinTarget, null);
  for (const [value, delta, inside] of [
    [5.1, 2, false],
    [5.099, 1.999, true],
    [5.101, 2.001, false]
  ]) {
    const result = compare(() => value, 3.1);
    assert.equal(result.queueWithinTarget, inside);
    assert.equal(result.metrics.queueMs.verdict, inside ? "within 2 ms" : "worse");
    assert.equal(result.metrics.queueMs.absoluteDifference, delta);
    assert.deepEqual(result.metrics.queueMs.absoluteInterval95, [delta, delta]);
    const reverse = compare(() => 3.1, value);
    assert.equal(reverse.metrics.queueMs.verdict, inside ? "within 2 ms" : "better");
    assert.deepEqual(reverse.metrics.queueMs.absoluteInterval95, [-delta, -delta]);
  }
});

test("queue rank stability uses the strict microsecond boundary for both adjacent ranks", () => {
  for (const [high, stable] of [
    [5.1, false],
    [5.099, true],
    [5.101, false]
  ]) {
    for (const above of [5, 6]) {
      const pairs = Array.from({ length: 8 }, (_, i) => {
        const row = Array(13).fill(3.1);
        if (i < above) row[0] = high;
        return [row, row];
      });
      assert.equal(bootstrap(pairs, false, 2).stablePercentile, stable);
    }
  }
});

test("paired bootstrap uses pooled nearest ranks and the same window draws on both sides", () => {
  const rows = Array.from({ length: 10 }, (_, i) => Array.from({ length: 10 }, (_, j) => i * 10 + j + 1));
  const paired = factor => rows.map(row => [row, row.map(n => n * factor)]);
  const result = bootstrap(paired(2));
  assert.equal(result.baseline, 95);
  assert.equal(result.current, 190);
  assert.deepEqual(result.interval95, [100, 100]);
  assert.equal(result.verdict, "worse");
  assert.equal(bootstrap(paired(0.5)).verdict, "better");
  assert.equal(bootstrap(paired(1.02)).verdict, "undecided"); // All high values occur in one window.
  const spread = rows.map((_, i) => rows.map(row => row[i]));
  assert.equal(bootstrap(spread.map(row => [row, row.map(n => n * 1.02)])).verdict, "within 5%");
  assert.equal(bootstrap(paired(1).slice(1)).verdict, "undecided");
  assert.equal(bootstrap(rows.map(row => [row.map(() => 0), row])).interval95, null);
  const noisy = bootstrap(rows.map((row, i) => [row, rows[9 - i]]));
  assert.ok(noisy.interval95[0] < -5 && noisy.interval95[1] > 5);
  assert.equal(noisy.verdict, "undecided");
  assert.equal(
    bootstrap(
      rows.map((_, i) => [[i + 1], [i + 1]]),
      true
    ).baseline,
    5.5
  );
  assert.equal(verdict(-5, 5, 0), "within 5%");
  assert.equal(verdict(-6, -4, -5), "undecided");
  assert.equal(verdict(4, 6, 5), "undecided");
  assert.equal(verdict(6, 9, 2), "undecided");
  assert.equal(verdict(-9, -6, 0), "undecided");
});

test("a rare slow request doubles the observed p95 despite a zero-width paired interval", () => {
  const arm = slow => {
    const times = Array(31).fill(10).fill(20, 0, slow);
    return {
      samples: Object.fromEntries(["pageMs", "queueMs", "submitMs", "verdictMs", "gradingMs"].map(key => [key, times])),
      admission: {},
      errors: []
    };
  };
  const windows = schedule(20, 1).map((meta, index) => {
    const i = Math.floor((index % 60) / 3);
    const slow = [16, 8, 4, 2, 1][i] ?? 0;
    return { ...meta, baseline: arm(slow), current: arm(slow + Number(i === 0)) };
  });
  const report = comparison([
    {
      version: 2,
      profile: { submissions: 31, rate: 31, seconds: 1 },
      runs: [{ id: "rare", seed: 1, pairs: 20, windows }]
    }
  ]);
  const { metrics, queueWithinTarget, submitWithinTarget } = report.summary.liveWithoutAi;
  assert.deepEqual(metrics.queueMs.interval95, [0, 0]);
  assert.equal(metrics.queueMs.relativePercent, 100);
  assert.equal(metrics.queueMs.stablePercentile, false);
  assert.equal(metrics.queueMs.verdict, "undecided");
  assert.equal(queueWithinTarget, null);
  assert.equal(submitWithinTarget, null);
  const same = windows
    .filter(row => row.kind === "live" && !row.ai)
    .map(({ baseline }) => [baseline.samples.queueMs, baseline.samples.queueMs]);
  assert.equal(bootstrap(same).verdict, "undecided");
});

test("submit route histogram deltas exclude page and other class traffic and withhold missing or reset counters", () => {
  const snapshot = n =>
    admissionReading(
      [
        'libreoj_request_sql_queries_sum{api="/api/contest/submit"} ' + n * 40,
        'libreoj_request_sql_queries_count{api="/api/contest/submit"} ' + n,
        'libreoj_request_sql_seconds_sum{api="/api/contest/submit"} ' + n / 4,
        'libreoj_request_sql_seconds_count{api="/api/contest/submit"} ' + n,
        'libreoj_request_sql_queries_sum{api="/api/submission/submit"} ' + n * 999,
        'libreoj_request_sql_queries_sum{api="/api/contest/detail"} ' + n * 100,
        "libreoj_submission_admission_pool_wait_seconds_sum " + n / 8,
        "libreoj_submission_admission_pool_wait_seconds_count " + n
      ].join("\n"),
      true
    );
  assert.deepEqual(admissionDelta(snapshot(3), snapshot(6), 3), {
    sqlQueries: 40,
    sqlMs: 250,
    poolMs: 125,
    transactionMs: null
  });
  for (const n of [2, 5]) assert.equal(admissionDelta(snapshot(3), snapshot(n), 3).sqlMs, null);
});

test("matched windows alternate, stop at the deadline, merge compatible repetitions and keep failures", async () => {
  const options = {
    account: "testworker",
    rootfs: "/image",
    baseline: "/base",
    "baseline-account": "otherworker",
    "baseline-build": "/before",
    build: "/after"
  };
  const plan = pairOptions(options);
  assert.equal(plan.baseline.basePort, plan.current.basePort + 10);
  assert.ok(plan.pairs * plan.current.submissions >= 100);
  for (const extra of [{ "baseline-account": options.account }, { seconds: 10 }, { submissions: 200 }, { pairs: 0 }])
    assert.throws(() => pairOptions({ ...options, ...extra }));
  const order = [];
  const arm = name => ({
    measure: async meta => {
      order.push([name, meta.seed]);
      return {
        samples: Object.fromEntries(
          ["pageMs", "queueMs", "submitMs", "verdictMs", "gradingMs"].map(key => [key, Array(13).fill(2)])
        ),
        admission: { sqlMs: 10, sqlQueries: 20 },
        errors: []
      };
    }
  });
  const arms = { baseline: arm("baseline"), current: arm("current") };
  assert.deepEqual(await pairedWindows(arms, 4, 1, 0), []);
  const run = async seed => ({
    version: 2,
    profile: { submissions: 13, rate: 13, seconds: 1 },
    runs: [{ seed, pairs: 4, id: String(seed), windows: await pairedWindows(arms, 4, seed, Infinity) }]
  });
  const a = await run(1),
    b = await run(2);
  assert.deepEqual(order.slice(0, 4), [
    ["baseline", 1],
    ["current", 1],
    ["current", 2],
    ["baseline", 2]
  ]);
  assert.equal(schedule(8, 1).filter(row => row.kind === "live" && row.ai && row.first === "current").length, 4);
  assert.equal(comparison([a]).summary.liveWithoutAi.metrics.submitMs.verdict, "undecided");
  const combined = comparison([a, b]);
  assert.equal(Object.keys(combined.summary).length, 6);
  for (const row of Object.values(combined.summary)) {
    assert.equal(row.metrics.queueMs.verdict, "within 5%");
    assert.equal(row.metrics.sqlMs.verdict, "within 5%");
    assert.equal(row.queueWithinTarget, true);
    assert.equal(row.submitWithinTarget, true);
    assert.equal(row.metrics.transactionMs.verdict, "undecided");
  }
  assert.throws(() => comparison([a, a]), /DUPLICATE/);
  assert.throws(() => comparison([a, { ...b, profile: { ...b.profile, rate: 40 } }]), /INCOMPATIBLE/);
  a.runs[0].windows[0].current.errors.push("OOM");
  assert.equal(comparison([a, b]).summary.liveWithoutAi.metrics.submitMs.verdict, "undecided");
  a.runs[0].windows[0].first = "current";
  assert.throws(() => comparison([a, b]), /PAIRING/);
});
