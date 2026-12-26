import type { StartAiJobDto } from "./ai.dto";
import { aiJobFeatures } from "./ai-job-options";
import { planAttempt } from "./ai-task-plan";
import type { AiConfiguration } from "./ai.types";

export function aiImportPreflight(input: StartAiJobDto, config: AiConfiguration) {
  const { task, phases, estimate } = planAttempt({
    action: input.action,
    input: { ...input, features: aiJobFeatures() },
    config
  });
  const kind = input.image
    ? "photo"
    : /(?:^|\n)\s*(?:#{1,6} |[-*] |\x60{3}|\|)|\[[^\]]+\]\([^)]+\)/.test(input.markdown || "")
      ? "markdown"
      : "text";
  return {
    phases,
    sources: { kind, attachment: Boolean(input.attachmentToken) },
    searchPolicy: task.searchPolicy,
    expectedCases: task.testdata ? task.count : 0,
    estimatedGenerations: estimate
  };
}
