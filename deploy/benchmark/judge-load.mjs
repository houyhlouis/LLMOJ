// Two matched page and compiled-submission workloads against one fresh, warmed stack.
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { stackFailure, withStack } from "../dev/benchmark-stack.mjs";
import { ownershipPort, peerHttp } from "../dev/ownership.mjs";
import { sampleBytes } from "../dev/judge-sampler.mjs";
import { contributorExample } from "../dev/stack.mjs";
import { actionProof, runLoad } from "./load.mjs";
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
  { submissions, seconds },
  label,
  { now = () => performance.now(), wait = delay } = {}
) {
  const { problemId, slotId } = ordinary;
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
          ? await api("contest/submit", { id: 1, problemId: slotId, data: { content } }, { token, proof })
          : await api("submission/submit", { problemId, content }, { token, proof });
        row.submitMs = now() - begin;
        if (!integer(submissionId, 1, 2147483647)) throw new Error("Invalid submission.");
        row.id = submissionId;
        while (now() - begin < 30000) {
          const meta = slotId
            ? (await api("contest/submission", { id: 1, submissionId }, { token })).submission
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
  const [{ marker }] = await stack.query("SELECT COALESCE(MAX(id),0) AS marker FROM judge_job_attempt");
  const initial = { ...stack.ownership };
  const readings = [];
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
        closing = eventLoop(await response.clone().text());
      } else {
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
        duringWindow: (api, token) => submit(api, token, stack.ordinary, options, label)
      }
    );
  } finally {
    clearInterval(timer);
  }
  // Only this driver's ordinary submissions enter the otherwise private stack.
  const leases = await stack.query(
    `SELECT COUNT(*) AS attempts,
      TIMESTAMPDIFF(MICROSECOND,j.createdAt,MIN(a.startedAt))/1000 AS queueMs,
      TIMESTAMPDIFF(MICROSECOND,MIN(a.startedAt),j.finishedAt)/1000 AS gradingMs
      FROM judge_job j JOIN judge_job_attempt a ON a.taskId=j.taskId
      WHERE j.type='Submission' AND a.id>? GROUP BY j.taskId,j.createdAt,j.finishedAt`,
    [marker]
  );
  const measured = key =>
    latency(
      Array.from({ length: Math.max(leases.length, options.submissions) }, (_, i) =>
        leases[i]?.[key] == null ? null : Number(leases[i][key])
      )
    );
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
    env: armEnvironment(options, settings, provider),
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
        (initial.running === ids.length &&
          provider.log.filter(row => row.role === "make" && row.status === 200).length >= ids.length)
      )
        break;
      await delay(100);
    }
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

if (import.meta.main) {
  let phase = "options";
  let dir;
  let ownership;
  try {
    const { values } = parseArgs({
      options: {
        ...Object.fromEntries(
          [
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
        help: { type: "boolean" },
        contest: { type: "boolean" }
      }
    });
    if (values.help) console.log(usage);
    else {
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
