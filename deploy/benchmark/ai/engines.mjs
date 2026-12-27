#!/usr/bin/env node
import fs from "node:fs";
import { parseArgs } from "node:util";
import { createRequire } from "node:module";

import { distribution } from "./compare.mjs";
import { plans, summarize, validRun } from "./execution.mjs";
import { answerDelay } from "./provider.mjs";
import { run } from "./run.mjs";

const metrics = [
  "criticalPathMs",
  "wallMs",
  "modelCalls",
  "polls",
  "freshCompiles",
  "judgeOperations",
  "queueWaitMs",
  "bytesPerStatusPoll"
];
const average = values =>
  values?.length && values.every(Number.isFinite) ? values.reduce((a, b) => a + b, 0) / values.length : null;

export function enginePlans(args) {
  const { values, positionals } = parseArgs({
    args,
    options: Object.fromEntries(
      [
        "scenario",
        "tree",
        "build",
        "dir",
        "rootfs",
        "out",
        "base-port",
        "account",
        "seed",
        "time-scale",
        "repetitions"
      ].map(k => [k, { type: "string" }])
    )
  });
  const seed = Number(values.seed ?? 1),
    timeScale = Number(values["time-scale"] ?? 8),
    count = Number(values.repetitions ?? 1);
  if (
    positionals.length ||
    !Number.isSafeInteger(seed) ||
    seed < 1 ||
    seed > 2147483500 ||
    !Number.isFinite(timeScale) ||
    timeScale <= 0 ||
    !Number.isSafeInteger(count) ||
    count < 1 ||
    count > 100
  )
    throw Error("INVALID_ENGINE_OPTIONS");
  const keys = ["tree", "build", "account", "dir", "rootfs", "out", "scenario"];
  if (!keys.every(k => values[k])) throw Error("INVALID_EXECUTION_PLAN");
  const pair = plans([
    ...keys.flatMap(k => ["--" + k, values[k]]),
    "--baseline",
    values.tree,
    "--baseline-build",
    values.build,
    "--baseline-account",
    values.account,
    "--base-port",
    values["base-port"] ?? "28840"
  ]);
  return Array.from({ length: count }, (_, i) =>
    pair.map((p, j) => {
      const engine = (i + j) % 2 ? "graph" : "legacy";
      return {
        ...p,
        name: engine,
        engine,
        arm: engine,
        dir: p.dir + "-" + (i + 1),
        timeScale,
        delaySeed: seed + i,
        repetition: i + 1
      };
    })
  ).flat();
}

export function measurements(result) {
  const detail = result.measurements;
  const queue = detail?.durationsMs;
  const remote = result.execution === "judges";
  // A killed worker cannot report its internal wait. The durable queue still recorded pickup of each lease.
  const attempts = (result.judgeOperations ?? []).flatMap(t => t.attempts);
  const pickup =
    attempts.length && attempts.every(a => Number.isFinite(a.queueMs))
      ? attempts.reduce((total, a) => total + a.queueMs, 0)
      : null;
  const row = summarize(result);
  return {
    ...row,
    criticalPathMs: detail?.criticalPathMs ?? null,
    traceComplete: detail?.complete ?? false,
    polls: result.providerLog?.filter(e => e.operation === "poll").length ?? null,
    freshCompiles: result.receipts?.work.freshBuilds ?? null,
    judgeOperations: result.receipts?.operations ?? null,
    queueWaitMs: remote ? pickup : (queue?.judgeQueue ?? null),
    runnerQueueMs: queue?.judgeQueue ?? null,
    statusPolls: result.statusPolls?.length ?? 0,
    bytesPerStatusPoll: average(result.statusPolls)
  };
}

export function report(rows) {
  const stats = Object.fromEntries(
    ["legacy", "graph"].map(engine => [
      engine,
      Object.fromEntries(
        metrics.map(key => [key, distribution(rows.filter(r => r.engine === engine).map(r => r[key]))])
      )
    ])
  );
  const pairs = Map.groupBy(rows, r => r.repetition);
  const paired =
    rows.length > 0 &&
    [...pairs.values()].every(pair => {
      if (pair.length !== 2 || pair[0].engine === pair[1].engine) return false;
      return ["build", "commit", "image", "seed", "scenario", "timeScale", "execution", "cache"].every(
        k => pair[0][k] === pair[1][k]
      );
    });
  const regressions = ["criticalPathMs", "wallMs"].filter(key =>
    ["median", "p95"].some(q => stats.graph[key][q] > stats.legacy[key][q])
  );
  const complete = paired && rows.every(r => r.valid && metrics.every(k => Number.isFinite(r[k])));
  return { stats, paired, complete, regressions, accepted: complete && !regressions.length };
}

// Portable timing check for hosts without native execution. The same workflow orders and shared
// target cohort run to sealing. No native, SQL or worker measurement is inferred from these doubles.
export async function smoke(seed = 1, scale = 100) {
  const { dataFixture } = createRequire(import.meta.url)("../../../apps/backend/src/ai/ai-job-graph.fixture.cjs");
  const rows = [];
  for (const engine of ["legacy", "graph"]) {
    const after = [];
    const delays = [];
    try {
      const f = await dataFixture(
        { after: fn => after.push(fn) },
        {
          engine,
          local: true,
          shared: true,
          delay: prompt => {
            const role = prompt.split(".cpp")[0].split(" ").slice(0, 3).join(" ");
            const ms = answerDelay(seed, role, "", scale);
            delays.push(ms);
            return ms;
          }
        }
      );
      const start = performance.now();
      await f.run();
      rows.push({
        engine,
        wallMs: Math.round(performance.now() - start),
        generations: f.calls.length,
        judgeRequests: f.replayRequests.length + f.checks.length,
        sealAndInstall: f.counts(),
        scriptedMs: delays.sort((a, b) => a - b)
      });
    } finally {
      for (const fn of after.reverse()) await fn();
    }
  }
  return { profile: "offline-local", seed, timeScale: scale, rangeMs: [8000, 40000], rows };
}

if (import.meta.main) {
  if (process.argv.length === 3 && process.argv[2] === "--offline") {
    console.log(JSON.stringify(await smoke()));
  } else {
    const trials = enginePlans(process.argv.slice(2));
    const fd = fs.openSync(trials[0].output, "wx", 0o600);
    const rows = [];
    try {
      for (const trial of trials) {
        const result = await run({ ...trial, deadline: AbortSignal.timeout(540000) });
        const row = measurements(result);
        const valid =
          validRun(row, trial) &&
          row.receipts?.operations > 0 &&
          result.usageRows?.polls === row.polls &&
          result.usageRows?.posts === row.modelCalls &&
          (row.traceComplete || trial.aiBenchmark === "failover");
        rows.push({
          ...row,
          engine: trial.engine,
          scenario: trial.scenario,
          repetition: trial.repetition,
          seed: trial.delaySeed,
          timeScale: trial.timeScale,
          valid
        });
        const summary = report(rows);
        const data = Buffer.from(
          JSON.stringify(
            {
              problem: trial.problem,
              rangeMs: [8000, 40000],
              units:
                "Milliseconds. Judge wait sums enqueue to lease and requeue to new lease for remote jobs, and runner queue for local jobs. Worker-internal queue is separate. SQL bytes per status GET are UTF-8 JSON result rows. Receipts count confirmed physical work.",
              rows,
              ...summary
            },
            null,
            2
          ) + "\n"
        );
        fs.writeSync(fd, data, 0, data.length, 0);
        fs.ftruncateSync(fd, data.length);
        fs.fsyncSync(fd);
        console.log(
          JSON.stringify({
            engine: trial.engine,
            scenario: trial.scenario,
            valid,
            wallMs: row.wallMs,
            failure: row.failure
          })
        );
      }
    } finally {
      fs.closeSync(fd);
    }
    if (!report(rows).accepted) process.exitCode = 1;
  }
}
