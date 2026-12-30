import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { judgeWorkKnown, tracedCount } from "./reconcile.mjs";
import frozen from "./arms.json" with { type: "json" };

// Pair actual workloads. A different case count, injected failure or model never becomes a speedup.
const dimensions = [
  "problem",
  "fixtureDigest",
  "draftPolicy",
  "type",
  "difficulty",
  "track",
  "count",
  "scope",
  "execution",
  "cache",
  "provider",
  "adapter",
  "model",
  "maxTokens",
  "timeoutMs",
  "deadlineMs",
  "limits",
  "failureSchedule",
  "budget",
  "timingPreset",
  "timeScale",
  "timing",
  "pricing",
  "arch",
  "node",
  "sandboxImage",
  "slots",
  "aiSlots",
  "memoryMiB",
  "interrupt",
  "fault",
  "repetition"
];
const pairKey = row => JSON.stringify(dimensions.map(name => row[name]));
const ratio = (a, b) => (Number.isFinite(a) && b > 0 ? a / b : null);
const add = values => (values.length && values.every(Number.isFinite) ? values.reduce((sum, n) => sum + n, 0) : null);
const median = values => {
  const n = values.length;
  if (!n) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  return (sorted[(n - 1) >> 1] + sorted[n >> 1]) / 2;
};
export function distribution(input) {
  const values = input.filter(Number.isFinite).sort((a, b) => a - b);
  const p = q => values[Math.ceil(q * values.length) - 1] ?? null;
  return {
    n: values.length,
    unknown: input.length - values.length,
    median: median(values),
    p90: p(0.9),
    p95: p(0.95),
    worst: p(1)
  };
}

// Sample entire problem clusters with replacement, preserving each matched repetition.
export function clusteredInterval(pairs, rounds = 2000) {
  const clusters = [...Map.groupBy(pairs, pair => pair.problem).values()];
  if (clusters.length < 2) return null;
  let seed = 73013;
  const next = () => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return Math.floor((seed / 4294967296) * clusters.length);
  };
  const draws = [];
  for (let i = 0; i < rounds; i++) {
    const sample = clusters.flatMap(() => clusters[next()].map(pair => pair.delta));
    draws.push(median(sample));
  }
  draws.sort((a, b) => a - b);
  return [draws[Math.floor(0.025 * rounds)], draws[Math.ceil(0.975 * rounds) - 1]];
}

function samples(rows, select) {
  const values = rows.map(select);
  return { ...distribution(values), sum: add(values) };
}

function compareMetric(pairs, select) {
  const deltas = pairs.flatMap(([before, after]) => {
    const a = select(before),
      b = select(after);
    return Number.isFinite(a) && Number.isFinite(b) ? [{ problem: before.problem, delta: b - a }] : [];
  });
  return {
    baseline: samples(
      pairs.map(pair => pair[0]),
      select
    ),
    candidate: samples(
      pairs.map(pair => pair[1]),
      select
    ),
    delta: distribution(deltas.map(pair => pair.delta)),
    missingPairs: pairs.length - deltas.length,
    medianDelta95: clusteredInterval(deltas)
  };
}
const succeeded = row => row.completed === true && row.verified === true && !row.failure;

function summary(rows) {
  const qualified = rows.filter(succeeded);
  const ordinary = rows.filter(row => row.difficulty === "ordinary");
  const difficult = rows.filter(row => row.difficulty === "difficult");
  const detectors = rows.flatMap(row => row.quality?.programs || []).filter(p => p.kind !== "correct");
  const families = Object.create(null);
  for (const [family, group] of Map.groupBy(detectors, p => p.family)) {
    families[family] = {
      evaluated: group.filter(p => typeof p.rejected === "boolean").length,
      detected: group.filter(p => p.rejected === true).length,
      survivors: group.filter(p => p.rejected === false).length,
      unknown: group.filter(p => typeof p.rejected !== "boolean").length,
      incremental: group.filter(p => p.rejected === true && p.sampleFailure === false && p.witness).length
    };
  }
  const critical = detectors.filter(p => p.critical);
  const incompleteCritical = critical.filter(p => typeof p.rejected !== "boolean").length;
  const known = detectors.filter(p => typeof p.rejected === "boolean");
  const references = rows.map(row => row.quality?.referenceRun);
  return {
    attempts: rows.length,
    failuresByReason: Object.fromEntries(
      [
        ...Map.groupBy(
          rows.filter(r => !succeeded(r)),
          r => r.failure || "UNVERIFIED"
        )
      ].map(([reason, attempts]) => [reason, attempts.length])
    ),
    failed: rows.length - qualified.length,
    verified: qualified.length,
    automatic: ratio(ordinary.filter(row => succeeded(row) && row.interventions === 0).length, ordinary.length),
    difficultCompletion: ratio(difficult.filter(succeeded).length, difficult.length),
    costPerVerified: ratio(add(rows.map(row => row.cost)), qualified.length),
    heldOut: {
      families,
      incompleteCritical,
      tested: known.length,
      unknown: detectors.length - known.length,
      missingRuns: rows.filter(row => !row.quality?.programs?.length).length,
      detection: ratio(known.filter(p => p.rejected).length, known.length),
      criticalDetection: ratio(critical.filter(p => p.rejected === true).length, critical.length)
    },
    falseRejections: add(rows.map(row => row.quality?.falseRejections)),
    illegalCases: add(rows.map(row => row.quality?.illegalCases)),
    incorrectReferences: references.every(r => ["Accepted", "WrongAnswer", "PartiallyCorrect"].includes(r?.verdict))
      ? references.filter(r => r.verdict !== "Accepted").length
      : null,
    lostWork: add(rows.map(row => row.lostWork)),
    protectedDisclosures: add(rows.map(row => row.protectedDisclosures)),
    duplicateActivations: add(rows.map(row => (row.activations == null ? null : Math.max(0, row.activations - 1)))),
    incompleteReconciliation: rows.filter(row => !row.reconciliation?.complete).length
  };
}

function transferBytes(row, field) {
  if (!judgeWorkKnown(row)) return null;
  // Only the accepted files appear in the storage observer. A displaced
  // worker's bytes are available from its lease-bound telemetry.
  if (row.judgeOperations?.some(task => task.attempts?.length > 1)) return tracedCount(row.measurements, field);
  return row.storage?.[field];
}

const metrics = {
  elapsedMs: r => r.elapsedMs,
  testedMs: r => (r.track === "T2" ? r.testedMs : null),
  tokens: r => r.tokens,
  cost: r => r.cost,
  generations: r => r.generations,
  freshBuilds: r => (judgeWorkKnown(r) ? r.freshBuilds : null),
  queueMs: r => r.measurements?.durationsMs?.jobQueue,
  serviceMs: r => r.measurements?.serviceMs,
  criticalPathMs: r => r.measurements?.criticalPathMs,
  reviewMs: r => r.measurements?.reviewWaitMs,
  cpuMs: r => (judgeWorkKnown(r) ? r.measurements?.counters?.cpuMs : null),
  peakMemoryBytes: r => (judgeWorkKnown(r) ? r.measurements?.counters?.peakMemoryBytes : null),
  uploadedBytes: r => transferBytes(r, "uploadBytes"),
  downloadedBytes: r => transferBytes(r, "downloadBytes"),
  stateBytes: r => r.observedCheckpoints?.stateBytes,
  statements: r => r.measurements?.counters?.statements,
  completion: r => Number(succeeded(r)),
  detection: r => summary([r]).heldOut.detection,
  localStopMs: r => (r.execution === "local" ? r.localStopMs : null),
  remoteAckMs: r => (r.execution === "judges" ? r.remoteAckMs : null)
};

function gates(matched, stats, before, after, unmatched, capacity) {
  const measured = {},
    unknown = {};
  const gate = (name, value, threshold, direction = "<=", missing = false) => {
    if (!Number.isFinite(value) || !Number.isFinite(threshold) || missing || unmatched)
      unknown[name] = {
        target: threshold,
        direction,
        reason: unmatched
          ? "unmatched attempts"
          : typeof missing === "string"
            ? missing
            : missing
              ? "incomplete coverage"
              : "unmeasured or inapplicable"
      };
    else
      measured[name] = {
        value,
        target: threshold,
        direction,
        meets: direction === ">=" ? value >= threshold : direction === "<" ? value < threshold : value <= threshold
      };
  };
  const relative = (name, stat, field, target) =>
    gate(name, ratio(stat.candidate[field], stat.baseline[field]), target, "<=", stat.missingPairs > 0);
  // Keep observed time-to-failure in the distributions. It is never a completed latency.
  const latency = (name, predicate, select, field, target, absolute = false) => {
    const pairs = matched.filter(([row]) => predicate(row));
    const stat = compareMetric(pairs, select);
    const incomplete = pairs.some(pair => pair.some(row => !succeeded(row)));
    const missingPlan = pairs.some(
      ([row]) => !Number.isSafeInteger(row.timeoutMs) || row.timeoutMs < 1 || !row.limits || !row.failureSchedule
    );
    gate(
      name,
      absolute ? stat.candidate[field] : ratio(stat.candidate[field], stat.baseline[field]),
      target,
      absolute ? "<" : "<=",
      incomplete
        ? "failed or unverified paired attempt"
        : missingPlan
          ? "missing deadline, limits or failure schedule"
          : stat.missingPairs > 0
    );
  };
  const ordinary = row => row.track === "T4" && row.type === "Traditional";
  latency("tested", row => row.track === "T2", metrics.testedMs, "median", 0.4);
  latency("officialData", ordinary, metrics.elapsedMs, "median", 0.5);
  latency("completeAuthoring", row => row.track === "T8", metrics.elapsedMs, "median", 0.55);
  latency("latency", () => true, metrics.elapsedMs, "p95", 0.75);
  relative("tokens", stats.tokens, "sum", 0.6);
  relative("freshBuilds", stats.freshBuilds, "sum", 0.6);
  gate("verifiedCost", ratio(after.costPerVerified, before.costPerVerified), 0.65);
  const generations = compareMetric(
    matched.filter(([r]) => ordinary(r) && r.difficulty === "ordinary"),
    metrics.generations
  );
  gate("generations", generations.candidate.median, 6, "<=", generations.missingPairs > 0);
  gate("automatic", after.automatic, 0.95, ">=");
  gate("difficult", after.difficultCompletion, before.difficultCompletion, ">=");
  gate(
    "heldOut",
    after.heldOut.detection,
    before.heldOut.detection,
    ">=",
    [before, after].some(arm => arm.heldOut.missingRuns || arm.heldOut.unknown)
  );
  gate(
    "criticalDefects",
    after.heldOut.criticalDetection,
    1,
    ">=",
    !!(after.heldOut.missingRuns || after.heldOut.incompleteCritical)
  );
  for (const key of [
    "falseRejections",
    "illegalCases",
    "incorrectReferences",
    "duplicateActivations",
    "lostWork",
    "protectedDisclosures"
  ])
    gate(key, after[key], 0);
  latency("localStop", row => row.execution === "local", metrics.localStopMs, "p95", 2000, true);
  latency("remoteAck", row => row.execution === "judges", metrics.remoteAckMs, "p95", 5000, true);
  gate("submissionP95Regression", after.submissionRegression, 0.05);
  if (capacity && !capacity.compatible) unknown.submissionP95Regression = capacityMismatch(capacity);
  return { measured, unknown };
}

function capacityMismatch({ mismatchedFields }) {
  return {
    target: 0.05,
    direction: "<=",
    mismatchedFields,
    reason: "capacity differs from candidate in " + mismatchedFields.join(", ")
  };
}

const hashes = ["source", "backend", "judge", "native", "libraries", "javascript", "buildRecord"];
const identity = [...hashes, "commit", "tree", "modified", "arch", "node"];

// An ordinary-traffic window is independent evidence. Bind it to every
// candidate repetition, even if the first row happened to use the same worker.
function capacityResult(input, candidates) {
  if (!input) return null;
  const build = input.identity;
  const worker = input.worker ?? {};
  const workload = input.workload ?? {};
  const comparison = input.comparison ?? {};
  const ai = input.ai ?? {};
  const differences = new Set();
  const check = (name, actual, expected) => {
    if (actual == null || expected == null || !isDeepStrictEqual(actual, expected)) differences.add(name);
  };
  check("version", input.version, 1);
  if (!build) differences.add("identity");
  const settings = ["arm", "settings", "draftPolicy", "provider", "adapter", "model", "maxTokens"];
  const resources = ["execution", "slots", "memoryMiB", "aiSlots", "sandboxImage"];
  for (const row of candidates) {
    for (const name of [...identity, ...settings]) check(name, build?.[name], row[name]);
    check("judgeProgram", worker.judgeProgram, row.judge);
    for (const name of resources) check(name, worker[name], row[name]);
    for (const name of ["timingPreset", "timeScale"]) {
      for (const source of [workload, comparison, ai.timing]) check(name, source?.[name], row[name]);
    }
    check("timing", ai.timing, row.timing);
  }
  const submit = comparison.submitP95Ratio;
  const ratio = Number.isFinite(submit) && submit >= 0 ? submit : null;
  const expected = ratio != null && comparison.target === 1.05 && !comparison.unknown?.length ? ratio <= 1.05 : null;
  const verdict = comparison.withinTarget === expected ? expected : null;

  // Include the independent reading on mismatches without echoing arbitrary
  // environment variables, file paths or other supplied configuration.
  const pick = (value, keys) =>
    Object.fromEntries(
      keys.map(key => {
        const field = value?.[key];
        return [
          key,
          typeof field === "boolean" ||
          Number.isFinite(field) ||
          (typeof field === "string" && /^[A-Za-z0-9_.-]{1,128}$/.test(field))
            ? field
            : null
        ];
      })
    );
  const switches = Object.fromEntries(
    Object.keys(frozen.settings)
      .filter(name => typeof build?.settings?.[name] === "string" && /^\d{1,8}$/.test(build.settings[name]))
      .map(name => [name, build.settings[name]])
  );
  return {
    compatible: !differences.size,
    mismatchedFields: [...differences],
    identity: build ? { ...pick(build, [...identity, ...settings]), settings: switches } : null,
    worker: pick(worker, [...resources, "judgeProgram"]),
    workload: pick(workload, ["timingPreset", "timeScale", "rate", "seconds", "seed", "contest", "signedIn"]),
    comparison: {
      ...pick(comparison, ["timingPreset", "timeScale", "target"]),
      submitP95Ratio: ratio,
      withinTarget: verdict
    }
  };
}

function armProblems(arm, rows) {
  if (!rows.length) throw new Error("Missing arm " + arm);
  const issues = [];
  const missingBuild = rows.some(
    row =>
      hashes.some(key => typeof row[key] !== "string" || !/^[0-9a-f]{64}$/.test(row[key])) ||
      ![row.commit, row.tree].every(d => typeof d === "string" && /^[0-9a-f]{40}$/.test(d)) ||
      typeof row.modified !== "boolean" ||
      !row.arch ||
      !row.node
  );
  const missingSettings = rows.some(
    row =>
      !row.settings ||
      typeof row.settings !== "object" ||
      Array.isArray(row.settings) ||
      !Object.keys(row.settings).length
  );
  if (missingBuild) issues.push({ arm, reason: "missing or invalid build identity" });
  if (missingSettings) issues.push({ arm, reason: "missing settings" });
  const fields = identity.filter(key => rows.some(row => row[key] !== rows[0][key]));
  if (fields.length) issues.push({ arm, reason: "mixed build identities", fields });
  if (rows.some(row => !isDeepStrictEqual(row.settings, rows[0].settings)))
    issues.push({ arm, reason: "mixed settings" });
  if (rows.some(row => row.draftPolicy !== rows[0].draftPolicy)) issues.push({ arm, reason: "mixed draft policies" });
  if (
    ["timingPreset", "timeScale", "timing"].some(name => rows.some(row => !isDeepStrictEqual(row[name], rows[0][name])))
  )
    issues.push({ arm, reason: "mixed timing settings" });
  return issues;
}

export function compare(rows, baseline = "B0", candidate = "current", capacityInput) {
  if (baseline === candidate) throw new Error("Choose two different arms");
  const selected = [baseline, candidate].map(name => rows.filter(r => r.arm === name));
  const issues = [...armProblems(baseline, selected[0]), ...armProblems(candidate, selected[1])];
  const capacity = capacityResult(capacityInput, selected[1]);
  if (issues.length) {
    const reason = issues.map(issue => issue.arm + " " + issue.reason).join(", ");
    const unknown = { comparison: { reason } };
    if (capacity && !capacity.compatible) unknown.submissionP95Regression = capacityMismatch(capacity);
    return {
      baseline,
      candidate,
      principalSample: false,
      paired: 0,
      unmatched: selected[0].length + selected[1].length,
      problems: 0,
      pairedDeltas: [],
      missedCritical: [],
      statistics: null,
      before: null,
      after: null,
      pooling: { allowed: false, issues },
      capacity,
      gates: { measured: {}, unknown }
    };
  }
  const arm = records => {
    const map = new Map();
    for (const row of records) {
      if (
        row.version !== 1 ||
        !row.problem ||
        !row.fixtureDigest ||
        !row.track ||
        !Number.isInteger(row.repetition) ||
        row.repetition < 1
      )
        throw new Error("Invalid result record");
      const key = pairKey(row);
      if (map.has(key)) throw new Error("Duplicate repetition within one arm");
      map.set(key, row);
    }
    return map;
  };
  const [a, b] = selected.map(arm);
  const matched = [...a.entries()].flatMap(([key, row]) => (b.has(key) ? [[row, b.get(key)]] : []));
  const unmatched = a.size + b.size - 2 * matched.length;
  const stats = Object.fromEntries(
    Object.entries(metrics).map(([name, select]) => [name, compareMetric(matched, select)])
  );
  const before = summary([...a.values()]),
    after = summary([...b.values()]);
  if (capacity?.compatible && capacity.comparison.withinTarget !== null)
    after.submissionRegression = Number((capacity.comparison.submitP95Ratio - 1).toFixed(12));
  const missedCritical = matched.flatMap(([a, b]) =>
    (a.quality?.programs || []).flatMap(p =>
      p.critical && p.rejected && !b.quality?.programs?.some(q => q.critical && q.family === p.family && q.rejected)
        ? [{ problem: b.problem, track: b.track, repetition: b.repetition, family: p.family }]
        : []
    )
  );
  const pairedDeltas = matched.map(([a, b]) => ({
    problem: a.problem,
    track: a.track,
    repetition: a.repetition,
    host: { baseline: a.host ?? null, candidate: b.host ?? null },
    deltas: Object.fromEntries(
      Object.entries(metrics).map(([key, select]) => {
        const x = select(a),
          y = select(b);
        return [key, Number.isFinite(x) && Number.isFinite(y) ? y - x : null];
      })
    )
  }));
  return {
    baseline,
    candidate,
    pooling: { allowed: true, issues: [] },
    capacity,
    draftPolicy: matched[0]?.[0]?.draftPolicy ?? null,
    timingPreset: matched[0]?.[0]?.timingPreset ?? null,
    timeScale: matched[0]?.[0]?.timeScale ?? null,
    pairedDeltas,
    missedCritical,
    paired: matched.length,
    unmatched,
    problems: new Set(matched.map(([r]) => r.problem)).size,
    principalSample:
      !!matched.length &&
      !unmatched &&
      [...Map.groupBy(matched, ([r]) => pairKey({ ...r, repetition: null })).values()].every(
        group => group.length >= 5
      ),
    before,
    after,
    statistics: stats,
    gates: gates(matched, stats, before, after, unmatched, capacity),
    interval:
      "95% percentile bootstrap of paired median differences, clustered by problem. Fewer than two clusters are unknown.",
    limitations:
      "Failures count against completion and spending. Their observed time is descriptive only. A failed pair withholds its latency gate. Pilot results cannot establish equivalence."
  };
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { baseline: { type: "string" }, candidate: { type: "string" }, capacity: { type: "string" } }
  });
  if (!positionals.length) throw new Error("Provide result JSON files or directories");
  const files = positionals.flatMap(name =>
    fs.statSync(name).isDirectory()
      ? fs
          .readdirSync(name)
          .filter(file => file.endsWith(".json"))
          .sort()
          .map(file => path.join(name, file))
      : [name]
  );
  const rows = files.map(file => JSON.parse(fs.readFileSync(file, "utf8")));
  const capacity = values.capacity ? JSON.parse(fs.readFileSync(values.capacity, "utf8")) : undefined;
  console.log(JSON.stringify(compare(rows, values.baseline, values.candidate, capacity), null, 2));
}
