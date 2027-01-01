import type { AiRunnerCapabilities } from "@libreoj/judge-protocol";

const features = [
  "buildReceipts",
  "verificationReceipts",
  "datasetSeeds",
  "smallGeneratorSearch",
  "searchBatches",
  "generatorReplay",
  "wholeProgram",
  "selfEvalProbe",
  "filteredQualification",
  "sharedQualification",
  "compoundExecution",
  "semanticControls",
  "verifiedTargets",
  "targetMeanings",
  "protocolExecution",
  "protocolDefaults",
  "linkedCpp",
  "groupCost",
  "groupLimits",
  "holdoutExclusion",
  "protectedSamples",
  "resultBundle"
] as const;
export type AiRequiredFeature = (typeof features)[number];
type Request = {
  selfEvalProbe?: 1;
  quality?: { smallGeneratorSearch?: 1; searchBatches?: 1 };
  operation?: string;
  taskContract?: import("@libreoj/judge-protocol").AiTaskContract;
  problemType?: string;
  graderCode?: string;
  protocol?: import("@libreoj/judge-protocol").ProtocolPlan;
  controls?: { items?: unknown[] };
  buildReceipts?: unknown;
  verification?: { developmentCases?: number; official?: 1; targetMeanings?: 1 };
  dataset?: unknown;
  replay?: { role?: string; generatorDraw?: { purpose?: string } };
  profiles?: {
    subtaskLimits?: unknown;
    roles?: { generator?: { wholeProgram?: true }; validator?: { wholeProgram?: true } };
  };
  sharedQualification?: unknown;
  holdoutExclusion?: unknown;
  sampleSnapshot?: { protectedInputs?: string[] };
};

const name = (feature: AiRequiredFeature) => (feature === "groupLimits" ? "ai:gl:1" : `ai:${feature}:1`);
export const linkedSubmission = name("linkedCpp");
export function submissionRequirements(extra: { problemType?: unknown; judgeInfo?: { grader?: unknown } }) {
  return extra?.problemType === "Interaction" && extra.judgeInfo?.grader ? [linkedSubmission] : [];
}

// A fully verified final with exclusions can exceed the 255-byte queue column.
// Only the queue token is shared. Each worker must announce all three features.
const checks: AiRequiredFeature[] = ["buildReceipts", "verificationReceipts", "protectedSamples"];
const verifiedChecks = "ai:verifiedChecks:1";

export const seededPreparation = name("datasetSeeds");

export function selfEvalRequirements(extra: { judgeInfo?: { selfEval?: { caseValueVersion?: number } } }) {
  return extra.judgeInfo?.selfEval?.caseValueVersion === 1 ? [seededPreparation] : [];
}

export function skippedAiRequirements(worker: AiRunnerCapabilities) {
  const skip = features.filter(key => worker[key] !== 1).map(name);
  if (checks.some(key => worker[key] !== 1)) skip.push(verifiedChecks);
  if (worker.smallGeneratorSearch !== 1 && worker.searchBatches === 1) skip.push(name("searchBatches"));
  return skip;
}

/** Mandatory semantics are durable. Result packing is optional on each delivery. */
export function requiredAiFeatures(request: Request = {}) {
  const required: AiRequiredFeature[] = [];
  if (request.profiles?.subtaskLimits) required.push("groupLimits");
  if (request.taskContract?.linked || (request.problemType === "Interaction" && request.graderCode))
    required.push("linkedCpp");
  if (request.taskContract?.linked?.cost) required.push("groupCost");
  if (request.operation === "protocol") required.push("protocolExecution");
  if (
    request.protocol?.example?.stages?.some(
      s => s.deferIncoming || s.multiple || (s.queries && (!s.integer || s.queries.max === undefined))
    )
  )
    required.push("protocolDefaults");
  if (request.operation === "controls" || request.verification?.official) required.push("semanticControls");
  if (
    request.verification?.official ||
    request.controls?.items?.some(item => item && typeof item === "object" && "reference" in item)
  )
    required.push("verifiedTargets");
  if (request.verification?.targetMeanings) required.push("targetMeanings");
  if (
    request.quality?.smallGeneratorSearch ||
    (request.replay?.role === "quality-small-make" && request.replay.generatorDraw?.purpose === "search")
  )
    required.push("smallGeneratorSearch");
  if (request.quality?.searchBatches) required.push("searchBatches");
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
  // A batch worker must support both generator roles.
  const required = requiredAiFeatures(request).filter(
    key => key !== "smallGeneratorSearch" || !request.quality?.searchBatches
  );
  if (
    request.verification?.official &&
    (request.quality?.smallGeneratorSearch || request.verification.targetMeanings) &&
    checks.every(key => required.includes(key))
  )
    return [verifiedChecks, ...required.filter(key => !checks.includes(key)).map(name)];
  return required.map(name);
}

export function preparedAiRequirements(extra: { request?: Request; resultBundle?: 1 }, skip: string[]) {
  if (skip.includes(name("resultBundle"))) delete extra.resultBundle;
  return aiRequirements(extra.request);
}
