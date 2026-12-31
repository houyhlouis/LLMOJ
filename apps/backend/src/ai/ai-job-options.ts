import { aiSite, parseAiEnvironment } from "./configuration/site";

import type { AiRequiredFeature } from "../judge/ai-requirements";

export const currentGeneratorDiversity = 3;

// Missing versions on an older job mean legacy behavior.
export function aiJobFeatures(env?: Record<string, string | undefined>) {
  return {
    ...(env ? parseAiEnvironment(env) : aiSite()).features,
    generatorDiversity: currentGeneratorDiversity as 1 | 2 | 3,
    differentialDiversity: 1 as const,
    smallGeneratorSearch: 1 as const,
    searchBatches: 1 as const,
    targetMeanings: 1 as const
  };
}

export function workerRequirements(whole: boolean, development = true): AiRequiredFeature[] {
  const requires: AiRequiredFeature[] = ["buildReceipts"];
  if (development) requires.push("compoundExecution");
  if (whole) requires.push("wholeProgram");
  return requires;
}

// Ordinary jobs negotiate build optimizations on the first worker. A job
// starting from an accepted solution already committed to its build profile.
export function dataRequirements(
  features: ReturnType<typeof aiJobFeatures>,
  fromSolution: boolean,
  traditional: boolean
) {
  const requires = fromSolution ? workerRequirements(!!features?.wholeProgram, false) : [];
  if (features?.datasetSeeds === 1) {
    requires.push("datasetSeeds");
    if (traditional && features.smallGeneratorSearch === 1) {
      requires.push("smallGeneratorSearch");
      if (features.searchBatches) requires.push("searchBatches");
    }
  }
  return requires;
}
