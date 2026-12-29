import { aiContractDigest } from "@libreoj/judge-protocol";

import { compoundAvailable, experiment, inspect } from "./execution";
import { recoveryFits } from "./development";
import { judgeTool, parseTool, type Action, type ExecutionAction } from "./registry";
import { conflict, ToolWorkspace, type Outcome } from "./workspace";

import { scopedTools, parseProtocolTool } from "../protocol/tools";

import { AiError } from "../ai.types";
import { AI_REPAIR_LIMITS } from "../ai-repair";
import { aiCancellationError, currentAiRuntime } from "../ai-runtime";
import type { ToolCall, ToolResult } from "../model/contracts";
import { loadSession, scopeOf, sessionOperation, type ModelSession } from "../model/session";
import { storedTurn } from "../model/turn-store";
import { logicalKey } from "../operation/dependencies";
import { identity } from "../operation/job-lock";
import { AiOperationEntity } from "../operation/operation.entity";
import { check } from "../v2/schema";
import type { Ref } from "../v2/contracts";

export function boundedResult(call: ToolCall, outcome: Outcome): ToolResult {
  const {
    status = "ok",
    measurements = {},
    changed = [],
    evidence = [],
    diagnostics = [],
    truncated = false
  } = outcome;
  const result: ToolResult = {
    callId: call.callId,
    operationId: call.operationId,
    status,
    measurements,
    changed: [...changed],
    evidence: [...evidence],
    diagnostics: [...diagnostics],
    truncated
  };
  const limit = Math.min(8192, call.limits.resultBytes);
  const size = () => Buffer.byteLength(JSON.stringify({ untrusted: true, ...result }));
  while (size() > limit) {
    result.truncated = true;
    if (result.changed.length > 1) {
      result.changed.pop();
      continue;
    }
    const last = result.diagnostics[result.diagnostics.length - 1];
    if (last) {
      if (last.text?.length > 64 && ["EXCERPT", "WITNESS", "STDOUT"].includes(last.code)) {
        result.diagnostics[result.diagnostics.length - 1] = {
          code: last.code,
          text: last.text.slice(0, Math.floor(last.text.length * 0.75))
        };
      } else result.diagnostics.pop();
      continue;
    }
    if (Object.keys(result.measurements).length) {
      result.measurements = {};
      continue;
    }
    if (result.evidence.length) {
      result.evidence.pop();
      continue;
    }
    if (result.changed.length) {
      result.changed.pop();
      continue;
    }
    throw new AiError("AI_TOOL_RESULT_LIMIT");
  }
  return result;
}

function failure(call: ToolCall, error: unknown, signal: AbortSignal): Outcome {
  const code = error instanceof AiError ? error.code : "";
  if (signal.aborted) throw aiCancellationError(signal);
  if (["OPERATION_DEADLINE", "OPERATION_RENEWAL_FAILED", "OPERATION_LEASE_LOST", "JOB_LEASE_LOST"].includes(code))
    throw error;
  if (Date.parse(call.deadline) <= Date.now()) throw new AiError("OPERATION_DEADLINE");
  if (code === "JOB_CANCELLED") return { status: "cancelled" };
  if (["WORKSPACE_QUOTA", "AI_TOOL_LIMIT", "AI_BUDGET_EXCEEDED", "AI_CAPABILITY_UNSUPPORTED"].includes(code))
    return { status: "denied", diagnostics: [{ code }] };
  return { status: code === "INVALID_SANDBOX_RESPONSE" ? "failed" : "denied" };
}

export async function perform(w: ToolWorkspace, action: Action, call: ToolCall, signal: AbortSignal) {
  signal.throwIfAborted();
  if (!(Date.parse(call.deadline) > Date.now())) throw new AiError("OPERATION_DEADLINE");
  if (w.s?.job?.input?.protocol && action.name !== "submit_artifacts" && action.name !== "request_review")
    return await scopedTools(w.s.job.id, w.s.id).execute(w, action, call, signal);
  switch (action.name) {
    case "list_files":
    case "read_file":
    case "search_files":
    case "write_file":
    case "apply_patch":
      return await w.file(action);
    case "inspect_coverage":
    case "inspect_failure":
      return await inspect(w, action);
    case "submit_artifacts":
    case "request_review":
      return await w.propose(action);
    default:
      return await experiment(w, action as ExecutionAction, call, signal);
  }
}

class RecoveryUnavailable extends Error {}

async function runTool(
  s: ModelSession,
  action: Action,
  call: ToolCall,
  head: string,
  source: Ref,
  signal: AbortSignal,
  collectOnly: boolean,
  retry = 0,
  previous?: ToolResult
): Promise<ToolResult> {
  const { task } = s.job.input;
  const scope = scopeOf(s);
  const policy = aiContractDigest({ version: 1, call, source });
  const judge = !s.job.input.protocol && judgeTool(action.name);
  const plan = {
    version: 1 as const,
    jobId: s.job.id,
    sessionId: s.id,
    node: retry
      ? `recovery.${call.operationId}.${retry}`
      : `${s.correction && action.name === "apply_patch" ? "repair" : "tool"}.${call.operationId}`,
    kind: judge ? ("judge" as const) : ("tool" as const),
    inputs: [source],
    requires: [],
    workspaceHead: head,
    policy,
    deadline: call.deadline,
    limits: task.budget
  };
  if (collectOnly) {
    const op = await s.db.manager.findOneBy(AiOperationEntity, {
      ...identity(scope),
      logicalKey: logicalKey(plan),
      sessionId: s.id
    });
    if (!op && previous) return previous;
    if (op?.status !== "completed") throw new AiError("OPERATION_DEPENDENCY_CONFLICT");
  }
  try {
    const paired = await sessionOperation(
      s,
      plan,
      signal,
      retry
        ? {
            beforeCreate: async manager => {
              const outputs =
                action.name === "compile"
                  ? action.args.artifacts.length
                  : action.name === "run_program"
                    ? action.args.inputs.length
                    : action.name === "generate_cases"
                      ? action.args.count
                      : 0;
              if (!(await recoveryFits(manager, s, call.operationId, outputs))) throw new RecoveryUnavailable();
            }
          }
        : { callId: call.operationId },
      async (op, outputId) => {
        const info = await s.artifacts.get(scope, outputId, op.id);
        check(info.role === "context" && info.visibility === "holdout" && info.origin === "system");
        const { bytes } = await s.artifacts.read(scope, info.ref, "verifier");
        const saved = JSON.parse(bytes.toString());
        check(saved.version === 1 && saved.policy === policy && saved.result.operationId === call.operationId);
        return saved.result as ToolResult;
      },
      async (lease, op, stop) => {
        const w = await ToolWorkspace.load(s, lease);
        let outcome: Outcome;
        try {
          if (w.head !== op.workspaceHead) outcome = conflict(w.head);
          else outcome = await perform(w, action, { ...call, operationId: op.id }, stop);
        } catch (error) {
          if (s.job.input.policy?.engine === "hybrid") throw error;
          outcome = failure(call, error, stop);
        }
        stop.throwIfAborted();
        await s.authorize();
        const result = boundedResult(call, outcome);
        const output = await s.artifacts.put(
          lease,
          {
            name: `result.${op.id}`,
            role: "context",
            visibility: "holdout",
            origin: "system",
            parents: [source],
            expiresAt: null
          },
          Buffer.from(JSON.stringify({ version: 1, policy, result }))
        );
        stop.throwIfAborted();
        await s.operations.complete(lease, {
          output: output.ref,
          workspace: outcome.workspace,
          executionId: outcome.executionId
        });
        return result;
      }
    );
    // Each physical attempt has its own lease and settlement. Only one paired result
    // returns to the model, including when restoring a partially completed batch.
    if (
      judge &&
      retry < AI_REPAIR_LIMITS.infrastructure &&
      paired.status === "failed" &&
      paired.diagnostics.some(d => d.code === "SANDBOX_UNAVAILABLE")
    )
      return await runTool(s, action, call, head, source, signal, collectOnly, retry + 1, paired);
    return paired;
  } catch (error) {
    if (error instanceof RecoveryUnavailable && previous) return previous;
    if (s.job.input.policy?.engine === "hybrid") throw error;
    if (error instanceof AiError && error.code === "WORKSPACE_CONFLICT") {
      const current = await s.workspace.snapshot(scope, "verifier");
      return boundedResult(call, conflict(current.digest));
    }
    return boundedResult(call, failure(call, error, signal));
  }
}

export async function dispatchBatch(
  batch: { call: ToolCall; action: Action | null }[],
  base: string,
  execute: (action: Action, call: ToolCall, head: string, judges: readonly string[]) => Promise<ToolResult>
) {
  const results = new Map<string, ToolResult>();
  const judges = batch.filter(item => item.action && judgeTool(item.action.name)).map(item => item.call.operationId);
  const writes = batch.filter(({ action }) => action?.name === "write_file" || action?.name === "apply_patch");
  await Promise.all(
    batch
      .filter(item => !writes.includes(item))
      .map(async ({ call, action }) => {
        const result = action ? await execute(action, call, base, judges) : boundedResult(call, { status: "denied" });
        results.set(call.operationId, result);
      })
  );
  // Only changes committed by earlier disjoint calls in this batch may advance its base.
  const names = new Map<string, string>();
  let head = base;
  for (const { call, action } of writes) {
    if (action.name !== "write_file" && action.name !== "apply_patch") continue;
    if (names.has(action.args.name)) {
      results.set(call.operationId, boundedResult(call, conflict(names.get(action.args.name))));
      continue;
    }
    // eslint-disable-next-line no-await-in-loop -- Compare and swap one whole manifest at a time.
    const result = await execute(action, call, head, []);
    results.set(call.operationId, result);
    const committed = result.diagnostics.find(d => d.code === "DRAFT_HEAD");
    if (result.status === "ok" && committed) head = committed.text;
    names.set(
      action.args.name,
      result.changed[0]?.digest ?? result.diagnostics.find(d => d.code === "CURRENT_DIGEST")?.text ?? head
    );
  }
  return batch.map(({ call }) => results.get(call.operationId));
}

/** Historical batches can only be read. Never use an old proposal to initiate new work. */
export async function executeSessionTools(
  s: ModelSession,
  signal: AbortSignal,
  generationId?: string,
  collectOnly = false
) {
  const active = await loadSession(s);
  const standalone = s.proposalOnly && !!s.job.input.verification && generationId && !active.contextArtifactId;
  if (!active.contextArtifactId && !standalone) return [];
  const history =
    generationId &&
    (await s.db.manager.findOneBy(AiOperationEntity, {
      ...identity(scopeOf(s)),
      generationId,
      sessionId: s.id,
      kind: "model",
      status: "completed"
    }));
  if (generationId && !history) throw new AiError("TURN_IDENTITY_CONFLICT");
  const saved = await storedTurn(s, history ? history.outputArtifactId : active.contextArtifactId);
  const { calls } = saved.result;
  if (standalone)
    check(
      saved.generationId === generationId &&
        calls.length === 1 &&
        ["submit_artifacts", "request_review"].includes(calls[0].name)
    );
  if (!calls.length) return [];
  const runtime = currentAiRuntime();
  if (!runtime || runtime.jobId !== s.job.id || runtime.ownerId !== s.job.ownerId || !runtime.checkActive)
    throw new AiError("PERMISSION_DENIED");
  const parent = await s.db.manager.findOneBy(AiOperationEntity, {
    ...identity(scopeOf(s)),
    id: saved.operationId,
    outputArtifactId: saved.ref.id,
    sessionId: s.id,
    kind: "model",
    status: "completed",
    generationId: saved.generationId
  });
  if (
    !parent ||
    parent.policyHash !== active.policyHash ||
    calls.length > 32 ||
    calls.length > active.budget.tools ||
    new Set(calls.map(c => c.callId)).size !== calls.length ||
    new Set(calls.map(c => c.operationId)).size !== calls.length
  )
    throw new AiError("PERMISSION_DENIED");
  const development = s.job.input.policy?.engine === "hybrid";
  const compound = calls.some(c => judgeTool(c.name)) && (development || (await compoundAvailable(s)));
  const batch = calls.map(call => {
    try {
      check(
        call.workspaceHead === parent.workspaceHead &&
          call.deadline === parent.deadline.toISOString() &&
          calls.length <= call.limits.toolCalls &&
          Buffer.byteLength(JSON.stringify(call.args)) <= call.limits.argumentBytes
      );
      const { goal } = s.job.input.task;
      return {
        call,
        action: s.job.input.protocol
          ? parseProtocolTool(s.job.id, s.id, s.role, call)
          : parseTool(call, s.role, goal === "helper" ? "data" : goal, compound, development)
      };
    } catch {
      if (development) throw new AiError("INVALID_TOOL_CALL");
      return { call, action: null };
    }
  });
  return await dispatchBatch(batch, parent.workspaceHead, async (action, call, head, judges) => {
    const judgeBatch =
      s.job.input.policy?.execution === "judges" && judges.length > 1
        ? { ids: judges, callId: call.operationId }
        : undefined;
    return await runTool(
      { ...s, judgeBatch },
      action,
      call,
      head,
      saved.ref,
      signal,
      collectOnly || (!standalone && saved.ref.id !== active.contextArtifactId)
    );
  });
}
