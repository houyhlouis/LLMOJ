import { aiSite } from "../configuration/site";
import { AiError } from "../ai.types";
import { prices } from "../observability/accounting";

function limits(
  softTurns: number,
  turns: number,
  toolCalls: number,
  sessions: number,
  wallSeconds: number,
  tokens: number,
  outputTokens: number,
  reasoningTokens: number
) {
  return {
    softTurns,
    turns,
    toolCalls,
    sessions,
    wallSeconds,
    tokens,
    outputTokens,
    reasoningTokens,
    cost: null as number | null
  };
}

// Output and numeric thinking caps apply per generation. The other hard limits cover the entire job.
export const taskDefaults = {
  solve: limits(4, 12, 40, 2, 900, 180000, 8192, 4096),
  data: limits(7, 24, 100, 2, 2700, 400000, 12288, 6144),
  complete: limits(10, 32, 150, 3, 3600, 600000, 16384, 8192),
  verify: limits(3, 8, 30, 2, 900, 120000, 8192, 4096),
  repair: limits(2, 6, 20, 1, 600, 90000, 8192, 4096),
  extraction: limits(1, 3, 6, 1, 300, 56000, 8192, 2048),
  // Metadata may start with extraction and a field repair. Source discovery
  // can add four reviews and eight searches, including on required-source jobs.
  metadata: limits(2, 9, 8, 1, 540, 144000, 8192, 2048),
  difficulty: limits(1, 6, 8, 1, 360, 96000, 1536, 1024),
  tutorial: limits(2, 6, 10, 1, 600, 90000, 8192, 4096)
};
export type TaskClass = keyof typeof taskDefaults;
export type TaskLimits = ReturnType<typeof limits>;
export type BudgetOverrides = Partial<Record<TaskClass, Partial<TaskLimits>>>;
export const tasks = Object.keys(taskDefaults) as TaskClass[];
export const dimensions = Object.keys(taskDefaults.solve) as (keyof TaskLimits)[];

export function invalidSettings(): never {
  throw new AiError("INVALID_MODEL_SETTINGS");
}
export function fields(value: unknown, names: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(k => !names.includes(k)))
    invalidSettings();
  return value as Record<string, unknown>;
}
export function parseLimits(value: unknown): Partial<TaskLimits> {
  const data = fields(value, dimensions);
  for (const [k, v] of Object.entries(data)) {
    if (k === "cost" && v === null) continue;
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 1e9 || (k !== "cost" && !Number.isSafeInteger(v)))
      invalidSettings();
  }
  return { ...data };
}
export function parseBudgets(value: unknown): BudgetOverrides {
  return Object.fromEntries(Object.entries(fields(value, tasks)).map(([task, v]) => [task, parseLimits(v)]));
}
export function siteBudgets(): BudgetOverrides {
  return aiSite().budgets;
}
const ceilings = {
  LLMOJ_AI_AGENT_MAX_TURNS: "turns",
  LLMOJ_AI_AGENT_MAX_TOOL_CALLS: "toolCalls",
  LLMOJ_AI_MAX_JOB_SECONDS: "jobSeconds",
  LLMOJ_AI_AGENT_MAX_CONTEXT: "context"
} as const;
export function siteMaximum(name: keyof typeof ceilings): number {
  return aiSite()[ceilings[name]] ?? Number.MAX_SAFE_INTEGER;
}
export function effectiveLimits(task: TaskClass, ...overrides: Partial<TaskLimits>[]): TaskLimits {
  if (!tasks.includes(task)) invalidSettings();
  const result = { ...taskDefaults[task] };
  for (const limit of [siteBudgets()[task], ...overrides]) {
    if (!limit) continue;
    const parsed = parseLimits(limit);
    for (const field of dimensions)
      if (parsed[field] != null) result[field] = Math.min(parsed[field], result[field] ?? Infinity);
  }
  result.turns = Math.min(result.turns, siteMaximum("LLMOJ_AI_AGENT_MAX_TURNS"));
  result.softTurns = Math.min(result.softTurns, result.turns);
  result.toolCalls = Math.min(result.toolCalls, siteMaximum("LLMOJ_AI_AGENT_MAX_TOOL_CALLS"));
  result.wallSeconds = Math.min(result.wallSeconds, siteMaximum("LLMOJ_AI_MAX_JOB_SECONDS"));
  result.reasoningTokens = Math.min(result.reasoningTokens, Math.max(0, result.outputTokens - 1));
  return result;
}

export function quote(
  provider: string,
  model: string,
  input: number,
  output: number,
  searchCredits?: number,
  table = prices(`${provider}/${model}`)
) {
  if (!table) return null;
  const { date, currency, read, write, reasoning, searchCredit } = table;
  if (searchCredits != null)
    return searchCredit == null ? null : { date, currency, cost: searchCredit * searchCredits };
  if (
    table.input == null ||
    table.output == null ||
    read == null ||
    reasoning == null ||
    (provider === "anthropic" && write == null)
  )
    return null;
  const cost = (input * Math.max(table.input, read, write ?? 0) + output * Math.max(table.output, reasoning)) / 1e6;
  return { date, currency, cost };
}
