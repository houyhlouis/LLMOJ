import type { AiRunnerCapabilities } from "@libreoj/judge-protocol";

const features = [
  "buildReceipts",
  "verificationReceipts",
  "datasetSeeds",
  "generatorReplay",
  "wholeProgram",
  "selfEvalProbe",
  "filteredQualification",
  "sharedQualification",
  "compoundExecution",
  "holdoutExclusion",
  "protectedSamples",
  "resultBundle"
] as const;
export type AiRequiredFeature = (typeof features)[number];
type Request = {
  selfEvalProbe?: 1;
  operation?: string;
  buildReceipts?: unknown;
  verification?: { developmentCases?: number };
  dataset?: unknown;
  replay?: { generatorDraw?: unknown };
  profiles?: { roles?: { generator?: { wholeProgram?: true }; validator?: { wholeProgram?: true } } };
  sharedQualification?: unknown;
  holdoutExclusion?: unknown;
  sampleSnapshot?: { protectedInputs?: string[] };
};

const name = (feature: AiRequiredFeature) => `ai:${feature}:1`;

export const seededPreparation = name("datasetSeeds");

export function selfEvalRequirements(extra: { judgeInfo?: { selfEval?: { caseValueVersion?: number } } }) {
  return extra.judgeInfo?.selfEval?.caseValueVersion === 1 ? [seededPreparation] : [];
}

export function skippedAiRequirements(worker: AiRunnerCapabilities) {
  return features.filter(key => worker[key] !== 1).map(name);
}

/** Mandatory semantics are durable. Result packing is optional on each delivery. */
export function requiredAiFeatures(request: Request = {}) {
  const required: AiRequiredFeature[] = [];
  if (request.operation === "development") required.push("compoundExecution");
  if (request.buildReceipts) required.push("buildReceipts");
  if (request.selfEvalProbe) required.push("selfEvalProbe");
  if (request.verification) required.push("verificationReceipts");
  if (request.dataset) required.push("datasetSeeds");
  if (request.replay?.generatorDraw) required.push("generatorReplay");
  if (request.profiles?.roles?.generator?.wholeProgram || request.profiles?.roles?.validator?.wholeProgram)
    required.push("wholeProgram");
  if (request.verification?.developmentCases) required.push("filteredQualification");
  if (request.sharedQualification) required.push("sharedQualification");
  if (request.holdoutExclusion) required.push("holdoutExclusion");
  if (request.verification || request.sampleSnapshot?.protectedInputs?.length) required.push("protectedSamples");
  return required;
}

export function aiRequirements(request: Request = {}) {
  return requiredAiFeatures(request).map(name);
}

export function preparedAiRequirements(extra: { request?: Request; resultBundle?: 1 }, skip: string[]) {
  if (skip.includes(name("resultBundle"))) delete extra.resultBundle;
  return aiRequirements(extra.request);
}
