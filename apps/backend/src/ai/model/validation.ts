import { randomUUID } from "crypto";

import type { ModelOperation, ToolCall, Turn, ToolResult, Ref } from "./contracts";

import { AiError } from "../ai.types";

export type ObjectValue = Record<string, unknown>;

export function invalid(): never {
  throw new AiError("INVALID_PROVIDER_RESPONSE");
}

export function object(value: unknown): ObjectValue {
  return typeof value === "object" && value && !Array.isArray(value) ? (value as ObjectValue) : invalid();
}

export function string(value: unknown): string {
  return typeof value === "string" ? value : invalid();
}

export function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : invalid();
}

export function identifier(value: unknown): string {
  return typeof value === "string" && /^[a-zA-Z0-9_.:-]{1,255}$/.test(value) ? value : invalid();
}

// JSON.parse silently replaces duplicate keys. Reject ambiguous actions, including escaped aliases.
export function parseJson(text: string): unknown {
  try {
    const stack: Set<string>[] = [];
    for (const token of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}[\]]|:/g)) {
      const part = token[0];
      if (part === "{" || part === "[") {
        if (stack.length >= 64) invalid();
        stack.push(new Set());
      } else if (part === "}" || part === "]") stack.pop();
      else if (part.startsWith('"') && /^\s*:/.test(text.slice(token.index + part.length))) {
        const key = JSON.parse(part);
        const keys = stack[stack.length - 1];
        if (!keys || keys.has(key) || key === "__proto__") invalid();
        keys.add(key);
      }
    }
    return JSON.parse(text, (_key, value) =>
      typeof value === "number" && !Number.isFinite(value) ? invalid() : value
    );
  } catch {
    return invalid();
  }
}

export interface WireCall {
  id: unknown;
  name: unknown;
  args: unknown;
}

export function parseCalls(turn: Turn, operation: ModelOperation, calls: WireCall[]): ToolCall[] {
  if (calls.length > Math.min(operation.limits.toolCalls, 32)) throw new AiError("AI_TOOL_LIMIT");
  const seen = new Set<string>();
  const cap = Math.min(operation.limits.argumentBytes, 512 * 1024);
  return calls.map(call => {
    const callId = identifier(call.id);
    const tool = turn.tools.find(candidate => candidate.name === call.name);
    if (!tool || seen.has(callId)) throw new AiError("INVALID_TOOL_CALL");
    seen.add(callId);
    try {
      const serialized = typeof call.args === "string" ? call.args : JSON.stringify(call.args);
      if (Buffer.byteLength(serialized) > cap) invalid();
      const raw = object(parseJson(serialized));
      if (
        tool.schema.additionalProperties !== false ||
        Object.keys(raw).some(key => !Object.prototype.hasOwnProperty.call(tool.schema.properties, key)) ||
        tool.schema.required.some(key => !Object.prototype.hasOwnProperty.call(raw, key))
      )
        invalid();
      const args = object(tool.parse(raw));
      if (turn.proposal && Buffer.byteLength(JSON.stringify(args)) > cap) invalid();
      return {
        callId,
        operationId: randomUUID(),
        role: turn.role,
        workspaceHead: operation.workspaceHead,
        name: tool.name,
        args,
        deadline: operation.deadline,
        limits: { ...operation.limits }
      };
    } catch {
      throw new AiError("INVALID_TOOL_CALL");
    }
  });
}

function projectRef({ id, revision, digest }: Ref): Ref {
  if (!Number.isSafeInteger(revision) || revision < 0 || !/^[a-f0-9]{64}$/.test(digest)) invalid();
  return { id: identifier(id), revision, digest };
}

export function publicToolResult(result: ToolResult) {
  const { status, truncated, changed, diagnostics, evidence, measurements } = result;
  if (!["ok", "conflict", "denied", "failed", "cancelled"].includes(status) || typeof truncated !== "boolean")
    invalid();
  const counters = Object.entries(measurements).map(([name, value]) => {
    if (!Number.isFinite(value)) invalid();
    return [identifier(name), value];
  });
  return {
    untrusted: true,
    callId: identifier(result.callId),
    operationId: identifier(result.operationId),
    status,
    measurements: Object.fromEntries(counters),
    changed: changed.map(projectRef),
    diagnostics: diagnostics.map(({ code, text: detail }) => ({
      code: identifier(code),
      ...(detail === undefined ? {} : { text: string(detail) })
    })),
    evidence: evidence.map(projectRef),
    truncated
  };
}

function projectResult(result: ToolResult, limit: number): string {
  const text = JSON.stringify(publicToolResult(result));
  if (Buffer.byteLength(text) > Math.min(limit, 512 * 1024)) throw new AiError("AI_TOOL_RESULT_LIMIT");
  return text;
}

export type PendingCall = Pick<ToolCall, "callId" | "operationId" | "name">;

export function pairedResults(pending: PendingCall[], results: ToolResult[], limit: number) {
  if (pending.length !== results.length) throw new AiError("TOOL_RESULT_MISMATCH");
  return pending.map(call => {
    const result = results.find(r => r.callId === call.callId && r.operationId === call.operationId);
    if (!result) throw new AiError("TOOL_RESULT_MISMATCH");
    return { id: call.callId, error: result.status !== "ok", content: projectResult(result, limit) };
  });
}
