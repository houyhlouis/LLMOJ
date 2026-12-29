import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { checkFixture, digest, frozen } from "./arms.mjs";
import { scriptedModel, simulation, timingOptions } from "./provider.mjs";
import { scriptedUsage } from "./run.mjs";
import { clusteredInterval, distribution } from "./compare.mjs";
import { problems } from "./fixtures/index.mjs";
import { heldOut } from "./fixtures/held-out.mjs";
import { fixtureDigests } from "./fixtures/digests.mjs";
import control from "./solve-control.cjs";

const arms = ["legacy", "graph", "agent"];
const tokens = text => text.trim().split(/\s+/).join(" ");
const eligible = problems.filter(p => p.type === "Traditional" && !p.programs.checker);
const toolchain = ["-std=c++17", "-O0", "-I", path.resolve(import.meta.dirname, "../../../apps/judge/vendor/testlib")];

// Only checked-in, digest-pinned benchmark sources are compiled. Operator input selects IDs, never source.
function native(p, dir) {
  checkFixture(p.id, fixtureDigests);
  const files = new Map();
  for (const key of ["std", "challenge", "validator", "oracle", "small-make"]) {
    const file = path.join(dir, key);
    writeFileSync(file + ".cpp", p.programs[key]);
    execFileSync("g++", [...toolchain, file + ".cpp", "-o", file], { timeout: 30000, cwd: dir });
    files.set(p.programs[key], file);
  }
  function execute(source, input, args = []) {
    const name = files.get(source);
    if (!name) throw new Error("Unknown fixture source");
    const r = spawnSync(name, args.map(String), {
      input,
      cwd: dir,
      timeout: 3000,
      maxBuffer: 1048576,
      encoding: "utf8",
      killSignal: "SIGKILL"
    });
    if (r.signal || r.error || r.status === null) throw new Error("Fixture execution failed");
    return r;
  }
  const bank = heldOut(p.id);
  const external = bank.inputs.map((input, i) => [input, bank.outputs[i]]);
  for (const input of p.legal) {
    const actual = execute(p.programs.oracle, input);
    if (actual.status) throw new Error("Fixture oracle failed");
    external.push([input, actual.stdout]);
  }
  return {
    prepare(calls) {
      calls.compiler = source => {
        calls.failCompile = !files.has(source);
      };
      calls.exit = (name, input, options, outside, status) => {
        const source = calls.requests.at(-1).development.programs[name];
        const result = execute(source, input, options.parameters ?? []);
        writeFileSync(outside(options.stdout), result.stdout);
        if (options.stderr !== "/dev/null") writeFileSync(outside(options.stderr), result.stderr);
        return { status: status.OK, code: result.status, termination: "exited", time: 1000000, memory: 1024 };
      };
    },
    correct(source) {
      return external.every(([input, expected]) => {
        const r = execute(source, input);
        return !r.status && tokens(r.stdout) === tokens(expected);
      });
    }
  };
}

function statement(p) {
  const statements = p.statements.map(({ locale, title, ...fields }) => ({
    locale,
    title,
    contentSections: Object.entries(fields).map(([sectionTitle, text]) => ({ sectionTitle, text, type: "Text" }))
  }));
  return {
    type: "Traditional",
    id: 23,
    statementRevision: "1",
    statements,
    samples: p.samples,
    judgeInfo: {
      ...p.judgeInfo,
      checker: { type: "tokens", caseSensitive: true }
    }
  };
}

export function providerTime(arm, durations) {
  if (arm === "graph") return (durations[0] ?? 0) + Math.max(0, ...durations.slice(1));
  // Only the initial solver and verifier overlap. Later turns require feedback.
  if (arm === "agent") return durations.slice(2).reduce((n, v) => n + v, Math.max(0, ...durations.slice(0, 2)));
  return durations.reduce((n, v) => n + v, 0);
}

export async function trial({ arm, profile, p, scenario, repetition, judge }) {
  if (!arms.includes(arm) || !["clean", "defect"].includes(scenario)) throw new Error("Invalid T2 arm");
  const clock = { ...frozen.scripted.tokenModel, ...frozen.scripted.timingPresets[profile], ...timingOptions(profile) };
  const problem = statement(p);
  const log = [];
  function measure(role, body, value) {
    const row = simulation(body, { role, value }, "chat", p.difficulty, clock);
    log.push({ ...row, operation: "generate", generation: log.length + 1 });
    if (row.output > 8192) throw new Error("Scripted output exceeds budget");
    return {
      prompt_tokens: row.input,
      completion_tokens: row.output,
      prompt_tokens_details: { cached_tokens: row.cachedInput },
      completion_tokens_details: { reasoning_tokens: row.reasoning }
    };
  }
  const candidate = p.programs[scenario === "clean" ? "std" : "challenge"];
  const answers = {
    ...p.programs,
    std: candidate,
    explanation: p.tutorial.en_US.split("\x60\x60\x60cpp")[0].trim(),
    complexity: p.qualityPlan.correctAlgorithms[0]
  };
  const { solution, ...run } = await control.runTrial({
    arm,
    answers,
    problem,
    modelName: scriptedModel,
    measure,
    prepare: judge.prepare,
    strict: judge.strict
  });
  const measured = scriptedUsage(log, "chat");
  const durations = log.map(r => r.firstTokenMs + r.decodeMs);
  const providerMs = providerTime(arm, durations);
  const correct =
    !!run.accepted &&
    solution === candidate &&
    run.checked === 16 &&
    run.samples === p.samples.length &&
    judge.correct(solution);
  const falseSuccess = !!run.accepted && !correct;
  return {
    arm,
    problem: p.id,
    difficulty: p.difficulty,
    scenario,
    repetition,
    scope: digest(JSON.stringify([problem, 16, 8192, profile, scenario, fixtureDigests[p.id]])),
    ...run,
    ...measured,
    providerMs,
    projectedMs: run.elapsedMs + providerMs,
    correct,
    falseSuccess,
    detected: scenario === "defect" && run.verdict === "review" && run.mismatch,
    input: log.reduce((n, r) => n + r.input, 0),
    output: log.reduce((n, r) => n + r.output, 0)
  };
}

const metrics = ["elapsedMs", "providerMs", "projectedMs", "tokens", "cost", "generations", "builds", "launches"];
function stats(rows) {
  const clean = rows.filter(r => r.scenario === "clean");
  const ordinary = clean.filter(r => r.difficulty === "ordinary");
  const verified = clean.filter(r => r.correct).length;
  const sum = k => (clean.every(r => Number.isFinite(r[k])) ? clean.reduce((n, r) => n + r[k], 0) : null);
  return {
    attempts: rows.length,
    clean: clean.length,
    verified,
    ordinary: ordinary.length,
    completedOrdinary: ordinary.filter(r => r.correct).length,
    falseSuccess: rows.filter(r => r.falseSuccess).length,
    defects: rows.length - clean.length,
    detected: rows.filter(r => r.detected).length,
    tokensTotal: sum("tokens"),
    costPerVerified: verified && sum("cost") !== null ? sum("cost") / verified : null,
    ...Object.fromEntries(metrics.map(k => [k, distribution(clean.map(r => r[k]))]))
  };
}
const within = (a, b, limit) => Number.isFinite(a) && Number.isFinite(b) && b > 0 && a <= b * limit;
export function summarize(rows) {
  const groups = Map.groupBy(rows, r => JSON.stringify([r.problem, r.scenario, r.repetition]));
  const matched =
    groups.size > 0 &&
    [...groups.values()].every(
      group =>
        group.length === 3 &&
        arms.every(arm => group.some(r => r.arm === arm)) &&
        group.every(
          r =>
            r.scope === group[0].scope &&
            r.executionDigest === group[0].executionDigest &&
            r.verdict !== "failed" &&
            JSON.stringify(r.operations) === JSON.stringify(group[0].operations)
        )
    );
  const byArm = Object.fromEntries(arms.map(arm => [arm, stats(rows.filter(r => r.arm === arm))]));
  const current = byArm.agent;
  const controls = {};
  for (const name of arms.slice(0, 2)) {
    const prior = byArm[name];
    const paired = {};
    for (const k of metrics) {
      const pairs = [];
      if (matched)
        for (const group of groups.values()) {
          if (group[0].scenario !== "clean") continue;
          const a = group.find(r => r.arm === "agent")[k],
            b = group.find(r => r.arm === name)[k];
          if (Number.isFinite(a) && Number.isFinite(b)) pairs.push({ problem: group[0].problem, delta: a - b });
        }
      paired[k] = { ...distribution(pairs.map(p => p.delta)), interval: clusteredInterval(pairs) };
    }
    controls[name] = {
      paired,
      gates: {
        correct:
          matched &&
          current.clean > 0 &&
          current.verified === current.clean &&
          current.verified >= prior.verified &&
          !current.falseSuccess &&
          current.defects > 0 &&
          current.detected === current.defects,
        median: matched && within(current.projectedMs.median, prior.projectedMs.median, 0.4),
        p95: matched && within(current.projectedMs.p95, prior.projectedMs.p95, 0.75),
        tokens: matched && within(current.tokensTotal, prior.tokensTotal, 0.6),
        cost: matched && within(current.costPerVerified, prior.costPerVerified, 0.65),
        calls: matched && current.generations.n === current.clean && current.generations.median <= 6,
        builds: matched && within(current.builds.median, prior.builds.median, 0.6),
        ordinary: matched && current.ordinary > 0 && current.completedOrdinary / current.ordinary >= 0.95
      }
    };
  }
  return { matched, byArm, controls };
}

async function main() {
  const { values } = parseArgs({
    options: { profile: { type: "string" }, problem: { type: "string" }, repetitions: { type: "string", default: "5" } }
  });
  const { profile } = values;
  const repetitions = Number(values.repetitions);
  if (
    !["fast", "realistic"].includes(profile) ||
    !Number.isSafeInteger(repetitions) ||
    repetitions < 1 ||
    repetitions > 100
  )
    throw new Error("Use --profile fast|realistic [--repetitions 5] [--problem ledger]");
  const selected = eligible.filter(p => !values.problem || values.problem === p.id);
  if (!selected.length) throw new Error("Unsupported T2 problem");
  Object.assign(process.env, frozen.settings, {
    LLMOJ_AI_DEVELOPMENT_CASES: "16",
    LLMOJ_AI_BUILD_RECEIPTS: "1",
    LLMOJ_AI_WHOLE_PROGRAM: "1",
    LLMOJ_AI_EXECUTION: "local"
  });
  const rows = [];
  for (const p of selected) {
    const dir = mkdtempSync(path.join(tmpdir(), "solve-"));
    try {
      const judge = native(p, dir);
      for (const scenario of ["clean", "defect"])
        for (let repetition = 1; repetition <= repetitions; repetition++) {
          const key = arm => digest(JSON.stringify(["T2", p.id, scenario, repetition, arm]));
          for (const arm of [...arms].sort((a, b) => key(a).localeCompare(key(b)))) {
            const row = await trial({ arm, profile, p, scenario, repetition, judge });
            rows.push(row);
            console.log(JSON.stringify(row));
          }
        }
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  }
  const summary = summarize(rows);
  console.log(
    JSON.stringify({
      track: "T2",
      profile,
      repetitions,
      clock: "local elapsed + simulated critical path",
      price: "synthetic USD",
      cases: 16,
      ...summary
    })
  );
  if (
    !summary.matched ||
    Object.values(summary.byArm).some(s => s.falseSuccess || s.verified < s.clean || s.detected < s.defects)
  )
    process.exitCode = 1;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
