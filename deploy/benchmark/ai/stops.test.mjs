import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { recordScheduler } from "../../dev/judge-sampler.mjs";
import { failureMessage, measureStops, options, report } from "./stops.mjs";

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stops-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function argumentsFor(parent) {
  return [
    "--tree",
    path.join(parent, "tree"),
    "--build",
    path.join(parent, "build"),
    "--rootfs",
    "/tmp/image",
    "--account",
    "sandbox-bench",
    "--base-port",
    "28840",
    "--dir",
    path.join(parent, "run"),
    "--execution",
    "judges",
    "--arm",
    "agent",
    "--out",
    path.join(parent, "out")
  ];
}

test("only an isolated scripted run with bounded numeric options and fresh output is accepted", t => {
  const args = argumentsFor(scratch(t));
  assert.equal(options(args).stops, 20);
  assert.equal(options(args).aiSlots, 2);
  assert.equal(options([...args, "--stops", "4"]).stops, 4);
  for (const extra of [
    ["--arm", "defaults"],
    ["--provider-config", "fixture"],
    ["--stops", "1e2"],
    ["--stops", "0"],
    ["--stops", "1001"],
    ["x"]
  ])
    assert.throws(() => options([...args, ...extra]));
  for (const [before, after] of [
    ["agent", "legacy"],
    ["judges", "remote"],
    ["28840", "3306"],
    ["sandbox-bench", "root"]
  ])
    assert.throws(() => options(args.map(x => (x === before ? after : x))));
  fs.writeFileSync(args.at(-1), "untouched");
  assert.throws(() => options(args));
  assert.equal(fs.readFileSync(args.at(-1), "utf8"), "untouched");
});

test("a failed build check names its step, code and private directory even before stack startup", t => {
  const parent = scratch(t);
  const dir = path.join(parent, "run");
  const stderr = path.join(parent, "stderr");
  const fd = fs.openSync(stderr, "wx");
  try {
    const result = spawnSync(process.execPath, [path.join(import.meta.dirname, "stops.mjs"), ...argumentsFor(parent)], {
      env: { TMPDIR: parent },
      stdio: ["ignore", "ignore", fd]
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1);
  } finally {
    fs.closeSync(fd);
  }
  const message = fs.readFileSync(stderr, "utf8");
  assert.match(message, /verify build \(ENOENT\)/);
  assert(message.includes(dir));
  assert(!message.includes(path.join(parent, "build")));
  const log = path.join(dir, "stop-failure.log");
  assert.equal(fs.statSync(dir).mode & 0o077, 0);
  assert.equal(fs.statSync(log).mode & 0o077, 0);
  assert.match(fs.readFileSync(log, "utf8"), /verify build \(ENOENT\)/);
});

test("stack diagnostics keep the original logs and never copy untrusted exception text", t => {
  const dir = scratch(t);
  const backend = path.join(dir, "backend.log");
  fs.writeFileSync(backend, "existing log");
  const error = Object.assign(new Error("private statement and source"), { code: "BACKEND_START_FAILED" });
  const message = failureMessage("start stack", error, dir);
  assert(message.includes("start stack (BACKEND_START_FAILED)"));
  assert(message.includes(dir));
  assert.equal(fs.readFileSync(backend, "utf8"), "existing log");
  assert(!message.includes(error.message));
  assert(!fs.readFileSync(path.join(dir, "stop-failure.log"), "utf8").includes(error.message));
  assert.match(failureMessage("configure provider", new Error("HTTP_503")), /HTTP_503/);
  assert(!failureMessage("sign in", new Error("private statement and source")).includes("private"));
  assert(!failureMessage("sign in", new Error("API_PRIVATE_MATERIAL")).includes("PRIVATE_MATERIAL"));
});

// The real sampler writes a single fixed-size record every 100 ms. Each clock
// tick advances the simulated judge, provider and API independently of the target.
async function simulate(
  t,
  {
    execution = "local",
    arm = "defaults",
    stops = 4,
    skip,
    stale,
    changedAttempt,
    lostReply,
    inTransit,
    delayedAck,
    stuck,
    late,
    install,
    missing,
    complete,
    freeze,
    refuseNext,
    slow
  } = {}
) {
  const dir = scratch(t);
  fs.mkdirSync(path.join(dir, "judge-output"));
  const fd = fs.openSync(path.join(dir, "judge-output", "scheduler"), "w");
  t.after(() => fs.closeSync(fd));
  const jobs = [];
  const calls = [];
  const controller = new AbortController();
  const provider = { log: [], timing: {} };
  let ms = 0,
    sampled = -100;
  const wall = () => 100000 + ms;
  const current = () => jobs.at(-1);
  const age = j => ms - j.start;
  function stage(j) {
    if (age(j) < 40) return 0;
    if (age(j) < 230) return 1;
    if (age(j) < 590 && skip !== j.id) return 2;
    if (age(j) < 940) return 3;
    if (age(j) < 1210) return 4;
    return 5;
  }
  const observed = j => j.cancel != null && ms - j.cancel >= 80;
  function update() {
    const j = current();
    const phase = j.phase ?? stage(j);
    const after = ms - (j.cancel ?? Infinity);
    if (phase && !j.request) {
      j.request = { operation: "generate", status: 200, elapsedMs: null };
      provider.log.push(j.request);
    }
    if (j.request?.elapsedMs === null) {
      if (after >= 130 && !complete) Object.assign(j.request, { aborted: true, elapsedMs: age(j) });
      else if ((complete || j.phase !== 1) && age(j) >= 230) j.request.elapsedMs = age(j);
    }
    if (late && after >= 210 && !j.late) {
      j.late = true;
      provider.log.push({ operation: "generate", elapsedMs: 5 });
    }
    // The first idle reading can fall between programs. A new busy one invalidates it.
    const busy = phase >= 2 && (after < 350 || stuck || (slow && after < 2150)) && !(after >= 80 && after < 185);
    const runningAi = busy ? (after < 0 ? 2 : 1) : 0;
    if (ms - sampled >= 100 && !(freeze && j.cancel != null)) {
      sampled = ms;
      recordScheduler(
        fd,
        {
          status: {
            slots: 3,
            freeSlots: 3 - runningAi,
            runningAi,
            memoryBudget: 2048,
            freeMemory: 2048 - 512 * runningAi,
            waiting: 0
          }
        },
        wall()
      );
    }
  }
  const time = {
    now: () => ms,
    wall,
    async wait(delay) {
      ms += delay;
      update();
    }
  };
  const stack = {
    dir,
    signal: controller.signal,
    async query(sql, [id]) {
      const j = jobs[id - 1];
      if (sql.includes("ai_usage")) {
        return [
          {
            status: observed(j) ? "cancelled" : "running",
            activations: install === "manifest" ? 1 : 0,
            installedFiles: install === "file" ? 2 : 0,
            outstanding: 0,
            requests: missing ? 0 : 1 + Number(!!j.arrival) + Number(!!j.late),
            failed: missing ? 0 : Number(!!j.request?.aborted),
            unreported: arm === "agent" ? 0 : Number(!!j.request?.aborted)
          }
        ];
      }
      assert.match(sql, /j\.attempt/);
      const index = stage(j);
      const step = [
        "queued",
        "testdata.plan",
        "testdata.compile-std",
        "testdata.candidate-preflight",
        "testdata.quality-differential",
        "testdata.generate"
      ][index];
      const nodes = [null, null, "build.std", "preflight.quality-challenge-0", "final", "final"][index];
      const operation = [null, null, "replay", "qualify", "generate", "generate"][index];
      const remote = execution === "judges" && operation;
      if (remote && j.last !== operation) {
        fs.appendFileSync(
          path.join(dir, "observations.ndjson"),
          JSON.stringify({ taskId: id + "-" + operation, operation }) + "\n"
        );
        j.last = operation;
      }
      return [
        {
          revision: j.revision,
          attempt: j.attempt,
          status: observed(j) ? "cancelled" : index ? "running" : "queued",
          step: remote ? "judge.queued" : step,
          engine: arm === "defaults" ? "legacy" : "graph",
          nodes,
          ...(remote && { taskId: id + "-" + operation, operation, counter: step.slice(9) })
        }
      ];
    }
  };
  const api = async (route, body, opts) => {
    const j = current();
    calls.push(route);
    if (route === "problem/createProblem") return { id: jobs.length + 1 };
    if (route === "problem/updateProblemJudgeInfo") return {};
    if (route === "auth/getSessionInfo") return { userMeta: { id: 1 } };
    if (route === "problem/getProblem") return { statementRevision: 5 };
    if (route === "ai/v2/estimate") return { engine: "hybrid", goal: "data", scopeDigest: "digest" };
    if (route === "ai/start" || route === "ai/v2/jobs") {
      if (jobs.length && refuseNext) throw new Error("START_REFUSED");
      if (arm === "agent") {
        assert.equal(body.goal, "data");
        assert.equal(body.optIn, true);
        assert.equal(body.scopeDigest, "digest");
      }
      const id = jobs.length + 1;
      jobs.push({ id, start: ms, revision: 41, attempt: 3, scale: provider.timing.timeScale });
      update();
      return route === "ai/start" ? { job: { id } } : { id };
    }
    if (route.endsWith("/cancel")) {
      j.firstPost ??= ms;
      if (arm === "defaults") assert.deepEqual(body, { id: j.id });
      else {
        assert.equal(route, "ai/v2/jobs/" + j.id + "/cancel");
        assert.deepEqual(body, { expectedRevision: j.revision, attempt: j.attempt });
        if (changedAttempt === j.id && j.attempt === 3) {
          j.attempt++;
          j.revision++;
          throw new Error("HTTP_409");
        }
        if (stale && j.revision === 41) {
          j.revision++;
          throw new Error("HTTP_409");
        }
      }
      j.cancel = ms;
      j.phase = stage(j);
      if (inTransit === j.id) {
        j.arrival = true;
        provider.log.push({ operation: "generate", status: 200, elapsedMs: 1 });
      }
      if (lostReply === j.id) throw Object.assign(new Error("lost reply"), { code: "ECONNRESET" });
      if (delayedAck) while (ms - j.cancel < 400) await time.wait(5);
      return arm === "defaults" ? {} : { status: "cancelled" };
    }
    const view = { id: j.id, status: observed(j) ? "cancelled" : "running" };
    if (route === "ai/jobDetail") return { job: view };
    assert.equal(route, "ai/v2/jobs/" + j.id);
    assert.equal(opts.method, "GET");
    return view;
  };
  const diagnostics = [];
  const result = await measureStops(
    { execution, arm, stops, track: "T4", count: 10 },
    stack,
    api,
    provider,
    time,
    Infinity,
    (step, error) => diagnostics.push(failureMessage(step, error, dir))
  );
  return { result, jobs, calls, diagnostics };
}

for (const [execution, arm] of [
  ["local", "defaults"],
  ["local", "graph"],
  ["judges", "agent"]
]) {
  test(
    execution + " " + arm + " rotates through live phases and checks recovery after the last measured stop",
    async t => {
      const { result, jobs, calls } = await simulate(t, { execution, arm, stale: arm === "graph" });
      assert.deepEqual(
        result.samples.map(r => r.failure),
        [null, null, null, null]
      );
      assert.deepEqual(
        result.samples.map(r => r.phase),
        ["model", "compile", "qualification", "generation"]
      );
      assert.deepEqual(
        jobs.map(j => j.phase),
        [1, 2, 3, 5, 1]
      );
      assert.equal(jobs[0].scale, 1);
      assert.ok(jobs[3].scale > 1);
      assert.equal(result.samples[0].usage, arm === "agent" ? "known" : "unknown");
      assert.equal(result.samples[1].usage, "not-applicable");
      assert.ok(result.samples[0].abortMs >= 130);
      assert.equal(result.all.abortMs.n, 1);
      assert.ok(result.samples.every(r => r.ackMs < r.terminalMs && r.terminalMs >= 80 && r.nextStarted));
      assert.ok(result.samples.slice(1).every(r => r.judgeMs >= 350));
      assert.equal(result.exitCode, 0);
      assert.equal(result.all.met, true);
      assert.equal(result.all.n, 4);
      assert.equal(result.targetMs, execution === "local" ? 2000 : 5000);
      if (arm === "graph") assert.equal(calls.filter(r => r.endsWith("/cancel")).length, 10);
      assert.ok(!JSON.stringify(result).includes("testdata."));
    }
  );
}

test("a stale revision retry keeps the first clock and a refused attempt stays a single missed phase", async t => {
  const { result, jobs } = await simulate(t, { arm: "graph", stale: true, changedAttempt: 2 });
  assert.equal(result.all.n, 4);
  assert.equal(result.all.misses, 1);
  assert.equal(result.byPhase.compile.n, 1);
  assert.equal(result.samples[1].failure, "stale-attempt");
  assert.equal(result.samples[1].ackMs, null);
  assert.equal(result.samples[2].failure, null);
  assert.equal(result.samples[3].failure, null);
  assert.equal(jobs.length, 5);
  assert.ok(jobs[0].cancel - jobs[0].firstPost >= 10);
  assert.ok(result.samples[0].ackMs >= jobs[0].cancel - jobs[0].firstPost);
  assert.equal(result.exitCode, 1);
});

test("a lost acknowledgement keeps its terminal reading and does not end the run", async t => {
  const { result, diagnostics } = await simulate(t, { arm: "graph", lostReply: 2 });
  assert.equal(diagnostics.length, 1);
  assert.match(diagnostics[0], /request cancellation \(ECONNRESET\)/);
  assert.equal(result.samples[1].ackMs, null);
  assert.ok(result.samples[1].terminalMs >= 80);
  assert.deepEqual(
    result.samples.map(r => r.failure),
    [null, "cancel-error", null, null]
  );
  assert.equal(result.all.misses, 1);
  assert.equal(result.exitCode, 1);
});

test("arrivals while cancellation is pending are separate from work after either confirmation", async t => {
  const { result } = await simulate(t, { arm: "graph", inTransit: 2 });
  assert.equal(result.samples[1].requestsDuringStop, 1);
  assert.equal(result.samples[1].laterRequests, 0);
  assert.equal(result.exitCode, 0);
  const delayed = await simulate(t, { arm: "graph", delayedAck: true, late: true, stops: 1 });
  const [row] = delayed.result.samples;
  assert.ok(row.terminalMs < row.ackMs);
  assert.equal(row.laterRequests, 1);
  assert.equal(row.requestsDuringStop, 0);
  assert.equal(row.failure, "more-requests");
});

test("a missed compile cannot be credited as a qualification", async t => {
  const { result } = await simulate(t, { skip: 2, execution: "judges", arm: "graph" });
  assert.equal(result.samples[1].failure, "phase-over");
  assert.equal(result.byPhase.compile.misses, 1);
  assert.equal(result.byPhase.qualification.n, 1);
  assert.equal(result.all.n, 4);
  assert.equal(result.all.misses, 1);
  assert.equal(result.all.p95, "miss");
});

test("even the last measured stop needs a successful subsequent start", async t => {
  const { result } = await simulate(t, { stops: 1, refuseNext: true });
  assert.equal(result.samples[0].failure, "next-start");
  assert.equal(result.all.n, 1);
  assert.equal(result.exitCode, 1);
});

test("an old idle sample or a never-released reservation cannot certify a stop", async t => {
  for (const reason of ["freeze", "stuck"]) {
    const { result } = await simulate(t, { [reason]: true });
    assert.equal(result.exitCode, 1);
    assert.equal(result.samples[reason === "freeze" ? 0 : 1].failure, "stop-timeout");
    assert.equal(result.all.n, 4);
    assert.ok(result.all.misses >= 3);
    assert.equal(result.all.met, false);
  }
});

test("abort evidence, usage, late posts, activation and independent file publication all gate success", async t => {
  for (const [settings, reason] of [
    [{ complete: true }, "not-aborted"],
    [{ missing: true }, "usage-missing"],
    [{ late: true }, "more-requests"],
    [{ install: "manifest" }, "published"],
    [{ install: "file" }, "published"]
  ]) {
    const { result } = await simulate(t, { ...settings, stops: 1 });
    assert.equal(result.samples[0].failure, reason);
    assert.equal(result.all.misses, 1);
    assert.equal(result.exitCode, 1);
  }
});

test("slow effective stops miss the local target without implying cancellation failure", async t => {
  const { result } = await simulate(t, { slow: true, stops: 2 });
  assert.equal(result.all.met, false);
  assert.equal(result.all.misses, 1);
  assert.ok(result.all.worst > 2000);
  assert.equal(result.exitCode, 0);
});

test("the median averages the middle pair and the nearest-rank p95 includes failed observations", () => {
  const plan = { execution: "local" };
  const rows = Array.from({ length: 20 }, (_, i) => ({
    phase: "qualification",
    ackMs: 2,
    terminalMs: 3,
    judgeMs: (i + 1) * 100,
    openRequests: 0
  }));
  rows[19].failure = "stop-timeout";
  const result = report(plan, rows);
  assert.equal(result.all.n, 20);
  assert.equal(result.all.median, 1050);
  assert.equal(result.all.p95, 1900);
  assert.equal(result.all.worst, "miss");
  assert.equal(result.all.misses, 1);
  assert.equal(result.all.met, true);
  assert.equal(result.exitCode, 1);
  rows[0].failure = "phase-over";
  const { all } = report(plan, rows);
  assert.equal(all.misses, 2);
  assert.equal(all.p95, "miss");
  assert.equal(all.met, false);
});
