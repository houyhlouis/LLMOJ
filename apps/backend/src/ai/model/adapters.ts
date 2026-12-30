import type { ModelOperation, Turn } from "./contracts";
import type { Continuation } from "./continuation";
import { blockInstructions, programAction } from "./program-blocks";
import { signatures } from "./proposal";
import { rejectCredential } from "./provider-evidence";
import {
  identifier,
  invalid,
  list,
  object,
  pairedResults,
  parseCalls,
  parseJson,
  string,
  type ObjectValue,
  type WireCall
} from "./validation";

import { AiError, type LlmConfiguration } from "../ai.types";
import { modelParameters, type ProviderResponse } from "../ai-provider";

function actionInstructions(turn: Turn) {
  if (turn.proposal)
    return `${
      turn.instructions
    }\nReply with only {"type":"tool","callId":"unique_id","name":"tool_name","args":{...}} (optional text string) or {"type":"final","text":"..."}.${turn.programBlocks ? blockInstructions : ""}`;
  return [
    turn.instructions,
    'Reply with one JSON object only. Use {"type":"final","text":"..."} or ' +
      '{"type":"tool","callId":"unique_id","name":"tool_name","args":{...}}. ' +
      'A tool action may also have a "text" string. No other fields or actions.',
    JSON.stringify(turn.tools.map(({ name, description, schema }) => ({ name, description, schema })))
  ].join("\n");
}

export function buildTurn(
  config: LlmConfiguration,
  turn: Turn,
  operation: { limits: Pick<ModelOperation["limits"], "resultBytes"> },
  prior?: Continuation
) {
  const action = turn.mode === "action";
  if ((action && prior) || (!action && turn.previousAction)) invalid();
  const previous = turn.previousAction;
  const pairs = pairedResults(
    prior?.pending ?? (previous ? [previous] : []),
    turn.results,
    operation.limits.resultBytes
  );
  const history = [...(prior?.history ?? [])];
  if (previous) {
    if (previous.role !== turn.role) throw new AiError("TOOL_RESULT_MISMATCH");
    const { callId, name, args } = previous;
    history.push(
      { role: "assistant", content: JSON.stringify({ type: "tool", callId, name, args }) },
      { role: "user", content: pairs[0].content }
    );
  } else if (config.type === "responses") {
    history.push(...pairs.map(({ id, content }) => ({ type: "function_call_output", call_id: id, output: content })));
  } else if (config.type === "chat") {
    history.push(...pairs.map(({ id, content }) => ({ role: "tool", tool_call_id: id, content })));
  } else if (pairs.length) {
    history.push({
      role: "user",
      content: pairs.map(({ id, content, error }) => ({
        type: "tool_result",
        tool_use_id: id,
        content,
        is_error: error
      }))
    });
  }
  const instructions = action ? actionInstructions(turn) : turn.instructions;
  const messages = turn.messages.map(({ role, content }, index) => {
    if (turn.proposal && action && index === 1)
      content = JSON.stringify({ ...JSON.parse(content), tools: signatures(turn.tools) });
    if (role !== "user" && role !== "assistant") invalid();
    return { role, content: string(content) };
  });
  const tools = action
    ? []
    : turn.tools.map(({ name, description, schema }) => ({
        name,
        description,
        parameters: schema
      }));
  const body = modelParameters(config);
  if (!turn.background) body.stream = true;
  if (config.type === "responses") {
    body.instructions = instructions;
    body.input = [...messages, ...history];
    if (tools.length) {
      body.tools = tools.map(tool => ({ type: "function", ...tool, strict: false }));
      body.include = ["reasoning.encrypted_content"];
    }
  } else if (config.type === "chat") {
    body.messages = [{ role: "system", content: instructions }, ...messages, ...history];
    body.stream_options = { include_usage: true };
    if (tools.length) body.tools = tools.map(tool => ({ type: "function", function: tool }));
  } else {
    body.system = instructions;
    body.messages = [...messages, ...history];
    if (tools.length)
      body.tools = tools.map(({ name, description, parameters }) => ({ name, description, input_schema: parameters }));
  }
  return { body, history };
}

interface Completion {
  text: string;
  calls: WireCall[];
  items: ObjectValue[];
}

function incomplete(): never {
  throw new AiError("MODEL_OUTPUT_INCOMPLETE");
}

function parseResponses(data: ProviderResponse): Completion {
  if (data.status !== "completed") incomplete();
  const calls: WireCall[] = [];
  let text = "";
  let missingReasoning = false;
  const ids = new Set<string>();
  const items = list(data.output ?? []).map(value => {
    const item = object(value);
    if (item.status != null && item.status !== "completed") incomplete();
    const id = identifier(item.id);
    if (ids.has(id)) invalid();
    ids.add(id);
    switch (item.type) {
      case "function_call": {
        const args = string(item.arguments);
        calls.push({ id: item.call_id, name: item.name, args });
        return { type: item.type, id, call_id: item.call_id, name: item.name, arguments: args };
      }
      case "message": {
        if (item.role !== "assistant") invalid();
        const content = list(item.content).map(raw => {
          const block = object(raw);
          if (block.type !== "output_text") incomplete();
          text += string(block.text);
          return { type: "output_text", text: block.text, annotations: [] };
        });
        return { type: item.type, id, role: item.role, content, status: "completed" };
      }
      case "reasoning": {
        if (!item.encrypted_content) missingReasoning = true;
        const summary = list(item.summary ?? []).map(raw => {
          const part = object(raw);
          if (part.type !== "summary_text") invalid();
          return { type: part.type, text: string(part.text) };
        });
        return { type: item.type, id, summary, encrypted_content: item.encrypted_content };
      }
      default:
        return invalid();
    }
  });
  if (calls.length && missingReasoning) throw new AiError("CONTINUATION_UNAVAILABLE");
  if (!text && data.output_text != null) text = string(data.output_text);
  return { text, calls, items };
}

function parseChat(config: LlmConfiguration, data: ProviderResponse): Completion {
  const choices = list(data.choices);
  if (choices.length !== 1) invalid();
  const choice = object(choices[0]);
  if (!["stop", "tool_calls"].includes(string(choice.finish_reason))) incomplete();
  const message = object(choice.message);
  if (message.role !== "assistant" || message.refusal || message.function_call) incomplete();
  const content = message.content == null ? null : string(message.content);
  const calls: WireCall[] = [];
  const tools = list(message.tool_calls ?? []).map(value => {
    const call = object(value);
    if (call.type !== "function") invalid();
    const fn = object(call.function);
    const args = string(fn.arguments);
    calls.push({ id: call.id, name: fn.name, args });
    return { id: call.id, type: call.type, function: { name: fn.name, arguments: args } };
  });
  if ((choice.finish_reason === "tool_calls") !== !!calls.length) incomplete();
  const assistant: ObjectValue = { role: "assistant", content, tool_calls: tools };
  if (
    calls.length &&
    new URL(config.baseUrl).hostname === "api.deepseek.com" &&
    config.reasoning &&
    config.reasoning !== "none" &&
    message.reasoning_content == null
  )
    throw new AiError("CONTINUATION_UNAVAILABLE");
  if (message.reasoning_content != null) assistant.reasoning_content = string(message.reasoning_content);
  return { text: content ?? "", calls, items: [assistant] };
}

function parseMessages(data: ProviderResponse): Completion {
  if (!["end_turn", "stop_sequence", "tool_use"].includes(data.stop_reason)) incomplete();
  let text = "";
  const calls: WireCall[] = [];
  const content = list(data.content).map(value => {
    const block = object(value);
    switch (block.type) {
      case "text":
        text += string(block.text);
        return { type: block.type, text: block.text };
      case "tool_use":
        calls.push({ id: block.id, name: block.name, args: object(block.input) });
        return { type: block.type, id: block.id, name: block.name, input: block.input };
      case "thinking":
        return { type: block.type, thinking: string(block.thinking), signature: string(block.signature) };
      case "redacted_thinking":
        return { type: block.type, data: string(block.data) };
      default:
        return invalid();
    }
  });
  if ((data.stop_reason === "tool_use") !== !!calls.length) incomplete();
  return { text, calls, items: [{ role: "assistant", content }] };
}

function parseAction(completion: Completion, blocks?: boolean): Completion {
  try {
    if (completion.calls.length) invalid();
    const action = blocks ? programAction(completion.text) : object(parseJson(completion.text));
    const keys = Object.keys(action);
    if (action.type === "final" && keys.length === 2) return { text: string(action.text), calls: [], items: [] };
    if (action.type !== "tool" || keys.some(key => !["type", "callId", "name", "args", "text"].includes(key)))
      invalid();
    return {
      text: action.text === undefined ? "" : string(action.text),
      calls: [{ id: identifier(action.callId), name: identifier(action.name), args: object(action.args) }],
      items: []
    };
  } catch {
    throw new AiError("INVALID_MODEL_ACTION");
  }
}

export function parseTurn(
  config: LlmConfiguration,
  turn: Turn,
  op: ModelOperation,
  data: ProviderResponse,
  history: ObjectValue[]
) {
  if (!data || data.error || data.status === "failed") throw new AiError("PROVIDER_REPORTED_ERROR");
  if (data.status === "incomplete" || data.status === "cancelled") incomplete();
  const result =
    config.type === "responses"
      ? parseResponses(data)
      : config.type === "chat"
        ? parseChat(config, data)
        : parseMessages(data);
  const { text, calls: raw, items } = turn.mode === "action" ? parseAction(result, turn.programBlocks) : result;
  const calls = parseCalls(turn, op, raw);
  rejectCredential({ text, calls }, config.apiKey);
  if (!calls.length && !text.trim()) throw new AiError("EMPTY_MODEL_OUTPUT");
  const state: Continuation | undefined =
    calls.length && turn.mode === "native"
      ? {
          history: [...history, ...items],
          pending: calls.map(({ callId, operationId, name }) => ({ callId, operationId, name }))
        }
      : undefined;
  return { text, calls, state };
}
