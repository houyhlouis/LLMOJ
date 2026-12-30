import { createHash, randomUUID } from "crypto";

import type { Turn } from "./contracts";
import type { ProviderEvidence } from "./provider-evidence";
import { retentionModes, siteRetention, stricterRetention, type Retention } from "./retention";
import {
  effectiveLimits,
  fields,
  invalidSettings,
  parseBudgets,
  tasks,
  type BudgetOverrides,
  type TaskClass,
  type TaskLimits
} from "./limits";

import { providerBindingHash } from "../ai-responses";
import { AiError, type AiConfiguration, type LlmConfiguration } from "../ai.types";
import { validateLlmConfiguration } from "../ai-validation";
import { prices } from "../observability/accounting";

export const adapterRevision = 4;
export const roles = [
  "default",
  "solver",
  "verifier",
  "generator",
  "validator",
  "checker",
  "tutorial",
  "extraction",
  "metadata",
  "difficulty",
  "repair"
] as const;
export type Role = (typeof roles)[number];
export const capabilities = [
  "text",
  "action",
  "stream",
  "single",
  "parallel",
  "arguments",
  "roundTrip",
  "structured",
  "continuation",
  "background",
  "retrieval",
  "cancellation",
  "usage",
  "cacheRead",
  "cacheWrite",
  "cacheControl",
  "outputLimit",
  "context",
  "image",
  "reasoning"
] as const;
export type Capability = (typeof capabilities)[number];
export type Observations = Record<Capability, "passed" | "failed" | "untested" | "blocked">;
export { stricterRetention, type Retention } from "./retention";
export type Fallback = "action" | "refuse";
type RoleSettings = { model: string; reasoning?: string };
export interface Preferences {
  retention?: Retention;
  fallback?: Fallback;
  roles?: Partial<Record<Exclude<Role, "default">, RoleSettings>>;
  budgets?: BudgetOverrides;
  currency?: string;
}
export interface Proof {
  revoked?: boolean;
  observed?: ProviderEvidence;
  id: string;
  revision: number;
  binding: string;
  endpoint: string;
  provider: LlmConfiguration["type"];
  model: string;
  reasoning: string;
  checkedAt: string;
  expiresAt: string;
  retention: Retention;
  results: Observations;
}
export interface Settings {
  version: 1;
  revision: string;
  preferences: Preferences;
  proofs: Partial<Record<Role, Proof>>;
  resetRoles?: Role[];
  running?: { id: string; until: number };
}

export function initialSettings(): Settings {
  return { version: 1, revision: randomUUID(), preferences: {}, proofs: {} };
}
export function parsePreferences(value: unknown): Preferences {
  const data = fields(value, ["retention", "fallback", "budgets", "roles", "currency"]);
  const result: Preferences = {};
  if ("retention" in data) {
    if (!retentionModes.includes(data.retention as Retention)) invalidSettings();
    result.retention = data.retention as Retention;
  }
  if ("fallback" in data) {
    if (data.fallback !== "action" && data.fallback !== "refuse") invalidSettings();
    result.fallback = data.fallback;
  }
  if ("currency" in data) {
    if (typeof data.currency !== "string" || !/^[A-Z]{3}$/.test(data.currency)) invalidSettings();
    result.currency = data.currency;
  }
  if ("budgets" in data) {
    result.budgets = parseBudgets(data.budgets);
    if (
      Object.values(result.budgets).some(b => b.cost != null) &&
      (!result.currency || result.currency !== prices("")?.currency)
    )
      invalidSettings();
  }
  if ("roles" in data) {
    result.roles = {};
    for (const [name, item] of Object.entries(fields(data.roles, roles.slice(1)))) {
      const { model, reasoning } = fields(item, ["model", "reasoning"]);
      if (
        typeof model !== "string" ||
        !model.trim() ||
        model.length > 200 ||
        (reasoning !== undefined && (typeof reasoning !== "string" || reasoning.length > 50))
      )
        invalidSettings();
      result.roles[name] = {
        model: model.trim(),
        ...(typeof reasoning === "string" ? { reasoning: reasoning.trim() } : {})
      };
    }
  }
  return result;
}
export function roleModel(config: AiConfiguration, settings: Settings, role: Role) {
  if (!roles.includes(role)) invalidSettings();
  const model = { ...config.llm, ...(role === "default" ? {} : settings.preferences.roles?.[role]) };
  validateLlmConfiguration(model);
  return model;
}
/** A model name is local to a provider. Also repair invalid overrides left by older saves. */
export function reconcileRoles(config: AiConfiguration, settings: Settings, providerChanged = false) {
  const overrides = settings.preferences.roles;
  if (!overrides) return;
  for (const role of roles) {
    if (role === "default" || !overrides[role]) continue;
    if (!providerChanged) {
      try {
        roleModel(config, settings, role);
        continue;
      } catch (error) {
        if (!(error instanceof AiError)) throw error;
        roleModel(config, settings, "default");
      }
    }
    delete overrides[role];
    (settings.resetRoles ??= []).push(role);
    if (settings.proofs[role]) settings.proofs[role].revoked = true;
  }
  if (!Object.keys(overrides).length) delete settings.preferences.roles;
}
export function modelBinding(config: LlmConfiguration) {
  return createHash("sha256")
    .update(JSON.stringify([providerBindingHash(config), config.model, config.reasoning?.trim() || ""]))
    .digest("hex");
}
export function statusOf(proof: Proof, config: LlmConfiguration) {
  if (!proof) return "unchecked";
  if (proof.revoked || proof.revision !== adapterRevision || proof.binding !== modelBinding(config)) return "stale";
  if (!(Date.parse(proof.expiresAt) > Date.now())) return "expired";
  return "current";
}
export function lookupProof(config: LlmConfiguration, settings: Settings, role: Role) {
  return (
    Object.values(settings.proofs)
      .filter(p => !p.revoked && p.binding === modelBinding(config))
      .sort((a, b) => Date.parse(b.checkedAt) - Date.parse(a.checkedAt))[0] ?? settings.proofs[role]
  );
}
export function settingsView(config: AiConfiguration, settings: Settings) {
  const { preferences, revision, running } = settings;
  return {
    revision,
    adapterRevision,
    preferences,
    resetRoles: settings.resetRoles ?? [],
    siteRetention: siteRetention(),
    retention: stricterRetention(preferences.retention ?? "background"),
    fallback: preferences.fallback ?? "action",
    runningUntil: running?.until > Date.now() ? new Date(running.until).toISOString() : null,
    roles: roles.map(role => {
      const model = roleModel(config, settings, role);
      const proof = lookupProof(model, settings, role);
      return {
        role,
        model: model.model,
        provider: model.type,
        endpoint: model.baseUrl,
        reasoning: model.reasoning || "",
        configured: !!(model.model && model.apiKey),
        prices: prices(`${model.type}/${model.model}`),
        status: statusOf(proof, model),
        check: proof
          ? {
              revision: proof.revision,
              checkedAt: proof.checkedAt,
              expiresAt: proof.expiresAt,
              retention: proof.retention,
              results: proof.results
            }
          : null
      };
    }),
    budgets: tasks.map(task => ({
      task,
      site: effectiveLimits(task),
      effective: effectiveLimits(task, preferences.budgets?.[task])
    }))
  };
}

export interface ModelPolicy {
  version: 1;
  task: TaskClass;
  role: Role;
  binding: string;
  proof?: Proof;
  retention: Retention;
  fallback: Fallback;
  required: Capability[];
  limits: TaskLimits;
  /** Whole-job output ceiling from the admitted task, distinct from the per-generation setting. */
  jobOutputTokens?: number;
  currency: string | null;
  startedAt: number;
}
export function snapshot(
  config: AiConfiguration,
  settings: Settings,
  task: TaskClass,
  role: Role,
  job: { limits?: Partial<TaskLimits>; fallback?: Fallback; required?: Capability[]; retention?: Retention } = {}
): ModelPolicy {
  const model = roleModel(config, settings, role);
  const { preferences } = settings;
  const proof = lookupProof(model, settings, role);
  const limits = effectiveLimits(task, preferences.budgets?.[task], job.limits);
  const currency = prices("")?.currency ?? null;
  if (
    limits.cost != null &&
    (!currency || (preferences.budgets?.[task]?.cost != null && preferences.currency !== currency))
  )
    throw new AiError("AI_PRICE_UNKNOWN");
  if (job.required && (!Array.isArray(job.required) || job.required.some(c => !capabilities.includes(c))))
    invalidSettings();
  return {
    version: 1,
    task,
    role,
    binding: modelBinding(model),
    limits,
    currency,
    ...(statusOf(proof, model) === "current" ? { proof } : {}),
    retention: stricterRetention(preferences.retention ?? "background", job.retention ?? "background"),
    fallback: job.fallback === "refuse" || preferences.fallback === "refuse" ? "refuse" : "action",
    required: [...new Set(job.required ?? [])],
    startedAt: Date.now()
  };
}

/** Both admission evidence and the current configuration constrain each new generation. */
export function authorizeTurn(
  config: LlmConfiguration,
  turn: Turn,
  policy: ModelPolicy,
  live: ModelPolicy,
  parallel: boolean
) {
  if (
    policy?.version !== 1 ||
    policy.binding !== modelBinding({ ...config, reasoning: turn.reasoningBudget }) ||
    live.binding !== policy.binding ||
    policy.role !== turn.role ||
    live.role !== policy.role ||
    live.task !== policy.task
  )
    throw new AiError("RESPONSE_PROVIDER_BINDING_CHANGED");
  const retention = stricterRetention(policy.retention, live.retention);
  const limits = effectiveLimits(policy.task, policy.limits, live.limits);
  if (limits.cost != null && (!live.currency || policy.currency !== live.currency))
    throw new AiError("AI_PRICE_UNKNOWN");
  const proved = (c: Capability) =>
    !!policy.proof &&
    statusOf(policy.proof, config) === "current" &&
    policy.proof.id === live.proof?.id &&
    policy.proof.results[c] === "passed" &&
    live.proof.results[c] === "passed";
  const required: Capability[] = [...policy.required, "text", "outputLimit"];
  if (turn.reasoningBudget && turn.reasoningBudget !== "none") required.push("reasoning");
  if (turn.background) required.push("background", "retrieval");
  else required.push("stream");
  if (turn.continuation) required.push("roundTrip", "continuation");
  if (turn.tools.length && turn.mode === "native") {
    required.push("single", "roundTrip", "continuation");
    if (!turn.background) required.push("arguments");
    if (parallel) required.push("parallel");
  }
  const denied = !!(
    (turn.background && retention !== "background") ||
    (retention === "none" && (turn.continuation || (turn.mode === "native" && turn.tools.length)))
  );
  let selected = turn;
  if (denied || !required.every(proved)) {
    if (
      policy.fallback !== "action" ||
      live.fallback !== "action" ||
      turn.continuation ||
      !policy.required.every(proved)
    )
      throw new AiError(denied ? "PROVIDER_RETENTION_DENIED" : "AI_CAPABILITY_REQUIRED");
    selected = {
      ...turn,
      mode: "action",
      background: false,
      reasoningBudget: proved("reasoning") ? turn.reasoningBudget : "",
      retention: { provider: "none", continuationMs: 0 }
    };
  }
  if (
    selected.mode === "action" &&
    (policy.proof?.results.action === "failed" || live.proof?.results.action === "failed")
  )
    throw new AiError("AI_CAPABILITY_REQUIRED");
  return { turn: selected, limits, stream: !selected.background && proved("stream"), retention };
}
