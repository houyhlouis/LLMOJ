import { aiContractDigest } from "@libreoj/judge-protocol";

import { obligations as solutionObligations } from "../agent/policy";
import { AiError } from "../ai.types";
import type { Task } from "../v2/contracts";

export type VerificationGoal = Extract<
  Task["goal"],
  "data" | "strengthen" | "validator" | "checker" | "repair" | "solve" | "verify" | "complete" | "helper"
>;
export type ProblemKind = "Traditional" | "Interaction" | "Communication";
export type Author =
  "solution" | "oracle" | "alternative" | "generator" | "validator" | "checker" | "challenge" | "helper";
export type Producer = Author | "judge" | "evaluator" | "publisher" | "owner";
export type Route = Author | "review" | "retry" | "stop";
type Step = Task["obligations"][number];

// Only the public contract and a role's own draft cross a blind authorship boundary.
const isolated: Author[] = [
  "solution",
  "oracle",
  "alternative",
  "generator",
  "validator",
  "checker",
  "challenge",
  "helper"
];
export const sourceBlind = (role: Producer): Author[] =>
  isolated.includes(role as Author) ? isolated.filter(p => p !== role) : [];

function rule(step: Step, evidence: string, producer: Producer, failure: Route, inconclusive: Route = "retry") {
  return { step, evidence, producer, blindTo: sourceBlind(producer), failure, inconclusive };
}
const rules = {
  snapshot: rule("snapshot", "pinned-contract", "owner", "stop", "review"),
  plan: rule("plan", "allocation", "evaluator", "review"),
  solution: rule("solution", "source", "solution", "solution"),
  oracle: rule("oracle", "independent-small", "oracle", "oracle", "review"),
  alternative: rule("agreement", "independent-full", "alternative", "alternative", "review"),
  generator: rule("generator", "reproducible-inputs", "generator", "generator"),
  validator: rule("validator", "input-contract", "validator", "validator"),
  checker: rule("checker", "comparison-contract", "checker", "checker"),
  challenge: rule("challenge", "defect-families", "challenge", "challenge", "review"),
  compile: rule("compile", "compatible-builds", "judge", "review"),
  samples: rule("samples", "known-answers", "judge", "solution"),
  legality: rule("legality", "validated-inputs", "judge", "review"),
  differential: rule("differential", "small-cohort", "judge", "review", "review"),
  agreement: rule("agreement", "answer-agreement", "judge", "review", "review"),
  validatorControls: rule("controls", "legal-and-illegal", "judge", "validator"),
  checkerControls: rule("controls", "correct-and-incorrect", "judge", "checker"),
  coverage: rule("coverage", "disjoint-or-exhaustive", "judge", "generator", "review"),
  witnesses: rule("qualification", "novel-final-witnesses", "judge", "generator", "review"),
  performance: rule("performance", "fresh-limit-confirmations", "judge", "challenge", "review"),
  existing: rule("coverage", "existing-package", "evaluator", "review", "review"),
  regression: rule("repair", "quarantine-and-replay", "judge", "review", "review"),
  abi: rule("compile", "pinned-interface", "judge", "review"),
  simulation: rule("agreement", "independent-simulation", "helper", "helper", "review"),
  framing: rule("controls", "malformed-peers", "judge", "helper"),
  isolation: rule("controls", "role-isolation", "judge", "review"),
  final: rule("final", "complete-receipts", "evaluator", "review"),
  seal: rule("seal", "sealed-files", "publisher", "stop"),
  review: rule("review", "author-review", "owner", "stop", "review"),
  publication: rule("publication", "locked-install", "publisher", "stop")
};
export type Obligation = keyof typeof rules;
export const obligationNames = Object.keys(rules);
const traditional: Obligation[] = [
  "plan",
  "solution",
  "oracle",
  "generator",
  "validator",
  "checker",
  "challenge",
  "compile",
  "samples",
  "legality",
  "differential",
  "agreement",
  "alternative",
  "validatorControls",
  "checkerControls",
  "coverage",
  "performance",
  "witnesses"
];
const protocol: Obligation[] = [
  "plan",
  "solution",
  "generator",
  "validator",
  "abi",
  "samples",
  "legality",
  "simulation",
  "validatorControls",
  "framing",
  "coverage"
];

export const families = [
  "endpoint",
  "range",
  "duplicates",
  "greedy",
  "state",
  "graph",
  "complexity",
  "stability",
  "certificate",
  "protocol"
] as const;
export type Family = (typeof families)[number];
export const resourceTrials = 3;

export interface PolicyOptions {
  restoring?: "data" | "strengthen" | "validator" | "checker";
  independent?: boolean;
  samples?: boolean;
  review?: boolean;
  artifact?: "validator" | "checker" | "solution" | "generator" | "package";
}

export function verificationPolicy(goal: VerificationGoal, problem: ProblemKind, options: PolicyOptions = {}) {
  if (
    goal === "repair" &&
    options.artifact !== undefined &&
    !["solution", "generator", "checker", "validator", "package"].includes(options.artifact)
  )
    throw new AiError("UNSUPPORTED_AI_TASK_CONTRACT");
  const target = goal === "repair" ? options.artifact || "package" : goal;
  const solving = goal === "solve" || goal === "verify";
  const traditionalTask = problem === "Traditional";
  if (
    !["Traditional", "Interaction", "Communication"].includes(problem) ||
    !["data", "strengthen", "validator", "checker", "repair", "solve", "verify", "complete", "helper"].includes(goal) ||
    (traditionalTask && goal === "helper") ||
    (!traditionalTask && (target === "checker" || options.independent === false)) ||
    (solving && options.independent === false && (target !== "solve" || options.samples === false))
  )
    throw new AiError("UNSUPPORTED_AI_TASK_CONTRACT");
  const ids: Obligation[] = ["snapshot"];
  const official = !solving && goal !== "helper" && target !== "validator" && target !== "checker";
  if (!traditionalTask && (solving || goal === "helper")) {
    ids.push("solution", "abi", "samples", "simulation", "framing");
    if (problem === "Communication") ids.push("isolation");
  } else if (solving) {
    const steps = solutionObligations(goal, options.independent !== false, options.samples !== false);
    for (const step of steps) {
      if (["snapshot", "final", "seal"].includes(step)) continue;
      if (!Object.prototype.hasOwnProperty.call(rules, step)) throw new AiError("UNSUPPORTED_AI_TASK_CONTRACT");
      ids.push(step as Obligation);
    }
  } else if (target === "validator") ids.push("validator", "compile", "legality", "validatorControls");
  else if (target === "checker") ids.push("checker", "compile", "checkerControls");
  else {
    ids.push(...(traditionalTask ? traditional : protocol));
    if (problem === "Communication") ids.push("isolation");
    if (goal === "strengthen" || (goal === "repair" && options.restoring === "strengthen")) ids.push("existing");
  }
  if (goal === "repair") ids.push("regression");
  ids.push("final", "seal");
  if (official) ids.push(options.review || goal === "strengthen" || goal === "repair" ? "review" : "publication");
  const obligations = ids.map(id => ({
    id,
    ...rules[id],
    blindTo: [...rules[id].blindTo],
    inconclusiveWhen: [
      "missing",
      "unconfirmed",
      "expired",
      "incompatible",
      "infrastructure",
      ...(["oracle", "alternative"].includes(id) ? ["shared-context", "similar-source"] : []),
      ...(["witnesses", "performance"].includes(id) ? ["sample-defect", "unverified-input", "unstable-limit"] : []),
      ...(["validatorControls", "checkerControls"].includes(id) ? ["missing-label", "abnormal-termination"] : [])
    ]
  }));
  const definition = {
    version: 1 as const,
    goal,
    problem,
    official,
    obligations,
    steps: [...new Set(obligations.map(x => x.step))],
    limits: {
      differential: official && traditionalTask ? 64 : 0,
      smallBytes: 1048576,
      oracleMs: 5000,
      oracleMiB: 512,
      resourceTrials
    }
  };
  return { ...definition, digest: aiContractDigest(definition) };
}
export type VerificationPolicy = ReturnType<typeof verificationPolicy>;
