import type { AiExecutionRecord } from "@libreoj/judge-protocol";

import { modelRole } from "./observability/role";
import type { AiExecutionEntity } from "./ai-execution.entity";
import type { AiJobEntity } from "./ai.entity";
import type { AiStageAttempt } from "./ai-workflow-state";

export interface AiWorkCounts {
  fresh: number;
  reused: number;
}
interface MeasuredWork {
  attempts?: string[];
  compilations?: AiWorkCounts;
  seedRuns?: AiWorkCounts;
  unmeasuredRuns?: number;
  partialJudgeWork?: boolean;
  objectBytes?: number;
  queueWaitMs?: number;
  queueEntryId?: string;
  activationMs?: number;
  firstDraftMs?: number;
}
function workOf(job: AiJobEntity): MeasuredWork {
  return (job.state.measuredWork ||= {});
}

/** This compact projection has only the accepted execution record. Preserve
 * that distinction even when the separate physical trace has expired. */
export function recordJudgeCoverage(job: AiJobEntity, result: AiExecutionEntity["result"]) {
  if (job.input?.features?.dispatch !== 1 || !result?.fence) return;
  if (result.leaseCount > 1 || !result.telemetry?.series.length) workOf(job).partialJudgeWork = true;
}

export function recordExecutionWork(job: AiJobEntity, execution: AiExecutionRecord | null) {
  if (job.input?.features?.dispatch !== 1 || !execution) return;
  const work = workOf(job);
  work.attempts ||= [];
  const { attempts } = work;
  if (attempts.includes(execution.attemptId)) return;
  attempts.push(execution.attemptId);
  work.compilations ||= { fresh: 0, reused: 0 };
  work.seedRuns ||= { fresh: 0, reused: 0 };
  const { compilations, seedRuns: seeds } = work;
  compilations.reused += execution.reuse.builds;
  seeds.reused += execution.reuse.inputs;
  if (execution.work) {
    compilations.fresh += execution.work.freshBuilds;
    seeds.fresh += execution.work.freshSeeds;
  } else work.unmeasuredRuns = (work.unmeasuredRuns || 0) + 1;
}

/** Only successfully transferred backend object bytes. No file identities are retained. */
export function recordObjectBytes(job: AiJobEntity, bytes: number) {
  if (job.input?.features?.dispatch === 1 && Number.isSafeInteger(bytes) && bytes >= 0) {
    const work = workOf(job);
    work.objectBytes = (work.objectBytes || 0) + bytes;
  }
  return bytes;
}

/** Measure a queue span at its winning claim. Timeline compaction cannot remove an earlier wait. */
export function recordQueueWait(job: AiJobEntity) {
  if (job.input?.features?.dispatch !== 1) return;
  const entry = job.timeline?.entries
    .slice()
    .reverse()
    .find(value => value.scope !== "dispatch");
  if (!entry || entry.step !== "queued" || entry.endedAt) return;
  const work = workOf(job);
  if (entry.id === work.queueEntryId) return;
  work.queueEntryId = entry.id;
  work.queueWaitMs = (work.queueWaitMs || 0) + Math.max(0, Date.now() - Date.parse(entry.startedAt));
}

/** `saved` is the copy of the job that has the time already, in the transaction that created the draft */
export function recordFirstDraft(job: AiJobEntity, saved?: AiJobEntity) {
  if (job.input?.features?.dispatch === 1 && job.createdAt)
    workOf(job).firstDraftMs ??= saved
      ? workOf(saved).firstDraftMs
      : Math.max(0, Date.now() - new Date(job.createdAt).getTime());
}

export function recordActivation(job: AiJobEntity, start: number) {
  if (job.input?.features?.dispatch === 1) workOf(job).activationMs = Math.max(0, Date.now() - start);
}

export interface AiRoleMetrics {
  role: string;
  purpose: string;
  model: string | null;
  generations: number;
  resumptions: number;
  searches: number;
  polls: number;
  retries: number;
  tokens: { input: number; cachedInput: number; output: number } | null;
  reportedTokens: { input: number | null; cachedInput: number | null; output: number | null };
}

export function jobMetrics(job: Pick<AiJobEntity, "state" | "input">) {
  if (job.input?.features?.dispatch !== 1) return null;
  const roles = new Map<string, AiRoleMetrics>();
  let providerMs: number = null;
  const stages: AiStageAttempt[] = job.state?.workflow?.stages || [];
  for (const stage of stages) {
    if (!stage.operationKey || !stage.purpose) continue;
    const key = JSON.stringify([stage.stage, stage.purpose, stage.model]);
    const role = roles.get(key) || {
      role: stage.stage,
      purpose: stage.purpose,
      model: stage.model || null,
      generations: 0,
      resumptions: 0,
      searches: 0,
      polls: 0,
      retries: 0,
      reportedTokens: { input: 0, cachedInput: 0, output: 0 },
      tokens: { input: 0, cachedInput: 0, output: 0 }
    };
    roles.set(key, role);
    const counts = stage.transport;
    role.generations += counts?.generations || 0;
    role.searches += counts?.searches || 0;
    role.polls += counts?.polls || 0;
    role.resumptions += stage.resumptions?.length || 0;
    role.retries += (counts?.retries || 0) + Number(!!stage.retried);
    for (const field of ["input", "cachedInput", "output"] as const) {
      const value = counts?.[field];
      const sum = role.reportedTokens[field];
      role.reportedTokens[field] = value == null || sum == null ? null : sum + value;
    }
    const { input, cachedInput, output } = role.reportedTokens;
    role.tokens = input != null && cachedInput != null && output != null ? { input, cachedInput, output } : null;
    if (stage.durationMs != null) providerMs = (providerMs || 0) + stage.durationMs;
  }
  const work: MeasuredWork = job.state?.measuredWork || {};
  return {
    roles: [...roles.values()],
    phases: {
      queueWaitMs: work.queueWaitMs ?? null,
      providerMs,
      compilations: (!work.partialJudgeWork && work.compilations) || { fresh: null, reused: null },
      seedRuns: (!work.partialJudgeWork && work.seedRuns) || { fresh: null, reused: null },
      objectBytes: work.objectBytes ?? null,
      firstDraftMs: work.firstDraftMs ?? null,
      activationMs: work.activationMs ?? null,
      unmeasuredRuns: work.unmeasuredRuns || 0
    },
    priceTableVersion: null as string | null
  };
}

/** The site bundle never loads private job state. Accept only the numeric projection and known backend role labels. */
export function diagnosticMetrics(raw: unknown): ReturnType<typeof jobMetrics> {
  let value = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
  if (!record(value) || !record(value.phases) || !Array.isArray(value.roles)) return null;
  const count = (v: unknown) => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null);
  const pair = (v: unknown): AiWorkCounts => ({
    fresh: record(v) ? count(v.fresh) : null,
    reused: record(v) ? count(v.reused) : null
  });
  const tokens = (v: unknown) => ({
    input: record(v) ? count(v.input) : null,
    cachedInput: record(v) ? count(v.cachedInput) : null,
    output: record(v) ? count(v.output) : null
  });
  const roles: AiRoleMetrics[] = [];
  for (const r of value.roles.slice(0, 100)) {
    if (
      !record(r) ||
      typeof r.role !== "string" ||
      typeof r.purpose !== "string" ||
      !modelRole(r.role) ||
      !/^(?:import|source|translate|tags|difficulty|tutorial|repairs|programs|plan)$/.test(r.purpose)
    )
      continue;
    const { input, cachedInput, output } = tokens(r.tokens);
    roles.push({
      role: r.role,
      purpose: r.purpose,
      model: null,
      generations: count(r.generations) || 0,
      resumptions: count(r.resumptions) || 0,
      searches: count(r.searches) || 0,
      polls: count(r.polls) || 0,
      retries: count(r.retries) || 0,
      tokens: input != null && cachedInput != null && output != null ? { input, cachedInput, output } : null,
      reportedTokens: tokens(r.reportedTokens)
    });
  }
  const phase = value.phases;
  return {
    roles,
    phases: {
      providerMs: count(phase.providerMs),
      queueWaitMs: count(phase.queueWaitMs),
      compilations: pair(phase.compilations),
      seedRuns: pair(phase.seedRuns),
      objectBytes: count(phase.objectBytes),
      firstDraftMs: count(phase.firstDraftMs),
      activationMs: count(phase.activationMs),
      unmeasuredRuns: count(phase.unmeasuredRuns) || 0
    },
    priceTableVersion: null
  };
}
