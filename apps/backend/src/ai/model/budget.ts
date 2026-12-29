import { AsyncLocalStorage } from "async_hooks";

import type { EntityManager } from "typeorm";

import { effectiveLimits, quote, type TaskClass, type TaskLimits } from "./limits";
import type { ModelPolicy } from "./settings";

import { afterPrimary } from "../../database/primary-key";
import { AiReservationEntity } from "../ai-reservation.entity";
import { AiModelBudgetEntity } from "../ai-model-budget.entity";
import type { AiRequestMetadata, AiUsageRecord } from "../ai-runtime";
import { AiError } from "../ai.types";

export interface BudgetRequest {
  ownerId: number;
  jobId: string;
  sessionId: string;
  generationId: string;
  policy: Pick<ModelPolicy, "task" | "limits" | "currency" | "startedAt" | "jobOutputTokens">;
  output: number;
  searchCredits?: number;
  author?: true;
  sent?: boolean;
  recheck?: () => Promise<void>;
}
export const taskRequest = new AsyncLocalStorage<BudgetRequest>();

interface Entry {
  generationId: string;
  sessionId: string;
  workflow?: true;
  target: "llm" | "search";
  model?: string;
  priceTableVersion?: string | null;
  proposalHold?: string;
  reservedTokens: number;
  reservedOutput?: number;
  reservedCost: number | null;
  reportedTokens: number;
  reportedOutput?: number;
  reportedCost: number | null;
  confirmed: boolean;
  tools?: number;
}
export interface BudgetLedger {
  version: 1;
  task: TaskClass;
  limits: TaskLimits;
  currency: string | null;
  startedAt: number;
  jobOutputTokens?: number;
  entries: Entry[];
}

// Keep the public budget error code. Only this fixed detail identifies a missed deadline.
export const attemptDeadline = "attempt deadline";

function exhausted(): never {
  throw new AiError("AI_BUDGET_EXCEEDED");
}

export function budgetTotals(ledger: BudgetLedger) {
  const rows = ledger.entries;
  const turns = rows.filter(row => row.target === "llm").length;
  // Ordinary graph calls use the job as a placeholder. Contract extraction still costs a
  // turn, but opens no extra session alongside the protocol authors.
  const sessions = Math.max(
    rows.length ? 1 : 0,
    new Set(rows.filter(row => !row.workflow).map(row => row.sessionId)).size
  );
  const toolCalls = rows.reduce((n, row) => n + (row.tools ?? 0), 0);
  const tokens = rows.reduce(
    (n, row) => n + (row.confirmed ? row.reportedTokens : Math.max(row.reservedTokens, row.reportedTokens)),
    0
  );
  const amount = (row: Entry) => row.reportedCost ?? row.reservedCost;
  const output = rows.reduce((n, row) => {
    if (row.target !== "llm") return n;
    const reported = row.reportedOutput ?? row.reportedTokens;
    return n + (row.confirmed ? reported : Math.max(row.reservedOutput ?? row.reservedTokens, reported));
  }, 0);
  const cost = rows.every(row => amount(row) != null) ? rows.reduce((sum, row) => sum + amount(row), 0) : null;
  return {
    turns,
    toolCalls,
    sessions,
    tokens,
    output,
    cost,
    deadline: ledger.startedAt + ledger.limits.wallSeconds * 1000
  };
}

function check(ledger: BudgetLedger) {
  const totals = budgetTotals(ledger);
  const { limits } = ledger;
  if (Date.now() >= totals.deadline) throw new AiError("AI_BUDGET_EXCEEDED", attemptDeadline);
  if (
    !Number.isSafeInteger(totals.deadline) ||
    totals.turns > limits.turns ||
    totals.toolCalls > limits.toolCalls ||
    totals.sessions > limits.sessions ||
    totals.tokens > limits.tokens ||
    (ledger.jobOutputTokens != null && totals.output > ledger.jobOutputTokens) ||
    (limits.cost != null && (totals.cost == null || totals.cost > limits.cost))
  )
    exhausted();
}

// Only provisional entries can be refunded here. A dispatched or uncertain
// generation has already exchanged its hold under this same owner lock.
export async function dropHolds(
  manager: EntityManager,
  ownerId: number,
  jobId: string,
  match: (id: string, generation: string) => boolean
) {
  const prior = await manager.findOneBy(AiModelBudgetEntity, { ownerId, jobId });
  if (!prior) return;
  const { ledger } = prior;
  const removed = ledger.entries.filter(row => row.proposalHold && match(row.proposalHold, row.generationId));
  if (!removed.length) return;
  for (const row of removed)
    // eslint-disable-next-line no-await-in-loop -- All holds in one owner transaction.
    await manager.delete(AiReservationEntity, { id: row.proposalHold, ...afterPrimary(manager, { ownerId, jobId }) });
  ledger.entries = ledger.entries.filter(row => !removed.includes(row));
  await manager.update(AiModelBudgetEntity, { ownerId, jobId }, { ledger });
}

/** Called under the same owner lock as the rolling quota. The transport may run only after both inserts commit. */
export async function reserveTask(
  manager: EntityManager,
  ownerId: number,
  jobId: string,
  metadata: AiRequestMetadata,
  request: BudgetRequest,
  jobRequests?: number,
  proposalHold?: string
) {
  const { policy, sessionId, generationId, output, searchCredits } = request;
  const tokens = metadata.reserveTokens ?? 0;
  if (
    !jobId ||
    request.jobId !== jobId ||
    request.ownerId !== ownerId ||
    !sessionId ||
    !generationId ||
    (metadata.target === "llm" && generationId !== metadata.generationId) ||
    !Number.isSafeInteger(tokens) ||
    !Number.isSafeInteger(output) ||
    output < 0 ||
    tokens < output ||
    (metadata.target === "search" && !(searchCredits > 0 && Number.isFinite(searchCredits)))
  )
    exhausted();
  const repository = manager.getRepository(AiModelBudgetEntity);
  const prior = await repository.findOneBy({ jobId, ownerId });
  const ledger: BudgetLedger = prior?.ledger ?? {
    version: 1,
    task: policy.task,
    limits: policy.limits,
    currency: policy.currency,
    startedAt: policy.startedAt,
    entries: []
  };
  if (
    ledger.version !== 1 ||
    ledger.task !== policy.task ||
    policy.startedAt > Date.now() ||
    ledger.entries.some(row => row.generationId === generationId)
  )
    exhausted();
  ledger.limits = effectiveLimits(ledger.task, ledger.limits, policy.limits);
  ledger.startedAt = Math.min(ledger.startedAt, policy.startedAt);
  if (policy.jobOutputTokens != null) {
    if (!Number.isSafeInteger(policy.jobOutputTokens) || policy.jobOutputTokens < 0) exhausted();
    ledger.jobOutputTokens = Math.min(ledger.jobOutputTokens ?? Infinity, policy.jobOutputTokens);
  }
  const price = quote(metadata.provider, metadata.model, tokens - output, output, searchCredits, metadata.price);
  if (
    ledger.limits.cost != null &&
    (!price || price.currency !== ledger.currency || policy.currency !== ledger.currency)
  )
    throw new AiError("AI_PRICE_UNKNOWN");
  if (jobRequests && ledger.entries.length >= jobRequests) throw new AiError("AI_JOB_REQUEST_LIMIT");
  if (output > ledger.limits.outputTokens || ledger.entries.length >= ledger.limits.turns + ledger.limits.toolCalls)
    exhausted();
  ledger.entries.push({
    generationId,
    sessionId,
    ...(sessionId === jobId && { workflow: true as const }),
    target: metadata.target,
    model: metadata.model,
    priceTableVersion: price?.date ?? null,
    ...(proposalHold && { proposalHold, tools: 1 }),
    reservedTokens: tokens,
    reservedOutput: output,
    reservedCost: price?.currency === ledger.currency ? price.cost : null,
    reportedTokens: 0,
    reportedOutput: 0,
    reportedCost: null,
    confirmed: false,
    ...(metadata.target === "search" ? { tools: 1 } : {})
  });
  check(ledger);
  if (prior) await repository.update({ jobId }, { ledger });
  else await repository.insert({ jobId, ownerId, ledger });
}

/** Settlement sees the usage deltas and the cumulative snapshot in the metering transaction. */
export async function settleTask(
  manager: EntityManager,
  ownerId: number,
  jobId: string,
  record: AiUsageRecord,
  confirmed: boolean,
  unsent: boolean
) {
  const request = taskRequest.getStore();
  if (!jobId || (!request && record.operation !== "responses.cancel")) return;
  if (record.target === "search" && !["search", "tools/call"].includes(record.operation)) return;
  const repository = manager.getRepository(AiModelBudgetEntity);
  const row = await repository.findOneBy({ jobId, ownerId });
  const ledger = row?.ledger;
  const entry = ledger?.entries.find(e => e.generationId === (request?.generationId ?? record.generationId));
  if (!entry) return;
  if (unsent) ledger.entries.splice(ledger.entries.indexOf(entry), 1);
  else {
    entry.reportedOutput = (entry.reportedOutput ?? entry.reportedTokens) + Number(record.outputTokens ?? 0);
    entry.reportedTokens += Number(record.inputTokens ?? 0) + Number(record.outputTokens ?? 0);
    entry.confirmed ||= confirmed;
    const a = record.accounting;
    const priced =
      entry.target === "search" || (entry.model === record.model && entry.priceTableVersion === a?.priceTableVersion);
    if (priced && confirmed && a?.complete && a.terminal && a.currency === ledger.currency && a.cost != null) {
      const consistent = entry.target === "search" || a.normalized.input + a.normalized.output >= entry.reportedTokens;
      entry.reportedCost = consistent ? Math.max(a.cost, entry.reportedCost ?? 0) : null;
    }
  }
  await repository.update({ jobId }, { ledger });
}

export async function reserveTools(manager: EntityManager, request: BudgetRequest, count: number) {
  const { jobId, ownerId, generationId, policy } = request;
  const repository = manager.getRepository(AiModelBudgetEntity);
  const ledger = (await repository.findOneBy({ jobId, ownerId }))?.ledger;
  const entry = ledger?.entries.find(row => row.generationId === generationId);
  if (!entry || !Number.isSafeInteger(count) || count < 1 || (entry.tools != null && entry.tools !== count))
    exhausted();
  entry.tools = count;
  ledger.limits = effectiveLimits(ledger.task, ledger.limits, policy.limits);
  check(ledger);
  await repository.update({ jobId }, { ledger });
}
