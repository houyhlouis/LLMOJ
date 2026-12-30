#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { parseArgs } from "node:util";
import { stackFailure, withStack } from "../../dev/benchmark-stack.mjs";
import { judgeOptions, validateStack } from "../../dev/judge.mjs";
import { sampleBytes } from "../../dev/judge-sampler.mjs";
import { armEnvironment, selectArm } from "./arms.mjs";
import { verifyRuntime } from "./build.mjs";
import { observationStart, readObservations } from "./collect.mjs";
import { problem } from "./fixtures/index.mjs";
import { beginGoal } from "./goals.mjs";
import { startProvider } from "./provider.mjs";
import { client, configure, prepareJob, startJob } from "./site.mjs";

const help = `node deploy/benchmark/ai/stops.mjs --tree DIR --build DIR --account USER --rootfs DIR --dir EMPTY --base-port N
  --execution local|judges --arm defaults|graph|agent [--stops 20] --out FILE

Use a fresh disposable Linux stack, a dedicated judge account and an unused output file.
One private ledger job at a time. Rotate model, compile, qualification and generation.
Only scripted replies on the way to judge work are accelerated. One extra start checks recovery.
Times in ms from the first cancel POST. The slowest of acknowledgement, visible cancellation,
idle judge and abort of all open requests determines the stop time. A failed observation
ranks above every measured time ("miss"). Targets are 2000 ms local and 5000 ms remote.
requestsDuringStop counts arrivals before the first confirmation (POST or GET).
Only laterRequests, after that confirmation, violate the stop.
On failure, inspect stop-failure.log and any service logs kept under --dir.`;

const phases = ["model", "compile", "qualification", "generation"];
const clock = { now: () => performance.now(), wall: Date.now, wait: (ms, signal) => pause(ms, undefined, { signal }) };
const stopTimeout = 8000;
const setupScale = 48;

// Only fixed diagnostics can leave the private stack. A driver's message can
// include SQL, a command line, a response body or part of a malformed document.
const reasons = new Set([
  ...`INVALID_OPTIONS INVALID_LIMIT CHOOSE_EMPTY_STACK_DIRECTORY CHOOSE_NEW_OUTPUT_FILE ABORT_ERR
  ERR_PARSE_ARGS_INVALID_OPTION_VALUE ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL ERR_PARSE_ARGS_UNKNOWN_OPTION
  NOT_DISPOSABLE UNSAFE_BUILD_INPUT EXPECTED_CHECKOUT_ROOT EXPECTED_PRIVATE_BUILD EXPECTED_PRIVATE_BUILD_RECORD
  DEPENDENCY_DEFINITIONS_DIFFER BUILD_DEPENDENCY_MISMATCH BUILD_REVISION_MISMATCH BUILD_SOURCE_MISMATCH
  BUILD_JAVASCRIPT_MISMATCH BUILD_OUTPUT_MISMATCH BUILD_CHANGED_DURING_BENCHMARK INCOMPLETE_BUILD
  INVALID_PROVIDER_OPTIONS INVALID_PROVIDER_TIMING JUDGE_LIBRARY_MISMATCH JUDGE_BUILD_UNANNOUNCED JUDGE_BUILD_MISMATCH
  JUDGE_WORKER_COUNT_MISMATCH JUDGE_RECONNECT_TIMEOUT BACKEND_BUILD_MISMATCH SOCKET_OWNERSHIP_NOT_PROVEN
  LLM_NOT_CONFIGURED SESSION_ENDED INVALID_JSON INVALID_RESPONSE PROBLEM_NOT_CREATED JOB_NOT_CREATED
  INVALID_PREVIEW MISSING_JOB INVALID_JOB`.split(/\s+/),
  "Benchmark interrupted.",
  "Invalid proof-of-work challenge",
  "Proof-of-work expired or exceeded --timeout-ms",
  "Benchmark login did not return a bearer session",
  "Choose a short, plain, absolute stack path.",
  "Choose dedicated development ports.",
  "Invalid checkout or image path.",
  "Choose a standalone sandbox image.",
  "Use a fresh private stack directory.",
  "Use a trusted development checkout.",
  "Use a canonical stack parent directory.",
  "Use the ordinary Linux stack owner."
]);

function reason(error) {
  const known = stackFailure(error);
  if (known) return known;
  for (const value of [error?.code, error?.message]) {
    if (typeof value !== "string") continue;
    if (reasons.has(value) || Object.hasOwn(os.constants.errno, value) || /^HTTP_[1-5]\d\d$/.test(value)) return value;
    if (value.startsWith("API_")) return "API_ERROR";
  }
  if (Number.isInteger(error?.status) && error.status > 0 && error.status <= 255) return "CHILD_EXIT_" + error.status;
  if (error instanceof SyntaxError) return "SYNTAX_ERROR";
  if (error instanceof TypeError) return "TYPE_ERROR";
  return "UNEXPECTED_ERROR";
}

export function failureMessage(step, error, dir) {
  const message = `Stop benchmark failed at ${step} (${reason(error)}).`;
  if (!dir) return message + " Check --help.";
  // Build verification can fail before withStack even creates the directory.
  try {
    const parent = path.dirname(dir);
    if (fs.realpathSync(parent) === parent) {
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { mode: 0o700 });
      const stat = fs.lstatSync(dir);
      if (stat.isDirectory() && stat.uid === process.getuid() && !(stat.mode & 0o077)) {
        fs.writeFileSync(path.join(dir, "stop-failure.log"), message + "\n", { flag: "wx", mode: 0o600 });
        return message + " Logs kept in " + dir;
      }
    }
  } catch {
    // A diagnostic write must not hide the original error.
  }
  return message + " Could not write stop-failure.log in " + dir;
}

export function options(args) {
  const keys = ["tree", "build", "account", "rootfs", "dir", "base-port", "execution", "arm", "stops", "out"];
  const { values: v, tokens } = parseArgs({
    args,
    tokens: true,
    options: Object.fromEntries(keys.map(k => [k, { type: "string" }]))
  });
  if (
    tokens.length !== Object.keys(v).length ||
    keys.some(k => k !== "stops" && !v[k]) ||
    !["defaults", "graph", "agent"].includes(v.arm) ||
    !["local", "judges"].includes(v.execution)
  )
    throw new Error("INVALID_OPTIONS");
  const number = (s, low, high) => {
    if (!/^[1-9]\d*$/.test(s) || +s < low || +s > high) throw new Error("INVALID_LIMIT");
    return +s;
  };
  const basePort = number(v["base-port"], 1024, 65529);
  const dir = path.resolve(v.dir);
  validateStack(dir, basePort);
  if (fs.existsSync(dir) && (fs.realpathSync(dir) !== dir || fs.readdirSync(dir).length))
    throw new Error("CHOOSE_EMPTY_STACK_DIRECTORY");
  const out = path.resolve(v.out);
  const parent = path.dirname(out);
  if (
    fs.existsSync(out) ||
    !fs.statSync(parent).isDirectory() ||
    fs.realpathSync(parent) !== parent ||
    out.startsWith("/opt/LLMOJ/") ||
    out === dir ||
    out.startsWith(dir + "/")
  )
    throw new Error("CHOOSE_NEW_OUTPUT_FILE");
  return {
    ...judgeOptions({
      tree: path.resolve(v.tree),
      dir,
      account: v.account,
      rootfs: v.rootfs,
      // Match the capacity of the final benchmark.
      slots: 3,
      memoryMiB: 2048,
      aiSlots: 2
    }),
    basePort,
    build: path.resolve(v.build),
    execution: v.execution,
    arm: v.arm,
    stops: number(v.stops ?? "20", 1, 1000),
    out,
    adapter: "chat",
    track: "T4",
    count: 10
  };
}

// Read the timestamp too. An idle reading from just before the POST proves nothing.
function scheduler(dir, now) {
  let fd;
  try {
    fd = fs.openSync(
      path.join(dir, "judge-output", "scheduler"),
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK
    );
    const data = Buffer.alloc(sampleBytes);
    if (!fs.fstatSync(fd).isFile() || fs.readSync(fd, data) !== sampleBytes) return null;
    const { at, slots, runningAi, waiting, reservedMiB } = JSON.parse(data.toString());
    if (
      ![at, slots, runningAi, waiting, reservedMiB].every(n => Number.isSafeInteger(n) && n >= 0) ||
      at > now ||
      now - at > 500 ||
      runningAi > slots
    )
      return null;
    return { at, runningAi, idle: !slots && !waiting && !reservedMiB };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

const pending = status => status === "running" || status === "queued";
const open = requests => requests.filter(r => r.operation === "generate" && r.elapsedMs === null);

// Private admissions use replay solely for compilation. Qualification ignores its local
// progress callbacks. The final operation reports its own generation counters.
const phaseSql = `SELECT j.status, j.attempt, j.revision, j.step, COALESCE(JSON_VALUE(j.input,'$.engine'),'legacy') AS engine,
  (SELECT GROUP_CONCAT(JSON_VALUE(o.budget,'$.node')) FROM ai_operation o
    WHERE o.jobId=j.id AND o.kind='judge' AND o.status='running') AS nodes,
  e.taskId, e.operation, JSON_VALUE(e.progress,'$.phase') AS counter
  FROM ai_job j LEFT JOIN ai_execution e ON e.jobId=j.id AND e.state='Running' WHERE j.id=?`;

function point(rows, job, stack) {
  const { step, nodes, engine } = rows[0];
  if (job.execution === "judges") {
    // Ignore queued work and the tail between a result and its collection.
    if (!rows.some(r => r.taskId)) return;
    const events = readObservations(stack.dir, job.offset);
    const active = rows.filter(
      r =>
        events.some(e => e.taskId === r.taskId && e.operation === r.operation) &&
        !events.some(e => e.completedTaskId === r.taskId)
    );
    if (active.some(r => r.operation === "replay")) return "compile";
    if (active.some(r => r.operation === "qualify")) return "qualification";
    if (active.some(r => r.operation === "generate" && generation(r.counter))) return "generation";
    return;
  }
  if (engine === "graph") {
    const running = nodes?.split(",") ?? [];
    if (running.some(n => n.startsWith("build."))) return "compile";
    if (running.some(n => n.startsWith("preflight."))) return "qualification";
    if (!running.includes("final")) return;
  } else {
    if (step.startsWith("testdata.compile-")) return "compile";
    if (step === "testdata.candidate-preflight") return "qualification";
  }
  if (generation(step.replace(/^testdata\./, ""))) return "generation";
}
const generation = counter => ["generate", "validate-inputs", "qualify-boundaries"].includes(counter);

async function reach(ctx, job, phase, until) {
  const { stack, provider, time } = ctx;
  let since;
  for (;;) {
    stack.signal.throwIfAborted();
    const rows = await stack.query(phaseSql, [job.id]);
    const head = rows[0];
    if (!head) throw new Error("MISSING_JOB");
    const requests = provider.log.slice(job.first);
    if (head.status === "running" && requests.some(r => r.operation === "generate" && r.status === 200))
      job.started = true;
    if (!pending(head.status)) return { head, failure: head.status === "completed" ? "phase-over" : "job-ended" };
    if (time.now() >= until) return { head, failure: "phase-timeout" };
    if (head.status === "running") {
      if (phase === "model" && open(requests).length) return { head };
      const current = point(rows, job, stack);
      if (phases.indexOf(current) > phases.indexOf(phase) || /^testdata\.(upload|publish|sealed)/.test(head.step))
        return { head, failure: "phase-over" };
      if (current === phase) {
        since ??= time.wall();
        const sample = scheduler(stack.dir, time.wall());
        if (sample?.runningAi && sample.at >= since) return { head };
      } else since = undefined;
    }
    await time.wait(phase === "model" ? 10 : 30, stack.signal);
  }
}

function requestStop(api, job, head, signal) {
  return head.engine === "legacy"
    ? api("ai/cancel", { id: job.id }, { signal })
    : api("ai/v2/jobs/" + job.id + "/cancel", { expectedRevision: head.revision, attempt: head.attempt }, { signal });
}

async function cancel(ctx, job, row, head, signal) {
  const { stack, api, time } = ctx;
  const elapsed = () => Math.ceil(time.now() - job.at);
  let current = head;
  for (let retry = 0; elapsed() < stopTimeout; retry++) {
    try {
      const response = await requestStop(api, job, current, signal);
      row.ackMs = elapsed();
      if (head.engine === "legacy" || response.status === "cancelled") job.effective ??= ctx.provider.log.length;
      return;
    } catch (error) {
      if (head.engine === "legacy" || error.message !== "HTTP_409") throw error;
      // The client exposes only the status. Never count a different run as the stop we requested.
      const rows = await stack.query(phaseSql, [job.id]);
      [current] = rows;
      if (current.attempt !== head.attempt || !pending(current.status) || retry >= 2) {
        job.refused = true;
        row.failure ||= current.attempt !== head.attempt ? "stale-attempt" : "cancel-refused";
        return;
      }
      if (row.phase === "model" ? !open(job.inFlight).length : point(rows, job, stack) !== row.phase)
        row.failure ||= "phase-over";
      await time.wait(10, signal);
    }
  }
}

async function terminal(ctx, job, row, legacy, signal) {
  const { api, time } = ctx;
  while (!job.refused && time.now() - job.at < stopTimeout) {
    try {
      const view = legacy
        ? (await api("ai/jobDetail", { id: job.id }, { signal })).job
        : await api("ai/v2/jobs/" + job.id, {}, { method: "GET", signal });
      if (view?.id !== job.id) throw new Error("INVALID_JOB");
      if (!pending(view.status)) {
        row.terminalMs = Math.ceil(time.now() - job.at);
        if (view.status !== "cancelled") row.failure ||= "not-cancelled";
        else job.effective ??= ctx.provider.log.length;
        return;
      }
    } catch (error) {
      if (error.message !== "HTTP_409") throw error;
    }
    await time.wait(35, signal);
  }
}

// This stack has a single judge and no submission traffic. Require
// successive fresh idle samples so a gap between programs cannot end the clock.
async function stop(ctx, job, row, head) {
  const { provider, time, stack } = ctx;
  job.cut = provider.log.length;
  job.inFlight = open(provider.log.slice(job.first, job.cut));
  row.openRequests = job.inFlight.length;
  if (!pending(head.status)) return !row.openRequests;
  const signal = AbortSignal.any([stack.signal, AbortSignal.timeout(stopTimeout)]);
  const wall = time.wall();
  job.at = time.now();
  const sent = cancel(ctx, job, row, head, signal)
    .catch(error => {
      ctx.diagnose("request cancellation", error);
      row.failure ||= "cancel-error";
    })
    .finally(() => {
      job.answered = true;
    });
  const visible = terminal(ctx, job, row, head.engine === "legacy", signal).catch(error => {
    ctx.diagnose("read job status", error);
    row.failure ||= "status-error";
  });
  let quiet;
  while (!job.refused && time.now() - job.at < stopTimeout) {
    stack.signal.throwIfAborted();
    const ms = Math.ceil(time.now() - job.at);
    if (row.openRequests && row.abortMs == null && job.inFlight.every(r => r.aborted)) row.abortMs = ms;
    const sample = scheduler(stack.dir, time.wall());
    if (sample && sample.at > wall) {
      if (sample.idle) row.judgeMs ??= ms;
      else row.judgeMs = null;
    }
    if (
      row.terminalMs != null &&
      job.answered &&
      sample?.idle &&
      row.judgeMs != null &&
      !open(provider.log.slice(job.first)).length
    ) {
      quiet ??= sample.at;
      if (sample.at - quiet >= 200) break;
    } else quiet = undefined;
    await time.wait(10, stack.signal);
  }
  await Promise.all([sent, visible]);
  if (row.openRequests && row.abortMs == null) row.failure ||= "not-aborted";
  if (row.terminalMs == null || row.ackMs == null || row.judgeMs == null || time.now() - job.at >= stopTimeout) {
    row.failure ||= "stop-timeout";
    return false;
  }
  return true;
}

// Each job has a newly created, empty problem. Check the actual file namespace
// as well as the activation ledger, including after subsequent jobs have run.
const auditSql = `SELECT j.status,
 (SELECT COUNT(*) FROM ai_testdata_manifest m WHERE m.jobId=j.id AND (m.installed=1 OR m.state='approved')) AS activations,
 (SELECT COUNT(*) FROM problem_file f WHERE f.problemId=j.problemId) AS installedFiles,
 (SELECT COUNT(*) FROM ai_execution e WHERE e.jobId=j.id AND e.state IN ('Running','Queued')) AS outstanding,
 COUNT(u.id) AS requests, COALESCE(SUM(u.success=0),0) AS failed,
 COALESCE(SUM(u.success=0 AND u.usageReported=0),0) AS unreported
 FROM ai_job j LEFT JOIN ai_usage u ON u.jobId=j.id AND u.operation='generate'
 WHERE j.id=? GROUP BY j.id,j.status,j.problemId`;

async function audit(ctx, job) {
  const { row } = job;
  const [facts] = await ctx.stack.query(auditSql, [job.id]);
  // The scripted server sees a request only once its body has arrived. A POST
  // racing the cancel may already be in transit. Use the first observed fence.
  const effective = job.effective ?? job.end;
  const requests = ctx.provider.log.slice(job.first, effective).filter(r => r.operation === "generate");
  const aborted = requests.filter(r => r.aborted).length;
  row.activations = Number(facts.activations);
  row.installedFiles = Number(facts.installedFiles);
  row.requestsDuringStop = effective - job.cut;
  row.laterRequests = Math.max(job.end - effective, Number(facts.requests) - requests.length);
  row.abortedRequests = aborted;
  const unknown = Number(facts.unreported);
  row.usage = !aborted
    ? "not-applicable"
    : Number(facts.failed) !== aborted
      ? "unconfirmed"
      : unknown === aborted
        ? "unknown"
        : unknown
          ? "mixed"
          : "known";
  if (row.activations || row.installedFiles) row.failure = "published";
  else if (facts.status !== "cancelled") row.failure ||= "not-cancelled";
  else if (Number(facts.outstanding)) row.failure ||= "judge-active";
  else if (row.laterRequests) row.failure ||= "more-requests";
  else if (row.usage === "unconfirmed" || Number(facts.requests) !== requests.length) row.failure ||= "usage-missing";
  else if (row.nextStarted === false) row.failure ||= "next-start";
}

function attempt(phase) {
  return { phase, failure: null, ackMs: null, terminalMs: null, judgeMs: null, abortMs: null, nextStarted: false };
}

function stats(rows, field, targetMs) {
  // Failed stops occupy the upper ranks, including when the very slowest timed out.
  const times = rows.map(r => (r.failure || r[field] == null ? Infinity : r[field])).sort((a, b) => a - b);
  const n = times.length;
  const show = n => (Number.isFinite(n) ? n : "miss");
  if (!n) return { n, misses: 0, median: null, p95: null, worst: null, met: null };
  const p95 = times[Math.ceil(n * 0.95) - 1];
  return {
    n,
    misses: times.filter(t => t > targetMs).length,
    median: show((times[(n - 1) >> 1] + times[n >> 1]) / 2),
    p95: show(p95),
    worst: show(times.at(-1)),
    met: p95 <= targetMs
  };
}

export function report(plan, rows) {
  const targetMs = plan.execution === "local" ? 2000 : 5000;
  const samples = rows.map(r => {
    const times = [r.ackMs, r.terminalMs, r.judgeMs];
    if (r.openRequests || r.phase === "model") times.push(r.abortMs);
    const failure = r.failure || (times.every(Number.isFinite) ? null : "missing-effect");
    return { ...r, failure, stopMs: failure ? null : Math.max(...times) };
  });
  const summarize = group => ({
    ...stats(group, "stopMs", targetMs),
    ackMs: stats(group, "ackMs", targetMs),
    terminalMs: stats(group, "terminalMs", targetMs),
    judgeMs: stats(group, "judgeMs", targetMs),
    abortMs: stats(
      group.filter(r => r.openRequests || r.phase === "model"),
      "abortMs",
      targetMs
    )
  });
  return {
    version: 1,
    arm: plan.arm,
    execution: plan.execution,
    aiSlots: plan.aiSlots,
    targetMs,
    problem: "ledger",
    count: plan.count,
    timing: "realistic",
    judgeSetupTimeScale: setupScale,
    all: summarize(samples),
    byPhase: Object.fromEntries(phases.map(p => [p, summarize(samples.filter(r => r.phase === p))])),
    samples,
    exitCode: samples.some(r => r.failure) ? 1 : 0
  };
}

export async function measureStops(plan, stack, api, provider, time = clock, until = Infinity, diagnose = () => {}) {
  const ctx = { stack, api, provider, time, diagnose };
  const fixture = problem("ledger");
  const rows = Array.from({ length: plan.stops }, (_, i) => attempt(phases[i % phases.length]));
  const jobs = [];
  // The extra job proves that the last cancellation left the worker usable.
  const probe = { ...attempt("model"), nextStarted: null };
  for (const row of [...rows, probe]) {
    stack.signal.throwIfAborted();
    if (time.now() + stopTimeout >= until) break;
    const previous = jobs.at(-1);
    let job;
    let step = "prepare problem";
    try {
      const params = await prepareJob(api, fixture, plan);
      if (previous) previous.end = provider.log.length;
      provider.timing.timeScale = row.phase === "model" ? 1 : setupScale;
      job = { row, execution: plan.execution, first: provider.log.length, offset: observationStart(stack.dir) };
      step = "start job";
      job.id =
        plan.arm === "agent" ? await beginGoal(api, params, plan, fixture) : await startJob(api, fixture, { params });
      jobs.push(job);
      step = "observe " + row.phase;
      const reached = await reach(ctx, job, row.phase, Math.min(time.now() + 45000, until - stopTimeout));
      if (previous) previous.row.nextStarted = !!job.started;
      row.failure = reached.failure ?? null;
      if (plan.arm !== "defaults" && reached.head.engine !== "graph") row.failure ||= "wrong-engine";
      if (await stop(ctx, job, row, reached.head)) continue;
    } catch (error) {
      stack.signal.throwIfAborted();
      diagnose(step, error);
      row.failure ||= "observation-error";
    }
    // A failed measurement still owns a disposable job. Keep cleanup out of
    // the sample and let every subsequent phase make its own attempt.
    if (job?.id) {
      try {
        const [head] = await stack.query(phaseSql, [job.id]);
        if (pending(head.status)) {
          const untilIdle = time.now() + 2000;
          await requestStop(api, job, head, AbortSignal.any([stack.signal, AbortSignal.timeout(2000)]));
          while (time.now() < untilIdle) {
            const [last] = await stack.query(phaseSql, [job.id]);
            if (
              !pending(last.status) &&
              scheduler(stack.dir, time.wall())?.idle &&
              !open(provider.log.slice(job.first)).length
            )
              break;
            await time.wait(30, stack.signal);
          }
        }
      } catch (error) {
        stack.signal.throwIfAborted();
        diagnose("clean up job", error);
        row.failure ||= "cleanup-error";
      }
    }
  }
  if (jobs.length) jobs.at(-1).end = provider.log.length;
  for (const job of jobs) {
    stack.signal.throwIfAborted();
    if (!job.inFlight) continue;
    try {
      await audit(ctx, job);
    } catch (error) {
      diagnose("verify stopped job", error);
      job.row.failure ||= "audit-error";
    }
  }
  for (const row of rows) if (!jobs.some(j => j.row === row)) row.failure ||= "not-reached";
  if (probe.failure) rows.at(-1).failure ||= probe.failure === "published" ? "published" : "probe-failed";
  return report(plan, rows);
}

export async function run(plan, step = () => {}) {
  const started = performance.now();
  // Half of this is enough on a computer that has nothing else to do
  const until = started + Math.max(170000, plan.stops * 17000);
  step("verify build");
  const { identity, settings, verifyBuild } = selectArm(plan);
  step("start scripted provider");
  const provider = await startProvider({ fixture: problem("ledger"), timingPreset: "realistic" });
  let complete = false;
  let reported = false;
  const diagnose = (where, error) => {
    if (reported) return;
    reported = true;
    console.error(failureMessage(where, error, plan.dir));
  };
  try {
    step("prepare environment");
    const env = armEnvironment(plan, settings, provider);
    // A seed enables the ordinary 100 ms scheduler sample, including for local execution.
    step("start stack");
    const result = await withStack({ ...plan, tree: plan.build, env, seed: 1, verifyBuild }, async stack => {
      step("sign in");
      const api = await client({
        url: stack.apiUrl,
        username: stack.login,
        password: stack.password,
        assertOwnership: stack.assertOwnership
      });
      step("verify runtime");
      await verifyRuntime(api, stack.runner, identity, stack.dir, { signal: stack.signal });
      step("configure provider");
      await configure(api, provider, plan);
      step("measure stops");
      const measured = await measureStops(plan, stack, api, provider, clock, until, diagnose);
      step("stop stack");
      return measured;
    });
    complete = true;
    step("close scripted provider");
    return { ...result, elapsedMs: Math.ceil(performance.now() - started) };
  } finally {
    await provider.close().catch(error => {
      if (complete) throw error;
    });
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  let plan,
    step = "options";
  if (args.length === 1 && args[0] === "--help") console.log(help);
  else
    try {
      plan = options(args);
      const result = await run(plan, name => {
        step = name;
      });
      step = "write report";
      fs.writeFileSync(plan.out, JSON.stringify(result, null, 2) + "\n", { mode: 0o600, flag: "wx" });
      console.log(JSON.stringify({ all: result.all, byPhase: result.byPhase, targetMs: result.targetMs }));
      process.exitCode = result.exitCode;
    } catch (error) {
      console.error(failureMessage(step, error, plan?.dir));
      process.exitCode = 1;
    }
}
