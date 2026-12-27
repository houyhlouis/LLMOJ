import { aiSite } from "./configuration/site";
import type { AiAction, AiJobEntity } from "./ai.entity";
import { AiError, type AiConfiguration } from "./ai.types";
import type { AiWorkflowOption } from "./ai-workflow-state";

export type TaskAction = Exclude<AiAction, "all" | "metadata">;
export type TaskInput = Partial<AiJobEntity["input"]>;
export type TaskState = AiJobEntity["state"];

const metadata = ["source", "translate", "tags", "difficulty"] as const;

function taskOrder(action: AiAction, option: AiWorkflowOption): TaskAction[] {
  const draft: TaskAction[] = action === "import" ? ["import"] : [];
  if (action === "import" && option === "draft_only") return draft;
  if (option === "metadata_only") return [...draft, ...metadata];
  if (action === "import" || action === "all")
    return option === "qualify_first"
      ? [...draft, "testdata", "source", "translate", "tags", "tutorial", "difficulty"]
      : [...draft, ...metadata, "tutorial", "testdata"];
  return action === "metadata" ? [...metadata] : [action];
}

function provenanceRequired(config?: AiConfiguration) {
  return config?.sourcePolicy === "required" || aiSite().provenance;
}

export function sourceDecision(config: AiConfiguration, original?: string, required = false) {
  if (original?.trim() && !required && !provenanceRequired(config)) return "existing_author_source";
  if (config?.sourcePolicy === "off") return "disabled_by_policy";
  return config?.search?.apiKey ? "review" : "not_configured";
}

/** Each action takes a fresh snapshot. Its model steps are resolved again as artifacts become available. */
export function compileAiTask(
  action: AiAction,
  input: TaskInput = {},
  config?: AiConfiguration,
  state: TaskState = {}
) {
  const option = input.workflow || "default";
  if (option === "draft_only" && action !== "import") throw new AiError("INVALID_IMPORT_TARGET");
  const grouped = ["import", "metadata", "all"].includes(action);
  const order = taskOrder(action, option).filter(name => {
    if (!grouped) return true;
    if (name === "tutorial") return !input.skipTutorial;
    return !input.metadataSteps || !metadata.some(key => key === name) || input.metadataSteps.some(key => key === name);
  });
  if (!order.length) throw new AiError("INVALID_AI_ACTION");
  const testdata = order.includes("testdata");
  const required = provenanceRequired(config);
  if (required && order.some(name => name !== "import")) {
    const source = order.indexOf("source");
    if (source >= 0) order.splice(source, 1);
    order.splice(order[0] === "import" ? 1 : 0, 0, "source");
  }
  if (input.authoring === 1 && testdata) {
    if (order.includes("tutorial")) {
      order.splice(order.indexOf("tutorial"), 1);
      order.push("tutorial");
    }
    if (input.engine === "graph") {
      const later = order.filter(name => ["tags", "difficulty", "translate"].includes(name));
      for (const name of later) order.splice(order.indexOf(name), 1);
      order.push(...later);
    }
  }
  const actions = order.map(name => ({
    name,
    completed: !!state.completed?.includes(name),
    contract:
      input.authoring === 1
        ? name === "testdata"
        : name !== "import" &&
          (testdata || name === "tutorial" || (name === "difficulty" && option !== "metadata_only"))
  }));
  const searchPolicy = required
    ? "required"
    : config?.sourcePolicy === "off" || !config?.search?.apiKey
      ? "off"
      : "optional";
  return {
    actions,
    testdata,
    requiresGenerationRight: testdata,
    required,
    searchPolicy,
    count: input.count || 20,
    checkConfiguration(needsModel = true) {
      if (needsModel && (!config?.llm?.apiKey || !config.llm.model?.trim())) throw new AiError("LLM_NOT_CONFIGURED");
      if (actions.some(step => step.name === "source" && !step.completed) && (required || action === "source")) {
        if (config?.sourcePolicy === "off" && required) throw new AiError("AI_PROVENANCE_POLICY");
        if (config?.sourcePolicy !== "off" && !config?.search?.apiKey) throw new AiError("SEARCH_NOT_CONFIGURED");
      }
    }
  };
}

export type AiTask = ReturnType<typeof compileAiTask>;
