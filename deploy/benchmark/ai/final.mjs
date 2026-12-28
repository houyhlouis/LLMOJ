#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";

import { solutionMetrics } from "./run.mjs";
import { referenceOutcome } from "./evaluate.mjs";
import { clusteredInterval, distribution } from "./compare.mjs";
import { digest, frozen } from "./arms.mjs";
import { problems } from "./fixtures/index.mjs";

const script = fileURLToPath(new URL("./run.mjs", import.meta.url));
const missing = "not measured";
const comparison = ["B0", "defaults", "agent"];
const alternatives = ["B1", "legacy", "graph"];
const timings = ["fast", "realistic"];
const key = ({ problem, track, timing, repetition, count }) => [track, problem, timing, repetition, count].join(".");
const order = x => digest(JSON.stringify(x));
// Keep the same eight-minute run budget for every arm. Five-run parts
// spend at most 43m45s including setup and forced cleanup.
export function partTiming(size) {
  if (size > 5) throw new Error("Too many attempts in one part");
  return { terminate: size === 5 ? 510000 : 540000, force: size === 5 ? 525000 : 600000 };
}

export function plan() {
  const entries = [];
  for (const timing of timings) {
    for (const fixture of problems) {
      const { id: problem, type, difficulty } = fixture;
      const traditional = type === "Traditional";
      const category = traditional ? (fixture.programs.checker ? "checker" : difficulty) : "protocol";
      const tracks = !traditional
        ? ["T2", "T4"]
        : traditional && ["ledger", "transit"].includes(problem)
          ? ["T2", "T4", "T5", "T6", "T7"]
          : ["T4"];
      if (["weave", "transit"].includes(problem)) tracks.push("T8");
      for (const track of tracks) {
        const count = track === "T5" ? 100 : track === "T2" ? 5 : 10;
        const principal = traditional && track === "T4";
        for (let repetition = 1; repetition <= (principal ? 5 : 1); repetition++) {
          const pair = { problem, timing, track, count, repetition };
          const arms =
            track === "T8"
              ? ["B0", "defaults", "graph"]
              : traditional
                ? [...comparison, ...(repetition === 1 ? alternatives : [])]
                : track === "T2"
                  ? ["agent"]
                  : ["B0", "defaults", "B1", "agent"];
          for (const arm of arms) {
            const id = key(pair) + "." + arm;
            entries.push({
              ...pair,
              id,
              arm,
              principal,
              category,
              difficulty,
              fixtureDigest: frozen.fixtureDigests[problem]
            });
          }
        }
      }
    }
  }
  // Interleave the first three arms in each pair, rotating order by a stable hash.
  return entries.sort(
    (a, b) =>
      order(key(a)).localeCompare(order(key(b))) ||
      Number(alternatives.includes(a.arm)) - Number(alternatives.includes(b.arm)) ||
      order(a.id).localeCompare(order(b.id))
  );
}
const schedule = plan();
const identity = order([3, "count", schedule]);
export const minimumParts = Math.min(120, Math.ceil(schedule.length / 4));
export function part(value) {
  if (!/^[1-9]\d*\/[1-9]\d*$/.test(value)) throw new Error("Expected --part i/n");
  const [i, n] = value.split("/").map(Number);
  if (i > n || n > schedule.length || n < minimumParts)
    throw new Error("Choose between " + minimumParts + " and " + schedule.length + " parts");
  return schedule.slice(Math.floor(((i - 1) * schedule.length) / n), Math.floor((i * schedule.length) / n));
}

export function project(item, run) {
  const physical = run.physical?.compilers;
  const compiles = Number.isSafeInteger(physical) && physical >= 0 ? physical : null;
  if (item.track === "T2") {
    const v = solutionMetrics(run);
    return {
      ...item,
      plan: identity,
      commit: run.commit ?? null,
      scope: "verified solution",
      reference: v.reference,
      workflowCompiles: compiles,
      compiles:
        Number.isSafeInteger(run.solutionScope?.compilers) && run.solutionScope.compilers >= 0
          ? run.solutionScope.compilers
          : null,
      invalidReference: v.reference === "refused" ? 1 : v.reference === "accepted" ? 0 : null,
      interventions: run.interventions ?? null,
      allocationApproved: !!run.allocationApproved,
      failure: v.failure,
      verified: v.verified,
      completed: v.completed,
      latency: v.elapsedMs,
      tested: v.testedMs,
      calls: v.generations,
      cost: v.cost,
      tokens: v.tokens,
      automatic: v.verified === null ? null : Number(v.verified && run.interventions === 0)
    };
  }
  const q = run.quality;
  const bank = q?.bank;
  const reference = referenceOutcome(q?.referenceRun);
  const inconclusive = item.track !== "T8" && (reference === "inconclusive" || q?.referenceRun === null);
  const measured = n => (Number.isFinite(n) ? n : null);
  return {
    ...item,
    plan: identity,
    commit: run.commit ?? null,
    reference,
    verified: inconclusive ? null : run.verified === true,
    completed: run.completed === true,
    failure: run.failure ?? null,
    scope: run.scope ?? null,
    interventions: measured(run.interventions),
    allocationApproved: !!run.allocationApproved,
    latency: measured(run.elapsedMs),
    tested: measured(run.testedMs),
    tokens: measured(run.tokens),
    cost: measured(run.cost),
    calls: measured(run.generations),
    compiles,
    automatic: inconclusive ? null : run.verified === true && run.interventions === 0 ? 1 : 0,
    cases: measured(q?.cases),
    falseRejections: measured(q?.falseRejections),
    illegal: measured(q?.illegalCases),
    unknown: measured(bank?.unknownCells),
    detected: measured(bank?.detected),
    eligible: measured(bank?.evaluated),
    critical: measured(bank?.critical),
    criticalDetected: measured(bank?.criticalDetected),
    detection: measured(bank?.detection),
    incremental: measured(bank?.incremental),
    invalidReference: reference === "refused" ? 1 : reference === "accepted" ? 0 : null,
    duplicateActivation: Number.isSafeInteger(run.activations) ? Number(run.activations > 1) : null
  };
}
const metrics = [
  ["tested", "Tested solution", "≤40%"],
  ["latency", "Traditional official data", "≤50%"],
  ["latency", "Full authoring latency", "≤55%"],
  ["latency", "End to end p95", "≤75%", "p95"],
  ["tokens", "Total provider tokens", "≤60%", "sum"],
  ["cost", "Cost per verified job", "≤65%", "perSuccess"],
  ["calls", "Ordinary generations", "≤6, aim for 40–60% reduction"],
  ["compiles", "Fresh compilations", "≤60%", "sum"],
  ["workflowCompiles", "Fresh compilations (whole workflow)", "diagnostic", "sum"],
  ["automatic", "Ordinary completion", "≥95%", "mean"],
  ["automatic", "Difficult completion", "no loss", "mean"],
  ["detection", "Held-out detection", "no loss", "detection"],
  ["criticalDetected", "Critical detection", "100%", "critical"],
  ["incremental", "New detections", "report", "sum"],
  ["unknown", "Unknown cells", "report", "sum"],
  ["falseRejections", "False rejections", "0", "sum"],
  ["illegal", "Illegal cases", "0", "sum"],
  ["invalidReference", "Incorrect reference", "0", "sum"],
  ["duplicateActivation", "Duplicate activation", "0", "sum"]
];
const unobserved = [
  ["Lost accepted work", "0"],
  ["Protected disclosure", "0"],
  ["Local stop p95", "<2 s"],
  ["Remote stop p95", "<5 s"],
  ["Ordinary queue p95", "≤105%"]
];
function aggregate(rows, field, method) {
  const values = rows.map(row => row[field]);
  if (!values.length || !values.every(Number.isFinite)) return null;
  const sum = values.reduce((a, b) => a + b, 0);
  if (method === "sum") return sum;
  if (method === "mean") return sum / values.length;
  if (method === "perSuccess") {
    const verified = rows.filter(r => r.verified).length;
    return verified ? sum / verified : null;
  }
  if (method === "detection" || method === "critical") {
    const total = aggregate(rows, method === "critical" ? "critical" : "eligible", "sum");
    return total ? aggregate(rows, method === "critical" ? "criticalDetected" : "detected", "sum") / total : null;
  }
  return distribution(values)[method || "median"];
}
export function table(rows) {
  const expected = new Map(schedule.map(item => [item.id, item]));
  const indexed = new Map();
  const commits = new Map();
  for (const row of rows) {
    const entry = expected.get(row.id);
    if (!entry || indexed.has(row.id) || row.plan !== identity || Object.keys(entry).some(k => row[k] !== entry[k]))
      throw new Error("Duplicate or foreign attempt");
    const group = ["B0", "B1"].includes(row.arm) ? "baseline" : "candidate";
    if (row.commit) {
      if (commits.has(group) && commits.get(group) !== row.commit) throw new Error("Mismatched builds");
      commits.set(group, row.commit);
    }
    indexed.set(row.id, row);
  }
  const output = [];
  const show = n => (Number.isFinite(n) ? Number(n.toPrecision(6)) : missing);
  const groups = Map.groupBy(
    rows.filter(r => r.arm !== "B0"),
    r => [r.track, r.timing, r.category === "protocol" ? "protocol" : "traditional", r.arm].join("/")
  );
  for (const [group, all] of groups) {
    const [track, timing, kind, arm] = group.split("/");
    for (const [field, label, target, method] of metrics) {
      if (field === "workflowCompiles" && track !== "T2") continue;
      if (label === "Full authoring latency" && track !== "T8") continue;
      if (label === "Traditional official data" && track === "T8") continue;
      const entries = all.filter(r =>
        !label.startsWith("Ordinary")
          ? !label.startsWith("Difficult") || r.difficulty === "difficult"
          : r.difficulty === "ordinary"
      );
      const matching = entries.map(r => [indexed.get(key(r) + ".B0"), r]).filter(([a]) => a);
      const failed = entries.filter(r => r.verified === false).length;
      const eligible = r => !["tested", "latency"].includes(field) || r.verified;
      const sample = distribution(entries.map(r => (eligible(r) ? r[field] : null)));
      const comparable = matching.filter(([a, b]) => eligible(a) && eligible(b));
      const pairs = comparable.flatMap(([a, b]) =>
        Number.isFinite(b[field]) && a[field] > 0 ? [{ problem: a.problem, delta: b[field] / a[field] }] : []
      );
      const span = clusteredInterval(pairs);
      const a = aggregate(
        comparable.map(([r]) => r),
        field,
        method
      );
      const b = aggregate(
        comparable.map(([, r]) => r),
        field,
        method
      );
      const ratio = a > 0 && Number.isFinite(b) ? b / a : null;
      output.push({
        track,
        timing,
        kind,
        arm,
        metric: label,
        target,
        attempts: entries.length,
        failed,
        unmeasured: entries.filter(r => r.verified == null).length,
        gradingInconclusive: entries.filter(r => r.reference === "inconclusive").length,
        gradingMissing: entries.filter(r => r.reference === "missing").length,
        allocationApprovals: entries.filter(r => r.allocationApproved).length,
        allocationApprovalsB0: matching.filter(([r]) => r.allocationApproved).length,
        gradingInconclusiveB0: matching.filter(([r]) => r.reference === "inconclusive").length,
        gradingMissingB0: matching.filter(([r]) => r.reference === "missing").length,
        matched: matching.length,
        failedB0: matching.filter(([r]) => r.verified === false).length,
        measured: sample.n,
        median: show(sample.median),
        p90: show(sample.p90),
        p95: show(sample.p95),
        baseline: show(a),
        value: show(b),
        ratio: show(ratio),
        pairs: pairs.length,
        pairedMedianRatio: show(distribution(pairs.map(p => p.delta)).median),
        paired95: span?.map(show) ?? missing
      });
    }
  }
  for (const [metric, target] of unobserved) output.push({ metric, target, value: missing });
  return {
    version: 1,
    plan: identity,
    attempts: rows.length,
    failed: rows.filter(r => r.verified === false).length,
    missing: schedule.length - rows.length,
    principal: "T4 traditional, both profiles, five matched repetitions",
    table: output
  };
}

async function trial(item, v, dir, timing) {
  const frozenTree = ["B0", "B1"].includes(item.arm);
  const out = path.join(dir, item.id + ".json");
  const args = {
    tree: frozenTree ? v.baseline : v.tree,
    build: frozenTree ? v["baseline-build"] : v.build,
    account: frozenTree ? v["baseline-account"] : v.account,
    rootfs: v.rootfs,
    dir: path.join(dir, item.id),
    arm: item.arm,
    track: item.track,
    problem: item.problem,
    timing: item.timing,
    count: item.count,
    output: out,
    repetition: item.repetition,
    execution: "local",
    "ai-benchmark": "count",
    slots: 3,
    "memory-mib": 2048,
    "ai-slots": 2,
    "base-port": v["base-port"] ?? 28840,
    "timeout-ms": 480000
  };
  if (Object.values(args).some(arg => !arg) || fs.existsSync(out) || fs.existsSync(args.dir))
    throw new Error("Supply builds, accounts, rootfs and a fresh work directory");
  const child = spawn(
    process.execPath,
    [script, ...Object.entries(args).flatMap(([k, value]) => ["--" + k, String(value)])],
    { stdio: "inherit" }
  );
  const timer = setTimeout(() => child.kill("SIGTERM"), timing.terminate);
  const force = setTimeout(() => child.kill("SIGKILL"), timing.force);
  const stop = () => child.kill("SIGTERM");
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  let result;
  try {
    result = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) => resolve({ code, signal }));
    });
  } finally {
    clearTimeout(timer);
    clearTimeout(force);
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
  }
  if (!fs.existsSync(out)) return project(item, { failure: result.signal ? "TIMEOUT" : "SETUP_FAILED" });
  const row = JSON.parse(fs.readFileSync(out, "utf8"));
  if (
    row.provider !== "scripted" ||
    row.arm !== item.arm ||
    row.problem !== item.problem ||
    row.fixtureDigest !== item.fixtureDigest ||
    row.timingPreset !== item.timing ||
    row.track !== item.track ||
    row.count !== item.count ||
    row.repetition !== item.repetition
  )
    throw new Error("Mismatched run");
  return project(item, row);
}
export async function main(args) {
  const names = [
    "part",
    "dir",
    "baseline",
    "baseline-build",
    "baseline-account",
    "tree",
    "build",
    "account",
    "rootfs",
    "base-port",
    "out"
  ];
  const { values: v, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      ...Object.fromEntries(names.map(name => [name, { type: "string" }])),
      plan: { type: "boolean" },
      join: { type: "boolean" }
    }
  });
  if (v.plan) {
    console.log(
      JSON.stringify({
        plan: identity,
        attempts: schedule.length,
        minimumParts,
        entries: v.part ? part(v.part) : schedule
      })
    );
    return;
  }
  if (!v.out || fs.existsSync(v.out)) throw new Error("A new --out file is required");
  if (v.join) {
    if (!positionals.length || v.part) throw new Error("Specify part JSONL files after --join");
    const rows = positionals.flatMap(file =>
      fs
        .readFileSync(file, "utf8")
        .split("\n")
        .filter(Boolean)
        .map(line => JSON.parse(line))
    );
    fs.writeFileSync(v.out, JSON.stringify(table(rows), null, 2) + "\n", { flag: "wx", mode: 0o600 });
    return;
  }
  if (!v.part || !v.dir || positionals.length) throw new Error("Specify --part i/n and --dir");
  const entries = part(v.part);
  const timing = partTiming(entries.length);
  const dir = path.resolve(v.dir);
  // The judges run under accounts of their own and have to pass through
  fs.mkdirSync(dir, { mode: 0o711 });
  fs.chmodSync(dir, 0o711);
  const file = fs.openSync(v.out, "wx", 0o600);
  try {
    for (const entry of entries) {
      const row = await trial(entry, v, dir, timing);
      fs.writeSync(file, JSON.stringify(row) + "\n");
      fs.fsyncSync(file);
    }
  } finally {
    fs.closeSync(file);
  }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) await main(process.argv.slice(2));
