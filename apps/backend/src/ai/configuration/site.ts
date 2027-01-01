import { AsyncLocalStorage } from "async_hooks";
import { statSync } from "fs";

import { parseBudgets, type BudgetOverrides } from "../model/limits";
import { validDate } from "../observability/accounting";
import { URL_JUDGES, type UrlJudge } from "../url-import/types";
import type { AiPolicy } from "../../settings/ai-policy.service";

type Environment = Record<string, string | undefined>;
export const localRunnerSocket = () => process.env.HYHOJ_AI_RUNNER_SOCKET || "/opt/LLMOJ/data/judge/ai-runner.sock";

function automaticExecution() {
  try {
    if (statSync(localRunnerSocket()).isSocket()) return "local" as const;
  } catch {
    // A missing local socket is normal on a web-only server.
  }
  return "judges" as const;
}

type Rates = Partial<Record<"input" | "read" | "write" | "output" | "reasoning", number>>;
export type PriceTable = { date: string; currency: string; models: Record<string, Rates>; searchCredit?: number };

function priceTable(raw: string): PriceTable {
  const value = JSON.parse(raw);
  const rate = (v: unknown) => typeof v === "number" && v >= 0 && v <= Number.MAX_SAFE_INTEGER;
  if (
    !validDate(value.date) ||
    new Date(value.date).toISOString().slice(0, 10) !== value.date ||
    typeof value.currency !== "string" ||
    !/^[A-Z]{3}$/.test(value.currency) ||
    !value.models ||
    typeof value.models !== "object" ||
    Array.isArray(value.models) ||
    (value.searchCredit !== undefined && !rate(value.searchCredit)) ||
    Object.keys(value).some(k => !["date", "currency", "models", "searchCredit"].includes(k))
  )
    throw new Error();
  for (const [key, rates] of Object.entries(value.models)) {
    if (
      !key ||
      !rates ||
      typeof rates !== "object" ||
      Array.isArray(rates) ||
      Object.entries(rates).some(([k, v]) => !["input", "read", "write", "output", "reasoning"].includes(k) || !rate(v))
    )
      throw new Error();
  }
  return value;
}

export function parseAiEnvironment(env: Environment) {
  const names = new Set<string>();
  function read<T>(key: string, fallback: T, parse: (raw: string) => T, expected: string): T {
    const name = `LLMOJ_AI_${key}`;
    names.add(name);
    if (env[name] === undefined) return fallback;
    try {
      return parse(env[name]);
    } catch {
      throw new Error(`Invalid ${name}. Expected ${expected}.`);
    }
  }
  function choice<T extends string>(name: string, values: readonly T[], fallback: T) {
    return read<T>(
      name,
      fallback,
      raw => {
        if (!values.includes(raw as T)) throw new Error();
        return raw as T;
      },
      values.join(" or ")
    );
  }
  const flag = (name: string, fallback: boolean) => choice(name, ["0", "1"] as const, fallback ? "1" : "0") === "1";
  const version = (name: string, fallback: boolean): 0 | 1 => (flag(name, fallback) ? 1 : 0);
  function number(name: string, fallback: number, min: number, max: number) {
    return read(
      name,
      fallback,
      raw => {
        const n = Number(raw);
        if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n < min || n > max) throw new Error();
        return n;
      },
      `an integer from ${min} to ${max}`
    );
  }
  const dispatch = version("DISPATCH_IDENTITY", true);
  const execution = choice("EXECUTION", ["auto", "local", "judges"] as const, "auto");
  const settings = {
    version: 1 as const,
    engine: choice("ENGINE", ["legacy", "graph"] as const, "legacy"),
    agent: flag("AGENT_ENABLED", false),
    turns: number("AGENT_MAX_TURNS", null, 1, 100000),
    toolCalls: number("AGENT_MAX_TOOL_CALLS", null, 1, 100000),
    context: number("AGENT_MAX_CONTEXT", null, 1, Number.MAX_SAFE_INTEGER),
    workspaceBytes: number("WORKSPACE_QUOTA", 256 * 1024 * 1024, 1, Number.MAX_SAFE_INTEGER),
    verification: choice("VERIFICATION_POLICY", ["default", "independent"] as const, "default"),
    jobSeconds: number("MAX_JOB_SECONDS", null, 1, 604800),
    artifactDays: number("ARTIFACT_RETENTION", 30, 1, 3650),
    traceDays: number("TRACE_RETENTION", 7, 1, 90),
    providerRetention: choice("PROVIDER_RETENTION", ["none", "continuation", "background"] as const, "background"),
    execution: execution === "auto" ? automaticExecution() : execution,
    budgets: read<BudgetOverrides>(
      "TASK_BUDGETS",
      {},
      s => parseBudgets(JSON.parse(s)),
      "a JSON object of task ceilings"
    ),
    prices: read<PriceTable>("PRICE_TABLE", null, priceTable, "a dated JSON price table"),
    preview: flag("CANDIDATE_PREVIEW", false),
    manifest: flag("TESTDATA_MANIFEST", true),
    provenance: flag("REQUIRE_VERIFIED_PROVENANCE", false),
    // Judges whose problem pages may be read, for example "atcoder,uoj". None until an administrator names them.
    urlJudges: read<readonly UrlJudge[]>(
      "URL_IMPORT_JUDGES",
      [],
      raw => {
        const listed = raw.split(",").filter(Boolean);
        if (new Set(listed).size !== listed.length || listed.some(name => !URL_JUDGES.some(judge => judge === name)))
          throw new Error();
        return URL_JUDGES.filter(judge => listed.includes(judge));
      },
      `a comma-separated list of ${URL_JUDGES.join(", ")}`
    ),
    promotion: flag("REMOTE_PROMOTION", true),
    forcePromotion: env.LLMOJ_AI_REMOTE_PROMOTION === "1",
    resultBundle: flag("RESULT_BUNDLE", true),
    features: {
      developmentCases: number("DEVELOPMENT_CASES", 16, 16, 64),
      wholeProgram: version("WHOLE_PROGRAM", true),
      datasetSeeds: version("DATASET_SEEDS", true),
      dispatch,
      authoringRecovery: version("AUTHORING_RECOVERY", true) && dispatch,
      prompts: version("PROJECT_PROMPTS", true),
      groupScoring: version("GROUP_SCORING", true) && dispatch,
      tutorialFacts: version("TUTORIAL_SCORING", true),
      tutorialRevision: version("TUTORIAL_REVISION", true) && dispatch,
      compactCalibration: version("COMPACT_CALIBRATION", true),
      shortlist: version("CALIBRATION_SHORTLIST", false),
      sourceReviews: version("BOUNDED_SOURCE_REVIEWS", true),
      sourceReviewBytes: number("SOURCE_REVIEW_BYTES", 49152, 8192, 131072),
      buildReceipts: version("BUILD_RECEIPTS", true),
      dependencyReceipts: version("DEPENDENCY_RECEIPTS", false) && dispatch,
      verificationReceipts: version("VERIFICATION_RECEIPTS", true) && dispatch,
      sharedQualification: version("SHARED_QUALIFICATION", true) && dispatch
    }
  };
  for (const key of Object.keys(env)) {
    if (
      key.startsWith("LLMOJ_AI_") &&
      !names.has(key) &&
      !key.endsWith("_TEST_DB_CONFIG") &&
      !key.startsWith("LLMOJ_AI_BENCHMARK_") &&
      key !== "LLMOJ_AI_LIFECYCLE_TEST_SCHEMA"
    )
      throw new Error(`Unknown AI setting ${key}.`);
  }
  return settings;
}

export type AiSite = ReturnType<typeof parseAiEnvironment>;
export type AdmittedSettings = AiSite & {
  revision: string;
  work: string;
  jobRequests: number;
  admittedAt: number;
  attemptAt?: number;
  attemptSeconds?: number;
  workflowBudget?: { task: import("../model/limits").TaskClass; limits: import("../model/limits").TaskLimits };
  review?: boolean;
  model?: ReturnType<typeof import("../graph/admission").modelSettings>;
};
const context = new AsyncLocalStorage<AdmittedSettings>();
let startup: AiSite;

// The Nest module validates once before workers start. Standalone consumers
// (including offline tools) need no application bootstrap.
export function startAiConfiguration() {
  startup ??= parseAiEnvironment(process.env);
}
export function siteDefaults() {
  return startup ?? parseAiEnvironment(process.env);
}
export function aiSite(): AiSite {
  return context.getStore() ?? siteDefaults();
}
export function admittedSettings() {
  return context.getStore();
}
export function captureSettings(
  choice: Pick<AdmittedSettings, "revision" | "work" | "engine" | "agent" | "review">,
  policy: AiPolicy
): AdmittedSettings {
  return {
    ...aiSite(),
    revision: choice.revision,
    work: choice.work,
    engine: choice.engine,
    agent: choice.agent,
    review: choice.review,
    jobRequests: policy.jobRequests,
    admittedAt: Date.now()
  };
}
export function withSettings<T>(settings: AdmittedSettings | undefined, work: () => T): T {
  return settings ? context.run(settings, work) : work();
}
