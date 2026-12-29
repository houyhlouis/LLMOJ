import { AsyncLocalStorage } from "async_hooks";
import { randomUUID } from "crypto";

import type { EntityManager } from "typeorm";

import { admittedSettings, siteDefaults, type AdmittedSettings } from "./site";

import { type BudgetOverrides, effectiveLimits, type TaskClass, type TaskLimits } from "../model/limits";
import { budgetTotals, taskRequest, type BudgetRequest } from "../model/budget";
import { AiUsageEntity } from "../ai-usage.entity";
import { AiModelBudgetEntity } from "../ai-model-budget.entity";
import { AiSessionEntity } from "../operation/operation.entity";
import { AiError, type LlmConfiguration } from "../ai.types";
import type { GenerationEstimate } from "../ai-generation-estimate";
import type { AiTask } from "../ai-task-definition";
import type { AiAction, AiJobEntity } from "../ai.entity";
import type { AiRequestMetadata } from "../ai-runtime";
import type { AiPolicy } from "../../settings/ai-policy.service";

// Carry the expanded selection through scope confirmation and the coordinator's
// transaction. The saved limits alone suffice once the job owns the plan.
const planned = new AsyncLocalStorage<{ metadata: boolean; turns: number; searches: number }>();

export function authoringBudget(action: AiAction, task: AiTask, estimate: GenerationEstimate, pendingUrl = false) {
  const reviews = estimate.contingencies.find(item => item.step === "source.review")?.max ?? 0;
  const plan = {
    metadata: action === "import" && !task.testdata && task.actions.length > 1,
    turns: (pendingUrl ? estimate.ordinary.min : estimate.ordinary.max) + reviews,
    searches: reviews ? 8 : 0
  };
  return <T>(work: () => T) => planned.run(plan, work);
}

export function workflowTask(action: AiAction, data: boolean): TaskClass {
  if (action === "testdata") return "data";
  if (data) return "complete";
  if (action === "import") return planned.getStore()?.metadata ? "metadata" : "extraction";
  if (action === "difficulty" || action === "tutorial" || action === "solve" || action === "verify") return action;
  return "metadata";
}

export function siteLimits(task: TaskClass, policy: AiPolicy, ...preferences: Partial<TaskLimits>[]) {
  const limits = effectiveLimits(task, ...preferences);
  limits.turns = Math.min(limits.turns, policy.jobRequests || Infinity);
  limits.softTurns = Math.min(limits.softTurns, limits.turns);
  limits.tokens = Math.min(limits.tokens, policy.userDailyTokens || Infinity);
  return limits;
}

export function checkWorkflowBudget(action: AiAction, data: boolean, policy: AiPolicy, preferences?: BudgetOverrides) {
  const task = workflowTask(action, data);
  const limits = siteLimits(task, policy, preferences?.[task]);
  const plan = planned.getStore();
  if (
    !limits.wallSeconds ||
    (plan?.turns &&
      (plan.turns > limits.turns ||
        plan.turns > limits.tokens ||
        plan.searches > limits.toolCalls ||
        plan.turns + plan.searches > Math.min(policy.jobRequests || Infinity, policy.userDailyRequests || Infinity) ||
        !limits.outputTokens ||
        !limits.sessions ||
        limits.cost === 0))
  )
    throw new AiError("AI_BUDGET_EXCEEDED");
  return { task, limits };
}

export function workflowBudget(
  settings: AdmittedSettings,
  action: AiAction,
  data: boolean,
  policy: AiPolicy,
  preferences?: BudgetOverrides
) {
  settings.workflowBudget = checkWorkflowBudget(action, data, policy, preferences);
  return settings;
}

export function boundedModel(config: LlmConfiguration) {
  const limits = admittedSettings()?.workflowBudget?.limits;
  if (!limits) return config;
  const maxTokens = Math.min(config.maxTokens ?? 16384, limits.outputTokens, limits.tokens);
  if (maxTokens <= 0) throw new AiError("AI_BUDGET_EXCEEDED");
  const result = { ...config, maxTokens };
  const ceiling = Math.min(limits.reasoningTokens, maxTokens - 1);
  const effort = config.reasoning?.trim();
  if (!ceiling) result.reasoning = "none";
  else if (/^\d+$/.test(effort || "")) {
    const thinking = Math.min(Number(effort), ceiling);
    result.reasoning = thinking >= (config.type === "anthropic" ? 1024 : 1) ? String(thinking) : "none";
  } else if (
    effort &&
    effort !== "none" &&
    config.type === "chat" &&
    new URL(config.baseUrl).hostname.endsWith("dashscope.aliyuncs.com")
  )
    result.reasoning = String(ceiling);
  return result;
}

// Both ordinary engines use the same durable reservation as a model session.
// A recovery poll settles the original generation without reserving it again.
export function workflowRequest(
  ownerId: number,
  jobId: string,
  metadata: AiRequestMetadata,
  body: unknown
): BudgetRequest | undefined {
  const saved = admittedSettings();
  if (!jobId || !saved?.workflowBudget || taskRequest.getStore()) return undefined;
  const { task, limits } = saved.workflowBudget;
  const search = metadata.target === "search";
  const data = body as Record<string, unknown>;
  const output =
    search || metadata.operation === "responses.poll"
      ? 0
      : Number(data?.max_output_tokens ?? data?.max_completion_tokens ?? data?.max_tokens);
  if (
    !search &&
    metadata.operation !== "responses.poll" &&
    ((metadata.reserveTokens ?? 0) > (saved.context ?? Infinity) || !output)
  )
    throw new AiError("AI_BUDGET_EXCEEDED");
  return {
    ownerId,
    jobId,
    sessionId: jobId,
    generationId: search ? randomUUID() : metadata.generationId,
    output,
    ...(search && { searchCredits: 2 }),
    policy: { task, limits, currency: saved.prices?.currency ?? null, startedAt: saved.attemptAt ?? saved.admittedAt }
  };
}

export function attemptSeconds(job: AiJobEntity, retry = false) {
  const saved = job.input?.settings;
  if (!saved && !job.input?.task?.budget) return null;
  const seconds = Math.min(
    retry ? Infinity : (saved?.attemptSeconds ?? Infinity),
    saved?.jobSeconds ?? Infinity,
    saved?.workflowBudget?.limits.wallSeconds ?? Infinity,
    (job.input?.task?.budget?.wallMs ?? Infinity) / 1000,
    retry ? (siteDefaults().jobSeconds ?? Infinity) : Infinity,
    retry && saved?.workflowBudget
      ? (siteDefaults().budgets[saved.workflowBudget.task]?.wallSeconds ?? Infinity)
      : Infinity
  );
  return Number.isFinite(seconds) ? seconds : null;
}

export async function retryAllowance(manager: EntityManager, job: AiJobEntity, minimum: number) {
  const seconds = attemptSeconds(job, true);
  if (seconds !== null && seconds <= 0) throw new AiError("AI_BUDGET_EXCEEDED");
  const saved = job.input?.settings;
  if (!minimum || (!saved && !job.input?.task?.budget)) return seconds;
  const limits = saved?.workflowBudget?.limits;
  const budget = job.input.task?.budget;
  const maximum = Math.min(limits?.turns ?? Infinity, budget?.modelTurns ?? Infinity, saved?.jobRequests || Infinity);
  const ledger = manager.connection?.hasMetadata?.(AiModelBudgetEntity)
    ? (await manager.findOneBy(AiModelBudgetEntity, { jobId: job.id, ownerId: job.ownerId }))?.ledger
    : null;
  const used = ledger ? budgetTotals(ledger) : null;
  // Jobs written before workflow reservations still have metered generations.
  const previous =
    !ledger && manager.connection?.hasMetadata?.(AiUsageEntity)
      ? await manager
          .createQueryBuilder(AiUsageEntity, "u")
          .select("SUM(u.target='llm' AND u.operation='generate')", "turns")
          .addSelect(
            "SUM((u.target='llm' AND u.operation='generate') OR (u.target='search' AND u.operation IN ('search','tools/call')))",
            "requests"
          )
          .addSelect("SUM(COALESCE(u.inputTokens,0)+COALESCE(u.outputTokens,0))", "tokens")
          .addSelect("SUM(COALESCE(u.outputTokens,0))", "output")
          .where({ jobId: job.id, ownerId: job.ownerId })
          .getRawOne()
      : null;
  const tokens = Math.min(limits?.tokens ?? Infinity, budget?.totalTokens ?? Infinity);
  const cost = limits?.cost ?? (budget?.costMicros != null ? budget.costMicros / 1e6 : null);
  if (
    (used?.turns ?? Number(previous?.turns ?? 0)) + minimum > maximum ||
    (saved?.jobRequests && (ledger?.entries.length ?? Number(previous?.requests ?? 0)) + minimum > saved.jobRequests) ||
    (used?.tokens ?? Number(previous?.tokens ?? 0)) + minimum > tokens ||
    limits?.outputTokens === 0 ||
    limits?.sessions === 0 ||
    (budget && (used?.output ?? Number(previous?.output ?? 0)) + minimum > budget.outputTokens) ||
    (cost != null && ((used && used.cost == null) || (used?.cost ?? 0) >= cost))
  )
    throw new AiError("AI_BUDGET_EXCEEDED");
  return seconds;
}

export async function renewAttempt(manager: EntityManager, job: AiJobEntity, resumed?: AiJobEntity["state"]) {
  const seconds = attemptSeconds(job, true);
  if (seconds !== null && seconds <= 0) throw new AiError("AI_BUDGET_EXCEEDED");
  const startedAt = Date.now();
  const saved = job.input?.settings;
  if (saved) {
    job.input.settings = { ...saved, attemptAt: startedAt, attemptSeconds: seconds };
    // The terminal transition closed these contexts. An owner-approved allocation
    // or scoring change resumes the same authors and ledger under the locked job.
    // Keep the journal, role/ordinal, provider binding, policy and spent counters.
    const review = job.state?.scoringReview;
    if (
      seconds &&
      job.status === "failed" &&
      job.input.engine === "graph" &&
      job.input.verification &&
      job.input.candidatePreview &&
      ((job.error === "AI_ALLOCATION_REVIEW_REQUIRED" &&
        resumed?.allocationApproval &&
        resumed.allocationApproval === job.state.allocationReview?.digest) ||
        (job.error === "AI_SCORING_REVIEW_REQUIRED" &&
          review &&
          resumed?.scoringApproval &&
          resumed.scoringApproval.currentDigest === review.currentDigest &&
          resumed.scoringApproval.proposedDigest === review.proposedDigest))
    ) {
      await manager.update(
        AiSessionEntity,
        { jobId: job.id, ownerId: job.ownerId, status: "closed" },
        {
          status: "active",
          revision: () => "revision+1",
          updatedAt: new Date(startedAt),
          expiresAt: new Date(startedAt + seconds * 1000)
        }
      );
    }
    if (manager.connection?.hasMetadata?.(AiModelBudgetEntity)) {
      const where = { jobId: job.id, ownerId: job.ownerId };
      const row = await manager.findOne(AiModelBudgetEntity, { where, lock: { mode: "pessimistic_write" } });
      if (row) {
        row.ledger.startedAt = startedAt;
        await manager.update(AiModelBudgetEntity, where, { ledger: row.ledger });
      }
    }
  }
  return seconds === null ? null : new Date(startedAt + seconds * 1000).toISOString();
}
