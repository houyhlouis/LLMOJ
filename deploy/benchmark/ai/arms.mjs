import { createHash } from "node:crypto";
import path from "node:path";
import { parseArgs } from "node:util";
import { problems } from "./fixtures/index.mjs";
import { draftPolicy } from "./fixtures/draft.mjs";
import { identifyTree } from "./build.mjs";
import { validateStack } from "../../dev/judge.mjs";
import { timingOptions, scriptedModel } from "./provider.mjs";
import frozen from "./arms.json" with { type: "json" };

export { frozen };
export const digest = data => createHash("sha256").update(data).digest("hex");

export { identifyTree };

// Add a checkout preset only when that backend supports and captures its engine.
const checkoutArms = {
  current: {},
  execution: {
    LLMOJ_AI_BUILD_RECEIPTS: "1",
    LLMOJ_AI_WHOLE_PROGRAM: "1",
    LLMOJ_AI_VERIFICATION_RECEIPTS: "1",
    LLMOJ_AI_SHARED_QUALIFICATION: "1",
    LLMOJ_AI_DEVELOPMENT_CASES: "16",
    LLMOJ_AI_RESULT_BUNDLE: "1",
    LLMOJ_AI_REMOTE_PROMOTION: "1",
    LLMOJ_AI_DATASET_SEEDS: "1"
  }
};

export function settingsFor(arm, identity, variant = "B0") {
  if(arm==="defaults")return {};
  if(arm==="agent")return {...settingsFor("execution",identity,variant),LLMOJ_AI_AGENT_ENABLED:"1"};
  if (arm === "legacy" || arm === "graph")
    return { ...settingsFor("execution", identity, variant), LLMOJ_AI_ENGINE: arm };
  if (Object.hasOwn(frozen.arms, arm)) {
    if (identity.commit !== frozen.commit || identity.modified) throw new Error("FROZEN_ARM_TREE_MISMATCH");
    variant = arm;
  } else if (!Object.hasOwn(checkoutArms, arm)) throw new Error("UNKNOWN_ARM");
  if (!Object.hasOwn(frozen.arms, variant)) throw new Error("UNKNOWN_VARIANT");
  return { ...frozen.settings, ...frozen.arms[variant], ...checkoutArms[arm] };
}

export function checkFixture(id, fixtureDigests) {
  if (!frozen.fixtureDigests[id] || frozen.fixtureDigests[id] !== fixtureDigests[id])
    throw new Error("FROZEN_FIXTURE_MISMATCH");
  if (scriptedModel !== frozen.scripted.model) throw new Error("SCRIPT_CHANGED");
  return frozen.fixtureDigests[id];
}

export function priceTable(adapter) {
  return {
    date: "2026-12-24",
    currency: "USD",
    models: { [adapter + "/" + scriptedModel]: frozen.scripted.syntheticPricePerMillion },
    searchCredit: frozen.scripted.syntheticSearchCreditPrice
  };
}

// Both the single-job pilot and the concurrent capacity window must start
// the same checked snapshot with the same captured feature switches.
export function selectArm({ tree, build, arm, variant }) {
  const identity = identifyTree(tree, build);
  const settings = settingsFor(arm, identity, variant);
  const verifyBuild = () => {
    if (identifyTree(tree, build).buildRecord !== identity.buildRecord)
      throw new Error("BUILD_CHANGED_DURING_BENCHMARK");
  };
  return { identity, settings, verifyBuild };
}

export function armEnvironment(plan, settings, provider) {
  return {
    ...settings,
    HYHOJ_AI_PRIVATE_HOSTS: new URL(provider.url).host,
    LLMOJ_AI_BENCHMARK_PORT: String(plan.basePort + 5),
    LLMOJ_AI_BENCHMARK_DRAFT: draftPolicy,
    LLMOJ_AI_BENCHMARK_INTERRUPT: plan.interrupt ?? "",
    NODE_OPTIONS: "--import=" + new URL("./observe.mjs", import.meta.url).href,
    ...(!plan.liveFile ? { LLMOJ_AI_PRICE_TABLE: JSON.stringify(priceTable(plan.adapter)) } : {})
  };
}

// Run each problem's lines in order. Different problems have independent service port ranges.
export function trials(args) {
  const names = [
    "base-tree",
    "base-build",
    "build",
    "timeout-ms",
    "timing",
    "time-scale",
    "slots",
    "memory-mib",
    "ai-slots",
    "tree",
    "stack-root",
    "output-dir",
    "account",
    "rootfs",
    "base-port",
    "repetitions",
    "seed",
    "baseline",
    "variant",
    "track",
    "problem",
    "execution",
    "cache",
    "adapter",
    "count",
    "failure",
    "interrupt"
  ];
  const { values: v } = parseArgs({ args, options: Object.fromEntries(names.map(k => [k, { type: "string" }])) });
  const required = ["base-tree", "tree", "base-build", "build", "stack-root", "output-dir", "account", "rootfs"];
  if (!required.every(key => v[key]))
    throw new Error("Missing tree, build, stack root, output directory, account or rootfs");
  const repetitions = Number(v.repetitions ?? 5);
  const seed = v.seed ?? "1";
  const { timingPreset, timeScale } = timingOptions(v.timing, Number(v["time-scale"] ?? 1));
  const track = v.track ?? "T4";
  const baseline = v.baseline ?? "B0";
  const variant = v.variant ?? baseline;
  if (
    !Number.isInteger(repetitions) ||
    repetitions < 1 ||
    repetitions > 1000 ||
    !Object.hasOwn(frozen.arms, baseline) ||
    !Object.hasOwn(frozen.arms, variant) ||
    !["T1","T2", "T4", "T5", "T7", "T8", "T9"].includes(track)
  )
    throw new Error("Invalid trial parameters");
  const selected = problems.filter(
    p => (track !== "T2" || p.type === "Traditional") && (!v.problem || p.id === v.problem)
  );
  if (!selected.length) throw new Error("No eligible problems");
  const runs = [];
  for (const [index, fixture] of selected.entries()) {
    const port = Number(v["base-port"] ?? 28400) + 8 * index;
    for (let i = 1; i <= repetitions; i++) {
      const pair = [baseline, "current"];
      if (Number.parseInt(digest(JSON.stringify([seed, track, fixture.id, i])).slice(0, 2), 16) < 128) pair.reverse();
      for (const arm of pair) {
        const name = [fixture.id, track, arm, i].join("-");
        const dir = path.resolve(v["stack-root"], name);
        validateStack(dir, port);
        const argv = [
          process.execPath,
          path.join(import.meta.dirname, "run.mjs"),
          "--arm",
          arm,
          "--tree",
          path.resolve(arm === baseline ? v["base-tree"] : v.tree),
          "--build",
          path.resolve(arm === baseline ? v["base-build"] : v.build),
          "--dir",
          dir,
          "--account",
          v.account,
          "--rootfs",
          v.rootfs,
          "--base-port",
          String(port),
          "--output",
          path.resolve(v["output-dir"], name + ".json"),
          "--track",
          track,
          "--timing",
          timingPreset,
          "--time-scale",
          String(timeScale),
          "--problem",
          fixture.id,
          "--repetition",
          String(i),
          ...(arm === "current" ? ["--variant", variant] : []),
          ...[
            "execution",
            "cache",
            "adapter",
            "count",
            "failure",
            "interrupt",
            "timeout-ms",
            "slots",
            "ai-slots",
            "memory-mib"
          ].flatMap(key => (v[key] ? ["--" + key, v[key]] : []))
        ];
        runs.push({ problem: fixture.id, arm, repetition: i, seed, argv });
      }
    }
  }
  return runs;
}

if (import.meta.main) {
  if (process.argv.includes("--help"))
    console.log(
      "node deploy/benchmark/ai/arms.mjs --base-tree DIR --base-build DIR --tree DIR --build DIR --stack-root DIR --output-dir DIR --account USER --rootfs DIR [--seed 1] [--repetitions 5] [--timing realistic|fast] [--time-scale 1] [--baseline B0] [--variant B0] [--problem ID] [--track T4] [--execution local] [--base-port 28400]"
    );
  else for (const run of trials(process.argv.slice(2))) console.log(JSON.stringify(run));
}
