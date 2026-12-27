import type { AiFailureObservation, AiFiniteDomain } from "@libreoj/judge-protocol";

export interface LlmConfiguration {
  type: "chat" | "responses" | "anthropic";
  baseUrl: string;
  apiKey?: string;
  model: string;
  reasoning?: string;
  maxTokens?: number;
  structuredOutput?: "off" | "json_schema";
  responsesRecovery?: "auto" | "off" | "background";
}
export interface SearchConfiguration {
  type: "tavily" | "mcp";
  baseUrl: string;
  apiKey?: string;
  tool?: string;
}
export interface AiConfiguration {
  llm: LlmConfiguration;
  search: SearchConfiguration;
  autoOnSave: boolean;
  workflowLimits?: import("./model/limits").BudgetOverrides;
  providerRetention?: import("./model/retention").Retention;
  modelPolicies?: import("./ai-model-policy").AiModelPolicies;
  sourcePolicy?: "optional" | "required" | "off";
  maxConcurrentJobs?: number;
}
export const defaultConfiguration: AiConfiguration = {
  llm: { type: "chat", baseUrl: "https://api.openai.com/v1", model: "", reasoning: "", maxTokens: 16384 },
  search: { type: "tavily", baseUrl: "https://api.tavily.com", tool: "" },
  maxConcurrentJobs: 3,
  autoOnSave: false
};
export const providerPresets = [
  { name: "OpenAI", type: "responses", baseUrl: "https://api.openai.com/v1" },
  { name: "Anthropic", type: "anthropic", baseUrl: "https://api.anthropic.com/v1" },
  { name: "DeepSeek", type: "chat", baseUrl: "https://api.deepseek.com/v1" },
  { name: "Google Gemini", type: "chat", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai" },
  { name: "Groq", type: "chat", baseUrl: "https://api.groq.com/openai/v1" },
  { name: "Mistral", type: "chat", baseUrl: "https://api.mistral.ai/v1" },
  { name: "OpenRouter", type: "chat", baseUrl: "https://openrouter.ai/api/v1" },
  { name: "SiliconFlow", type: "chat", baseUrl: "https://api.siliconflow.cn/v1" },
  { name: "Alibaba Cloud / 阿里云百炼", type: "chat", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1" },
  { name: "Moonshot / 月之暗面", type: "chat", baseUrl: "https://api.moonshot.cn/v1" }
];
/** Statement fields consumed by AI evidence helpers; extra editor fields are preserved by callers. */
export interface AiStatementText {
  locale?: string;
  title?: string;
  contentSections?: Array<{ type?: string; sectionTitle?: string; text?: string }>;
}

/**
 * How a failed job is retried: its sample check again (the samples were corrected), with a new reference solution, or
 * with the scoring change its owner reviewed (see ai-judging-contract.ts).
 */
// "repair": one program the owner chose, repaired from the failure the job stopped at; "regenerate": every program
// written again from the same plan
export type AiRetryFrom = "validate-samples" | "std" | "replace-scoring" | "repair" | "regenerate";

export class AiError extends Error {
  retryAfterSeconds?: number;
  providerDiagnostics?: {
    httpStatus?: number;
    providerCode?: string;
    requestId?: string;
    requestShapeVersion: number;
    requestMethod?: "GET" | "POST";
    requestFields?: string[];
    requestFieldsOmitted?: number;
    requestBodyBytes?: number;
    providerMessageOmitted?: boolean;
  };
  candidateFailure?: boolean;
  discoveredDomain?: AiFiniteDomain;
  generatorFeedback?: string;

  // The kept observation of the run failure this is (see AiEvidenceService)
  observationId?: string;

  // What the runner reported failed, typed (see AiRunFailure)
  failure?: AiFailureObservation;

  constructor(
    public code: string,
    detail = ""
  ) {
    super(detail ? `${code}: ${detail}` : code);
  }
}
