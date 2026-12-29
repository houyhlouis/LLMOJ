import type { GoalSettings, Selected } from "./goals-plan";

import type { BatchProposal } from "./batch";

import { AiError } from "../ai.types";
import { repairContract } from "../ai-repair";
import type { ProposalOptions } from "../model/proposal";

type Settings = Pick<GoalSettings, "choice" | "models" | "helper" | "subtasks" | "parallel" | "split">;
export type Part = Selected["name"] | "generator" | "targets";
export const writer = (part: Part) => (part === "targets" ? "oracle" : part === "generator" ? "solution" : part);

const roles: Record<Part, string[]> = {
  generator: ["make"],
  targets: [],
  solution: ["std", "make", "validator"],
  oracle: ["quality-oracle", "quality-small-make"],
  alternative: ["quality-alt-0"],
  validator: ["validator"],
  checker: ["checker"]
};

function files(name: Part, settings: Settings, only?: string) {
  const solo = ["checker", "validator"].includes(settings.choice.repair?.artifact ?? settings.choice.goal);
  const support = settings.models.some(m => m.name === "oracle") && ["checker", "validator"].includes(name);
  const expected = only
    ? [only]
    : solo && name === "alternative"
      ? []
      : roles[name].filter(r => !settings.helper[r] && !(settings.split && r === "make" && name === "solution"));
  if (support && !only)
    expected.push("std", ...(name === "checker" && !settings.helper.validator ? ["validator"] : []));
  return { expected, solo };
}
export function validateFiles(p: BatchProposal, name: Part, settings: Settings, only?: string, classify = false) {
  const { expected, solo } = files(name, settings, only);
  if (classify) {
    if (p.files.length || !p.labels?.length) throw new AiError("AI_PROPOSAL_REQUIRED");
    return;
  }
  if (!only && name === "solution") {
    if (
      !!p.targets?.length ||
      !p.subtasks?.length ||
      (settings.subtasks && p.subtasks.length !== settings.subtasks) ||
      p.subtasks.some((t, i) => t.id !== i + 1) ||
      p.subtasks.reduce((sum, t) => sum + t.points, 0) !== 100
    )
      throw new AiError("INVALID_TEST_PLAN");
  }
  if (!only && !solo && (name === "targets" || (!settings.split && name === "oracle"))) {
    if (!p.targets?.length) throw new AiError("INVALID_TEST_PLAN");
    expected.push(...p.targets.map((_, i) => `quality-challenge-${i}`));
  }
  if (
    (!only && name === "oracle" && !p.smallInputStrategy) ||
    p.files.length !== expected.length ||
    !expected.every(k => p.files.some(f => f.name === k))
  )
    throw new AiError("AI_PROPOSAL_REQUIRED");
}

export function proposalOptions(name: Part, settings: Settings, only?: string, classify = false): ProposalOptions {
  const { expected, solo } = files(name, settings, only);
  const target = !only && !solo && (name === "targets" || (name === "oracle" && !settings.split));
  const labels = classify || (!only && name === "alternative" && solo);
  const allowed = labels
    ? []
    : [...expected, ...(target ? Array.from({ length: 4 }, (_, i) => `quality-challenge-${i}`) : [])];
  const required = labels
    ? ["labels"]
    : [
        "files",
        ...(!only && name === "solution" ? ["subtasks"] : []),
        ...(!only && name === "oracle" ? ["smallInputStrategy"] : []),
        ...(target ? ["targets"] : [])
      ];
  return {
    programBlocks: settings.split,
    concise:
      settings.split &&
      (labels ||
        name === "generator" ||
        name === "targets" ||
        (!!only && !["std", "quality-oracle", "quality-alt-0"].includes(only))),
    fields: [
      "algorithm",
      "invariants",
      ...required,
      ...(!only && name === "oracle" ? ["cases"] : []),
      ...(!only && !solo && !settings.parallel && name === "alternative" ? ["labels"] : [])
    ],
    required,
    files: allowed,
    check: value => validateFiles(value as BatchProposal, name, settings, only, labels)
  };
}

export const generatorInstructions =
  'Generator stdin: subtask, scenario, private 64-char std::string value, nonnegative redraw ordinal. Vary redraws within the legal family even on early indices. Include "testlib.h" first. Call char* args[]={argv[0],value.data()}; registerGen(2,args,1); once. Only rnd.next(lo,hi), including Fisher-Yates. No other entropy, time, addresses or platform-dependent order. Identical arguments and value require identical bytes. Never log or print value.';

export function authorPrompt(name: Part, settings: Settings, only?: string, classify = false) {
  const { expected, solo } = files(name, settings, only);
  const label =
    "Classify every unlabelled example independently from the public statement. Decide input legality or output full credit. Never infer from order.";
  const prefix = `Verification proposal ${name}. Use only public facts. Send one submit_artifacts. ${settings.split ? "Be concise. " : ""}`;
  if (classify || (!only && solo && name === "alternative")) return prefix + label;
  const instructions = [
    `GCC C++17, stdin/stdout. ${settings.subtasks || "Infer"} subtask(s). ${
      only
        ? `Correct only ${only}.`
        : name === "targets"
          ? "Supply challenges and targets."
          : `Supply ${expected.join(", ")}.`
    }`
  ];
  if (name === "solution" && !only)
    instructions.push(
      "Efficient reference. List subtasks in statement order from 1, points sum 100. No hardcoding, sleep or deliberate crashes."
    );
  if (expected.includes("make"))
    instructions.push(
      "Include corners. Scenario 1 minimum, 2 jointly feasible maximum, then adversarial inputs cycling through targets."
    );
  if (expected.includes("validator"))
    instructions.push(
      "Validate all constraints and EOF for subtask argv[1] (0=global), index argv[2]. Exit 0 only if legal, otherwise nonzero and brief stderr reason."
    );
  if (expected.includes("checker")) instructions.push(repairContract("checker"));
  if (name === "oracle") {
    if (!only || only === "quality-oracle") instructions.push("Derive an independent exact brute-force oracle.");
    if (!only || only === "quality-small-make")
      instructions.push("Diverse tiny legal inputs per subtask (1 MiB, oracle 5 s, 512 MiB). Describe the domain.");
    if (!only)
      instructions.push(
        "Cases per subtask: legal boundary and answer, illegal input and cited constraint. For custom checking add other valid and invalid outputs."
      );
  }
  if (
    name === "targets" ||
    (name === "oracle" && !solo && ((!only && !settings.split) || only?.startsWith("quality-challenge-")))
  )
    instructions.push(
      `${
        !only ? "One quality-challenge-N per target, N from 0, at least one logically wrong. " : ""
      }Realistic defects only. Wrong targets pass samples and some small cases per applicable subtask with two distinct correct answers overall. No answer over 90% of small outputs. Complexity targets pass all small cases. No constants, sleeps or fingerprints.`
    );
  if (expected.some(f => f === "make" || f === "quality-small-make")) instructions.push(generatorInstructions);
  if (name === "alternative") {
    instructions.push("Independent full-size algorithm and proof. Prefer a structurally different approach.");
    if (!only && !settings.parallel) instructions.push(label);
  }
  if (!only && solo && expected.includes("std"))
    instructions.push(
      `Include an independent efficient reference to verify examples.${
        settings.helper[name] ? " Existing helper is pinned, omit its source." : ""
      }`
    );
  return prefix + instructions.join(" ");
}
