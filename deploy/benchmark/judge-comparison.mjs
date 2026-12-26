// The unit of resampling is a matched pair of windows. Individual requests in
// a window share a queue and cannot be treated as independent observations.
import { isDeepStrictEqual } from "node:util";

export const kinds = ["live", "contest", "practice"];
const sampleMetrics = ["submitMs", "queueMs", "verdictMs", "pageMs", "gradingMs"];
const histogramMetrics = ["sqlQueries", "sqlMs", "poolMs", "transactionMs"];
const valid = n => Number.isFinite(n) && n >= 0;

export function admissionReading(text, contest) {
  const values = {};
  const route = contest ? "/api/contest/submit" : "/api/submission/submit";
  const names = {
    libreoj_request_sql_queries: "sqlQueries",
    libreoj_request_sql_seconds: "sqlMs",
    libreoj_submission_admission_pool_wait_seconds: "poolMs",
    libreoj_submission_admission_transaction_seconds: "transactionMs"
  };
  for (const line of text.split("\n")) {
    const match = /^(\w+)_(sum|count)(\{[^}]*\})?\s+(\S+)$/.exec(line);
    if (!match || !Object.hasOwn(names, match[1])) continue;
    if (match[1].startsWith("libreoj_request_") && /[,{]api="([^"]+)"/.exec(match[3])?.[1] !== route) continue;
    values[names[match[1]] + match[2]] = Number(match[4]);
  }
  return values;
}

export function admissionDelta(before, after, submissions) {
  return Object.fromEntries(
    histogramMetrics.map(name => {
      const count = after[name + "count"] - (before[name + "count"] ?? 0);
      const sum = after[name + "sum"] - (before[name + "sum"] ?? 0);
      return [name, count === submissions && valid(sum) ? (sum * (name === "sqlQueries" ? 1 : 1000)) / count : null];
    })
  );
}

export function verdict(lo, hi, observed, stable = true) {
  if (![lo, hi, observed].every(Number.isFinite) || hi < lo) return "undecided";
  if (hi < -5 && observed < -5) return "better";
  if (lo > 5 && observed > 5) return "worse";
  return stable && lo >= -5 && hi <= 5 && Math.abs(observed) <= 5 ? "within 5%" : "undecided";
}

function estimator(windows, mean) {
  // Sort once. Each bootstrap draw assigns integer multiplicities to whole
  // windows, so the same ordered observations give an exact pooled rank.
  const rows = windows.flatMap((values, i) => values.map(value => ({ i, value }))).sort((a, b) => b.value - a.value);
  const counts = windows.map(row => row.length);
  const estimate = weights => {
    let n = 0;
    for (let i = 0; i < weights.length; i++) n += weights[i] * counts[i];
    if (!n) return null;
    if (mean) return rows.reduce((total, row) => total + weights[row.i] * row.value, 0) / n;
    let rank = n - Math.ceil(n * 0.95);
    for (const row of rows) if ((rank -= weights[row.i]) < 0) return row.value;
    return null;
  };
  // A paired interval can collapse at a jump in the empirical distribution.
  // Check both adjacent ranks and require tail support across windows. Ties
  // at the cutoff are interchangeable, including a completely flat sample.
  const stable = value => {
    const rank = rows.length - Math.ceil(rows.length * 0.95);
    if (rank < 5 || rows[rank - 1].value > value * 1.05 || rows[rank + 1].value < value * 0.95) return false;
    return new Set(rows.filter(row => row.value >= value).map(row => row.i)).size >= 4;
  };
  return { n: rows.length, estimate, stable };
}

export function bootstrap(pairs, mean = false) {
  const left = estimator(
    pairs.map(pair => pair[0]),
    mean
  );
  const right = estimator(
    pairs.map(pair => pair[1]),
    mean
  );
  const weights = new Uint32Array(pairs.length).fill(1);
  const baseline = left.estimate(weights),
    current = right.estimate(weights);
  const change = (a, b) => (a > 0 && valid(b) ? (100 * (b - a)) / a : null);
  const result = {
    statistic: mean ? "mean" : "p95",
    windows: pairs.length,
    samples: [left.n, right.n],
    baseline,
    current,
    relativePercent: change(baseline, current),
    stablePercentile: mean ? null : left.stable(baseline) && right.stable(current),
    interval95: null,
    verdict: "undecided"
  };
  if (
    pairs.length < 8 ||
    (!mean && Math.min(left.n, right.n) < 100) ||
    result.relativePercent === null ||
    pairs.some(pair => pair.some(values => !values.length || !values.every(valid)))
  )
    return result;
  const draws = [];
  let state = 0x1274f1;
  for (let d = 0; d < 4000; d++) {
    weights.fill(0);
    for (let i = 0; i < pairs.length; i++) {
      state = (Math.imul(1664525, state) + 1013904223) >>> 0;
      weights[Math.floor((state / 4294967296) * pairs.length)]++;
    }
    const delta = change(left.estimate(weights), right.estimate(weights));
    if (!Number.isFinite(delta)) return result;
    draws.push(delta);
  }
  draws.sort((a, b) => a - b);
  result.interval95 = [draws[99], draws[3899]];
  result.verdict = verdict(...result.interval95, result.relativePercent, mean || result.stablePercentile);
  return result;
}

export function schedule(pairs, seed) {
  const plan = [];
  for (const ai of [false, true])
    for (let i = 0; i < pairs; i++)
      for (const kind of kinds) {
        const index = plan.length;
        plan.push({ ai, kind, index, seed: (seed + index) >>> 0, first: (index + seed) % 2 ? "baseline" : "current" });
      }
  return plan;
}

export function comparison(reports) {
  const { profile } = reports[0];
  const runs = reports.flatMap(report => {
    if (report.version !== 2 || !isDeepStrictEqual(profile, report.profile)) throw new Error("INCOMPATIBLE_RUNS");
    return report.runs;
  });
  if (!runs.length || new Set(runs.map(run => run.id)).size !== runs.length) throw new Error("DUPLICATE_RUN");
  for (const run of runs) {
    if (!Number.isInteger(run.pairs) || run.pairs < 1 || run.pairs > 20 || !Number.isInteger(run.seed))
      throw new Error("INVALID_RUN");
    const plan = schedule(run.pairs, run.seed);
    if (
      !run.windows.length ||
      run.windows.length > plan.length ||
      run.windows.some(
        ({ baseline, current, ...meta }, i) => !baseline || !current || !isDeepStrictEqual(meta, plan[i])
      )
    )
      throw new Error("INVALID_PAIRING");
  }
  const summary = {};
  for (const ai of [false, true])
    for (const kind of kinds) {
      const windows = runs.flatMap(run => run.windows.filter(row => row.ai === ai && row.kind === kind));
      const reasons = new Set(windows.flatMap(row => [...row.baseline.errors, ...row.current.errors]));
      const metrics = {};
      for (const name of [...sampleMetrics, ...histogramMetrics]) {
        const mean = histogramMetrics.includes(name);
        const values = arm => (mean ? (valid(arm.admission[name]) ? [arm.admission[name]] : []) : arm.samples[name]);
        const data = windows.map(row => [values(row.baseline), values(row.current)]);
        const metric = bootstrap(data, mean);
        if (
          reasons.size ||
          data.some(pair =>
            pair.some(
              values =>
                values.length !== (mean ? 1 : name === "pageMs" ? profile.rate * profile.seconds : profile.submissions)
            )
          )
        ) {
          metric.verdict = "undecided";
          metric.interval95 = null;
        }
        metrics[name] = metric;
      }
      const atMostFive = metric => {
        if (!metric.interval95) return null;
        if (metric.relativePercent > 5 && metric.interval95[0] > 5) return false;
        return metric.stablePercentile && metric.relativePercent <= 5 && metric.interval95[1] <= 5 ? true : null;
      };
      summary[kind + (ai ? "WithAi" : "WithoutAi")] = {
        errors: [...reasons],
        metrics,
        submitWithinTarget: atMostFive(metrics.submitMs),
        queueWithinTarget: atMostFive(metrics.queueMs)
      };
    }
  return { version: 2, profile, runs, summary };
}
