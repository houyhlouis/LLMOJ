// Two matched page and compiled-submission workloads against one fresh, warmed stack.
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { observationStart, readObservations } from "./ai/collect.mjs";
import { applyQueueClock } from "./queue-clock.mjs";
import { admissionReading, admissionDelta, comparison, schedule, kinds } from "./judge-comparison.mjs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { stackFailure, withStack } from "../dev/benchmark-stack.mjs";
import { ownershipPort, peerHttp } from "../dev/ownership.mjs";
import { sampleBytes } from "../dev/judge-sampler.mjs";
import { contributorExample } from "../dev/stack.mjs";
import { actionProof, apiClient, login, runLoad } from "./load.mjs";
import profile from "./capacity.json" with { type: "json" };
import { problem } from "./ai/fixtures/index.mjs";
import { startProvider, scriptedModel, timingOptions } from "./ai/provider.mjs";
import { armEnvironment, frozen, selectArm } from "./ai/arms.mjs";
import { verifyRuntime } from "./ai/build.mjs";
import { draftPolicy } from "./ai/fixtures/draft.mjs";
import { client, configure, startJob } from "./ai/site.mjs";

const usage = `node deploy/benchmark/judge-load.mjs --rootfs IMAGE --account USER [--dir FRESH_DIR] [--tree CHECKOUT]
  [--build SNAPSHOT] [--arm current|B0|B1|B1-shared|B1-receipts|B1-promotion] [--variant B0|B1|B1-shared|B1-receipts|B1-promotion]
  [--adapter chat|responses|anthropic] [--base-port 28400] [--slots 2] [--memory-mib 1024] [--ai-slots 1] [--execution local|judges]
  [--seconds 8] [--rate 20] [--submissions 4] [--contest] [--jobs 2] [--seed 1] [--out FILE]
  [--timing fast|realistic] [--time-scale 1]
For matched runs also pass --baseline CHECKOUT --baseline-build SNAPSHOT --baseline-account OTHER_USER
  --build SNAPSHOT --out FILE [--pairs 8] [--seconds 7] [--submissions 13]. Use two dedicated accounts.
Merge with --merge RUN1 --merge RUN2 [--out FILE].
Supply --build to verify the selected checkout for comparison. Without it this is a standalone observation.
Capacity defaults to fast. A positive time scale divides scripted delays.
Use a valid sudo ticket for the transient judge unit. The disposable stack stops and retains its data.`;
const integer = (n, min, max) => Number.isSafeInteger(n) && n >= min && n <= max;
const observed = n => Number.isFinite(n) && n >= 0;

export function latency(values) {
  const sorted = values.filter(observed).sort((a, b) => a - b);
  const percentile = p => sorted[Math.ceil(sorted.length * p) - 1] ?? null;
  return {
    measured: sorted.length,
    unknown: values.length - sorted.length,
    p50Ms: percentile(0.5),
    p90Ms: percentile(0.9),
    p95Ms: percentile(0.95),
    worstMs: percentile(1)
  };
}

export function eventLoop(text) {
  // The backend resets the histogram on scrape. Consume only the closing scrape.
  return Object.fromEntries(
    ["p50", "p90", "p99", "max"].map(name => {
      const value = Number(
        new RegExp("^nodejs_eventloop_lag_" + name + "_seconds(?:\\{[^}]*\\})?\\s+(\\S+)", "m").exec(text)?.[1]
      );
      return [name + "Ms", observed(value) ? value * 1000 : null];
    })
  );
}

export function schedulerReading(dir, now = Date.now()) {
  let fd;
  try {
    fd = fs.openSync(
      path.join(dir, "judge-output", "scheduler"),
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK
    );
    if (!fs.fstatSync(fd).isFile()) return null;
    const buffer = Buffer.alloc(sampleBytes);
    if (fs.readSync(fd, buffer) !== sampleBytes) return null;
    const { at, slots, reservedMiB, runningAi, waiting } = JSON.parse(buffer.toString("utf8"));
    if (
      !Number.isSafeInteger(at) ||
      at > now ||
      now - at > 500 ||
      ![slots, reservedMiB, runningAi, waiting].every(n => integer(n, 0, 1048576)) ||
      runningAi > slots
    )
      return null;
    return { slots, reservedMiB, runningAi, waiting };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export function sampleJudge({ unit, group }, read = file => fs.readFileSync(file, "utf8")) {
  if (!/^llmoj-dev-judge-[0-9a-f]{24}\.service$/.test(unit) || group !== "/system.slice/" + unit)
    throw new Error("Unexpected judge cgroup.");
  const field = (file, key) => {
    try {
      const text = read("/sys/fs/cgroup" + group + "/" + file).trim();
      const value = Number(key ? new RegExp("^" + key + " (\\d+)$", "m").exec(text)?.[1] : text || undefined);
      return observed(value) ? value : null;
    } catch {
      return null;
    }
  };
  return {
    at: performance.now(),
    cpuUsec: field("cpu.stat", "usage_usec"),
    memoryBytes: field("memory.current"),
    lifetimePeakBytes: field("memory.peak"),
    processes: field("pids.current"),
    oomKills: field("memory.events", "oom_kill")
  };
}

export function resourceDelta(samples) {
  if (!samples.length) return null;
  const first = samples[0],
    last = samples.at(-1);
  const peak = key => {
    const seen = samples.map(row => row[key]).filter(observed);
    return seen.length ? Math.max(...seen) : null;
  };
  const delta = (key, units = 1) =>
    observed(first[key]) && observed(last[key]) && last[key] >= first[key] ? (last[key] - first[key]) / units : null;
  return {
    samples: samples.length,
    elapsedMs: delta("at"),
    cpuMs: delta("cpuUsec", 1000),
    sampledPeakMemoryBytes: peak("memoryBytes"),
    unitLifetimePeakBytes: last.lifetimePeakBytes,
    sampledPeakProcesses: peak("processes"),
    oomKills: delta("oomKills"),
    schedulerSamples: samples.filter(row => observed(row.slots)).length,
    occupiedSlotsPeak: peak("slots"),
    reservedMiBPeak: peak("reservedMiB"),
    waitingPeak: peak("waiting"),
    activeAiSlotsPeak: peak("runningAi"),
    samplesWithAi: samples.filter(row => row.runningAi > 0).length
  };
}

export async function submitWork(
  api,
  token,
  ordinary,
  { submissions, seconds, samples },
  label,
  { now = () => performance.now(), wait = delay } = {}
) {
  const { problemId, slotId, contestId = 1 } = ordinary;
  const start = now();
  const outcomes = await Promise.all(
    Array.from({ length: submissions }, async (_, index) => {
      const scheduled = start + (index * seconds * 1000) / submissions;
      if (scheduled > now()) await wait(scheduled - now());
      const launched = now(),
        row = { startLagMs: launched - scheduled };
      try {
        const proof = await actionProof(api, "submit_problem", 10000, token);
        // Different, equivalent sources in both windows prevent a warm binary from masking compilation.
        const content = {
          ...contributorExample.content,
          code: contributorExample.content.code + "// " + label + " " + index + "\n"
        };
        const begin = now();
        row.proofMs = begin - launched;
        const { submissionId } = slotId
          ? await api("contest/submit", { id: contestId, problemId: slotId, data: { content } }, { token, proof })
          : await api("submission/submit", { problemId, content }, { token, proof });
        row.submitMs = now() - begin;
        if (!integer(submissionId, 1, 2147483647)) throw new Error("Invalid submission.");
        row.id = submissionId;
        while (now() - begin < 30000) {
          const meta = slotId
            ? (await api("contest/submission", { id: contestId, submissionId }, { token })).submission
            : (
                await api(
                  "submission/getSubmissionDetail",
                  { submissionId: String(submissionId), locale: "en_US" },
                  { token }
                )
              ).meta;
          if (meta.status !== "Pending") {
            row.accepted = meta.status === "Accepted" && meta.score === 100;
            row.verdictMs = now() - begin;
            return row;
          }
          await wait(150);
        }
        row.timeout = true;
      } catch {
        row.error = true;
      }
      return row;
    })
  );
  if (samples) {
    samples.submitMs = outcomes.map(row => row.submitMs).filter(observed);
    samples.verdictMs = outcomes.map(row => row.verdictMs).filter(observed);
  }
  const count = key => outcomes.filter(row => row[key]).length;
  const latencies = key => latency(outcomes.map(row => row[key]));
  return {
    planned: submissions,
    submitted: new Set(outcomes.map(row => row.id).filter(Boolean)).size,
    accepted: count("accepted"),
    errors: count("error"),
    timedOut: count("timeout"),
    startLag: latencies("startLagMs"),
    proof: latencies("proofMs"),
    submit: latencies("submitMs"),
    untilVerdict: latencies("verdictMs")
  };
}

export async function measureWindow(
  stack,
  manifest,
  options,
  label,
  { load = runLoad, fetchImpl = peerHttp.fetch, sample = sampleJudge, submit = submitWork } = {}
) {
  const offset = options.paired ? observationStart(stack.dir) : null;
  const [{ marker }] = await stack.query("SELECT COALESCE(MAX(id),0) AS marker FROM judge_job_attempt");
  const initial = { ...stack.ownership };
  const readings = [];
  const { samples } = options;
  let first, admission;
  let timer,
    closing,
    opened = false;
  const record = () => readings.push({ ...sample(stack.runner), ...schedulerReading(stack.dir) });
  const capture = async (url, init) => {
    if (init.headers?.Authorization || new URL(url).pathname === "/api/auth/login")
      await stack.assertOwnership(Number(new URL(url).port));
    const response = await fetchImpl(url, init, stack.assertOwnership);
    if (String(url) === stack.metricsUrls[0] && response.ok) {
      if (opened) {
        clearInterval(timer);
        record();
        const text = await response.clone().text();
        closing = eventLoop(text);
        if (samples)
          admission = admissionDelta(first, admissionReading(text, stack.ordinary.slotId), options.submissions);
      } else {
        if (samples) first = admissionReading(await response.clone().text(), stack.ordinary.slotId);
        opened = true;
        record();
        timer = setInterval(record, 100);
      }
    }
    return response;
  };
  let result;
  try {
    result = await load(
      {
        rate: options.rate,
        seconds: options.seconds,
        signedIn: 0.75,
        seed: options.seed,
        timeoutMs: 10000,
        metricsUrls: stack.metricsUrls
      },
      manifest,
      profile,
      {
        fetchImpl: capture,
        onPage: ms => samples?.pageMs.push(ms),
        duringWindow: (api, token) => submit(api, token, stack.ordinary, options, label)
      }
    );
  } finally {
    clearInterval(timer);
  }
  // Only this driver's ordinary submissions enter the otherwise private stack.
  const leases = await stack.query(
    `SELECT j.taskId, MIN(a.fence) AS fence, COUNT(*) AS attempts,
      TIMESTAMPDIFF(MICROSECOND,j.createdAt,MIN(a.startedAt))/1000 AS queueMs,
      TIMESTAMPDIFF(MICROSECOND,MIN(a.startedAt),j.finishedAt)/1000 AS gradingMs
      FROM judge_job j JOIN judge_job_attempt a ON a.taskId=j.taskId
      WHERE j.type='Submission' AND a.id>? GROUP BY j.taskId,j.createdAt,j.finishedAt ORDER BY j.createdAt,j.taskId`,
    [marker]
  );
  if (options.paired) applyQueueClock(leases, readObservations(stack.dir, offset));
  const measured = key =>
    latency(
      Array.from({ length: Math.max(leases.length, options.submissions) }, (_, i) =>
        leases[i]?.[key] == null ? null : Number(leases[i][key])
      )
    );
  if (samples)
    for (const key of ["queueMs", "gradingMs"])
      samples[key] = leases.map(row => (row[key] == null ? null : Number(row[key]))).filter(observed);
  const judge = closing ? resourceDelta(readings) : null;
  const queueWait = measured("queueMs"),
    grading = measured("gradingMs");
  const unknown = [];
  if (leases.length !== options.submissions || queueWait.unknown || grading.unknown)
    unknown.push("incomplete ordinary leases");
  if (!judge || judge.cpuMs == null || judge.sampledPeakMemoryBytes == null) unknown.push("missing cgroup reading");
  if (!judge?.schedulerSamples) unknown.push("missing judge reservation samples");
  if (!closing || closing.p99Ms == null) unknown.push("missing event loop histogram");
  if (result.metrics?.error || !result.metrics?.judgeQueue) unknown.push("metrics scrape unavailable");
  return {
    label,
    ...(samples ? { samples, admission: admission ?? {} } : {}),
    ownership: stack.ownership
      ? { proofs: stack.ownership.proofs - initial.proofs, retried: stack.ownership.retried - initial.retried }
      : null,
    startedAt: result.startedAt,
    arrival: result.arrival,
    signedInViews: result.signedInViews,
    pages: result.pages,
    requests: result.requests,
    submissions: {
      ...result.judging,
      queueWait,
      grading,
      attempts: leases.reduce((n, row) => n + Number(row.attempts), 0)
    },
    eventLoop: closing ?? null,
    judge,
    sql: result.metrics?.sql ?? null,
    queueByPriority: result.metrics?.queueWaitByClass ?? null,
    queueAge: result.metrics?.judgeQueue?.oldestQueuedSeconds ?? null,
    unknown
  };
}

export function compareWindows(before, during, ai) {
  const reasons = new Set([...before.unknown, ...during.unknown]);
  for (const window of [before, during]) {
    if (window.arrival.missed || window.pages.errorCount || window.requests.errorCount)
      reasons.add("incomplete page traffic");
    if (
      window.submissions.accepted !== window.submissions.planned ||
      window.submissions.submitted !== window.submissions.planned
    )
      reasons.add("incomplete submissions");
    if (window.judge?.oomKills > 0) reasons.add("judge OOM kill");
  }
  if (!(ai.requested > 0 && ai.runningBefore === ai.requested && ai.runningAfter > 0 && ai.failures === 0))
    reasons.add("scripted jobs did not span the measured window");
  if (before.judge?.samplesWithAi !== 0 || !(during.judge?.samplesWithAi > 0))
    reasons.add("judge AI overlap was not observed in the expected window");
  const ratio = (a, b) => (a > 0 && observed(b) ? b / a : null);
  const submit = ratio(before.submissions.submit.p95Ms, during.submissions.submit.p95Ms);
  if (submit == null) reasons.add("missing submit p95");
  return {
    target: 1.05,
    submitP95Ratio: submit,
    verdictP95Ratio: ratio(before.submissions.untilVerdict.p95Ms, during.submissions.untilVerdict.p95Ms),
    pageP95Ratio: ratio(before.pages.p95Ms, during.pages.p95Ms),
    withinTarget: reasons.size ? null : submit <= 1.05,
    unknown: [...reasons]
  };
}

export function capacityStack(options, provider) {
  if (!options.build) return { ...options, env: { HYHOJ_AI_PRIVATE_HOSTS: new URL(provider.url).host } };
  const { identity, settings, verifyBuild } = selectArm(options);
  return {
    ...options,
    tree: options.build,
    verifyBuild,
    env: {
      ...armEnvironment(options, settings, provider),
      ...(options.paired ? { LLMOJ_AI_BENCHMARK_QUEUE: "1" } : {})
    },
    identity: {
      ...identity,
      arm: options.arm,
      settings,
      draftPolicy,
      provider: "scripted",
      adapter: options.adapter,
      model: scriptedModel,
      maxTokens: 16384
    }
  };
}

const deliveredGenerator = row => row.role === "make" && row.status === 200 && row.elapsedMs != null && !row.aborted;

export async function measureCapacity(stack, options, provider, fixture, begin = () => {}) {
  begin("configuration");
  const timing = timingOptions(provider.timing.timingPreset, provider.timing.timeScale);
  const manifest = JSON.parse(fs.readFileSync(path.join(stack.dir, "benchmark.json"), "utf8"));
  const api = await client({
    url: stack.apiUrl,
    username: stack.login,
    password: stack.password,
    assertOwnership: stack.assertOwnership
  });
  if (options.identity) {
    begin("verification");
    await verifyRuntime(api, stack.runner, options.identity, stack.dir, { signal: stack.signal });
    begin("configuration");
  }
  await configure(api, provider, { adapter: options.adapter });
  begin("warmup");
  const warm = await runLoad(
    {
      rate: options.rate,
      seconds: 1,
      signedIn: 0.75,
      seed: options.seed,
      timeoutMs: 10000
    },
    manifest,
    profile,
    {
      fetchImpl: async (url, init) => {
        await stack.assertOwnership(Number(new URL(url).port));
        return peerHttp.fetch(url, init, stack.assertOwnership);
      },
      duringWindow: (call, token) => submitWork(call, token, stack.ordinary, { seconds: 1, submissions: 1 }, "warm")
    }
  );
  if (warm.judging.accepted !== 1 || warm.pages.errorCount) throw new Error("Warm-up failed.");
  begin("ordinary");
  const before = await measureWindow(stack, manifest, options, "ordinary");
  const ids = [];
  const activity = async () => {
    const rows = await stack.query("SELECT status FROM ai_job WHERE id IN (" + ids.map(() => "?").join(",") + ")", ids);
    return {
      running: rows.filter(row => row.status === "running").length,
      failed: rows.filter(row => row.status === "failed").length
    };
  };
  try {
    begin("ai_start");
    for (let i = 0; i < options.jobs; i++) ids.push(await startJob(api, fixture, { track: "T4", count: 10 }));
    const preparationMs = timing.timingPreset === "realistic" ? 60000 : 30000;
    const deadline = performance.now() + Math.max(30000, Math.min(600000, preparationMs / timing.timeScale));
    let initial;
    while (performance.now() < deadline) {
      initial = await activity();
      if (
        initial.failed ||
        (initial.running === ids.length && provider.log.filter(deliveredGenerator).length >= ids.length)
      )
        break;
      await delay(100);
    }
    if (provider.log.filter(deliveredGenerator).length < ids.length) throw new Error("AI_START_FAILED");
    begin("concurrent");
    const during = await measureWindow(stack, manifest, options, "concurrent");
    const final = await activity();
    const ai = {
      problem: fixture.id,
      requested: ids.length,
      runningBefore: initial?.running,
      runningAfter: final.running,
      failures: final.failed,
      providerRequests: provider.log.length,
      timing: provider.timing
    };
    return {
      version: 1,
      identity: options.identity ?? null,
      ownership: stack.ownership,
      workload: {
        ...timing,
        seed: options.seed,
        rate: options.rate,
        seconds: options.seconds,
        contest: !!options.contest,
        signedIn: 0.75,
        proofOfWork: stack.proofOfWork,
        rateLimit: stack.rateLimit
      },
      worker: {
        slots: options.slots,
        aiSlots: options.aiSlots,
        memoryMiB: options.memoryMiB,
        execution: options.execution,
        judgeProgram: stack.runner.judgeProgram,
        sandboxImage: stack.runner.sandboxImage
      },
      before,
      during,
      ai,
      comparison: { ...timing, ...compareWindows(before, during, ai) }
    };
  } finally {
    for (const id of ids) {
      const [row] = await stack.query("SELECT status FROM ai_job WHERE id=?", [id]);
      if (["running", "queued"].includes(row?.status)) await api("ai/cancel", { id });
    }
  }
}

export function optionsFor(values) {
  const options = {
    ...timingOptions(values.timing ?? "fast", Number(values["time-scale"] ?? 1)),
    tree: path.resolve(values.tree ?? path.join(import.meta.dirname, "../..")),
    build: values.build ? path.resolve(values.build) : null,
    arm: values.arm ?? "current",
    variant: values.variant ?? "B0",
    adapter: values.adapter ?? "chat",
    dir: values.dir,
    rootfs: values.rootfs,
    account: values.account,
    basePort: Number(values["base-port"] ?? 28400),
    slots: Number(values.slots ?? 2),
    memoryMiB: Number(values["memory-mib"] ?? 1024),
    aiSlots: Number(values["ai-slots"] ?? 1),
    execution: values.execution ?? "local",
    rate: Number(values.rate ?? 20),
    seconds: Number(values.seconds ?? 8),
    submissions: Number(values.submissions ?? 4),
    jobs: Number(values.jobs ?? 2),
    seed: Number(values.seed ?? 1),
    contest: values.contest
  };
  if (
    !values.rootfs ||
    !values.account ||
    values.build === "" ||
    values.tree === "" ||
    (!options.build && (values.arm != null || values.variant != null)) ||
    (options.arm !== "current" && (!Object.hasOwn(frozen.arms, options.arm) || values.variant != null)) ||
    !Object.hasOwn(frozen.arms, options.variant) ||
    !["chat", "responses", "anthropic"].includes(options.adapter) ||
    !["local", "judges"].includes(options.execution) ||
    !integer(options.slots, 1, 511) ||
    !integer(options.aiSlots, 1, options.slots) ||
    !integer(options.memoryMiB, 1, 1048576) ||
    !integer(options.rate, 1, 200) ||
    !integer(options.seconds, 1, 600) ||
    !integer(options.submissions, 1, Math.min(options.seconds, 100)) ||
    !integer(options.jobs, 1, 3) ||
    !integer(options.seed, 0, 0xffffffff)
  )
    throw new Error(usage);
  return options;
}

export function capacityFailure(error, phase, dir, ownership) {
  const code = stackFailure(error) || phase.toUpperCase() + "_FAILED";
  const port = ownershipPort(error);
  const detail =
    code === "SOCKET_OWNERSHIP_NOT_PROVEN"
      ? ` (phase=${phase}, port=${port ?? "unknown"}${ownership ? `, retried=${ownership.retried}/${ownership.proofs}` : ""})`
      : "";
  const logs = new Set([error.logFile, dir && path.join(dir, "judge.log")].filter(Boolean));
  return code + detail + (logs.size ? ". Inspect " + [...logs].join(" and ") : "");
}

export function pairOptions(values) {
  const pairs = Number(values.pairs ?? 8);
  const seconds = Number(values.seconds ?? 7);
  const submissions = Number(values.submissions ?? 13);
  if (
    !values.baseline ||
    !values["baseline-build"] ||
    !values.build ||
    !values["baseline-account"] ||
    values.account === values["baseline-account"] ||
    values.contest ||
    values.arm ||
    values.variant ||
    !integer(pairs, 1, 20) ||
    !integer(seconds, 1, 60) ||
    pairs * seconds * 12 > 800 ||
    !integer(submissions, 1, Math.min(100, seconds * 4))
  )
    throw new Error(usage);
  const common = { ...optionsFor({ ...values, seconds, submissions: 1 }), submissions, contest: true, paired: true };
  if (!integer(common.basePort, 1024, 65509)) throw new Error(usage);
  return {
    pairs,
    current: common,
    baseline: {
      ...common,
      tree: path.resolve(values.baseline),
      build: path.resolve(values["baseline-build"]),
      account: values["baseline-account"],
      basePort: common.basePort + 10,
      arm: "B0",
      dir: values.dir ? values.dir + "-baseline" : undefined
    }
  };
}

// Replays can be deleted before the window closes. Match the observed
// dispatches to the durable attempts, including interrupted and retried work.
export async function aiLeaseSamples(stack, offset, origin) {
  const operations = new Map(
    readObservations(stack.dir, offset)
      .filter(event => event.taskId && event.operation)
      .map(event => [event.taskId, event.operation])
  );
  if (!operations.size) return [];
  const rows = await stack.query(
    `SELECT taskId, UNIX_TIMESTAMP(startedAt)*1000 AS startMs,
      TIMESTAMPDIFF(MICROSECOND,startedAt,endedAt)/1000 AS heldMs, outcome
      FROM judge_job_attempt WHERE taskId IN (${[...operations].map(() => "?").join(",")}) ORDER BY id`,
    [...operations.keys()]
  );
  return rows.map(row => ({
    operation: operations.get(row.taskId),
    startMs: Number(row.startMs) - origin,
    heldMs: row.heldMs == null ? null : Number(row.heldMs),
    outcome: row.outcome
  }));
}

export async function waitForAiStart(
  { states, jobs, calls, busy, signal },
  { now = () => performance.now(), wait = delay } = {}
) {
  const until = now() + 30000;
  while (now() < until) {
    const rows = await states();
    if (rows.some(r => r.status === "failed")) return false;
    if (
      rows.filter(r => r.status === "running").length === jobs &&
      calls().filter(deliveredGenerator).length >= jobs &&
      busy()
    )
      return now() < until;
    if (now() < until) await wait(100, undefined, { signal });
  }
  return false;
}

async function prepareArm(stack, options, provider, fixture) {
  const manifest = JSON.parse(fs.readFileSync(path.join(stack.dir, "benchmark.json"), "utf8"));
  const credentials = { username: stack.login, password: stack.password };
  const api = await client({ url: stack.apiUrl, ...credentials, assertOwnership: stack.assertOwnership });
  await verifyRuntime(api, stack.runner, options.identity, stack.dir, { signal: stack.signal });
  await configure(api, provider, { adapter: options.adapter });
  // An ended contest only accepts a manager's submissions. Keep the seeded
  // viewer's privileges unchanged for live contests, practice and page views.
  const manager = apiClient({ url: new URL(stack.apiUrl).origin, timeoutMs: 10000 }, async (url, init) => {
    await stack.assertOwnership(Number(new URL(url).port));
    return peerHttp.fetch(url, init, stack.assertOwnership);
  });
  const token = await login(manager, credentials, 10000);
  const ordinary = {
    live: stack.ordinary,
    contest: { ...stack.ordinary, contestId: 2, slotId: stack.ordinary.endedSlotId },
    practice: { problemId: stack.ordinary.problemId }
  };
  let opened = -Infinity;
  async function window({ kind, seed, index }, warm = false) {
    opened = performance.now();
    const workload = { ...options, seed, samples: { pageMs: [] }, ...(warm ? { submissions: 1, seconds: 1 } : {}) };
    const submit = kind === "contest" ? (_api, _token, ...args) => submitWork(manager, token, ...args) : submitWork;
    const result = await measureWindow({ ...stack, ordinary: ordinary[kind] }, manifest, workload, kind + "-" + index, {
      submit
    });
    const { judge, submissions, arrival, pages, requests, samples, admission, eventLoop, queueAge } = result;
    const errors = [...result.unknown];
    if (arrival.missed || pages.errorCount || requests.errorCount) errors.push("incomplete pages");
    if (
      submissions.submitted !== workload.submissions ||
      submissions.accepted !== workload.submissions ||
      submissions.attempts !== workload.submissions
    )
      errors.push("failed, missing or repeated submissions");
    if (judge?.oomKills !== 0) errors.push("missing resource counter or OOM");
    return {
      startedAt: result.startedAt,
      errors,
      samples,
      admission,
      judge,
      eventLoop,
      queueAge,
      arrival,
      submissions,
      pageErrors: pages.errorCount,
      requestErrors: requests.errorCount
    };
  }
  const warmup = {};
  for (const kind of kinds) {
    warmup[kind] = await window({ kind, seed: options.seed, index: "warm" }, true);
    if (warmup[kind].submissions.accepted !== 1 || warmup[kind].pageErrors) throw new Error("WARMUP_FAILED");
  }
  async function measure(meta) {
    stack.signal.throwIfAborted();
    // A person gets 20 challenges in ten seconds. Do this before launching
    // either job so consecutive windows don't skip the first compilations.
    const rest = opened + 10500 - performance.now();
    if (rest > 0) await delay(rest, undefined, { signal: stack.signal });
    if (!meta.ai) {
      const result = await window(meta);
      if (result.judge?.samplesWithAi !== 0) result.errors.push("unexpected AI activity");
      return result;
    }
    const ids = [];
    const states = () =>
      stack.query("SELECT status FROM ai_job WHERE id IN (" + ids.map(() => "?").join(",") + ")", ids);
    const count = rows => rows.filter(r => r.status === "running").length;
    const requests = provider.log.length;
    const offset = observationStart(stack.dir);
    let concurrent;
    let drained = false;
    try {
      for (let i = 0; i < options.jobs; i++) ids.push(await startJob(api, fixture, { track: "T4", count: 10 }));
      const ready = await waitForAiStart({
        states,
        jobs: ids.length,
        calls: () => provider.log.slice(requests),
        busy: () => schedulerReading(stack.dir)?.runningAi,
        signal: stack.signal
      });
      if (ready) {
        concurrent = await window(meta);
        const final = await states();
        const origin = Date.parse(concurrent.startedAt);
        concurrent.ai = {
          requested: ids.length,
          runningBefore: ids.length,
          runningAfter: count(final),
          failed: final.filter(r => r.status === "failed").length,
          requests: provider.log.length - requests,
          calls: provider.log.slice(requests).map(({ role, startMs }) => ({ role, startMs: startMs - origin }))
        };
        if (!count(final) || concurrent.ai.failed || !concurrent.judge?.samplesWithAi)
          concurrent.errors.push("unconfirmed AI overlap or failure");
      }
    } finally {
      // Do not leave the other arm sharing CPU with this arm's generators.
      for (const id of ids) {
        const [job] = await stack.query("SELECT status FROM ai_job WHERE id=?", [id]);
        if (["running", "queued"].includes(job?.status)) await api("ai/cancel", { id });
      }
      const drain = performance.now() + 10000;
      while (ids.length) {
        await delay(150, undefined, { signal: stack.signal });
        const sample = schedulerReading(stack.dir);
        drained =
          sample?.slots === 0 &&
          !sample.waiting &&
          !(await states()).some(r => ["running", "queued"].includes(r.status));
        if (drained || performance.now() >= drain) break;
      }
    }
    if (!drained) throw new Error("AI_DRAIN_TIMEOUT");
    if (!concurrent)
      return {
        errors: ["AI start conditions not met within 30 seconds"],
        samples: { pageMs: [], submitMs: [], queueMs: [], verdictMs: [], gradingMs: [] },
        admission: {}
      };
    if (options.execution === "judges")
      concurrent.ai.leases = await aiLeaseSamples(stack, offset, Date.parse(concurrent.startedAt));
    return concurrent;
  }
  return { warmup, measure };
}

export async function pairedWindows(arms, pairs, seed, deadline) {
  const windows = [];
  for (const meta of schedule(pairs, seed)) {
    if (performance.now() >= deadline) break;
    const row = { ...meta };
    for (const key of meta.first === "baseline" ? ["baseline", "current"] : ["current", "baseline"])
      row[key] = await arms[key].measure(meta);
    windows.push(row);
  }
  return windows;
}

async function pairedRun(values, begin) {
  const { current, baseline, pairs } = pairOptions(values);
  const {
    rate,
    seconds,
    submissions,
    seed,
    jobs,
    slots,
    memoryMiB,
    aiSlots,
    execution,
    timingPreset,
    timeScale,
    adapter
  } = current;
  const start = performance.now();
  // Budget includes startup. Stop taking new pairs after 22 minutes and
  // interrupt work after 24, leaving time for both normal teardowns.
  const deadline = AbortSignal.timeout(24 * 60000);
  const fixture = problem("ledger");
  const providers = [];
  const targets = {};
  try {
    for (const [key, plan] of Object.entries({ baseline, current })) {
      begin("provider");
      const provider = await startProvider({ fixture, timingPreset, timeScale });
      providers.push(provider);
      begin("build");
      targets[key] = { ...capacityStack(plan, provider), deadline };
    }
    begin("startup");
    return await withStack(targets.baseline, async left =>
      withStack(targets.current, async right => {
        if (!left.runner.sandboxImage || left.runner.sandboxImage !== right.runner.sandboxImage)
          throw new Error("IMAGE_MISMATCH");
        const profile = {
          queueClock: "backend-monotonic-us-v1",
          aiStart: "make-after-rest-v1",
          rate,
          seconds,
          submissions,
          jobs,
          slots,
          memoryMiB,
          aiSlots,
          execution,
          timingPreset,
          timeScale,
          adapter,
          image: left.runner.sandboxImage,
          baseline: targets.baseline.identity,
          current: targets.current.identity
        };
        begin("warmup");
        const arms = {
          baseline: await prepareArm(left, targets.baseline, providers[0], fixture),
          current: await prepareArm(right, targets.current, providers[1], fixture)
        };
        begin("paired");
        const windows = await pairedWindows(arms, pairs, seed, start + 22 * 60000);
        const run = {
          id: randomUUID(),
          seed,
          pairs,
          windows,
          complete: windows.length === pairs * 6,
          warmup: { baseline: arms.baseline.warmup, current: arms.current.warmup },
          elapsedMs: performance.now() - start
        };
        return comparison([{ version: 2, profile, runs: [run] }]);
      })
    );
  } finally {
    for (const provider of providers) await provider.close();
  }
}

function writeComparison(report, file) {
  const text = JSON.stringify(report) + "\n";
  if (file) fs.writeFileSync(file, text, { mode: 0o600, flag: "wx" });
  else process.stdout.write(text);
  if (report.runs.some(run => !run.complete) || Object.values(report.summary).some(row => row.errors.length))
    process.exitCode = 1;
}

if (import.meta.main) {
  let phase = "options";
  let dir;
  let ownership;
  try {
    const { values } = parseArgs({
      options: {
        ...Object.fromEntries(
          [
            "baseline",
            "baseline-build",
            "baseline-account",
            "pairs",
            "dir",
            "tree",
            "build",
            "arm",
            "variant",
            "adapter",
            "account",
            "rootfs",
            "slots",
            "memory-mib",
            "ai-slots",
            "base-port",
            "execution",
            "rate",
            "seconds",
            "submissions",
            "jobs",
            "seed",
            "timing",
            "time-scale",
            "out"
          ].map(name => [name, { type: "string" }])
        ),
        merge: { type: "string", multiple: true },
        help: { type: "boolean" },
        contest: { type: "boolean" }
      }
    });
    if (values.help) console.log(usage);
    else if (values.merge) {
      if (Object.keys(values).some(name => !["merge", "out"].includes(name))) throw new Error(usage);
      phase = "merge";
      writeComparison(comparison(values.merge.map(file => JSON.parse(fs.readFileSync(file, "utf8")))), values.out);
    } else if (["baseline", "baseline-build", "baseline-account", "pairs"].some(key => key in values)) {
      const result = await pairedRun(values, next => {
        phase = next;
      });
      phase = "output";
      writeComparison(result, values.out);
    } else {
      const options = optionsFor(values);
      if (options.dir) dir = path.resolve(options.dir);
      phase = "provider";
      const fixture = problem("ledger");
      const provider = await startProvider({
        fixture,
        timingPreset: options.timingPreset,
        timeScale: options.timeScale
      });
      try {
        phase = "build";
        const target = capacityStack(options, provider);
        phase = "startup";
        const result = await withStack(target, stack => {
          dir = stack.dir;
          ownership = stack.ownership;
          return measureCapacity(stack, target, provider, fixture, next => {
            if (!stack.signal.aborted) phase = next;
          });
        });
        phase = "output";
        const output = JSON.stringify(result, null, 2) + "\n";
        if (values.out) fs.writeFileSync(values.out, output, { mode: 0o600, flag: "wx" });
        else process.stdout.write(output);
        if (result.comparison.withinTarget === null) process.exitCode = 1;
      } finally {
        await provider.close();
      }
    }
  } catch (error) {
    console.error(error.message === usage ? usage : capacityFailure(error, phase, dir, ownership));
    process.exitCode = 1;
  }
}
