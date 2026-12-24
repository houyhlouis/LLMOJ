import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  capacityFailure,
  capacityStack,
  compareWindows,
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
    { seed: 1, rate: 10, seconds: 0.2, submissions: 1 },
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
