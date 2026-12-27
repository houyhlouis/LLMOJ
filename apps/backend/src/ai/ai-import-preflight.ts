import { deterministicStatement } from "./ai-import-extraction";
import type { StartAiJobDto } from "./ai.dto";
import { aiJobFeatures } from "./ai-job-options";
import { engineAtAdmission } from "./graph/admission";
import { planAttempt } from "./ai-task-plan";
import type { AiConfiguration } from "./ai.types";

export function aiImportPreflight(
  input: StartAiJobDto & { nativeStatement?: import("./ai-import-extraction").ImportedStatement },
  config: AiConfiguration
) {
  const { task, phases, estimate } = planAttempt({
    action: input.action,
    input: {
      ...input,
      ...(input.stageMaterial || input.materialHandle
        ? { authoring: 1 as const, engine: engineAtAdmission(input.action) }
        : {}),
      features: aiJobFeatures()
    },
    config
  });
  const kind = input.nativeStatement
    ? "package"
    : input.image
      ? "photo"
      : /(?:^|\n)\s*(?:#{1,6} |[-*] |\x60{3}|\|)|\[[^\]]+\]\([^)]+\)/.test(input.markdown || "")
        ? "markdown"
        : "text";
  return {
    phases,
    extraction: deterministicStatement(input) ? "structured" : "model",
    sources: { kind, attachment: Boolean(input.attachmentToken) },
    searchPolicy: task.searchPolicy,
    expectedCases: task.testdata ? task.count : 0,
    estimatedGenerations: estimate
  };
}
