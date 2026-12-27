import { createHash, randomUUID } from "crypto";

import { measure } from "./observability/trace";
import { prices } from "./observability/accounting";
import { AiResponseCheckpoint, currentAiPurpose, currentAiRuntime, waitForAiDelay } from "./ai-runtime";
import { AiError, LlmConfiguration } from "./ai.types";
import type { ProviderResponse } from "./ai-provider";
import { currentModelDispatch } from "./ai-model-dispatch";
import { stricterRetention, requireRetention } from "./model/retention";

/** Known capability, not inferred from an endpoint merely accepting the Responses wire format. */
export function responsesRecoveryEnabled(config: LlmConfiguration): boolean {
  if (config.type !== "responses" || config.responsesRecovery === "off") return false;
  const { hostname } = new URL(config.baseUrl);
  if (hostname === "api.deepseek.com") {
    if (config.responsesRecovery === "background") throw new AiError("RESPONSES_RECOVERY_UNSUPPORTED");
    return false;
  }
  return config.responsesRecovery === "background" || hostname === "api.openai.com";
}
export function providerBindingHash(config: LlmConfiguration): string {
  return createHash("sha256")
    .update(JSON.stringify([config.type, config.baseUrl, config.apiKey]))
    .digest("hex");
}

export async function recoverableResponse(
  config: LlmConfiguration,
  body: Record<string, unknown>,
  request: (
    suffix: string,
    body: Record<string, unknown> | undefined,
    operation: string,
    identity?: {
      generationId?: string;
      purpose?: string;
      stageId?: string;
      accountBinding?: string;
      backgroundRequestHash?: string;
      model?: string;
      price?: ReturnType<typeof prices>;
      requestAttempt: number;
    }
  ) => Promise<ProviderResponse>,
  options: {
    pollMs?: number;
    recoveryWindowMs?: number;
    timeoutMs?: number;
    background?: boolean;
    continuation?: boolean;
    postStarted?: () => boolean;
    reportUnknown?: boolean;
    probeBackground?: (step: "background" | "retrieval" | "cancellation", ok: boolean) => void;
  } = {}
) {
  const context = currentAiRuntime();
  const retention = stricterRetention((await context?.retention?.()) ?? "background");
  requireRetention(body, retention, options.background !== false, options.continuation);
  const purpose = currentAiPurpose()?.slice(0, 20);
  const dispatch = currentModelDispatch();
  const stageId = dispatch?.stageId ?? context?.stageId?.();
  // Include a one-way key binding so credential rotation cannot reuse another account's handle.
  const requestHash =
    dispatch?.operationKey ||
    createHash("sha256")
      .update(JSON.stringify({ baseUrl: config.baseUrl, key: config.apiKey, body }))
      .digest("hex");
  if (config.type === "responses" || (config.type === "chat" && retention !== "background"))
    body = { ...body, store: false };
  let checkpoint = await context?.loadResponse?.(requestHash);
  if (dispatch?.requiredGenerationId && checkpoint?.generationId !== dispatch.requiredGenerationId)
    throw new AiError(
      "AI_PLAN_REPAIR_EXHAUSTED",
      "The original field-repair request cannot be recovered under this configuration"
    );
  let fresh = !checkpoint;
  const pricing = () => ({ model: config.model, price: prices(`${config.type}/${config.model}`) });
  if (!checkpoint) {
    checkpoint = {
      responseId: "",
      createdAt: Date.now(),
      generationId: dispatch?.generationId || randomUUID(),
      purpose,
      requestAttempts: 0,
      stageId,
      bindingHash: providerBindingHash(config),
      pricing: pricing(),
      lifecycle: "dispatching"
    };
    // Write intent before a request can leave the process. No request/response text is retained.
    if (context?.claimResponse) {
      const claim = await context.claimResponse(requestHash, checkpoint);
      checkpoint = claim.checkpoint;
      fresh = claim.created;
    } else await context?.saveResponse?.(requestHash, checkpoint);
  }
  if (dispatch?.operationKey && checkpoint.bindingHash !== providerBindingHash(config))
    throw new AiError("RESPONSE_PROVIDER_BINDING_CHANGED");
  const background = !!checkpoint.responseId || options.background !== false;
  if (checkpoint.lifecycle === "prepared" && !checkpoint.responseId) {
    // Only a proven-unsent attempt may take a new price. Bind accounting to the winning claim.
    const retry = { ...checkpoint, lifecycle: "dispatching" as const, createdAt: Date.now(), pricing: pricing() };
    if (context?.claimResponse) {
      const claim = await context.claimResponse(requestHash, retry);
      if (!claim.created) throw new AiError("PROVIDER_ACKNOWLEDGEMENT_UNKNOWN");
      checkpoint = claim.checkpoint;
    } else checkpoint = retry;
    fresh = true;
  }
  if (dispatch) {
    // Recovery always uses the original identity, including an honestly unlinked legacy handle.
    dispatch.stageId = checkpoint.stageId;
    dispatch.generationId = checkpoint.generationId;
    await dispatch.bindIdentity?.(checkpoint);
  }
  if (checkpoint.lifecycle === "terminal" && checkpoint.terminalStatus === "expired")
    throw new AiError("RESPONSE_RECOVERY_EXPIRED");
  if (!fresh && !checkpoint.responseId && checkpoint.lifecycle === "terminal")
    throw new AiError("PROVIDER_RESULT_UNRECOVERABLE");
  if (!fresh && !checkpoint.responseId) {
    // A crash/lost acknowledgement may have left paid work running. Only explicit retry may start fresh work.
    throw new AiError("PROVIDER_ACKNOWLEDGEMENT_UNKNOWN");
  }
  const saved: AiResponseCheckpoint = checkpoint;
  const send = async (suffix: string, payload: Record<string, unknown> | undefined, operation: string) => {
    saved.requestAttempts = context?.nextResponseAttempt
      ? await context.nextResponseAttempt(requestHash)
      : (saved.requestAttempts || 0) + 1;
    await context?.saveResponse?.(requestHash, { ...saved });
    return await request(suffix, payload, operation, {
      model: saved.pricing?.model ?? (dispatch?.operationKey ? dispatch.model : config.model),
      price: saved.pricing?.price ?? null,
      generationId: saved.generationId,
      purpose: saved.generationId ? saved.purpose : null,
      stageId: saved.stageId ?? null,
      accountBinding: saved.bindingHash || undefined,
      ...(background && { backgroundRequestHash: requestHash }),
      requestAttempt: saved.requestAttempts
    });
  };
  const timeoutMs = options.timeoutMs ?? 1800000;
  const pollMs = options.pollMs ?? 2000;
  const recoveryWindowMs = options.recoveryWindowMs ?? 120000;
  let response: ProviderResponse;
  if (fresh) {
    try {
      response = await send("", background ? { ...body, background: true, store: false } : body, "generate");
    } catch (error) {
      // Settlement and admission can fail with the same code. Only transport can prove a POST was never sent.
      const admissionFailure =
        error instanceof AiError &&
        ["AI_PAUSED", "AI_BUSY", "AI_REQUEST_EXCEEDS_BUDGET", "AI_BUDGET_EXCEEDED", "AI_JOB_REQUEST_LIMIT"].includes(
          error.code
        );
      // Older callers supply their own transport and signal preflight refusals with an admission error.
      if (options.postStarted ? !options.postStarted() : admissionFailure) {
        saved.lifecycle = "prepared";
        await context?.saveResponse?.(requestHash, { ...saved });
      } else if (
        options.reportUnknown &&
        error instanceof AiError &&
        (admissionFailure || ["PROVIDER_NETWORK_ERROR", "PROVIDER_TIMEOUT"].includes(error.code))
      )
        throw new AiError("PROVIDER_ACKNOWLEDGEMENT_UNKNOWN");
      throw error;
    }
    if (background && (!response || typeof response.id !== "string" || !/^[A-Za-z0-9_-]{1,255}$/.test(response.id)))
      throw new AiError("INVALID_PROVIDER_RESPONSE");
    saved.responseId = background ? response.id : "";
    saved.lifecycle = background ? "pending" : "terminal";
    saved.terminalStatus = background
      ? undefined
      : response?.error
        ? "failed"
        : response?.status === "incomplete" ||
            response?.stop_reason === "max_tokens" ||
            response?.choices?.[0]?.finish_reason === "length"
          ? "incomplete"
          : "completed";
    await context?.saveResponse?.(requestHash, { ...saved });
  }
  if (!background) return response;
  if (!/^[A-Za-z0-9_-]{1,255}$/.test(checkpoint.responseId)) throw new AiError("INVALID_PROVIDER_RESPONSE");
  if (options.probeBackground && fresh) {
    const id = checkpoint.responseId;
    const path = `/${encodeURIComponent(id)}`;
    const pending = (r: ProviderResponse) =>
      r?.object === "response" && r.id === id && ["queued", "in_progress"].includes(r.status);
    options.probeBackground("background", pending(response));
    try {
      const fetched = await send(path, undefined, "responses.poll");
      if (fetched?.id !== id || fetched.object !== "response" || !(pending(fetched) || fetched.status === "completed"))
        throw new AiError("INVALID_PROVIDER_RESPONSE");
      options.probeBackground("retrieval", true);
      response = fetched;
    } catch {
      options.probeBackground("retrieval", false);
    }
    if (pending(response)) {
      let cancelled: ProviderResponse;
      try {
        cancelled = await send(`${path}/cancel`, {}, "responses.cancel");
      } catch {
        options.probeBackground("cancellation", false);
        return response;
      }
      options.probeBackground(
        "cancellation",
        cancelled?.id === id && cancelled.object === "response" && cancelled.status === "cancelled"
      );
      if (cancelled?.id !== id || cancelled.status !== "cancelled") return response;
      response = cancelled;
    }
    if (!["cancelled", "completed"].includes(response.status)) throw new AiError("INVALID_PROVIDER_RESPONSE");
  }
  const deadline = checkpoint.createdAt + timeoutMs;
  let unavailableSince = 0;
  let attempts = 0;
  let retryDelay = 0;
  while (!response || ["queued", "in_progress"].includes(response.status)) {
    // eslint-disable-next-line no-await-in-loop -- Each step depends on prior results, cancellation checks, or retry state.
    await context?.checkActive?.();
    if (Date.now() >= deadline) throw new AiError("PROVIDER_TIMEOUT");
    if (response || attempts) {
      const delay = Math.max(retryDelay, Math.min(pollMs * Math.max(1, attempts), 10000));
      if (
        Date.now() + delay >= deadline ||
        (unavailableSince && Date.now() + delay >= unavailableSince + recoveryWindowMs)
      )
        throw new AiError("RESPONSE_RECOVERY_INTERRUPTED");
      retryDelay = 0;
      // eslint-disable-next-line no-await-in-loop -- A failed retrieval increases the next wait.
      await measure(
        "backoff",
        { cause: attempts ? "retry" : "poll", role: "responses.poll", retry: Number(attempts > 0) },
        () => waitForAiDelay(delay)
      );
    }
    try {
      // eslint-disable-next-line no-await-in-loop -- Each step depends on prior results, cancellation checks, or retry state.
      response = await send(`/${encodeURIComponent(checkpoint.responseId)}`, undefined, "responses.poll");
      if (!response || response.id !== checkpoint.responseId) throw new AiError("INVALID_PROVIDER_RESPONSE");
      unavailableSince = 0;
      attempts = 0;
    } catch (error) {
      if (error instanceof AiError && error.code === "PROVIDER_HTTP_ERROR" && /:\s*(404|410)$/.test(error.message)) {
        // The original bound provider has positively retired this handle. A deliberate retry can now rotate it.
        if (dispatch?.operationKey) {
          saved.lifecycle = "terminal";
          saved.terminalStatus = "expired";
          // eslint-disable-next-line no-await-in-loop -- Persist confirmed expiry before returning it to the owner.
          await context?.saveResponse?.(requestHash, { ...saved });
        }
        throw new AiError("RESPONSE_RECOVERY_EXPIRED");
      }
      const transient =
        error instanceof AiError &&
        (["PROVIDER_NETWORK_ERROR", "PROVIDER_TIMEOUT"].includes(error.code) ||
          (error.code === "PROVIDER_HTTP_ERROR" && /:\s*(408|429|50[0234])$/.test(error.message)));
      if (!transient) throw error;
      retryDelay = (error.retryAfterSeconds ?? 0) * 1000;
      unavailableSince ||= Date.now();
      if (Date.now() - unavailableSince >= recoveryWindowMs) throw new AiError("RESPONSE_RECOVERY_INTERRUPTED");
      attempts++;
      response = undefined;
    }
  }
  saved.lifecycle = "terminal";
  saved.terminalStatus = ["completed", "failed", "incomplete", "cancelled"].includes(response.status)
    ? response.status
    : "unknown";
  await context?.saveResponse?.(requestHash, { ...saved });
  return response;
}
