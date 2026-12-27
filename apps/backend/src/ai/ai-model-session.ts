import { aiContractDigest, developmentMax } from "@libreoj/judge-protocol";

import { modelTurn, turnDigest, type Turn, type TurnResult } from "./ai-model-turn";
import { providerBindingHash } from "./ai-responses";
import { AiError, type LlmConfiguration } from "./ai.types";
import { sessionInstructions, summaryOf } from "./model/context";
import { rejectCredential } from "./model/provider-evidence";
import { specification } from "./model/specification";
import { loadSession, scopeOf, sessionOperation, type ModelSession } from "./model/session";
import type { ModelPolicy } from "./model/settings";
import { ModelTurnStore, storedTurn } from "./model/turn-store";
import { publicToolResult } from "./model/validation";
import { executeSessionTools } from "./tools/dispatch";
import { compoundAvailable } from "./tools/execution";
import { definitions } from "./tools/registry";
import { identity } from "./operation/job-lock";
import { AiOperationEntity } from "./operation/operation.entity";
import { check, uuid } from "./v2/schema";

export { openSession, closeSession, type ModelSession, type ModelServices } from "./model/session";
export { executeSessionTools } from "./tools/dispatch";

export interface Step {
  generationId: string;
  policy: ModelPolicy;
  outputLimit: number;
  encryptionKey?: Buffer;
  signal: AbortSignal;
  mode?: Turn["mode"];
  contextLimit?: number;
  background?: boolean;
  onText?: (delta: string) => void;
  instructions?: string;
  notice?: string;
  allowed?: Turn["tools"][number]["name"][];
}

/** A first-turn estimate uses the same instructions, public specification and payload as the worker. */
export function initialTurn(
  model: LlmConfiguration,
  goal: Turn["goal"],
  role: string,
  spec: string,
  workspaceHead: string,
  tools: Turn["tools"],
  step: Step,
  memory: string[] = [],
  mode: Turn["mode"] = "native"
): Turn {
  return {
    version: 1,
    generationId: step.generationId,
    operationId: "",
    goal,
    role,
    model: model.model,
    binding: providerBindingHash(model),
    instructions: [sessionInstructions, step.instructions].filter(Boolean).join("\n"),
    messages: [
      { role: "user", content: spec },
      { role: "user", content: JSON.stringify({ goal, role, workspaceHead, completed: memory }) },
      ...(step.notice ? [{ role: "user" as const, content: step.notice }] : [])
    ],
    tools,
    results: [],
    outputLimit: step.outputLimit,
    reasoningBudget: model.reasoning ?? "",
    retention: { provider: step.background ? "background" : "none", continuationMs: mode === "native" ? 600000 : 0 },
    mode,
    background: step.background,
    signal: step.signal,
    context: { ceiling: step.contextLimit ?? 32768, reserve: tools.length ? 6144 : 0 }
  };
}

/** One explicit generation. The server reconstructs the preceding action and results from the session journal. */
export async function sessionTurn(s: ModelSession, model: LlmConfiguration, step: Step): Promise<TurnResult> {
  const active = await loadSession(s);
  const { task } = s.job.input;
  const { signal, generationId } = step;
  const { budget } = active;
  const captured = step.policy.limits;
  const policy: ModelPolicy = {
    ...step.policy,
    jobOutputTokens: budget.outputTokens,
    limits: {
      ...captured,
      turns: Math.min(captured.turns, budget.modelTurns),
      toolCalls: Math.min(captured.toolCalls, budget.tools),
      sessions: Math.min(captured.sessions, budget.sessions),
      tokens: Math.min(captured.tokens, budget.totalTokens),
      outputTokens: Math.min(captured.outputTokens, budget.outputTokens),
      wallSeconds: Math.min(captured.wallSeconds, Math.floor(budget.wallMs / 1000)),
      cost: budget.costMicros == null ? captured.cost : Math.min(captured.cost ?? Infinity, budget.costMicros / 1e6)
    }
  };
  const binding = providerBindingHash(model);
  check(
    active.model === model.model &&
      active.bindingHash === binding &&
      active.policyHash === aiContractDigest(step.policy)
  );
  const scope = scopeOf(s);
  const existing = await s.db.manager.findOneBy(AiOperationEntity, {
    ...identity(scope),
    generationId: uuid.parse(generationId)
  });
  if (existing) {
    if (existing.sessionId !== s.id || existing.policyHash !== active.policyHash)
      throw new AiError("TURN_IDENTITY_CONFLICT");
    if (existing.status === "completed") {
      const saved = await storedTurn(s, existing.outputArtifactId, existing.id);
      check(saved.generationId === generationId);
      rejectCredential(saved.result, model.apiKey);
      return saved.result;
    }
  }
  const prior = active.contextArtifactId ? await storedTurn(s, active.contextArtifactId) : null;
  const previous = prior?.result;
  rejectCredential(previous, model.apiKey);
  if (previous?.continuation && active.continuationArtifactId !== previous.continuation.id)
    throw new AiError("CONTINUATION_UNAVAILABLE");
  const remaining = Math.min(active.budget.tools, policy.limits.toolCalls) - active.spent.tools;
  const parallel = policy.proof?.results.parallel === "passed" ? 4 : 1;
  const toolCalls = Math.min(remaining, parallel);
  if (remaining < 0 || active.spent.modelTurns >= Math.min(active.budget.modelTurns, policy.limits.turns))
    throw new AiError("AI_BUDGET_EXCEEDED");
  signal.throwIfAborted();
  const development = s.job.input.policy?.engine === "hybrid";
  const results = previous?.calls.length ? await executeSessionTools(s, signal, undefined, development) : [];
  signal.throwIfAborted();
  if (results.some(result => result.status === "cancelled")) throw new AiError("JOB_CANCELLED");
  const spec = await specification(s, active, signal);
  const tools = toolCalls
    ? definitions(s.role, task.goal, development || (await compoundAvailable(s)), development).filter(
        tool => !step.allowed || step.allowed.includes(tool.name)
      )
    : [];
  const { digest: workspaceHead } = await s.workspace.snapshot(scope, "verifier");
  const mode = previous?.mode ?? step.mode ?? "native";
  const memory = prior?.memory ?? [];
  const limits = {
    ...developmentMax,
    wallMs: Math.min(developmentMax.wallMs, task.budget.wallMs),
    toolCalls,
    argumentBytes: 262144,
    resultBytes: 6144
  };
  const turn: Turn = {
    ...initialTurn(model, task.goal, s.role, spec, workspaceHead, tools, step, memory, mode),
    results,
    continuation: previous?.continuation,
    previousAction: previous?.mode === "action" ? previous.calls[0] : undefined
  };
  const nextMemory = turn.previousAction
    ? [
        ...memory,
        results.some(r => r.status !== "ok")
          ? JSON.stringify(results.map(publicToolResult))
          : summaryOf([turn.previousAction], results)
      ]
    : memory;
  const base = { sessionId: s.id, workspaceHead, limits };
  const node = `turn.${turnDigest(turn, policy, base)}`;
  const plan = {
    version: 1 as const,
    jobId: scope.jobId,
    node,
    kind: "model" as const,
    sessionId: s.id,
    inputs: [task.source, ...(prior ? [prior.ref] : [])],
    requires: [],
    workspaceHead,
    policy: active.policyHash,
    deadline: active.expiresAt.toISOString(),
    limits: task.budget
  };
  return await sessionOperation(
    s,
    plan,
    signal,
    { generationId },
    async (op, id) => (await storedTurn(s, id, op.id)).result,
    async (lease, op, stop) => {
      await s.beforeGeneration?.();
      const result = await modelTurn(
        model,
        { ...turn, operationId: op.id, signal: stop },
        {
          policy,
          operation: {
            ...base,
            id: op.id,
            ownerId: scope.ownerId,
            jobId: scope.jobId,
            kind: "model",
            version: 1,
            deadline: op.deadline,
            attempt: op.attempt,
            fence: op.fence,
            leaseOwner: lease.leaseOwner
          },
          store: new ModelTurnStore(s, lease, active.contextArtifactId, nextMemory),
          encryptionKey: step.encryptionKey,
          onText: step.onText
        }
      );
      if (result.errorCode)
        throw Object.assign(new AiError(result.errorCode), { retryAfterSeconds: result.retryAfterSeconds });
      return result;
    }
  );
}
