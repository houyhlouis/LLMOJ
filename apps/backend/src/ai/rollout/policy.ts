import { createHash } from "crypto";

import type { EntityManager } from "typeorm";

import {
  engines,
  rates,
  reasons,
  targets,
  workClasses,
  type AiRolloutChoiceDto as Choice,
  type AiRolloutRuleDto as Rule,
  type AiRolloutStopDto as Stop,
  type Work
} from "./rollout.dto";

import { aiSite, type AdmittedSettings } from "../configuration/site";
import { AiError } from "../ai.types";
import type { AiAction } from "../ai.entity";
import { SettingsEntity } from "../../settings/settings.entity";

export const rolloutKey = "ai-rollout";
export type Target = (typeof targets)[number];
export type Rate = (typeof rates)[number];
export interface Bucket {
  minute: number;
  target: Target;
  reason: Rate;
  witnesses?: string[];
  excluded?: number;
  count: number;
  total: number;
}
export interface State {
  version: 1;
  revision: number;
  rules: Rule[];
  stops: Stop[];
  buckets: Bucket[];
  resumed: Partial<Record<Target, number>>;
}

export function defaults(): State {
  return {
    version: 1,
    revision: 0,
    rules: workClasses.map(work => ({
      work,
      enabled: false,
      administrators: null,
      listed: null,
      accountIds: [],
      share: 0,
      sample: { engine: "graph", agent: false },
      review: true
    })),
    stops: [],
    buckets: [],
    resumed: {}
  };
}

const choice = (c: Choice) =>
  c && engines.includes(c.engine) && typeof c.agent === "boolean" && Object.keys(c).length === 2;
export function validRules(rules: Rule[]) {
  return (
    Array.isArray(rules) &&
    rules.length === workClasses.length &&
    new Set(rules.map(r => r?.work)).size === workClasses.length &&
    rules.every(
      r =>
        r &&
        Object.keys(r).length === 8 &&
        workClasses.includes(r.work) &&
        typeof r.enabled === "boolean" &&
        typeof r.review === "boolean" &&
        (r.administrators === null || choice(r.administrators)) &&
        (r.listed === null || choice(r.listed)) &&
        choice(r.sample) &&
        [0, 5, 25, 50, 100].includes(r.share) &&
        Array.isArray(r.accountIds) &&
        r.accountIds.length <= 1000 &&
        new Set(r.accountIds).size === r.accountIds.length &&
        r.accountIds.every(id => Number.isSafeInteger(id) && id > 0)
    )
  );
}
export function parseState(raw: unknown) {
  const s = raw as State;
  if (
    s?.version !== 1 ||
    !Number.isSafeInteger(s.revision) ||
    s.revision < 0 ||
    !validRules(s.rules) ||
    !s.resumed ||
    !Array.isArray(s.stops) ||
    s.stops.length > 2 ||
    !s.stops.every(
      v => v && targets.includes(v.target) && reasons.includes(v.reason) && Number.isFinite(Date.parse(v.at))
    ) ||
    !Array.isArray(s.buckets) ||
    !s.buckets.every(
      v =>
        v &&
        targets.includes(v.target) &&
        rates.includes(v.reason) &&
        [v.minute, v.count, v.total].every(n => Number.isSafeInteger(n) && n >= 0) &&
        (v.excluded == null || (Number.isSafeInteger(v.excluded) && v.excluded >= 0)) &&
        (v.witnesses == null ||
          (Array.isArray(v.witnesses) &&
            v.witnesses.length <= 3 &&
            v.witnesses.every(id => typeof id === "string" && /^[0-9a-f]{32}$/.test(id)))) &&
        v.total >= v.count
    )
  )
    throw new AiError("INVALID_SITE_MODEL_POLICY");
  return s;
}
export async function readRollout(manager: EntityManager, write = false) {
  if (write)
    await manager
      .createQueryBuilder()
      .insert()
      .into(SettingsEntity)
      .values({ key: rolloutKey, value: defaults() })
      .orUpdate(["key"], ["key"])
      .execute();
  const row = await manager.findOne(SettingsEntity, {
    where: { key: rolloutKey },
    ...(write ? { lock: { mode: "pessimistic_write" as const } } : {})
  });
  return row ? parseState(row.value) : defaults();
}
export function workClass(action: AiAction, problemType?: string): Work {
  if (action === "solve" || action === "verify") return "solve";
  if (action === "tutorial") return "tutorial";
  if (action === "testdata" || action === "all")
    return problemType && problemType !== "Traditional" ? "protocol" : "data";
  return "import";
}

export function bucket(id: number, work: Work) {
  return createHash("sha256").update(`llmoj-ai-v1/${work}/${id}`).digest().readUInt32BE(0) % 100;
}
type Actor = { id: number; isAdmin?: boolean };
export function decide(state: State, owner: Actor, work: Work, explicitAgent = false) {
  const rule = state.rules.find(r => r.work === work);
  const match =
    rule.enabled &&
    ((owner.isAdmin ? rule.administrators : null) ??
      (rule.accountIds.includes(owner.id) ? rule.listed : null) ??
      (bucket(owner.id, work) < rule.share ? rule.sample : null));
  const fallback = rule.enabled ? { engine: "legacy" as const, agent: false } : aiSite();
  const selected = match || fallback;
  const stopped = (target: Target) => state.stops.some(s => s.target === target);
  if (explicitAgent) {
    if (stopped("graph")) throw new AiError("AI_GRAPH_STOPPED");
    if (stopped("agent")) throw new AiError("AI_AGENT_STOPPED");
    // Explicit opt-in was available independently of the legacy route's engine switch.
    if (!selected.agent || (rule.enabled && selected.engine !== "graph")) throw new AiError("AI_SOLUTION_DISABLED");
  }
  return {
    revision: String(state.revision),
    work,
    engine: explicitAgent ? ("graph" as const) : stopped("graph") ? ("legacy" as const) : selected.engine,
    agent: explicitAgent,
    review: !!match && rule.review
  };
}

export async function selectRoute(
  manager: EntityManager,
  owner: Actor,
  action: AiAction,
  problemType?: string,
  explicitAgent = false
) {
  const state = manager?.connection?.hasMetadata?.(SettingsEntity) ? await readRollout(manager) : defaults();
  return decide(state, owner, workClass(action, problemType), explicitAgent);
}

// READ COMMITTED cannot lock an absent row. Materialize defaults on first use,
// then keep a shared lock to the end of the admission transaction.
export async function confirmRoute(manager: EntityManager, owner: Actor, saved: AdmittedSettings) {
  if (!manager.connection?.hasMetadata?.(SettingsEntity)) return;
  const lock = () =>
    manager.findOne(SettingsEntity, {
      where: { key: rolloutKey },
      lock: { mode: "pessimistic_read" }
    });
  let row = await lock();
  if (!row) {
    await readRollout(manager, true);
    row = await lock();
  }
  const state = parseState(row.value);
  if (String(state.revision) !== saved.revision) throw new AiError("AI_SCOPE_CHANGED");
  let live: ReturnType<typeof decide>;
  try {
    live = decide(state, owner, saved.work as Work, saved.agent);
  } catch (error) {
    if (error instanceof AiError) throw new AiError("AI_SCOPE_CHANGED");
    throw error;
  }
  if (
    (live.work !== "protocol" && live.engine !== saved.engine) ||
    live.agent !== saved.agent ||
    live.review !== saved.review
  )
    throw new AiError("AI_SCOPE_CHANGED");
}

export async function offersSolution(manager: EntityManager, owner: Actor) {
  if (!owner || !manager) return aiSite().agent;
  try {
    await selectRoute(manager, owner, "solve", undefined, true);
    return true;
  } catch (error) {
    if (error instanceof AiError) return false;
    throw error;
  }
}
