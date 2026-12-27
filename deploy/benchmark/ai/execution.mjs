#!/usr/bin/env node
// A paired scripted run in independent stacks. Export only numerical work,
// outcome categories and build identities, never the private stack or raw logs.
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { options, run } from "./run.mjs";
import { identifyTree, frozen } from "./arms.mjs";

const scenarios = ["cold-local", "warm-local", "cold-remote", "warm-remote", "failover"];

export function plans(args) {
  const keys = [
    "scenario",
    "tree",
    "build",
    "baseline",
    "baseline-build",
    "account",
    "baseline-account",
    "dir",
    "rootfs",
    "out",
    "base-port"
  ];
  const { values: v } = parseArgs({ args, options: Object.fromEntries(keys.map(key => [key, { type: "string" }])) });
  if (!scenarios.includes(v.scenario) || !keys.slice(0, -1).every(key => v[key]))
    throw new Error("INVALID_EXECUTION_PLAN");
  const output = path.resolve(v.out);
  const remote = !v.scenario.endsWith("local");
  const cold = !v.scenario.startsWith("warm");
  return [true, false].map(base => {
    const name = base ? "base" : "current";
    const arg = key => v[base ? (key === "tree" ? "baseline" : "baseline-" + key) : key];
    const plan = options([
      "--tree",
      arg("tree"),
      "--build",
      arg("build"),
      "--account",
      arg("account"),
      "--rootfs",
      v.rootfs,
      "--base-port",
      v["base-port"] ?? "28840",
      "--dir",
      path.join(v.dir, name),
      "--execution",
      remote ? "judges" : "local",
      "--cache",
      cold ? "cold" : "warm",
      "--slots",
      "3",
      "--memory-mib",
      "2048",
      "--ai-slots",
      "2",
      "--timing",
      "fast",
      "--problem",
      "signal",
      "--track",
      "T4",
      "--count",
      "10",
      "--timeout-ms",
      "300000",
      "--output",
      output
    ]);
    return { ...plan, name, scenario: v.scenario, aiBenchmark: v.scenario === "failover" ? "failover" : "count" };
  });
}

export function summarize(result) {
  const { physical: p, quality: q, storage: s } = result;
  const leases = (result.judgeOperations ?? []).map(op => op.attempts.length);
  const storage = s &&
    p && {
      upload: { requests: s.uploads, bytes: s.uploadBytes },
      download: {
        requests: s.downloads + p.downloads,
        bytes: s.downloadBytes == null ? null : s.downloadBytes + p.downloadBytes
      },
      copy: { requests: s.copies, bytes: s.copyBytes },
      readback: { requests: s.readbacks, bytes: s.readbackBytes }
    };
  const quality = q && {
    cases: q.cases,
    distinct: q.distinct,
    illegal: q.illegalCases,
    stable: q.inputValidation.stable,
    referenceAccepted: q.referenceRun.verdict === "Accepted",
    differential: q.differential,
    distinctDifferential: q.distinctDifferential,
    agreement: q.alternativeAgreement,
    targets: q.targets,
    killed: q.killed,
    falseRejections: q.falseRejections,
    resourceConfirmations: q.resourceConfirmations,
    independent: q.programs.map(({ kind, rejected, incremental }) => ({ kind, rejected, incremental }))
  };
  return {
    commit: result.commit,
    modified: result.modified,
    build: result.buildRecord,
    image: result.sandboxImage,
    settings: result.settings,
    execution: result.execution,
    cache: result.cache,
    completed: result.completed,
    verified: result.verified,
    failure: result.failure,
    phase: result.phase,
    wallMs: result.elapsedMs,
    modelCalls: result.generations,
    compilerCalls: p?.compilers ?? null,
    programLaunches: p?.programs ?? null,
    isolatedComparisons: p?.isolated ?? null,
    launches: p ? p.programs + p.isolated : null,
    workerDeaths: p?.kills ?? null,
    leases,
    storage,
    receipts: result.receipts ?? null,
    finalBytes: result.corpus?.bytes ?? null,
    activations: result.activations,
    quality
  };
}

export function validRun(row, plan) {
  return (
    row.completed &&
    row.verified &&
    !row.failure &&
    row.activations === 1 &&
    row.workerDeaths === Number(plan.aiBenchmark === "failover") &&
    (!row.workerDeaths || row.leases.some(n => n > 1)) &&
    row.modelCalls > 0 &&
    row.launches > 0 &&
    row.compilerCalls != null &&
    row.finalBytes > 0 &&
    row.storage &&
    Object.values(row.storage).every(leg => Number.isSafeInteger(leg.bytes) && Number.isSafeInteger(leg.requests)) &&
    (plan.name !== "current" || row.receipts?.operations > 0) &&
    row.quality?.targets > 0 &&
    row.quality.killed === row.quality.targets &&
    row.quality.illegal === 0 &&
    row.quality.differential >= 64 &&
    row.quality.agreement === row.quality.cases
  );
}

if (import.meta.main) {
  let status = 0;
  try {
    const pair = plans(process.argv.slice(2));
    const report = {
      scenario: pair[0].scenario,
      problem: pair[0].problem,
      timing: pair[0].timingPreset,
      units:
        "Workflow ms. Launches include isolated built-in checks and exclude compiler calls. Storage counts object payloads.",
      coverage:
        "Backend successful HTTP responses, worker GETs and acknowledged uploads. Lost unreported bytes are unknown. Receipts cover confirmed work.",
      runs: {}
    };
    const fd = fs.openSync(pair[0].output, "wx", 0o600);
    try {
      for (const plan of pair) {
        const identity = identifyTree(plan.tree, plan.build);
        if (plan.name === "base" && identity.modified) throw new Error("MODIFIED_BASELINE");
        const arm = plan.name === "current" ? "execution" : identity.commit === frozen.commit ? "B0" : "current";
        const row = summarize(await run({ ...plan, arm, deadline: AbortSignal.timeout(540000) }));
        report.runs[plan.name] = row;
        if (!validRun(row, plan)) status = 1;
        console.log(JSON.stringify({ arm: plan.name, ...row }));
        const data = Buffer.from(JSON.stringify(report, null, 2) + "\n");
        fs.writeSync(fd, data, 0, data.length, 0);
        if (plan.name === "base") fs.fsyncSync(fd);
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    console.error(
      "Paired execution measurement failed. Check the build, stack paths, local services and verified judge accounts."
    );
    status = 1;
  }
  process.exitCode = status;
}
