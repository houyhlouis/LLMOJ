import type { StartAiJobDto } from "./ai.dto";
import { resolveAiImportType } from "./ai-import-type";
import { modelPurpose } from "./ai-model-policy";
import { PLAN_LIMITS } from "./ai-plan-definition";
import { purposeOfStep } from "./ai-session";
import type { AiConfiguration } from "./ai.types";
import { workflowActions } from "./ai-workflow-state";

/** Counts logical calls on a fresh successful run. Polls, repairs and transport retries are separate work. */
export function aiImportPreflight(input: StartAiJobDto, config: AiConfiguration) {
  const actions = workflowActions(input.action, input.workflow || "default");
  const type = resolveAiImportType(input.markdown || "", undefined, input.problemType);
  const required = config.sourcePolicy === "required" || process.env.LLMOJ_AI_REQUIRE_VERIFIED_PROVENANCE === "1";
  const searchPolicy =
    config.sourcePolicy === "off" ? "off" : required ? "required" : config.search.apiKey ? "optional" : "off";
  if (required && actions.includes("testdata") && actions.includes("source")) {
    actions.splice(actions.indexOf("source"), 1);
    actions.splice(actions[0] === "import" ? 1 : 0, 0, "source");
  }
  const phases: { action: string; purpose: string; model?: string; optional: boolean }[] = [];
  const estimatedGenerations = { min: 0, max: 0 };
  function add(action: string, min = 1, max = min, optional = min === 0, purpose: string = purposeOfStep(action)) {
    const model = config.modelPolicies?.[modelPurpose(action)]?.model || config.llm.model;
    phases.push({ action, purpose, ...(max > 0 ? { model } : {}), optional });
    estimatedGenerations.min += min;
    estimatedGenerations.max += max;
  }
  let contractIncluded = false;
  for (const action of actions) {
    if (action !== "import" && type !== "Traditional" && actions.includes("testdata") && !contractIncluded) {
      add("testdata.contract", 1, 1, false, "plan");
      contractIncluded = true;
    }
    if (action === "source") {
      add(action, 0, searchPolicy !== "off" && config.search.apiKey ? 4 : 0, !required);
    } else if (action === "import") {
      add("import.extract");
      if (input.image && type === "Traditional") add("import.file-io", 0, 1);
    } else if (action === "testdata") {
      add("testdata.plan");
      if (type === "Traditional") add("testdata.quality-plan");
      add("testdata.make");
      add("testdata.validator");
      if (type !== "Traditional") {
        add(type === "Interaction" ? "testdata.interactor" : "testdata.manager", input.attachmentToken ? 0 : 1, 1);
        if (type === "Communication" && input.communicationMode !== "run-twice")
          add("testdata.grader", input.communicationMode === "grader" && !input.attachmentToken ? 1 : 0, 1);
      }
      add("testdata.std", input.workflow === "qualify_first" ? 1 : 0, 1);
      if (type === "Traditional") {
        add("testdata.small-make");
        add("testdata.oracle");
        add("testdata.alternative");
        add("testdata.challenge", PLAN_LIMITS.targets[0], PLAN_LIMITS.targets[1]);
      }
      add("testdata.qualify", 0, 0, false, "qualification");
      add("testdata.publish", 0, 0, false, "publication");
    } else {
      add(action);
    }
  }
  const kind = input.image
    ? "photo"
    : /(?:^|\n)\s*(?:#{1,6} |[-*] |\x60{3}|\|)|\[[^\]]+\]\([^)]+\)/.test(input.markdown || "")
      ? "markdown"
      : "text";
  return {
    phases,
    sources: { kind, attachment: Boolean(input.attachmentToken) },
    searchPolicy,
    expectedCases: actions.includes("testdata") ? input.count || 20 : 0,
    estimatedGenerations
  };
}
