import { identifier, invalid, list, object, parseJson, string, type ObjectValue } from "./validation";

import type { ProviderResponse, ProviderStream } from "../ai-provider";
import type { LlmConfiguration } from "../ai.types";
import { AiError } from "../ai.types";

function index(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value < 1024 ? value : invalid();
}

type TextSink = (delta: string) => void;
type Frame = { type: string; data: ObjectValue };

class ChatStream {
  argumentDeltas = 0;
  private content: string | null = null;
  private reasoning: string;
  private calls = new Map<number, { id?: string; name?: string; args: string }>();
  private reason: string;
  private usage: ObjectValue;
  private done = false;

  event({ data, type }: Frame, emit: TextSink) {
    if (this.done) invalid();
    if (type === "[DONE]") {
      this.done = true;
      return;
    }
    const usage = data.usage != null ? object(data.usage) : undefined;
    const choices = list(data.choices);
    if (!choices.length && usage) {
      if (this.reason) this.usage = usage;
      return;
    }
    if (choices.length !== 1 || this.reason) invalid();
    const choice = object(choices[0]);
    if (choice.index !== 0) invalid();
    const delta = object(choice.delta);
    if ((delta.role && delta.role !== "assistant") || delta.refusal || delta.function_call) invalid();
    if (delta.content != null) {
      const part = string(delta.content);
      this.content = (this.content ?? "") + part;
      emit(part);
    }
    if (delta.reasoning_content != null) this.reasoning = (this.reasoning ?? "") + string(delta.reasoning_content);
    for (const raw of list(delta.tool_calls ?? [])) {
      const item = object(raw);
      const i = index(item.index);
      const call = this.calls.get(i) ?? { args: "" };
      if (i >= 32 || (item.type && item.type !== "function")) invalid();
      if (item.id != null) {
        if (call.id && item.id !== call.id) invalid();
        call.id = identifier(item.id);
      }
      const fn = object(item.function ?? {});
      if (fn.name != null) {
        if (call.name && fn.name !== call.name) invalid();
        call.name = identifier(fn.name);
      }
      if (fn.arguments) this.argumentDeltas++;
      if (fn.arguments != null) call.args += string(fn.arguments);
      this.calls.set(i, call);
    }
    if (choice.finish_reason != null) {
      this.reason = string(choice.finish_reason);
      this.usage = usage;
    }
  }

  result(): ObjectValue {
    if (!this.done || !this.reason) return { status: "incomplete" };
    const calls = Array.from({ length: this.calls.size }, (_, i) => {
      const call = this.calls.get(i) ?? invalid();
      return { type: "function", id: call.id, function: { name: call.name, arguments: call.args } };
    });
    const message = { role: "assistant", content: this.content, reasoning_content: this.reasoning, tool_calls: calls };
    return { choices: [{ finish_reason: this.reason, message }], usage: this.usage };
  }
}

type PartialFunction = { itemId?: string; id?: string; name?: string; args?: string; complete?: boolean };

class ResponsesStream {
  argumentDeltas = 0;
  private id: string;
  private terminal: ObjectValue;
  private partial = new Map<number, PartialFunction>();
  private text = "";
  private done = false;

  event({ data, type }: Frame, emit: TextSink) {
    if (type === "[DONE]" && this.terminal && !this.done) {
      this.done = true;
      return;
    }
    if (this.terminal) invalid();
    if (data.response != null) {
      const response = object(data.response);
      if (response.id != null) {
        if (this.id && this.id !== response.id) invalid();
        this.id = identifier(response.id);
      }
      if (["response.completed", "response.incomplete", "response.failed", "response.cancelled"].includes(type)) {
        const status = type.slice("response.".length);
        if (response.status && response.status !== status) invalid();
        if (status === "completed") {
          const output = list(response.output ?? []);
          for (const [i, part] of this.partial) this.match(part, object(output[i]));
          if (this.text) {
            const final = output
              .map(object)
              .filter(item => item.type === "message")
              .flatMap(item => list(item.content))
              .map(object)
              .filter(part => part.type === "output_text")
              .map(part => string(part.text))
              .join("");
            if (this.text !== (final || response.output_text)) invalid();
          }
        }
        this.terminal = { ...response, status };
      }
    } else if (type === "response.output_text.delta") {
      this.text += string(data.delta);
      emit(string(data.delta));
    } else if (type === "response.function_call_arguments.delta" || type === "response.function_call_arguments.done") {
      const part = this.part(data.output_index);
      if (part.itemId && part.itemId !== data.item_id) invalid();
      part.itemId = identifier(data.item_id);
      if (type.endsWith(".delta")) {
        if (part.complete) invalid();
        if (data.delta) this.argumentDeltas++;
        part.args = (part.args ?? "") + string(data.delta);
      } else {
        if (part.complete || (part.args != null && part.args !== data.arguments)) invalid();
        part.args = string(data.arguments);
        part.complete = true;
      }
    } else if (type === "response.output_item.added" || type === "response.output_item.done") {
      const item = object(data.item);
      if (item.type !== "function_call") return;
      const part = this.part(data.output_index);
      if (type.endsWith(".done")) {
        this.match(part, item);
        part.args = string(item.arguments);
        part.complete = true;
      } else {
        if (part.itemId) invalid();
        if (item.arguments) part.args = string(item.arguments);
      }
      part.id = identifier(item.call_id);
      part.name = identifier(item.name);
      part.itemId = identifier(item.id);
    } else if (type === "[DONE]") invalid();
  }

  private match(part: PartialFunction, item: ObjectValue) {
    if (
      item.type !== "function_call" ||
      (part.itemId && item.id !== part.itemId) ||
      (part.id && item.call_id !== part.id) ||
      (part.name && item.name !== part.name) ||
      (part.args != null && item.arguments !== part.args)
    )
      invalid();
  }

  private part(raw: unknown) {
    const i = index(raw);
    if (!this.partial.has(i)) this.partial.set(i, {});
    if (this.partial.size > 32) invalid();
    return this.partial.get(i);
  }

  result(): ObjectValue {
    return this.terminal ?? { status: "incomplete" };
  }
}

class MessagesStream {
  argumentDeltas = 0;
  private started = false;
  private content: ObjectValue[] = [];
  private block: ObjectValue;
  private json: string;
  private usage: ObjectValue;
  private reason: string;
  private done = false;

  event({ type, data }: Frame, emit: TextSink) {
    if (this.done) invalid();
    if (type === "ping") return;
    if (type === "message_start") {
      if (this.started) invalid();
      const message = object(data.message);
      if (message.role !== "assistant" || list(message.content).length) invalid();
      this.started = true;
      if (message.usage != null) {
        // Input is known at start. Output is provisional until message_delta.
        this.usage = { ...object(message.usage) };
        delete this.usage.output_tokens;
        delete this.usage.total_tokens;
      }
      return;
    }
    if (!this.started) invalid();
    if (type === "message_stop") {
      if (!this.reason || this.block) invalid();
      this.done = true;
      return;
    }
    if (this.reason) invalid();
    if (type === "message_delta") {
      if (this.block) invalid();
      this.reason = string(object(data.delta).stop_reason);
      if (data.usage != null) this.usage = { ...this.usage, ...object(data.usage) };
      return;
    }
    if (index(data.index) !== this.content.length) invalid();
    if (type === "content_block_start") {
      if (this.block) invalid();
      this.block = object(data.content_block);
      this.json = "";
      if (this.block.type === "text") emit(string(this.block.text));
      return;
    }
    if (!this.block) invalid();
    const { block } = this;
    if (type === "content_block_stop") {
      if (this.json) {
        if (Object.keys(object(block.input)).length) invalid();
        block.input = object(parseJson(this.json));
      }
      this.content.push(block);
      this.block = null;
      return;
    }
    if (type !== "content_block_delta") invalid();
    const delta = object(data.delta);
    if (block.type === "text" && delta.type === "text_delta") {
      block.text = string(block.text) + string(delta.text);
      emit(string(delta.text));
    } else if (block.type === "tool_use" && delta.type === "input_json_delta") {
      if (delta.partial_json) this.argumentDeltas++;
      this.json += string(delta.partial_json);
    } else if (block.type === "thinking" && delta.type === "thinking_delta")
      block.thinking = string(block.thinking) + string(delta.thinking);
    else if (block.type === "thinking" && delta.type === "signature_delta")
      block.signature = string(block.signature ?? "") + string(delta.signature);
    else invalid();
  }

  result(): ObjectValue {
    return this.done
      ? { content: this.content, stop_reason: this.reason, usage: this.usage }
      : { status: "incomplete" };
  }
}

/** A frame can span many reads, including a split UTF-8 code point or CRLF pair.
 * Only displayable text leaves the accumulator before the terminal event and HTTP EOF. */
export class ModelStream implements ProviderStream {
  get argumentDeltas() {
    return this.parser.argumentDeltas;
  }
  private readonly decoder = new TextDecoder("utf-8", { fatal: true });
  private readonly parser: ChatStream | ResponsesStream | MessagesStream;
  private line = "";
  private cr = false;
  private data: string[] = [];
  private event = "";
  private failed = false;
  private readonly metadata: ProviderResponse = {};

  constructor(
    type: LlmConfiguration["type"],
    private readonly emit: TextSink
  ) {
    this.parser =
      type === "chat" ? new ChatStream() : type === "responses" ? new ResponsesStream() : new MessagesStream();
  }

  write(chunk: Buffer) {
    const decoded = this.decoder.decode(chunk, { stream: true });
    let begin = 0;
    for (let i = 0; i < decoded.length; i++) {
      const c = decoded[i];
      if (c === "\n" || c === "\r") {
        if (!(this.cr && c === "\n")) this.accept(this.line + decoded.slice(begin, i));
        this.line = "";
        begin = i + 1;
      }
      this.cr = c === "\r";
    }
    this.line += decoded.slice(begin);
  }

  private accept(line: string) {
    if (this.failed) return;
    if (line.startsWith("data:")) this.data.push(line.slice(5).replace(/^ /, ""));
    else if (line.startsWith("event:")) this.event = line.slice(6).trim();
    else if (!line) {
      const raw = this.data.join("\n").trim();
      const { event } = this;
      this.data = [];
      this.event = "";
      if (!raw) return;
      if (raw === "[DONE]") {
        this.parser.event({ type: raw, data: {} }, this.emit);
        return;
      }
      const data = object(parseJson(raw));
      const type = string(data.type ?? event);
      if (data.error || type === "error" || event === "error") {
        this.failed = true;
        return;
      }
      if (event && event !== "message" && event !== type) invalid();
      const source =
        this.parser instanceof ResponsesStream
          ? data.response
          : this.parser instanceof MessagesStream
            ? data.message
            : data;
      if (source != null) {
        const item = object(source);
        for (const key of ["model", "system_fingerprint", "id"] as const) {
          if (item[key] == null || item[key] === "") continue;
          const value = string(item[key]);
          if (value.length > 512) invalid();
          if (this.metadata[key] && this.metadata[key] !== value) {
            if (key === "id") invalid();
            throw new AiError("PROVIDER_MODEL_CHANGED");
          }
          this.metadata[key] = value;
        }
      }
      this.parser.event({ type, data }, this.emit);
    }
  }

  finish(): ProviderResponse {
    this.decoder.decode();
    if (this.failed) return { error: true };
    if (this.data.length || this.event || this.line.trim()) return { status: "incomplete" };
    const result = this.parser.result();
    return { ...result, ...this.metadata };
  }

  json(text: string): ProviderResponse {
    return object(parseJson(text));
  }
}
