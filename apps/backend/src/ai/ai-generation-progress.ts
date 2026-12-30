import { aiProgressCounter } from "@libreoj/judge-protocol";

import type { AiJobCoordinator } from "./ai-job-coordinator.service";
import { safePhase } from "./ai-evidence-policy";
import { workflowState } from "./ai-workflow-state";
import type { AiJobEntity } from "./ai.entity";

/** Map the current generation's counters to the job's existing progress range and projection. */
export async function saveGenerationProgress(
  coordinator: Pick<AiJobCoordinator, "progress">,
  job: AiJobEntity,
  range: { base: number; share: number; quality: boolean; count: number },
  value: unknown
) {
  const { phase: reported, completed, total, receipts } = aiProgressCounter(value);
  const phase =
    reported === "queued" ? reported : safePhase({ phase: reported, role: reported.replace(/^compile-/, "") });
  if (receipts) workflowState(job.state).receipts = receipts;
  const ratio = Math.min(1, completed / Math.max(1, total));
  const stage =
    phase === "quality-differential"
      ? 0.52 + 0.12 * ratio
      : phase === "quality-search"
        ? 0.81 + 0.04 * ratio
        : ["generate", "validate-inputs", "quality-alternatives"].includes(phase)
          ? range.quality
            ? 0.64 + 0.17 * ratio
            : 0.55 + 0.3 * ratio
          : ["validate-samples", "validate-sample-inputs", "validate-protocol-samples"].includes(phase)
            ? 0.48 + 0.04 * ratio
            : phase === "quality-adversarial"
              ? 0.64
              : 0.45;
  if (phase === "generate")
    job.state.caseProgress = {
      ...job.state.caseProgress,
      generated: Math.min(range.count, Math.max(job.state.caseProgress?.generated || 0, completed))
    };
  await coordinator.progress(
    job,
    `testdata.${phase === "validate-sample-inputs" ? "validate-samples" : phase || "generate"}`,
    Math.max(job.progress, range.base + range.share * stage),
    { completed, total }
  );
}
