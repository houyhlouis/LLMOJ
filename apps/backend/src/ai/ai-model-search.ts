import { taskRequest } from "./model/budget";
import { effectiveLimits } from "./model/limits";
import type { ModelPolicy } from "./model/settings";
import { currentAiRuntime, withAiRuntime } from "./ai-runtime";
import { searchWeb } from "./ai-provider";
import { AiError, type SearchConfiguration } from "./ai.types";

/** A search has one billable call. The search adapter supplies its credit ceiling before that call. */
export async function taskSearch(
  config: SearchConfiguration,
  query: string,
  request: {
    policy: ModelPolicy;
    sessionId: string;
    operationId: string;
    maxCredits: number;
    signal: AbortSignal;
  }
) {
  const runtime = currentAiRuntime();
  if (
    !runtime?.jobId ||
    !runtime.admit ||
    !runtime.record ||
    !runtime.checkActive ||
    !runtime.checkEndpoint ||
    !runtime.modelPolicy
  )
    throw new AiError("TURN_STORAGE_UNAVAILABLE");
  const { policy, sessionId, operationId, maxCredits } = request;
  const current = async () => {
    const live = await runtime.modelPolicy(policy.task, policy.role);
    if (live.binding !== policy.binding) throw new AiError("RESPONSE_PROVIDER_BINDING_CHANGED");
    const limits = effectiveLimits(policy.task, policy.limits, live.limits);
    if (limits.cost != null && (!live.currency || policy.currency !== live.currency))
      throw new AiError("AI_PRICE_UNKNOWN");
    return limits;
  };
  const limits = await current();
  const remaining = policy.startedAt + limits.wallSeconds * 1000 - Date.now();
  if (
    !Number.isSafeInteger(remaining) ||
    remaining <= 0 ||
    !limits.toolCalls ||
    !(maxCredits > 0 && Number.isFinite(maxCredits))
  )
    throw new AiError("AI_BUDGET_EXCEEDED");
  const signal = AbortSignal.any([
    request.signal,
    AbortSignal.timeout(remaining),
    ...(runtime.signal ? [runtime.signal] : [])
  ]);
  return await taskRequest.run(
    {
      ownerId: runtime.ownerId,
      jobId: runtime.jobId,
      sessionId,
      generationId: operationId,
      output: 0,
      searchCredits: maxCredits,
      policy: { ...policy, limits },
      recheck: async () => {
        if (JSON.stringify(await current()) !== JSON.stringify(limits)) throw new AiError("AI_BUDGET_EXCEEDED");
      }
    },
    () => withAiRuntime({ ...runtime, signal }, () => searchWeb(config, query))
  );
}
