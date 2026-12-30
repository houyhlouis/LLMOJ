import type { BudgetRequest } from "./budget";
import type { Turn } from "./contracts";
import type { ModelPolicy } from "./settings";
import { authorizeTurn } from "./settings";
import { fitContext } from "./context";

import type { JobRun } from "../operation/job-lock";
import { currentAiRuntime, withAiRuntime, type AiRequestMetadata } from "../ai-runtime";
import { AiError, type LlmConfiguration } from "../ai.types";

export interface AuthorReservation {
  request: BudgetRequest;
  metadata: AiRequestMetadata;
}

export interface Participant {
  signal: AbortSignal;
  specification: (read: () => Promise<string>) => Promise<string>;
  arrive: (reservation?: AuthorReservation) => Promise<void>;
}

// Fit the actual first request before taking any operation lease or provider slot.
// Dispatch reauthorizes it and replaces the hold in its own intent transaction.
export async function prepareAuthor(
  run: JobRun,
  sessionId: string,
  model: LlmConfiguration,
  initial: Turn,
  policy: ModelPolicy,
  parallel: boolean
): Promise<AuthorReservation> {
  const runtime = currentAiRuntime();
  const live = await runtime.modelPolicy(policy.task, policy.role);
  const { turn, limits, stream, retention } = authorizeTurn(model, initial, policy, live, parallel);
  const { context } = fitContext(
    { ...model, maxTokens: turn.outputLimit, reasoning: turn.reasoningBudget },
    turn,
    { limits: { resultBytes: 6144 } },
    undefined,
    limits.tokens,
    { stream, storeFalse: model.type === "chat" && retention !== "background" }
  );
  const { generationId } = turn;
  return {
    request: {
      ownerId: run.ownerId,
      jobId: run.jobId,
      sessionId,
      generationId,
      policy: { ...policy, limits },
      output: context.reservedOutput
    },
    metadata: {
      target: "llm",
      operation: "generate",
      provider: model.type,
      host: new URL(model.baseUrl).hostname,
      model: model.model,
      generationId,
      reserveTokens: context.requestBytes + context.reservedOutput + 128
    }
  };
}

export async function authorWave<K, T>(
  run: JobRun,
  signal: AbortSignal,
  names: K[],
  work: (name: K, participant: Participant) => Promise<T>
): Promise<T[]> {
  if (!names.length) return [];
  const runtime = currentAiRuntime();
  if (!runtime?.reserveAuthors || runtime.ownerId !== run.ownerId || runtime.jobId !== run.jobId)
    throw new AiError("TURN_STORAGE_UNAVAILABLE");
  const abort = new AbortController();
  const stop = AbortSignal.any([signal, abort.signal]);
  let failure: unknown;
  let shared: Promise<string>;
  let ready = 0;
  let release: () => Promise<void>;
  const requests: AuthorReservation[] = [];
  let start: () => void;
  const barrier = new Promise<void>(resolve => {
    start = resolve;
  });
  const reserve = barrier.then(async () => {
    stop.throwIfAborted();
    await runtime.checkActive();
    release = await runtime.reserveAuthors(run, requests);
  });
  reserve.catch(() => undefined);
  const tasks = names.map(async name => {
    let reached = false;
    const arrive = (item?: AuthorReservation) => {
      if (!reached) {
        reached = true;
        if (item) requests.push(item);
        if (++ready === names.length) start();
      }
      return reserve;
    };
    try {
      const answer = await withAiRuntime({ ...runtime, signal: stop }, () =>
        work(name, { signal: stop, specification: read => (shared ??= read()), arrive })
      );
      await arrive();
      return answer;
    } catch (error) {
      if (!abort.signal.aborted) {
        failure = error;
        abort.abort(new AiError("JOB_CANCELLED"));
        start();
      }
      throw error;
    }
  });
  try {
    const settled = await Promise.allSettled(tasks);
    await reserve.catch(error => {
      failure ??= error;
    });
    if (failure) throw failure;
    signal.throwIfAborted();
    return settled.map(s => {
      if (s.status === "rejected") throw s.reason;
      return s.value;
    });
  } finally {
    await release?.();
  }
}
