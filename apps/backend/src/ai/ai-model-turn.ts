import { createHash } from "crypto";
import { performance } from "perf_hooks";

import { dispatch } from "./ai-model-dispatch";
import { requestGeneration, validateBaseUrl } from "./ai-provider";
import { providerBindingHash, responsesRecoveryEnabled } from "./ai-responses";
import { aiCancellationError, currentAiRuntime, databaseConflictCode, withAiRuntime } from "./ai-runtime";
import { validateLlmConfiguration } from "./ai-validation";
import { AiError, type LlmConfiguration } from "./ai.types";
import { parseTurn } from "./model/adapters";
import { fitContext } from "./model/context";
import { journalText } from "./graph/transport";
import { currentNode } from "./graph/context";
import { maxContinuationMs, openContinuation, sealContinuation } from "./model/continuation";
import type { ModelOperation, Turn, TurnIdentity, TurnResult, TurnStore } from "./model/contracts";
import { ModelStream } from "./model/stream";
import { requestAccounting } from "./observability/accounting";
import { checkOutput, guardedText, observedModel, rejectCredential } from "./model/provider-evidence";
import { authorizeTurn, type ModelPolicy } from "./model/settings";
import { siteMaximum } from "./model/limits";
import { taskRequest, type BudgetRequest } from "./model/budget";

export type * from "./model/contracts";

const safeFailures = new Set([
  "DATABASE_CONFLICT",
  "DATABASE_CONFLICT_UNCERTAIN",
  "AI_BUDGET_EXCEEDED",
  "AI_CAPABILITY_REQUIRED",
  "AI_PRICE_UNKNOWN",
  "INVALID_SITE_MODEL_POLICY",
  "AI_REQUEST_EXCEEDS_BUDGET",
  "AI_JOB_REQUEST_LIMIT",
  "AI_BUSY",
  "AI_PAUSED",
  "AI_TOOL_LIMIT",
  "AI_TOOL_RESULT_LIMIT",
  "JOB_LEASE_LOST",
  "OPERATION_LEASE_LOST",
  "OPERATION_DEADLINE",
  "OPERATION_RENEWAL_FAILED",
  "WORKSPACE_CONFLICT",
  "SESSION_UNAVAILABLE",
  "JOB_CANCELLED",
  "PERMISSION_DENIED",
  "INVALID_BASE_URL",
  "INVALID_MAX_TOKENS",
  "INVALID_REASONING_BUDGET",
  "INVALID_DEEPSEEK_REASONING",
  "DEEPSEEK_MAX_OUTPUT_TOKENS",
  "LLM_NOT_CONFIGURED",
  "INVALID_MODEL_TURN",
  "INVALID_MODEL_ACTION",
  "INVALID_TOOL_CALL",
  "INVALID_PROVIDER_RESPONSE",
  "EMPTY_MODEL_OUTPUT",
  "MODEL_OUTPUT_INCOMPLETE",
  "CONTINUATION_UNAVAILABLE",
  "CONTINUATION_TOO_LARGE",
  "TOOL_RESULT_MISMATCH",
  "TURN_IDENTITY_CONFLICT",
  "PROVIDER_NETWORK_ERROR",
  "PROVIDER_RESPONSE_TOO_LARGE",
  "PRIVATE_ENDPOINT_BLOCKED",
  "PROVIDER_HTTP_ERROR",
  "PROVIDER_DATA_BLOCKED",
  "PROVIDER_MODEL_CHANGED",
  "PROVIDER_OUTPUT_LIMIT_EXCEEDED",
  "PROVIDER_REPORTED_ERROR",
  "PROVIDER_TIMEOUT",
  "RESPONSES_RECOVERY_UNSUPPORTED",
  "RESPONSE_RECOVERY_EXPIRED",
  "RESPONSE_RECOVERY_INTERRUPTED",
  "RESPONSE_PROVIDER_BINDING_CHANGED",
  "PROVIDER_RESULT_UNRECOVERABLE",
  "PROVIDER_ACKNOWLEDGEMENT_UNKNOWN",
  "PROVIDER_RETENTION_DENIED",
  "TURN_STORAGE_UNAVAILABLE"
]);

function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function turnDigest(
  turn: Turn,
  policy: ModelPolicy,
  op: Pick<ModelOperation, "sessionId" | "workspaceHead" | "limits">
) {
  return digest([
    op.sessionId,
    op.workspaceHead,
    op.limits,
    policy,
    { ...turn, operationId: undefined, signal: undefined }
  ]);
}

function settings(config: LlmConfiguration, turn: Turn, op: ModelOperation, key: Buffer) {
  validateBaseUrl(config.baseUrl);
  validateLlmConfiguration(config);
  if (!config.apiKey || !config.model) throw new AiError("LLM_NOT_CONFIGURED");
  if (turn.binding !== providerBindingHash(config) || turn.model !== config.model)
    throw new AiError("RESPONSE_PROVIDER_BINDING_CHANGED");
  if (
    turn.version !== 1 ||
    op.version !== 1 ||
    op.kind !== "model" ||
    turn.operationId !== op.id ||
    !op.id ||
    !turn.generationId ||
    !op.sessionId ||
    !op.leaseOwner ||
    !op.fence ||
    !Number.isSafeInteger(op.attempt) ||
    !/^[a-z0-9_.-]{1,32}$/i.test(turn.role) ||
    !/^[a-f0-9]{64}$/.test(op.workspaceHead) ||
    !["native", "action"].includes(turn.mode) ||
    !["chat", "responses", "anthropic"].includes(config.type) ||
    !Array.isArray(turn.tools) ||
    new Set(turn.tools.map(tool => tool.name)).size !== turn.tools.length ||
    ![op.limits.toolCalls, op.limits.argumentBytes, op.limits.resultBytes].every(n => Number.isSafeInteger(n) && n >= 0)
  )
    throw new AiError("INVALID_MODEL_TURN");
  if (!Number.isSafeInteger(turn.outputLimit) || turn.outputLimit < 1 || turn.outputLimit > (config.maxTokens ?? 16384))
    throw new AiError("INVALID_MAX_TOKENS");
  if (!op.limits.toolCalls && turn.tools.length) throw new AiError("AI_TOOL_LIMIT");
  const { provider, continuationMs } = turn.retention;
  if (
    !["none", "background"].includes(provider) ||
    !Number.isSafeInteger(continuationMs) ||
    continuationMs < 0 ||
    continuationMs > maxContinuationMs ||
    (turn.background && (provider !== "background" || !responsesRecoveryEnabled(config)))
  )
    throw new AiError("PROVIDER_RETENTION_DENIED");
  if ((turn.continuation || (turn.tools.length && turn.mode === "native")) && (!continuationMs || key?.length !== 32))
    throw new AiError("CONTINUATION_UNAVAILABLE");
  const selected = { ...config, reasoning: turn.reasoningBudget.trim(), maxTokens: turn.outputLimit };
  // Settings have a minimum of 512. A task can deliberately reserve a smaller reply.
  validateLlmConfiguration({ ...selected, maxTokens: Math.max(512, selected.maxTokens) });
  return selected;
}

export interface TurnOptions {
  policy: ModelPolicy;
  operation: ModelOperation;
  store: TurnStore;
  encryptionKey?: Buffer;
  /** Private display stream. Calls and action envelopes are withheld until durable collection. */
  onText?: (delta: string) => void;
}

/** Execute under the same admitted, owner-bound runtime as a job. Only the resolved result can contain calls. */
export async function modelTurn(config: LlmConfiguration, turn: Turn, options: TurnOptions): Promise<TurnResult> {
  const start = performance.now();
  const elapsed = () => Math.max(0, Math.round(performance.now() - start));
  let firstTextMs: number = null;
  const timing = () => ({ elapsedMs: elapsed(), firstTextMs });
  let usage: TurnResult["usage"] = null;
  let signal: AbortSignal;
  let timeout: AbortSignal;
  let budgetDeadline: number;
  let request: BudgetRequest;
  let recovering = false;
  let needsProposal = false;
  try {
    const { operation: op, store, encryptionKey } = options;
    const runtime = currentAiRuntime();
    if (
      !runtime?.checkActive ||
      !runtime.modelPolicy ||
      !runtime.reserveTools ||
      !runtime.admit ||
      !runtime.checkEndpoint ||
      !runtime.claimResponse ||
      !runtime.loadResponse ||
      !runtime.saveResponse ||
      !runtime.nextResponseAttempt ||
      !runtime.record ||
      runtime.ownerId !== op.ownerId ||
      runtime.jobId !== op.jobId
    )
      throw new AiError("TURN_STORAGE_UNAVAILABLE");
    const { policy } = options;
    if (!policy) throw new AiError("AI_CAPABILITY_REQUIRED");
    const requested = turn;
    const live = await runtime.modelPolicy(policy.task, policy.role);
    const authorized = authorizeTurn(config, turn, policy, live, op.limits.toolCalls > 1);
    turn = authorized.turn;
    const { limits, stream: streaming } = authorized;
    const selected = settings(config, turn, op, encryptionKey);
    budgetDeadline = policy.startedAt + limits.wallSeconds * 1000;
    if (
      !Number.isSafeInteger(budgetDeadline) ||
      budgetDeadline <= Date.now() ||
      !limits.turns ||
      !limits.sessions ||
      turn.outputLimit > limits.outputTokens ||
      (/^\d+$/.test(turn.reasoningBudget) && Number(turn.reasoningBudget) > limits.reasoningTokens) ||
      (!limits.reasoningTokens && turn.reasoningBudget && turn.reasoningBudget !== "none")
    )
      throw new AiError("AI_BUDGET_EXCEEDED");
    if (turn.tools.length && !limits.toolCalls) throw new AiError("AI_TOOL_LIMIT");
    const remaining = Math.min(Date.parse(op.deadline) - Date.now(), budgetDeadline - Date.now(), 1800000);
    if (!(remaining > 0)) throw new AiError("PROVIDER_TIMEOUT");
    timeout = AbortSignal.timeout(remaining);
    signal = AbortSignal.any([turn.signal, timeout, ...(runtime.signal ? [runtime.signal] : [])]);
    const active = () => {
      if (signal.aborted) throw timeout.aborted ? new AiError("PROVIDER_TIMEOUT") : aiCancellationError(signal);
    };
    active();
    await runtime.checkActive();
    const identity: TurnIdentity = {
      ...op,
      generationId: turn.generationId,
      binding: turn.binding,
      role: turn.role,
      inputDigest: turnDigest(requested, policy, op),
      prior: turn.continuation
    };
    const stored = await store.begin(identity);
    active();
    if (stored) {
      rejectCredential(stored, config.apiKey);
      return stored;
    }
    const prior = turn.continuation
      ? openContinuation(encryptionKey, turn, op, await store.read(identity, turn.continuation))
      : undefined;
    const { body, history, units, summaries, context, fitted } = fitContext(selected, turn, op, prior, limits.tokens, {
      stream: streaming,
      storeFalse: config.type === "chat" && authorized.retention !== "background"
    });
    turn = fitted;
    selected.maxTokens = turn.outputLimit;
    const emit = (text: string) => {
      active();
      if (text) {
        firstTextMs ??= elapsed();
        options.onText?.(text);
      }
    };
    const guard = guardedText(config.apiKey, emit);
    const stream = new ModelStream(config.type, delta => {
      if (turn.mode === "native") guard.write(delta);
    });
    const reserve = turn.outputLimit + context.requestBytes + 128;
    if (reserve > limits.tokens || reserve > siteMaximum("LLMOJ_AI_AGENT_MAX_CONTEXT"))
      throw new AiError("AI_BUDGET_EXCEEDED");
    request = {
      ownerId: op.ownerId,
      jobId: op.jobId,
      sessionId: op.sessionId,
      generationId: turn.generationId,
      policy: { ...policy, limits },
      recheck: async () => {
        const current = await runtime.modelPolicy(policy.task, policy.role);
        const fresh = authorizeTurn(config, requested, policy, current, op.limits.toolCalls > 1);
        if (
          fresh.turn.mode !== turn.mode ||
          fresh.stream !== streaming ||
          fresh.turn.reasoningBudget !== turn.reasoningBudget
        )
          throw new AiError("AI_CAPABILITY_REQUIRED");
        if (digest(fresh.limits) !== digest(limits)) throw new AiError("AI_BUDGET_EXCEEDED");
      },
      ...(turn.proposal && { author: true as const }),
      output: turn.outputLimit
    };
    active();
    // Scope the journal by the operation, never by a mutable request, endpoint, model or lease.
    let price: import("./ai-runtime").AiRequestMetadata["price"];
    const data = await taskRequest.run(request, () =>
      withAiRuntime({ ...runtime, signal }, () =>
        dispatch.run(
          {
            operationKey: currentNode()?.operation.logicalKey ?? digest(["turn", 1, op.ownerId, op.jobId, op.id]),
            stageId: op.id,
            model: selected.model,
            generationId: turn.generationId,
            bindIdentity: async checkpoint => {
              recovering = !!checkpoint.responseId;
              price = checkpoint.pricing?.price ?? null;
              if (checkpoint.generationId !== turn.generationId || checkpoint.stageId !== op.id)
                throw new AiError("TURN_IDENTITY_CONFLICT");
              if (checkpoint.responseId && !turn.background) throw new AiError("PROVIDER_RETENTION_DENIED");
              active();
            }
          },
          () =>
            journalText(() =>
              requestGeneration(selected, body, reserve, {
                stream,
                background: !!turn.background,
                continuation: !!(prior || (turn.tools.length && turn.mode === "native"))
              })
            )
        )
      )
    );
    needsProposal = !turn.background;
    if (data?.usage)
      usage = requestAccounting(data, {
        price,
        target: "llm",
        provider: selected.type,
        model: selected.model,
        host: new URL(selected.baseUrl).hostname,
        operation: "generate"
      });
    active();
    observedModel(data, policy.proof?.observed);
    checkOutput(data, selected.type, turn.outputLimit);
    const { text, calls, state } = parseTurn(selected, turn, op, data, history);
    guard.finish();
    if (calls.length) {
      if (calls.length > limits.toolCalls) throw new AiError("AI_TOOL_LIMIT");
      await runtime.reserveTools(request, calls.length);
    }
    const submitted =
      turn.proposal && calls.length === 1 && ["submit_artifacts", "request_review"].includes(calls[0].name);
    const sealed = !submitted && state && sealContinuation(encryptionKey, turn, op, { ...state, units, summaries });
    if (firstTextMs == null && text) emit(text);
    await runtime.checkActive();
    active();
    const result: TurnResult = {
      context,
      status: calls.length ? "tool" : "complete",
      calls,
      mode: turn.mode,
      retention: {
        provider: turn.background ? "background" : "none",
        continuationMs: sealed ? turn.retention.continuationMs : 0
      },
      ...(text ? { text } : {}),
      usage,
      timing: timing()
    };
    needsProposal = false;
    let continuation: TurnResult["continuation"];
    try {
      continuation = await store.commit(identity, result, sealed);
    } catch (error) {
      if (turn.background || !databaseConflictCode(error, true)) throw error;
      // The proposal may have committed before advancing the operation failed.
      // Recover only through the same fenced read used on restart.
      const draft = await store.begin(identity).catch(() => undefined);
      if (draft === null) throw new AiError("PROVIDER_RESULT_UNRECOVERABLE");
      if (!draft) throw new AiError("DATABASE_CONFLICT_UNCERTAIN");
      active();
      rejectCredential(draft, config.apiKey);
      return draft;
    }
    active();
    if (!!continuation !== !!sealed) throw new AiError("TURN_STORAGE_UNAVAILABLE");
    return continuation ? { ...result, continuation } : result;
  } catch (error) {
    if (
      error instanceof AiError &&
      ["PROVIDER_ACKNOWLEDGEMENT_UNKNOWN", "PROVIDER_RESULT_UNRECOVERABLE"].includes(error.code)
    )
      return { status: "error", calls: [], usage, errorCode: error.code, timing: timing() };
    const sent = recovering || !!request?.sent;
    const conflict =
      databaseConflictCode(error, sent) ?? (signal?.aborted && databaseConflictCode(signal.reason, sent));
    if (conflict) {
      const errorCode = needsProposal ? "PROVIDER_RESULT_UNRECOVERABLE" : conflict;
      return { status: "error", calls: [], usage, errorCode, timing: timing() };
    }
    if (error instanceof AiError && ["PROVIDER_MODEL_CHANGED", "PROVIDER_OUTPUT_LIMIT_EXCEEDED"].includes(error.code)) {
      const proof = options.policy?.proof;
      if (proof)
        await currentAiRuntime()
          ?.invalidateProof?.(proof.binding, proof.id)
          .catch(() => undefined);
    }
    if (!signal?.aborted && error instanceof AiError && error.providerDiagnostics?.httpStatus === 429)
      return {
        status: "error",
        calls: [],
        usage,
        errorCode: "PROVIDER_RATE_LIMITED",
        ...(error.retryAfterSeconds != null && { retryAfterSeconds: error.retryAfterSeconds }),
        timing: timing()
      };
    const aborted = signal?.aborted ? aiCancellationError(signal).code : null;
    const code = signal?.aborted
      ? timeout.aborted
        ? Date.now() >= budgetDeadline
          ? "AI_BUDGET_EXCEEDED"
          : "PROVIDER_TIMEOUT"
        : safeFailures.has(aborted)
          ? aborted
          : "MODEL_TURN_FAILED"
      : error instanceof AiError && safeFailures.has(error.code)
        ? error.code
        : "MODEL_TURN_FAILED";
    const status = code === "MODEL_OUTPUT_INCOMPLETE" ? "incomplete" : "error";
    return { status, calls: [], usage, errorCode: code, timing: timing() };
  }
}
