import type { AiJobEntity } from "./ai.entity";
import type { AiRetryFrom } from "./ai.types";
import { jobProgram } from "./ai-replay";
import { plannedProgramRoles } from "./ai-dependency-receipts";
import { PLAN_LIMITS } from "./ai-plan-definition";
import { workflowActions } from "./ai-workflow-state";

/** Describe the prospective checkpoint. Counts exclude transport attempts and contingent repairs after a new failure. */
export function describeAiRetry(
  job: AiJobEntity,
  next: AiJobEntity["state"],
  mode?: AiRetryFrom,
  repairRole?: string,
  problemType?: string
) {
  const repeats: { step: string; reason: string }[] = [];
  const reuses: { step: string }[] = [];
  const newGenerations = { min: 0, max: 0 };
  function repeat(step: string, reason: string, min = 0, max = min) {
    repeats.push({ step, reason });
    newGenerations.min += min;
    newGenerations.max += max;
  }
  const actions = workflowActions(job.action, job.input?.workflow || "default");
  for (const action of actions) {
    if (next.completed?.includes(action)) {
      reuses.push({ step: action });
      continue;
    }
    if (action !== "testdata") {
      if (
        (action === "import" && (job.problemId || next.importStatement)) ||
        (action === "tutorial" && next.tutorialContents)
      ) {
        repeat(action, "finish_publication");
      } else if (job.error?.startsWith("RESPONSE_RECOVERY_INTERRUPTED") && job.step.split(".")[0] === action) {
        repeat(action, "resume_provider");
      } else {
        repeat(
          action,
          "unfinished",
          action === "import" ? 1 : 0,
          action === "source" ? 4 : action === "import" && job.input?.image ? 2 : 1
        );
      }
      continue;
    }

    const type = problemType || job.input?.problemType || next.technical?.problemType || "Traditional";
    const traditional = type === "Traditional";
    for (const [key, step] of [["plan", "plan"], ...(traditional ? [["qualityPlan", "quality-plan"]] : [])]) {
      if (next[key]) reuses.push({ step });
      else repeat(step, mode === "regenerate" ? "owner_requested" : "missing_artifact", 1);
    }
    const roles = plannedProgramRoles({
      ...next,
      qualityPlan: traditional ? next.qualityPlan || { targets: [] } : undefined
    });
    if (!traditional) {
      if (type === "Interaction" && !roles.includes("interactor")) roles.push("interactor");
      if (type === "Communication" && !roles.includes("manager")) roles.push("manager");
      if (
        type === "Communication" &&
        (next.communicationMode || job.input?.communicationMode) === "grader" &&
        !roles.includes("grader")
      )
        roles.push("grader");
    }
    for (const role of roles) {
      const retained = role === "grader" ? next.graderCode : jobProgram(next, role);
      if (retained && !(mode === "repair" && role === repairRole)) reuses.push({ step: role });
      else {
        const reason =
          mode === "regenerate" || (mode === "std" && role === "std") || (mode === "repair" && role === repairRole)
            ? "owner_requested"
            : mode === "std"
              ? "unverified_dependencies"
              : "missing_artifact";
        repeat(role, reason, role === "std" && !next.generationFailure && mode !== "repair" ? 0 : 1, 1);
      }
      repeat(`compile.${role}`, "verify_runtime");
    }
    if (traditional && !next.qualityPlan)
      repeat("challenges", "plan_pending", PLAN_LIMITS.targets[0], PLAN_LIMITS.targets[1]);
    repeat("validate-samples", mode === "validate-samples" ? "owner_requested" : "validate_inputs");
    if (traditional) repeat("qualify", "revalidate_witnesses");
    repeat("generate-data", "validate_inputs");
    repeat("publish", "finish_publication");
  }
  return { repeats, reuses, newGenerations };
}
