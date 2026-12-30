// What the AI settings page knows about models, checks and limits beside the basic form: the server's types, the texts
// in both languages, and the small calculations that don't need a page.
import { appState } from "@/appState";
import { aiText } from "./api";

type Text = [zh: string, en: string];

export const capabilities: Record<string, Text> = {
  text: ["纯文本", "Plain text"],
  action: ["文本中的单个已校验操作", "One validated action in text"],
  stream: ["流式文本", "Streamed text"],
  single: ["单个工具调用", "Single tool call"],
  parallel: ["并行工具调用", "Parallel tool calls"],
  arguments: ["流式工具参数", "Streamed tool arguments"],
  roundTrip: ["工具结果回传", "Tool result round trip"],
  structured: ["结构化输出", "Structured output"],
  continuation: ["工具调用后继续对话", "Continue after a tool call"],
  background: ["后台生成", "Background generation"],
  retrieval: ["取回后台回复", "Retrieve a background response"],
  cancellation: ["确认取消", "Confirmed cancellation"],
  usage: ["token 用量报告", "Reported token usage"],
  cacheRead: ["缓存读取计数", "Cache read count"],
  cacheWrite: ["缓存写入计数", "Cache write count"],
  cacheControl: ["缓存控制选项", "Cache control option"],
  outputLimit: ["输出上限生效", "Output limit enforcement"],
  context: ["测试提示中的信息回忆", "Recall in a sample prompt"],
  image: ["图片输入", "Image input"],
  reasoning: ["接受推理设置", "Reasoning setting accepted"]
};
/** What a session's tools do, for administrators: the server chooses among them, and nobody turns them on here */
export const sessionTools: { name: Text; note?: Text; tools: Text[] }[] = [
  {
    name: ["文件与草稿", "Files and drafts"],
    tools: [
      ["列出有权访问的文件", "List permitted files"],
      ["读取片段或摘要", "Read an excerpt or summary"],
      ["查找文件中的文字", "Find text in files"],
      ["写入草稿", "Write a draft"],
      ["修改指定版本", "Edit a matching revision"]
    ]
  },
  {
    name: ["开发测试", "Development checks"],
    note: [
      "运行程序需要兼容的评测机。工具无法访问私有测试或其他会话的源码。",
      "Running programs requires a compatible judge. Private tests and other sessions’ sources are excluded."
    ],
    tools: [
      ["编译程序", "Compile programs"],
      ["使用开发输入运行程序", "Run on development inputs"],
      ["检查公开样例", "Check public samples"],
      ["生成开发用例", "Generate development cases"],
      ["验证用例输入", "Validate case inputs"],
      ["对拍", "Compare solutions"],
      ["压力测试", "Run a stress test"],
      ["查看有权访问的失败记录", "Inspect a permitted failure"],
      ["缩减失败输入", "Reduce a failing input"],
      ["复现失败", "Replay a failure"],
      ["查看开发测试覆盖情况", "Inspect development coverage"]
    ]
  },
  {
    name: ["提议", "Proposals"],
    note: ["提议需另行处理，工具不能发布成果。", "Proposals require a separate decision. Tools cannot publish work."],
    tools: [
      ["提交候选版本以供验证", "Propose a candidate for verification"],
      ["请求所有者审核", "Ask the owner to review"]
    ]
  }
];

export type CapabilityResult = "passed" | "failed" | "untested" | "blocked";
export const capabilityResults: Record<CapabilityResult, Text> = {
  passed: ["已验证", "Verified"],
  failed: ["未通过", "Not verified"],
  untested: ["未测试", "Not tested"],
  blocked: ["保留设置已禁用", "Disabled by retention settings"]
};

/** "default" is the model of the basic form; the others use it unless the owner chooses another one. */
export const roles: Record<string, Text> = {
  default: ["默认模型", "Default model"],
  solver: ["求解", "Solution"],
  verifier: ["独立验证", "Independent verification"],
  generator: ["数据生成器", "Data generator"],
  validator: ["输入验证器", "Input validator"],
  checker: ["答案检查器", "Answer checker"],
  tutorial: ["题解", "Tutorial"],
  extraction: ["信息提取", "Extraction"],
  metadata: ["元数据", "Metadata"],
  difficulty: ["难度评定", "Difficulty rating"],
  repair: ["修复", "Repair"]
};
export const tasks: Record<string, Text> = {
  solve: ["求解与验证", "Solve and verify"],
  data: ["正式数据", "Official data"],
  complete: ["完整出题", "Complete authoring"],
  verify: ["验证", "Verify"],
  repair: roles.repair,
  extraction: roles.extraction,
  metadata: roles.metadata,
  difficulty: roles.difficulty,
  tutorial: roles.tutorial
};

export type Retention = "none" | "continuation" | "background";
const retentionOrder: Retention[] = ["none", "continuation", "background"];
export const retentions: Record<Retention, { name: Text; note: Text }> = {
  none: {
    name: ["不保存回复，不保留私有续接信息", "No stored replies or private continuation"],
    note: [
      "每次请求互不关联。需要续接的工具调用改为每次一个操作。",
      "Every request stands alone. Tool calls that need a continuation run one action at a time instead."
    ]
  },
  continuation: {
    name: ["允许短时续接", "Allow short-lived continuation"],
    note: [
      "必要的回复片段在本地加密保留最多 10 分钟，仅发回同一服务商账号。",
      "Required response items are encrypted locally for up to 10 minutes and returned only to the same provider account."
    ]
  },
  background: {
    name: ["也允许后台生成", "Also allow background generation"],
    note: [
      "服务商可能临时保留回复用于恢复。允许显式缓存控制。",
      "The provider may temporarily retain a response for recovery. Explicit cache controls are allowed."
    ]
  }
};
/** What an owner may choose: never more than the site allows. */
export const allowedRetentions = (site: Retention) => retentionOrder.slice(0, retentionOrder.indexOf(site) + 1);

export interface Limits {
  softTurns: number;
  turns: number;
  toolCalls: number;
  sessions: number;
  wallSeconds: number;
  tokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cost: number | null;
}
export const limits: Record<keyof Limits, Text> = {
  softTurns: ["目标轮数", "Target turns"],
  turns: ["最大轮数", "Maximum turns"],
  toolCalls: ["工具调用次数", "Tool calls"],
  sessions: ["每项任务的会话数", "Sessions per job"],
  wallSeconds: ["总时长（秒）", "Elapsed time (seconds)"],
  tokens: ["总 token 数", "Total tokens"],
  outputTokens: ["每轮输出 token 数", "Output tokens per turn"],
  reasoningTokens: ["每轮推理 token 预算（数值）", "Numeric reasoning budget per turn"],
  cost: ["费用上限", "Spending limit"]
};

export interface ModelPrices {
  date: string;
  currency: string;
  input: number | null;
  read: number | null;
  write: number | null;
  output: number | null;
  reasoning: number | null;
  searchCredit: number | null;
}
export interface ModelCheck {
  revision: number;
  checkedAt: string;
  expiresAt: string;
  retention: Retention;
  results: Record<string, CapabilityResult>;
}
interface Model {
  provider: string;
  endpoint: string;
  model: string;
  reasoning: string;
}
export interface RoleModel extends Model {
  role: string;
  configured: boolean;
  prices: ModelPrices | null;
  status: "unchecked" | "current" | "stale" | "expired";
  check: ModelCheck | null;
}
export interface Preferences {
  fallback?: "action" | "refuse";
  retention?: Retention;
  currency?: string;
  roles?: Record<string, { model: string; reasoning?: string }>;
  budgets?: Record<string, Partial<Limits>>;
}
export interface ModelSettings {
  revision: string;
  adapterRevision: number;
  preferences: Preferences;
  siteRetention: Retention;
  retention: Retention;
  fallback: "action" | "refuse";
  runningUntil: string | null;
  roles: RoleModel[];
  budgets: { task: string; site: Limits; effective: Limits }[];
  /** Roles whose own model was dropped because the provider doesn't have it, until the owner saves these settings */
  resetRoles?: string[];
}
export interface CheckPreview {
  confirmation: string;
  expiresAt: number;
  plan: Model & {
    retention: Retention;
    background: boolean;
    budget: { generations: number; inputTokens: number; outputTokens: number; seconds: number };
    sends: string[];
    estimate: { date: string; currency: string; cost: number } | null;
    capabilities: string[];
    revision: number;
    validDays: number;
  };
}

const locale = () => appState.locale.replace("_", "-");
export const formatCount = (value: number | null | undefined) =>
  value == null ? aiText("未知", "Unknown") : value.toLocaleString(locale());
/** English: "1 case", "2 cases" */
export const counted = (count: number, noun: string) => `${formatCount(count)} ${noun}${count === 1 ? "" : "s"}`;
/** An amount of money; a small one keeps enough digits not to look like nothing. */
export const formatMoney = (value: number | null | undefined, currency: string) =>
  value == null
    ? aiText("未知", "Unknown")
    : `${value.toLocaleString(locale(), value !== 0 && Math.abs(value) < 1 ? { maximumSignificantDigits: 3 } : { maximumFractionDigits: 2 })} ${currency}`;

const MAX_LIMIT = 1e9;
/** A limit as typed: undefined for an empty field, null if it isn't valid. */
export function parseLimit(field: keyof Limits, text: string): number | null | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value < 0 || value > MAX_LIMIT) return null;
  return field === "cost" || Number.isInteger(value) ? value : null;
}

/** The preferences without the roles that went back to the default model: another provider never gets their models. */
export function withoutRoles(preferences: Preferences, names: string[] = []): Preferences {
  if (!names.some(name => preferences.roles?.[name])) return preferences;
  const { roles, ...rest } = preferences;
  const kept = Object.entries(roles).filter(([name]) => !names.includes(name));
  return kept.length ? { ...rest, roles: Object.fromEntries(kept) } : rest;
}

/** Preferences without what is empty: the server takes only what the owner really chose. */
export function cleanPreferences(preferences: Preferences): Preferences {
  const result: Preferences = {};
  if (preferences.fallback) result.fallback = preferences.fallback;
  if (preferences.retention) result.retention = preferences.retention;
  const chosen = Object.entries(preferences.roles ?? {}).filter(([, value]) => value.model.trim());
  if (chosen.length)
    result.roles = Object.fromEntries(
      chosen.map(([role, { model, reasoning }]) => [
        role,
        { model: model.trim(), ...(reasoning?.trim() ? { reasoning: reasoning.trim() } : {}) }
      ])
    );
  const budgets = Object.entries(preferences.budgets ?? {})
    .map(([task, value]): [string, Partial<Limits>] => [
      task,
      Object.fromEntries(Object.entries(value).filter(([, limit]) => limit != null))
    ])
    .filter(([, value]) => Object.keys(value).length);
  if (budgets.length) result.budgets = Object.fromEntries(budgets);
  if (preferences.currency && budgets.some(([, value]) => value.cost != null)) result.currency = preferences.currency;
  return result;
}
