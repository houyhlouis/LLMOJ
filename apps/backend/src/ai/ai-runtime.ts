import { AsyncLocalStorage } from "async_hooks";
import { createHash } from "crypto";

import { prices, usageSnapshot, requestAccounting, type Accounting } from "./observability/accounting";
import { measure } from "./observability/trace";
import { AiError } from "./ai.types";
import type { ProviderResponse } from "./ai-provider";

import { conflictPlace, isDuplicateEntry, isTransactionConflict } from "../database/transaction-retry";
import { logger } from "../logger";

/** MariaDB advisory locks are server-wide, so isolate independent application databases. */
export function aiWorkerLockName(database?: unknown): string {
  const name = typeof database === "string" && database ? database : "default";
  return `hyhoj_ai_worker:${createHash("sha256").update(name).digest("hex").slice(0, 48)}`;
}

export interface AiRequestMetadata {
  target: "llm" | "search";
  provider: string;
  host: string;
  model?: string;
  /** Snapshot from generation intent. An unpriced historical handle stays unpriced. */
  price?: ReturnType<typeof prices>;
  operation: string;
  /** The most tokens a billable request can use: its output limit plus an upper estimate of its input. */
  reserveTokens?: number;
  /** What the request is for, fixed when it is sent (review Part IV, W01) */
  purpose?: string;
  /** The logical generation it belongs to: a generation and its recovery polls share it */
  generationId?: string;
  /** Persisted ordinal within the logical generation, including recovery polls. */
  requestAttempt?: number;
  stageId?: string;
  /** Internal credential/account binding; never stored in usage rows or returned by APIs. */
  accountBinding?: string;
  /** Internal journal identity for a recoverable background POST. */
  backgroundRequestHash?: string;
}
/** Model generations and searches; polls, model listings and MCP handshakes aren't billed by providers. */
export function isBillableRequest(metadata: Pick<AiRequestMetadata, "target" | "operation">): boolean {
  return metadata.target === "llm"
    ? metadata.operation === "generate"
    : ["search", "tools/call"].includes(metadata.operation);
}
/** An upper estimate of a prompt's tokens: English averages about four characters a token, CJK about one. */
export function estimateTokens(text: string): number {
  let ascii = 0;
  let other = 0;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code < 128) ascii++;
    // A surrogate pair is one character.
    else if (code < 0xdc00 || code > 0xdfff) other++;
  }
  return Math.ceil(ascii / 3) + other;
}
/** Generous for one image at the resolutions providers accept. */
export const IMAGE_TOKEN_ESTIMATE = 4096;
export interface AiAdmission {
  reservationId?: string;
  release(): void;
}
export interface AiUsageRecord extends Omit<AiRequestMetadata, "reserveTokens"> {
  accounting?: Accounting;
  diagnostics?: AiError["providerDiagnostics"];
  success: boolean;
  errorCode: string | null;
  elapsedMs: number;
  inputTokens: number | null;
  outputTokens: number | null;
  cachedTokens: number | null;
  reasoningTokens: number | null;
  searchCredits: number | null;
  usageReported: boolean;
  responseId?: string;
  /** A background response still being generated; its usage arrives with the poll that completes it. */
  pendingResponseId?: string;
  /** Internal observation: a terminal model response, distinct from interim usage snapshots. */
  completedResponse?: boolean;
}
export interface AiResponseCheckpoint {
  responseId: string;
  createdAt: number;
  generationId?: string;
  purpose?: string;
  requestAttempts?: number;
  stageId?: string;
  bindingHash?: string;
  pricing?: { model: string; price: AiRequestMetadata["price"] };
  lifecycle?: "prepared" | "dispatching" | "pending" | "terminal" | "legacy";
  terminalStatus?: string;
}
export interface RetainedStageUsage {
  generations: number;
  searches: number;
  polls: number;
  input: number | null;
  cachedInput: number | null;
  output: number | null;
}
export interface AiRuntimeContext {
  modelPolicy?: (
    task: import("./model/limits").TaskClass,
    role: import("./model/settings").Role
  ) => Promise<import("./model/settings").ModelPolicy>;
  retention?: () => Promise<import("./model/settings").Retention>;
  invalidateProof?: (binding: string, proofId: string) => Promise<void>;
  reserveAuthors?: (
    run: import("./operation/job-lock").JobRun,
    requests: import("./model/author-wave").AuthorReservation[]
  ) => Promise<() => Promise<void>>;
  reserveTools?: (request: import("./model/budget").BudgetRequest, count: number) => Promise<void>;
  recoverStageUsage?: (stageId: string) => Promise<RetainedStageUsage | undefined>;
  ownerId: number;
  jobId?: string;
  runToken?: string;
  signal?: AbortSignal;
  /** Whether the owner may reach private and local provider addresses not listed in HYHOJ_AI_PRIVATE_HOSTS. */
  allowPrivateNetwork?: () => Promise<boolean>;
  /**
   * Throws if the owner may not send a request to `url`, whose resolved addresses are private or local if
   * `privateDestination`; see AiEndpointPolicyService. Replaces allowPrivateNetwork when given.
   */
  checkEndpoint?: (url: URL, privateDestination: boolean) => Promise<void>;
  /** Site pause, budgets and concurrency, checked before every provider request; see AiAdmissionService. */
  admit?: (metadata: AiRequestMetadata) => Promise<AiAdmission>;
  record: (record: AiUsageRecord, reservationId?: string) => Promise<void>;
  /** What a request sent now is for, unless withAiPurpose says (a job: its current step's purpose) */
  purpose?: () => string | undefined;
  stageId?: () => string | undefined;
  checkActive?: () => Promise<void>;
  /** Order the synchronous handoff to HTTP against a job cancellation. Never await the response here. */
  startProviderRequest?: (start: () => void) => Promise<void>;
  onRequestSent?: () => void;
  loadResponse?: (requestHash: string) => Promise<AiResponseCheckpoint | null>;
  claimResponse?: (
    requestHash: string,
    value: AiResponseCheckpoint
  ) => Promise<{ checkpoint: AiResponseCheckpoint; created: boolean }>;
  saveResponse?: (requestHash: string, value: AiResponseCheckpoint) => Promise<void>;
  nextResponseAttempt?: (requestHash: string) => Promise<number>;
}
const runtime = new AsyncLocalStorage<AiRuntimeContext>();
export function withAiRuntime<T>(context: AiRuntimeContext, work: () => Promise<T>): Promise<T> {
  return runtime.run(context, work);
}
/**
 * What the model requests made inside `work` are for (review Part IV, W01): fixed when each request is sent, so two
 * requests running at once, or a request recorded just before its job fails, are attributed to what they were for, not
 * to the job's step when they are recorded.
 */
const purposes = new AsyncLocalStorage<string>();
export function withAiPurpose<T>(purpose: string, work: () => Promise<T>): Promise<T> {
  return purposes.run(purpose, work);
}
export function currentAiPurpose(): string | undefined {
  return purposes.getStore() ?? runtime.getStore()?.purpose?.();
}
export function currentAiRuntime() {
  return runtime.getStore();
}

/** Only fixed SQL labels and our own call site can cross the worker's error boundary. */
export function databaseConflictCode(error: unknown, sent: boolean, jobId = currentAiRuntime()?.jobId) {
  const result = sent ? "DATABASE_CONFLICT_UNCERTAIN" : "DATABASE_CONFLICT";
  if (error instanceof AiError && error.code === "DATABASE_CONFLICT_UNCERTAIN") return error.code;
  if (error instanceof AiError && error.code === "DATABASE_CONFLICT") return result;
  if (!isTransactionConflict(error) && !isDuplicateEntry(error)) return undefined;
  const failure = error as { query?: string; driverError?: { errno?: number }; errno?: number };
  const errno = failure.driverError?.errno ?? failure.errno;
  const code = [1020, 1062, 1205, 1213].includes(errno) ? errno : "conflict";
  const sql = typeof failure.query === "string" ? failure.query : "";
  const verb = /^(SELECT|UPDATE|INSERT|DELETE|COMMIT)\b/i.exec(sql)?.[1] ?? "transaction";
  const table =
    /\b(?:FROM|UPDATE|INTO)\s+`?(ai_(?:job|operation|operation_dependency|session|artifact|response_checkpoint|model_budget|reservation|usage|job_event|execution|verification_receipt|observation)|judge_job|file_pin|file|user)\b/i.exec(
      sql
    )?.[1];
  logger.error(
    `AI database conflict (${code}) for ${jobId ?? "request"} at ${conflictPlace(error) ?? "worker"} [${verb} ${table ?? "unknown"}]`
  );
  return result;
}

/** Convert refresh failures at their source. A generic abort supplied by a caller
 * remains an explicit cancellation, while database failures can never become one. */
export function renewalError(error: unknown, sent = false) {
  return error instanceof AiError
    ? error
    : new AiError(databaseConflictCode(error, sent) ?? "OPERATION_RENEWAL_FAILED");
}
export function aiCancellationError(signal: AbortSignal): AiError {
  const { reason } = signal;
  if (reason instanceof AiError) return reason;
  if (reason instanceof Error && reason.name === "TimeoutError") return new AiError("OPERATION_DEADLINE");
  return new AiError("JOB_CANCELLED");
}
/** Race only read-only waits; side-effecting operations must finish their own cleanup. */
export function awaitAiActive<T>(work: Promise<T>, signal = currentAiRuntime()?.signal): Promise<T> {
  if (!signal) return work;
  return new Promise((resolve, reject) => {
    const abort = () => reject(aiCancellationError(signal));
    signal.addEventListener("abort", abort, { once: true });
    const finish = () => signal.removeEventListener("abort", abort);
    work.then(
      value => {
        finish();
        resolve(value);
      },
      error => {
        finish();
        reject(error);
      }
    );
    if (signal.aborted) {
      finish();
      abort();
    }
  });
}
export async function waitForAiDelay(milliseconds: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout>;
  try {
    await awaitAiActive(
      new Promise<void>(resolve => {
        timer = setTimeout(resolve, milliseconds);
      })
    );
  } finally {
    clearTimeout(timer);
  }
}
/** Poll snapshots are differenced in the owner transaction before settlement. */
export function extractUsage(data: ProviderResponse, provider: string) {
  const { reported: raw, normalized } = usageSnapshot(data, provider);
  const values = {
    inputTokens: normalized.input,
    outputTokens: normalized.output,
    cachedTokens: normalized.read,
    reasoningTokens: normalized.reasoning,
    searchCredits: normalized.credits
  };
  return {
    ...values,
    usageReported:
      Object.values(values).some(value => value !== null) ||
      (provider === "anthropic" && (raw.cache_creation_input_tokens != null || raw.input_tokens != null))
  };
}
function responseFailure(data: ProviderResponse): string | null {
  if (data?.error || data?.result?.isError) return "PROVIDER_REPORTED_ERROR";
  if (data?.status === "failed" || data?.status === "cancelled") return "MODEL_OUTPUT_INCOMPLETE";
  if (
    data?.status === "incomplete" ||
    data?.stop_reason === "max_tokens" ||
    data?.choices?.[0]?.finish_reason === "length"
  )
    return "MODEL_OUTPUT_TRUNCATED";
  return null;
}
export async function meterProviderRequest<T extends { data: ProviderResponse }>(
  metadata: AiRequestMetadata | undefined,
  work: (onSent: () => void) => Promise<T>
): Promise<T> {
  const context = runtime.getStore();
  if (!context || !metadata) return await work(() => undefined);
  const captured = {
    ...metadata,
    ...(metadata.target === "search" && { price: prices("") }),
    purpose: (metadata.purpose === undefined ? currentAiPurpose() : metadata.purpose)?.slice(0, 20),
    stageId: metadata.stageId === undefined ? context.stageId?.() : metadata.stageId
  };
  await context.checkActive?.();
  const admission = await measure(
    "providerAdmission",
    { cause: "provider" },
    async () => await context.admit?.(captured)
  );
  // Polls and cancellations can settle an earlier generation. MCP setup
  // and model discovery have no charge to recover.
  const billable = isBillableRequest(metadata);
  const settlesGeneration =
    metadata.target === "llm" && ["responses.poll", "responses.cancel"].includes(metadata.operation);
  let sent = false;
  const onSent = () => {
    if (!billable && !settlesGeneration) return;
    sent = true;
    context.onRequestSent?.();
  };
  try {
    const request = { ...captured };
    delete request.reserveTokens;
    delete request.price;
    const start = Date.now();
    let result: T;
    let failure: unknown;
    try {
      const kind =
        metadata.target === "search"
          ? billable
            ? "searchCall"
            : "searchSetup"
          : metadata.operation === "responses.poll"
            ? "poll"
            : metadata.operation === "responses.cancel"
              ? "cancel"
              : "post";
      result = await measure(
        kind,
        {
          ...(metadata.generationId ? { logicalId: metadata.generationId } : {}),
          ...(metadata.target === "search" ? { role: metadata.operation } : {}),
          ...(metadata.requestAttempt ? { attempt: metadata.requestAttempt } : {})
        },
        async span => {
          const reply = await work(onSent);
          if (!sent) onSent();
          if (span && responseFailure(reply?.data)) span.outcome = "error";
          return reply;
        }
      );
    } catch (error) {
      failure = error;
    }
    const errorCode = failure
      ? failure instanceof AiError
        ? (databaseConflictCode(failure, sent) ?? failure.code)
        : "PROVIDER_NETWORK_ERROR"
      : metadata.operation === "responses.cancel" && result?.data?.status === "cancelled"
        ? null
        : responseFailure(result?.data);
    const response = result?.data;
    const responseObject =
      metadata.provider === "responses" &&
      typeof response?.id === "string" &&
      /^[A-Za-z0-9_-]{1,255}$/.test(response.id) &&
      (response?.object === "response" || !!metadata.backgroundRequestHash);
    await context.record(
      {
        ...request,
        model: (metadata.model || "").slice(0, 200),
        success: !errorCode,
        errorCode,
        ...(failure instanceof AiError && failure.providerDiagnostics
          ? { diagnostics: failure.providerDiagnostics }
          : {}),
        elapsedMs: Math.max(0, Date.now() - start),
        ...extractUsage(response, metadata.provider),
        accounting: requestAccounting(response, captured),
        completedResponse: responseObject
          ? ["completed", "incomplete", "failed", "cancelled"].includes(response.status)
          : !["queued", "in_progress"].includes(response?.status),
        responseId: responseObject ? response.id : undefined,
        pendingResponseId:
          responseObject && ["queued", "in_progress"].includes(response.status) ? response.id : undefined
      },
      admission?.reservationId
    );
    if (failure) throw failure;
    return result;
  } catch (error) {
    // Settlement can fail for a sent request or for a local preflight refusal.
    if (sent && databaseConflictCode(error, true)) throw new AiError("DATABASE_CONFLICT_UNCERTAIN");
    throw error;
  } finally {
    admission?.release();
  }
}
