#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { parseArgs } from "node:util";
import { setTimeout as pause } from "node:timers/promises";
import { executionCounts } from "../../dev/judge-sampler.mjs";
import { withStack, stackFailure } from "../../dev/benchmark-stack.mjs";
import { ownershipPort } from "../../dev/ownership.mjs";
import { judgeOptions, validateStack } from "../../dev/judge.mjs";
import { armEnvironment, checkFixture, digest, priceTable, selectArm } from "./arms.mjs";
import { authoringFixture, submittedSource } from "./protocol.mjs";
import { problem } from "./fixtures/index.mjs";
import { draftPolicy } from "./fixtures/draft.mjs";
import { verifyRuntime } from "./build.mjs";
import { startProvider, scriptedModel, failureKinds, timingOptions } from "./provider.mjs";
import { client, configure, prepareJob, scopeOf, startJob, waitJob } from "./site.mjs";
import { evaluate, evaluateDraft, externalProblem, grade, measurePrior, referenceOutcome } from "./evaluate.mjs";
import { beginGoal, finishGoal } from "./goals.mjs";
import { collect, observationStart, receiptTotals } from "./collect.mjs";
import { reconcile, tracedCount, judgeWorkKnown } from "./reconcile.mjs";
import { operatorCheck } from "./check-model.mjs";

const root = path.resolve(import.meta.dirname, "../../..");
const usage = `node deploy/benchmark/ai/run.mjs --tree DIR --build DIR --dir EMPTY --base-port N --rootfs DIR --account USER --output FILE
  [--arm defaults|agent|graph|legacy|execution|current|B0|B1|B1-shared|B1-receipts|B1-promotion] [--variant B0|B1|B1-shared|B1-receipts|B1-promotion]
  [--problem ledger] [--track T1|T2|T4|T5|T6|T7|T8|T9] [--count N] [--execution local|judges]
  [--adapter chat|responses|anthropic] [--failure 429|poll-429|timeout|truncated|broken]
  [--interrupt model|judge|transfer|sealed|publication] [--cache cold|warm] [--repetition N]
  [--ai-benchmark count] [--timing realistic|fast] [--time-scale 1] [--timeout-ms N] [--slots N] [--memory-mib N] [--ai-slots N] [--provider-config FILE]
Realistic timing is the scripted default. The time scale divides simulated delays only.
Use a fresh stack directory and an independent port range per process. Requires a Linux judge and a current sudo ticket.
Provider config is opt-in outside CI only. Supply a private JSON file with allowPaid=true, budget.requests,
budget.tokens and llm.{type,baseUrl,apiKey,model,maxTokens}. The server enforces request and token limits.

For a single interactive compatibility check with site owner consent, use
node deploy/benchmark/ai/run.mjs --check-provider responses|chat|deepseek|anthropic --site-access FILE --max-cost USD:0.10 [--role default]
FILE must be private (0600) JSON containing the HTTPS site origin in site and its owner's site session in token.
The signed-in owner must already have a saved model. No provider credentials on the command line.
Review the quoted full allowance before confirming. Provider charges may differ from the site estimate.
Results separate passed, failed, blocked and untested capabilities. No paid check runs in CI.`;

function choose(value, choices) {
  if (!choices.includes(value)) throw new Error("INVALID_OPTION");
  return value;
}

function number(value, min, max) {
  if (!/^\d+$/.test(String(value)) || !Number.isSafeInteger(Number(value)) || value < min || value > max)
    throw new Error("INVALID_LIMIT");
  return Number(value);
}

export function options(args) {
  const keys = [
    "tree",
    "build",
    "dir",
    "base-port",
    "rootfs",
    "account",
    "output",
    "arm",
    "variant",
    "problem",
    "track",
    "count",
    "execution",
    "adapter",
    "failure",
    "interrupt",
    "cache",
    "repetition",
    "timeout-ms",
    "timing",
    "time-scale",
    "delay-seed",
    "slots",
    "memory-mib",
    "ai-slots",
    "ai-benchmark",
    "provider-config"
  ];
  const { values: v } = parseArgs({ args, options: Object.fromEntries(keys.map(k => [k, { type: "string" }])) });
  const track = choose(v.track ?? "T4", ["T1", "T2", "T4", "T5", "T6", "T7", "T8", "T9"]);
  const failure = choose(v.failure ?? (track === "T7" ? "broken" : null), [null, ...failureKinds]);
  const interrupt = choose(v.interrupt ?? (track === "T9" ? "model" : null), [
    null,
    "model",
    "judge",
    "transfer",
    "sealed",
    "publication"
  ]);
  if (interrupt && track !== "T9") throw new Error("INTERRUPT_REQUIRES_T9");
  if (track === "T7" && failure !== "broken") throw new Error("T7_REQUIRES_BROKEN_PROGRAM");
  const background = failure === "poll-429" || interrupt === "model";
  const adapter = choose(v.adapter ?? (background ? "responses" : "chat"), ["chat", "responses", "anthropic"]);
  if (background && adapter !== "responses") throw new Error("POLL_REQUIRES_RESPONSES");
  const count = number(v.count ?? (track === "T5" ? 100 : track === "T2" ? 5 : 10), 5, 1000);
  if (track === "T4" && ![10, 20].includes(count)) throw new Error("INVALID_T4_COUNT");
  if (track === "T5" && !((count >= 100 && count <= 300) || count === 1000)) throw new Error("INVALID_T5_COUNT");
  if (!v.build || !v.dir || !v.output || !v.rootfs || !v.account) throw new Error("MISSING_STACK_OPTIONS");
  const basePort = number(v["base-port"] ?? 28400, 1024, 65529);
  const dir = path.resolve(v.dir);
  validateStack(dir, basePort);
  const cache = choose(v.cache ?? "cold", ["cold", "warm"]);
  if (cache === "warm" && track === "T9") throw new Error("WARMUP_WOULD_CONSUME_INTERRUPT");
  const liveFile = v["provider-config"];
  if (v.arm === "agent" && (liveFile || !["T2", "T4", "T5", "T6", "T7"].includes(track) || adapter !== "chat"))
    throw new Error("SCRIPTED_AGENT_REQUIRED");
  if (
    liveFile &&
    (process.env.CI ||
      cache === "warm" ||
      failure ||
      interrupt ||
      v.adapter ||
      v.timing != null ||
      v["delay-seed"] != null ||
      v["time-scale"] != null)
  )
    throw new Error("UNSAFE_PAID_RUN");
  const timing = timingOptions(v.timing, Number(v["time-scale"] ?? 1));
  const output = path.resolve(v.output);
  if (fs.existsSync(output) || !fs.existsSync(path.dirname(output)) || output.startsWith("/opt/LLMOJ/"))
    throw new Error("CHOOSE_NEW_OUTPUT_FILE");
  return {
    ...judgeOptions({
      tree: path.resolve(v.tree ?? root),
      dir,
      account: v.account,
      rootfs: v.rootfs,
      slots: number(v.slots ?? 2, 1, 511),
      memoryMiB: number(v["memory-mib"] ?? 1024, 1, 1048576),
      aiSlots: number(v["ai-slots"] ?? 1, 1, 511)
    }),
    basePort,
    ...(v["ai-benchmark"] !== undefined && { aiBenchmark: choose(v["ai-benchmark"], ["count"]) }),
    build: path.resolve(v.build),
    output,
    track,
    count,
    failure,
    interrupt,
    adapter,
    background,
    cache,
    liveFile,
    problem: v.problem ?? "ledger",
    arm: v.arm ?? "current",
    ...(v.arm === "agent" && { engine: "hybrid" }),
    ...(["graph", "legacy"].includes(v.arm) && { engine: v.arm }),
    ...(v["delay-seed"] != null && { delaySeed: number(v["delay-seed"], 1, 2147483647) }),
    variant: v.variant ?? "B0",
    execution: choose(v.execution ?? "local", ["local", "judges"]),
    repetition: number(v.repetition ?? 1, 1, 100000),
    ...timing,
    timeoutMs: number(
      v["timeout-ms"] ?? (track === "T5" || timing.timingPreset === "realistic" ? 600000 : 120000),
      1000,
      3600000
    )
  };
}

export function validateLive(config) {
  const { allowPaid, llm, budget } = config;
  if (
    allowPaid !== true ||
    !llm ||
    !budget ||
    !Number.isInteger(budget.requests) ||
    !Number.isInteger(budget.tokens) ||
    !Number.isInteger(llm.maxTokens) ||
    typeof llm.model !== "string" ||
    !llm.model ||
    typeof llm.apiKey !== "string" ||
    !llm.apiKey.trim()
  )
    throw new Error("EXPLICIT_BUDGET_REQUIRED");
  number(budget.requests, 1, 100000);
  number(budget.tokens, 1, 1e12);
  number(llm.maxTokens, 512, Math.min(1e6, budget.tokens));
  choose(llm.type, ["chat", "responses", "anthropic"]);
  const url = new URL(llm.baseUrl);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash)
    throw new Error("INVALID_PROVIDER_ORIGIN");
  return { llm, budget: { requests: budget.requests, tokens: budget.tokens } };
}

function readLive(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.uid !== process.getuid() || stat.mode & 0o077 || stat.size > 16384)
    throw new Error("EXPECTED_PRIVATE_CONFIG");
  return validateLive(JSON.parse(fs.readFileSync(file, "utf8")));
}

export function scriptedUsage(log, adapter) {
  const tariff = priceTable(adapter);
  const model = tariff.models[adapter + "/" + scriptedModel];
  const posts = log.filter(row => row.operation === "generate");
  const searches = log.filter(row => row.operation === "search");
  const reported = posts.map(post =>
    log.find(
      row =>
        !row.aborted &&
        Number.isSafeInteger(post.generation) &&
        row.generation === post.generation &&
        [row.input, row.output, row.cachedInput, row.cacheWrites].every(n => observedCount(n) != null) &&
        row.cachedInput + row.cacheWrites <= row.input
    )
  );
  const complete = !!posts.length && reported.every(Boolean);
  return {
    generations: posts.length || null,
    tokens: complete ? reported.reduce((sum, row) => sum + row.input + row.output, 0) : null,
    cost:
      complete && searches.every(row => row.status === 200 && !row.aborted)
        ? reported.reduce(
            (sum, row) =>
              sum +
              ((row.input - row.cachedInput - row.cacheWrites) * model.input +
                row.cachedInput * model.read +
                row.cacheWrites * model.write +
                row.output * model.output) /
                1e6,
            searches.length * tariff.searchCredit
          )
        : null
  };
}

export function solutionCompilers(count, before, physical) {
  if (![count, before?.compilers, physical?.compilers].every(n => Number.isSafeInteger(n) && n >= 0)) return null;
  const delta = count - before.compilers;
  return delta >= 0 && delta <= physical.compilers ? delta : null;
}

export function testedSolution(start, end, log, adapter) {
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  const window = log?.filter(r => r.startMs >= start && r.startMs <= end);
  const complete = window?.length && window.every(r => Number.isFinite(r.elapsedMs) && r.startMs + r.elapsedMs <= end);
  const usage = complete ? scriptedUsage(window, adapter) : { generations: null, tokens: null, cost: null };
  return { elapsedMs: end - start, ...usage };
}

// Retain the complete workflow for diagnostics. Consumers of the ordinary
// result metrics must not charge publication to a solution-only comparison.
export function solutionMetrics(run) {
  const { elapsedMs, testedMs, generations, cost, tokens, completed, verified, failure, freshBuilds } = run;
  const window = run.solutionScope;
  const reference = referenceOutcome(run.quality?.referenceRun);
  const refused = reference === "refused";
  const unavailable = reference === "inconclusive" || run.quality?.referenceRun === null;
  const time = refused || unavailable ? null : (window?.elapsedMs ?? null);
  return {
    ...run,
    reference,
    workflowTotals: run.workflowTotals ?? {
      elapsedMs,
      testedMs,
      generations,
      cost,
      tokens,
      completed,
      verified,
      failure,
      compilers: run.physical?.compilers ?? null,
      freshBuilds
    },
    elapsedMs: time,
    testedMs: time,
    generations: window?.generations ?? null,
    tokens: window?.tokens ?? null,
    cost: window?.cost ?? null,
    freshBuilds: null,
    completed: window || refused ? true : null,
    verified: refused ? false : unavailable ? null : window ? true : null,
    failure: refused
      ? "VERIFICATION_FAILED"
      : unavailable
        ? reference === "inconclusive"
          ? "GRADING_INCONCLUSIVE"
          : (failure ?? "GRADING_MISSING")
        : window
          ? null
          : (failure ?? null)
  };
}

export function hostSample() {
  return { at: new Date().toISOString(), loadAverage: os.loadavg(), freeMemoryBytes: os.freemem() };
}

// Never include driver messages, child arguments, SQL or a provider response.
export function failureInfo(error, phase, dir) {
  const known = stackFailure(error);
  const port = ownershipPort(error);
  const failure =
    known || (/^[A-Z][A-Z0-9_]{0,79}$/.test(error.message) ? error.message : phase.toUpperCase() + "_FAILED");
  const file = failure.startsWith("JUDGE_") ? "judge.log" : failure.startsWith("BACKEND_") ? "backend.log" : null;
  return { failure, phase, ...(port ? { port } : {}), ...(dir && file ? { logFile: path.join(dir, file) } : {}) };
}

const observedCount = value => (Number.isSafeInteger(value) && value >= 0 ? value : null);

export function measuredWork(measurements, live) {
  const result = { freshBuilds: tracedCount(measurements, "freshBuild") };
  if (live) {
    const accounting = measurements?.accounting;
    const input = observedCount(accounting?.input);
    const output = observedCount(accounting?.output);
    result.tokens = accounting?.complete && input != null && output != null ? observedCount(input + output) : null;
    result.cost =
      result.tokens != null && Number.isFinite(accounting.cost) && accounting.cost >= 0 ? accounting.cost : null;
    result.generations = tracedCount(measurements, "logicalGenerations");
  }
  return result;
}

// A terminal response can precede the last asynchronous event batch. An older backend
// rejects unrecognized DTO keys, and its compact projection cannot reconstruct these spans.
export async function terminalDetail(api, id, includeSpans) {
  const body = includeSpans ? { id, includeSpans: true } : { id };
  const deadline = performance.now() + 2000;
  let detail = await api("ai/jobDetail", body);
  for (let attempt = 0; includeSpans && !detail.measurements?.complete && attempt < 10; attempt++) {
    if (performance.now() + 150 > deadline) break;
    await pause(150);
    detail = await api("ai/jobDetail", body);
  }
  return detail;
}

// The comparison owns this disposable package. Approve only the exact
// allocation shown by the normal review API, at most once for each job.
export async function reviewAllocation(api, job, plan, result, wait) {
  if (
    plan.liveFile ||
    job.status !== "failed" ||
    !job.error?.startsWith("AI_ALLOCATION_REVIEW_REQUIRED") ||
    result.allocationApproved
  )
    return job;
  const review = job.allocationReview ?? job.result?.allocationReview;
  if (!/^[0-9a-f]{64}$/.test(review?.digest)) return job;
  const { id, queued } = await api("ai/approveAllocation", { id: job.id, digest: review.digest });
  if (id !== job.id || !queued) throw new Error("ALLOCATION_NOT_APPROVED");
  result.interventions++;
  result.allocationApproved = true;
  return wait();
}

export async function runJob(stack, api, fixture, plan, provider, result) {
  result.phase = "prepare";
  const protocolAgent = plan.arm === "agent" && fixture.type !== "Traditional";
  const params = protocolAgent
    ? {
        action: "testdata",
        count: plan.count,
        problemId: await externalProblem(
          api,
          stack.minioPort,
          authoringFixture(fixture),
          { inputs: fixture.samples.map(s => s.inputData), outputs: [] },
          stack.assertOwnership
        )
      }
    : plan.track === "T6" || fixture.programs?.checker
      ? {
          action: "testdata",
          count: plan.count,
          problemId: await externalProblem(
            api,
            stack.minioPort,
            fixture,
            { inputs: fixture.samples.map(s => s.inputData), outputs: fixture.samples.map(s => s.outputData) },
            stack.assertOwnership
          )
        }
      : await prepareJob(api, fixture, plan);
  const offset = observationStart(stack.dir);
  const sample = path.join(stack.dir, "judge-output", "scheduler");
  const before = plan.aiBenchmark && executionCounts(sample);
  result.host = { start: hostSample() };
  const scopeStart = Date.now();
  const started = performance.now();
  const marker = path.join(stack.dir, "interrupted");
  const tick = async () => {
    stack.signal.throwIfAborted();
    if (plan.aiBenchmark === "failover" && !result.interrupted && executionCounts(sample, before).kills === 1) {
      result.interrupted = "worker";
      const replacement = await stack.restartJudge();
      await verifyRuntime(api, replacement, result, stack.dir, { signal: stack.signal });
    }
    if (plan.interrupt && !result.interrupted && fs.existsSync(marker)) {
      if (fs.readFileSync(marker, "utf8") !== plan.interrupt) throw new Error("UNEXPECTED_INTERRUPT");
      result.interrupted = plan.interrupt;
      await stack.restartBackend();
      await verifyRuntime(api, stack.runner, result, stack.dir, { signal: stack.signal });
    }
  };
  let job;
  try {
    result.phase = "workflow";
    result.jobId =
      plan.arm === "agent" ? await beginGoal(api, params, plan, fixture) : await startJob(api, fixture, { params });
    const wait = () =>
      waitJob(api, result.jobId, {
        engine: plan.engine,
        timeoutMs: Math.max(1, plan.timeoutMs - (performance.now() - started)),
        tick
      });
    job = await reviewAllocation(api, await wait(), plan, result, wait);
    if (
      job.status === "failed" &&
      plan.failure === "broken" &&
      job.error?.startsWith("AI_ARTIFACT_COMPILE_FAILED") &&
      job.retryOptions.includes("regenerate")
    ) {
      result.interventions++;
      await api("ai/retry", { id: job.id, retryFrom: "regenerate" });
      job = await reviewAllocation(api, await wait(), plan, result, wait);
    }
    if (job.status === "completed" && plan.arm === "agent") {
      await finishGoal(api, fixture, job, plan, result);
      if (plan.track !== "T2") job = (await api("ai/jobDetail", { id: job.id })).job;
    }
    result.completed = job.status === "completed";
  } finally {
    result.elapsedMs = Math.round(performance.now() - started);
    if (before) result.physical = executionCounts(sample, before);
    result.host.end = hostSample();
    result.providerLog = plan.liveFile ? null : provider.log;
    if (!plan.liveFile) Object.assign(result, scriptedUsage(provider.log, plan.adapter));
    if (result.jobId && !stack.signal.aborted) {
      result.phase = "collection";
      const detail = await terminalDetail(api, result.jobId, result.includeSpans);
      result.measurements = detail.measurements ?? null;
      Object.assign(result, measuredWork(result.measurements, !!plan.liveFile));
      if (job && !result.completed) result.failure = detail.errorCode || "JOB_FAILED";
      Object.assign(result, await collect(stack, result.jobId, plan.execution, offset));
      if (plan.track === "T2") {
        const fallback =
          plan.arm === "agent" && result.measurements?.complete
            ? Date.parse(result.measurements?.milestones?.independentlyVerified)
            : null;
        result.solutionScope = testedSolution(
          scopeStart,
          result.solutionAt ?? fallback,
          result.providerLog,
          plan.adapter
        );
        if (result.solutionScope)
          result.solutionScope.compilers = solutionCompilers(result.solutionCompilerCount, before, result.physical);
        delete result.solutionCompilerCount;
      }
      if (plan.aiBenchmark) result.receipts = await receiptTotals(stack, result.jobId);
      result.phase = "workflow";
    }
  }
  if (!result.completed) return;
  if (plan.interrupt && (!result.interrupted || result.attempts < 2)) throw new Error("MISSED_INTERRUPT");
  if (
    plan.aiBenchmark === "failover" &&
    (result.interrupted !== "worker" || !result.judgeOperations?.some(op => op.attempts.length > 1))
  )
    throw new Error("MISSED_FAILOVER");
  if (plan.track === "T1") {
    result.phase = "evaluation";
    result.quality = await evaluateDraft(api, fixture, job);
    result.verified = result.activations === 0 && result.quality.verified;
    if (!result.verified) result.failure = "DRAFT_MISMATCH";
    else result.phase = "verified";
    return;
  }
  result.quality = { referenceRun: null };
  if (plan.arm === "agent" && plan.track === "T2") {
    const { heldOut } = await import("./fixtures/held-out.mjs");
    const problemId = await externalProblem(api, stack.minioPort, fixture, heldOut(fixture.id), stack.assertOwnership);
    const referenceRun = await grade(api, problemId, submittedSource(fixture), plan.timeoutMs);
    result.quality = { referenceRun, verified: referenceOutcome(referenceRun) === "accepted" };
    result.verified = result.quality.verified;
    result.testedMs = result.solutionScope?.elapsedMs ?? null;
    if (!result.verified) result.failure = "VERIFICATION_FAILED";
    else result.phase = "verified";
    return;
  }
  if (result.activations !== 1) throw new Error("ACTIVATION_COUNT");
  if (plan.track === "T7" && !provider.log.some(row => row.injected === "broken"))
    throw new Error("FAULT_NOT_INJECTED");
  result.phase = "evaluation";
  const { heldOut } = await import("./fixtures/held-out.mjs");
  result.quality = await evaluate(
    api,
    stack.minioPort,
    fixture,
    job,
    heldOut(fixture.id),
    plan.timeoutMs,
    stack.assertOwnership,
    plan.track === "T6"
      ? await measurePrior(api, stack.minioPort, fixture, heldOut(fixture.id), plan.timeoutMs, stack.assertOwnership)
      : undefined,
    referenceRun => {
      result.quality = { referenceRun };
    }
  );
  if (plan.track === "T8" && plan.engine) {
    const statuses = await Promise.all(
      ["zh_CN", "en_US"].map(locale => api("ai/tutorialStatus", { discussionId: job.result.discussionIds?.[locale] }))
    );
    result.quality.metadata.bound = statuses.every(value => value.tutorial?.assurance === "active");
  }
  if (plan.aiBenchmark) {
    const quality = job.result.testdataQuality || {};
    result.quality.targets = quality.challengeCount ?? null;
    result.quality.killed = quality.challengesKilled ?? null;
    result.quality.distinctDifferential = quality.fuzzDistinct ?? null;
  }
  result.verified =
    result.quality.verified &&
    result.quality.cases >= plan.count &&
    (plan.track !== "T8" || Object.values(result.quality.metadata).every(Boolean));
  if (!result.verified) result.failure = "VERIFICATION_FAILED";
  else result.phase = "verified";
  result.testedMs = null;
  if (plan.track === "T2") {
    result.testedMs = result.solutionScope?.elapsedMs ?? null;
    return;
  }
  const end = result.measurements?.milestones?.independentlyVerified;
  const testedMs = Date.parse(end) - Date.parse(job.createdAt);
  if (result.measurements?.complete && result.quality.differential >= 64 && Number.isFinite(testedMs) && testedMs >= 0)
    result.testedMs = testedMs;
}

export async function run(plan) {
  if (plan.arm === "agent" && plan.liveFile) throw new Error("SCRIPTED_AGENT_REQUIRED");
  const fixture = problem(plan.problem);
  const scope = plan.arm === "agent" && fixture.type !== "Traditional" ? "testdata" : scopeOf(fixture, plan.track);
  const { fixtureDigests } = await import("./fixtures/digests.mjs");
  const fixtureDigest = checkFixture(fixture.id, fixtureDigests);
  const { identity, settings, verifyBuild } = selectArm(plan);
  const live = plan.liveFile && readLive(plan.liveFile);
  const failures = plan.failure ? [plan.failure] : [];
  const provider = await startProvider({
    fixture,
    failures: plan.cache === "warm" ? [] : failures,
    timingPreset: live ? "fast" : plan.timingPreset,
    timeScale: live ? 1 : plan.timeScale,
    delaySeed: plan.delaySeed,
    recoverFirst: plan.interrupt === "model"
  });
  const result = {
    version: 1,
    ...identity,
    arm: plan.arm,
    settings,
    fixtureDigest,
    draftPolicy,
    problem: fixture.id,
    difficulty: fixture.difficulty,
    type: fixture.type,
    track: plan.track,
    count: plan.count,
    timeoutMs: plan.timeoutMs,
    limits: { requestMs: 30000, gradingMs: plan.timeoutMs, workflowMs: plan.timeoutMs },
    failureSchedule: { provider: failures, interrupt: plan.interrupt, background: plan.background },
    scope,
    execution: plan.execution,
    slots: plan.slots,
    memoryMiB: plan.memoryMiB,
    aiSlots: plan.aiSlots,
    provider: live ? "live" : "scripted",
    adapter: live?.llm.type ?? plan.adapter,
    model: live ? digest(JSON.stringify([live.llm.baseUrl, live.llm.model, live.llm.reasoning])) : scriptedModel,
    maxTokens: live?.llm.maxTokens ?? 16384,
    budget: live?.budget ?? null,
    pricing: live ? null : { synthetic: true, ...priceTable(plan.adapter) },
    timingPreset: live ? null : plan.timingPreset,
    timeScale: live ? null : plan.timeScale,
    timing: live
      ? null
      : { ...provider.timing, ...(plan.delaySeed && { delaySeed: plan.delaySeed, rangeMs: [8000, 40000] }) },
    cache: plan.cache,
    repetition: plan.repetition,
    fault: plan.failure,
    interrupt: plan.interrupt,
    interrupted: null,
    interventions: 0,
    phase: "startup",
    host: { start: hostSample() },
    failure: null,
    completed: false,
    verified: false,
    elapsedMs: null,
    testedMs: null,
    jobId: null,
    measurements: null,
    providerLog: null,
    judgeOperations: null,
    quality: null,
    storage: null,
    generations: null,
    tokens: null,
    cost: null,
    freshBuilds: null
  };
  const env = armEnvironment(plan, settings, provider);
  try {
    await withStack({ ...plan, tree: plan.build, verifyBuild, env }, async stack => {
      result.sandboxImage = stack.runner.sandboxImage ?? null;
      result.ownership = stack.ownership;
      result.phase = "configuration";
      const api = await client({
        url: stack.apiUrl,
        username: stack.login,
        password: stack.password,
        assertOwnership: stack.assertOwnership
      });
      await verifyRuntime(api, stack.runner, identity, stack.dir, { signal: stack.signal });
      await configure(api, provider, { adapter: plan.adapter, background: plan.background, live });
      if (plan.cache === "warm") {
        result.phase = "warmup";
        if (plan.arm === "agent") {
          const warm = { ...result };
          await runJob(
            stack,
            api,
            fixture,
            { ...plan, cache: "cold", failure: null, track: plan.track === "T7" ? "T4" : plan.track },
            provider,
            warm
          );
          if (!warm.verified) throw new Error("WARMUP_FAILED");
        } else {
          const warmup = await startJob(api, fixture, plan);
          if ((await waitJob(api, warmup, plan)).status !== "completed") throw new Error("WARMUP_FAILED");
        }
        await pause(200);
        provider.reset(failures);
      }
      await runJob(stack, api, fixture, plan, provider, result);
    });
  } catch (error) {
    Object.assign(result, failureInfo(error, result.phase === "verified" ? "cleanup" : result.phase, plan.dir));
    result.verified = false;
  } finally {
    await provider.close();
  }
  result.host.end ??= hostSample();
  if (result.failure) result.judgeLog = path.join(plan.dir, "judge.log");
  result.reconciliation = reconcile(result);
  if (!judgeWorkKnown(result)) result.freshBuilds = null;
  return plan.track === "T2" ? solutionMetrics(result) : result;
}

if (import.meta.main) {
  let phase = "options";
  try {
    if (process.argv.includes("--help")) console.log(usage);
    else if (process.argv.slice(2).some(arg => arg === "--check-provider" || arg.startsWith("--check-provider="))) {
      try {
        if (!(await operatorCheck(process.argv.slice(2)))) process.exitCode = 1;
      } catch (error) {
        const reasons = [
          "INTERACTIVE_SESSION_REQUIRED",
          "CONSENT_REQUIRED",
          "PRICE_UNKNOWN_OR_OVER_BUDGET",
          "EXPECTED_PRIVATE_CONFIG",
          "INVALID_SITE_ACCESS",
          "EXPLICIT_BUDGET_REQUIRED",
          "UNEXPECTED_CONTRACT",
          "PREVIEW_EXPIRED"
        ];
        console.error(
          reasons.includes(error.message)
            ? error.message
            : "Check unavailable or interrupted. Review usage and settings before retrying."
        );
        process.exitCode = 1;
      }
    } else {
      const plan = options(process.argv.slice(2));
      phase = "preflight";
      const result = await run(plan);
      phase = "output";
      fs.writeFileSync(plan.output, JSON.stringify(result) + "\n", { flag: "wx", mode: 0o600 });
      const { completed, verified, failure, phase: runPhase, port, logFile, judgeLog } = result;
      console.log(JSON.stringify({ completed, verified, failure, phase: runPhase, port, logFile, judgeLog }));
      if (failure) {
        const logs = [...new Set([logFile, judgeLog].filter(Boolean))];
        console.error(runPhase + " (" + failure + (port ? ", port=" + port : "") + "). Inspect " + logs.join(" and "));
        process.exitCode = 1;
      }
    }
  } catch (error) {
    console.error(phase + " (" + failureInfo(error, phase).failure + ")");
    process.exitCode = 1;
  }
}
