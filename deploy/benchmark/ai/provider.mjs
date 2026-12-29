import http from "node:http";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { setTimeout as pause } from "node:timers/promises";

import { blockReply, proposal } from "./proposal.mjs";
import frozen from "./arms.json" with { type: "json" };

export const scriptedModel = "fixture-v1";
const { tokenModel, timingPresets } = frozen.scripted;
export const defaultTiming = Object.freeze({ ...tokenModel, ...timingPresets.fast });

// Role and scripted output are stable across different dispatch orders and random candidate IDs.
export function answerDelay(seed, role, value, timeScale) {
  if (!Number.isSafeInteger(seed) || !Number.isFinite(timeScale) || timeScale <= 0)
    throw new Error("INVALID_PROVIDER_TIMING");
  const hash = createHash("sha256")
    .update(JSON.stringify([seed, role, value]))
    .digest();
  return Math.round((8000 + (hash.readUInt32BE(0) % 32001)) / timeScale);
}

export function timingOptions(timingPreset = "realistic", timeScale = 1) {
  if (!Object.hasOwn(timingPresets, timingPreset) || !Number.isFinite(timeScale) || timeScale <= 0)
    throw new Error("INVALID_PROVIDER_TIMING");
  return { timingPreset, timeScale };
}

// Delay only. The visible artifact, token consumption and tariff are never scaled.
export function simulation(body, answer, adapter, difficulty, clock) {
  const input = Math.ceil(Buffer.byteLength(JSON.stringify(body)) / clock.bytesPerToken);
  const cachedInput = Math.floor(input * clock.cachedFraction);
  const cacheWrites = adapter === "anthropic" ? Math.floor(input * clock.cacheWriteFraction) : 0;
  const visibleOutput = Math.ceil(Buffer.byteLength(encoded(answer.value)) / clock.bytesPerToken);
  const reasoning = clock.reasoningFactor
    ? Math.ceil(visibleOutput * clock.reasoningFactor[answer.role] * clock.difficultyFactor[difficulty])
    : 0;
  if (!Number.isSafeInteger(reasoning)) throw new Error("INVALID_PROVIDER_TIMING");
  const output = visibleOutput + reasoning;
  const prefillMs =
    ((input - cachedInput) * (clock.uncachedMsPerThousand ?? 0) + cachedInput * (clock.cachedMsPerThousand ?? 0)) /
    1000;
  const firstTokenMs = (clock.firstTokenMs + prefillMs) / clock.timeScale;
  const decodeMs = Math.ceil((1000 * output) / clock.tokensPerSecond) / clock.timeScale;
  return {
    role: answer.role,
    input,
    cachedInput,
    cacheWrites,
    visibleOutput,
    reasoning,
    output,
    firstTokenMs,
    decodeMs
  };
}

export const failureKinds = ["429", "poll-429", "timeout", "truncated", "broken"];

const encoded = data => (typeof data === "string" ? data : JSON.stringify(data));
const duration = start => Math.round(performance.now() - start);

function text(message) {
  if (!message) return "";
  if (typeof message === "string") return message;
  if (Array.isArray(message)) return message.map(text).join("");
  return message.text || text(message.content);
}

function challenge(fixture, prompt) {
  // Target IDs belong to the server. Match the authored algorithm after the ID is assigned.
  const index = fixture.qualityPlan.targets.findIndex(target =>
    prompt.includes('"algorithm":' + JSON.stringify(target.algorithm))
  );
  if (index < 0) throw new Error("UNKNOWN_CHALLENGE");
  return fixture.wrong[index].source;
}

// Keep the original scripted response for old prompts. A seeded job
// explicitly supplies the new generator interface, including a redraw index.
function caseGenerator(source) {
  const body = source
    .replace(
      /std::random_device rd;[\s\S]*?auto draw = .*?; };/,
      "auto draw = [&](ll lo, ll hi) { return rnd.next(lo, hi); };"
    )
    .replace(
      "const int subtask = atoi(argv[1]), k = atoi(argv[2]);",
      `
    int taskNumber, scenario, redraw;
    string caseValue;
    if (!(cin >> taskNumber >> scenario >> caseValue >> redraw)) return 1;
    char* args[] = {argv[0], caseValue.data()};
    registerGen(2, args, 1);
    const int subtask = taskNumber, k = redraw ? 10000 + redraw : scenario;`
    )
    .replace("shuffle(bits.begin(),bits.end(),rnd)", "::shuffle(bits.begin(),bits.end())");
  if (!body.includes("registerGen(") || body.includes("random_device")) throw new Error("MISSING_SEEDED_GENERATOR");
  return '#include "testlib.h"\n' + body;
}

export function answerFor(fixture, prompt) {
  const program = prompt.match(/^(?:Generate|Repair) ONLY ([\w-]+)\.cpp/);
  if (program) {
    const name = program[1];
    const source = name === "challenge" ? challenge(fixture, prompt) : fixture.programs[name];
    if (!Object.hasOwn(fixture.programs, name) && name !== "challenge") throw new Error("UNKNOWN_PROGRAM");
    if (typeof source !== "string" || !source) throw new Error("MISSING_PROGRAM");
    const seeded = ["make", "small-make"].includes(name) && prompt.includes("private 64-character case value");
    return { role: name, value: seeded ? caseGenerator(source) : source };
  }
  const locale = prompt.match(/^Translate the statement into (zh_CN|en_US)/)?.[1];
  if (locale) return { role: "translate", value: fixture.translation[locale] };
  const language = prompt.match(/^Write a rigorous original tutorial in (en_US|zh_CN)/)?.[1];
  const translated = prompt.match(/^Translate this accepted explanation from (?:en_US|zh_CN) to (en_US|zh_CN)/)?.[1];
  if (language || translated) {
    const text = fixture.tutorial[language || translated].split("\n\n```cpp")[0] + "\n\n<!-- REFERENCE SOLUTION -->";
    return {
      role: language ? "tutorial" : "tutorial.translate",
      value: language
        ? {
            text,
            algorithm: fixture.qualityPlan.correctAlgorithms[0],
            complexity: fixture.tutorial[language].split("\n\n```cpp")[0].slice(-500)
          }
        : { text }
    };
  }
  const actions = [
    [
      "Extract this programming problem",
      "import",
      prompt.includes("AMBIGUOUS_TYPE")
        ? { ...fixture.extraction, communicationMode: fixture.communicationMode ?? null, error: null }
        : fixture.extraction
    ],
    ["Extract the exact PUBLIC task contract", "contract", fixture.contract],
    ["Classify the algorithms", "tags", { tags: fixture.tags }],
    ["Estimate Codeforces", "difficulty", { difficulty: fixture.difficulty === "difficult" ? 2200 : 1000 }],
    ["Write an original", "tutorial", fixture.tutorial],
    ["Design a test-data plan", "plan", fixture.plan],
    ["Independently analyze this programming problem", "quality-plan", fixture.qualityPlan],
    ["Generate a GCC 14 C++17 communication grader", "grader", fixture.grader],
    ["Identify candidate original", "source", { candidates: [], queries: [], reason: "No source evidence" }],
    ["Reply OK.", "test", "OK"]
  ];
  const action = actions.find(([prefix]) => prompt.startsWith(prefix));
  if (!action || action[2] === undefined) throw new Error("UNKNOWN_PROMPT");
  return { role: action[1], value: action[2] };
}

// The subset of JSON Schema in the application's strict structured-output and function requests.
function matches(value, schema) {
  if (!schema || typeof schema !== "object") return false;
  if (Array.isArray(schema.anyOf)) return schema.anyOf.some(option => matches(value, option));
  if (schema.enum && !schema.enum.includes(value)) return false;
  if (Object.hasOwn(schema, "const") && value !== schema.const) return false;
  switch (schema.type) {
    case "object":
      return (
        !!value &&
        typeof value === "object" &&
        !Array.isArray(value) &&
        (schema.required || []).every(k => Object.hasOwn(value, k)) &&
        Object.entries(value).every(([key, child]) =>
          Object.hasOwn(schema.properties || {}, key)
            ? matches(child, schema.properties[key])
            : schema.additionalProperties !== false
        )
      );
    case "array":
      return (
        Array.isArray(value) &&
        value.length >= (schema.minItems ?? 0) &&
        value.length <= (schema.maxItems ?? Infinity) &&
        value.every(child => matches(child, schema.items))
      );
    case "integer":
      return Number.isSafeInteger(value);
    case "number":
      return Number.isFinite(value);
    case "boolean":
      return typeof value === "boolean";
    case "null":
      return value === null;
    case "string":
      return (
        typeof value === "string" &&
        value.length >= (schema.minLength ?? 0) &&
        value.length <= (schema.maxLength ?? Infinity) &&
        (!schema.pattern || (schema.pattern === "^[a-z][a-z0-9_-]*$" && /^[a-z][a-z0-9_-]*$/.test(value)))
      );
    default:
      return false;
  }
}

function turn(fixture, body, toolScript) {
  const messages = body.input || body.messages;
  const action = Array.isArray(messages) && proposal(fixture, messages, caseGenerator);
  if (action) return action;
  const prompt = text(Array.isArray(messages) ? messages.at(-1) : messages);
  if (body.tools?.length && body.tool_choice !== "none") {
    const definitions = body.tools.map(tool => tool.function ?? tool);
    const last = messages?.at?.(-1);
    if (
      last?.role === "tool" ||
      last?.type === "function_call_output" ||
      (Array.isArray(last?.content) && last.content.some(c => c.type === "tool_result"))
    )
      return { role: "tool-result", value: "OK" };
    const selected = body.tool_choice?.function?.name ?? body.tool_choice?.name;
    const calls = toolScript?.length ? toolScript : [{ name: selected ?? definitions[0].name, args: {} }];
    for (const { name, args } of calls) {
      const definition = definitions.find(d => d.name === name);
      const schema = definition?.parameters ?? definition?.input_schema;
      if (!definition || (schema && !matches(args, schema))) throw new Error("TOOL_SCHEMA_MISMATCH");
    }
    return { role: "tool", calls, value: calls };
  }
  const response = answerFor(fixture, prompt);
  const format = body.response_format?.json_schema ?? body.text?.format ?? body.output_config?.format;
  if (format?.schema && !matches(response.value, format.schema)) throw new Error("SCHEMA_MISMATCH");
  return response;
}

function usageFor(adapter, { input, cachedInput: cached, cacheWrites: writes, output, reasoning }) {
  if (adapter === "anthropic")
    return {
      input_tokens: input - cached - writes,
      cache_read_input_tokens: cached,
      cache_creation_input_tokens: writes,
      output_tokens: output
    };
  if (adapter === "chat")
    return {
      prompt_tokens: input,
      prompt_tokens_details: { cached_tokens: cached },
      completion_tokens: output,
      completion_tokens_details: { reasoning_tokens: reasoning },
      total_tokens: input + output
    };
  return {
    input_tokens: input,
    input_tokens_details: { cached_tokens: cached },
    output_tokens: output,
    output_tokens_details: { reasoning_tokens: reasoning },
    total_tokens: input + output
  };
}

function envelope(adapter, id, turn, usage) {
  const content = encoded(turn.value);
  const calls = turn.calls?.map(({ name, args }, index) => ({ name, args, id: "call_" + id + "_" + index }));
  const common = { id, model: scriptedModel, usage };
  if (adapter === "chat") {
    const message = calls
      ? {
          role: "assistant",
          content: null,
          tool_calls: calls.map(({ id, name, args }) => ({
            id,
            type: "function",
            function: { name, arguments: encoded(args) }
          }))
        }
      : { role: "assistant", content };
    return {
      ...common,
      object: "chat.completion",
      choices: [{ index: 0, message, finish_reason: calls ? "tool_calls" : "stop" }]
    };
  }
  if (adapter === "anthropic")
    return {
      ...common,
      type: "message",
      role: "assistant",
      stop_reason: calls ? "tool_use" : "end_turn",
      content: calls?.map(({ id, name, args }) => ({ type: "tool_use", id, name, input: args })) || [
        { type: "text", text: content }
      ]
    };
  return {
    ...common,
    object: "response",
    status: "completed",
    output: calls?.map(({ id, name, args }) => ({
      type: "function_call",
      id: "fc_" + id,
      name,
      arguments: encoded(args),
      call_id: id,
      status: "completed"
    })) || [
      {
        type: "message",
        id: "msg_" + id,
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: content, annotations: [] }]
      }
    ]
  };
}

function pieces(value) {
  const chars = [...value];
  const size = Math.ceil(chars.length / 5) || 1;
  const chunks = [];
  for (let i = 0; i < chars.length; i += size) chunks.push(chars.slice(i, i + size).join(""));
  return chunks;
}

export function frames(adapter, body) {
  const events = [];
  const named = (type, data = {}) =>
    events.push("event: " + type + "\ndata: " + JSON.stringify({ type, ...data }) + "\n\n");
  if (adapter === "chat") {
    const chunk = (delta, finish_reason = null) =>
      events.push(
        "data: " +
          JSON.stringify({
            id: body.id,
            model: body.model,
            object: "chat.completion.chunk",
            choices: [{ index: 0, delta, finish_reason }]
          }) +
          "\n\n"
      );
    const { message, finish_reason } = body.choices[0];
    chunk({ role: "assistant" });
    if (message.tool_calls) {
      for (const [index, call] of message.tool_calls.entries()) {
        chunk({ tool_calls: [{ index, ...call, function: { ...call.function, arguments: "" } }] });
        for (const part of pieces(call.function.arguments))
          chunk({ tool_calls: [{ index, function: { arguments: part } }] });
      }
    } else for (const part of pieces(message.content)) chunk({ content: part });
    chunk({}, finish_reason);
    events.push(
      "data: " +
        JSON.stringify({ id: body.id, object: "chat.completion.chunk", choices: [], usage: body.usage }) +
        "\n\n",
      "data: [DONE]\n\n"
    );
  } else if (adapter === "anthropic") {
    named("message_start", {
      message: { ...body, content: [], stop_reason: null, usage: { ...body.usage, output_tokens: 0 } }
    });
    for (const [index, block] of body.content.entries()) {
      const tool = block.type === "tool_use";
      named("content_block_start", {
        index,
        content_block: tool ? { ...block, input: {} } : { type: "text", text: "" }
      });
      for (const part of pieces(tool ? encoded(block.input) : block.text))
        named("content_block_delta", {
          index,
          delta: tool ? { type: "input_json_delta", partial_json: part } : { type: "text_delta", text: part }
        });
      named("content_block_stop", { index });
    }
    named("message_delta", {
      delta: { stop_reason: body.stop_reason, stop_sequence: null },
      usage: { output_tokens: body.usage.output_tokens }
    });
    named("message_stop");
  } else {
    named("response.created", { response: { ...body, status: "in_progress", usage: null, output: [] } });
    for (const [output_index, item] of body.output.entries()) {
      const tool = item.type === "function_call";
      const info = { output_index, item_id: item.id, ...(tool ? {} : { content_index: 0 }) };
      const event = tool ? "response.function_call_arguments" : "response.output_text";
      const value = tool ? item.arguments : item.content[0].text;
      named("response.output_item.added", {
        output_index,
        item: {
          ...item,
          status: "in_progress",
          ...(tool ? { arguments: "" } : { content: [] })
        }
      });
      for (const delta of pieces(value)) named(event + ".delta", { ...info, delta });
      named(event + ".done", { ...info, [tool ? "arguments" : "text"]: value });
      named("response.output_item.done", { output_index, item });
    }
    named("response.completed", { response: body });
  }
  return events;
}

/** Pure request handler shared by the HTTP fixture and offline wire-contract checks. */
export function responder({
  fixture,
  failures = [],
  delaySeed,
  timingPreset = "fast",
  timeScale = 1,
  timing = {},
  toolScript,
  recoverFirst = false
}) {
  const mode = timingOptions(timingPreset, timeScale);
  const clock = { ...tokenModel, ...timingPresets[timingPreset], ...timing, ...mode };
  if (
    !fixture ||
    !failures.every(f => failureKinds.includes(f)) ||
    !Object.entries(timing).every(([key, n]) => Object.hasOwn(defaultTiming, key) && Number.isFinite(n) && n >= 0) ||
    !clock.tokensPerSecond ||
    !clock.bytesPerToken ||
    clock.cachedFraction + clock.cacheWriteFraction > 1
  )
    throw new Error("INVALID_PROVIDER_OPTIONS");
  const remaining = [...failures];
  const pending = new Map();
  const log = [];
  let generations = 0;
  function take(name) {
    const index = remaining.indexOf(name);
    if (index < 0) return false;
    remaining.splice(index, 1);
    return true;
  }
  function request(method, url, body = {}) {
    const path = url.replace(/^\/v1\//, "/");
    const adapter = { "/messages": "anthropic", "/chat/completions": "chat", "/responses": "responses" }[path];
    const row = {
      sequence: log.length + 1,
      startMs: Date.now(),
      elapsedMs: null,
      operation: "unknown",
      status: 400,
      input: null,
      cachedInput: null,
      cacheWrites: null,
      output: null,
      visibleOutput: null,
      reasoning: null,
      firstTokenMs: null,
      decodeMs: null
    };
    log.push(row);
    const respond = (status, data, waitMs = 0, stream = false, firstTokenMs = 0) => {
      row.status = status;
      return { status, data, row, waitMs, stream, firstTokenMs };
    };
    const fail = (status, code, waitMs) => respond(status, { error: { code } }, waitMs);
    try {
      if (method === "GET" && path === "/models") {
        row.operation = "models";
        return respond(200, { data: [{ id: scriptedModel }], has_more: false });
      }
      if (method === "POST" && path === "/search") {
        row.operation = "search";
        return respond(200, { usage: { credits: 1 }, results: [] }, clock.firstTokenMs / timeScale);
      }
      const poll = /^\/responses\/(resp_\d+)(\/cancel)?$/.exec(path);
      if (poll && method === (poll[2] ? "POST" : "GET")) {
        row.operation = poll[2] ? "cancel" : "poll";
        row.generation = Number(poll[1].slice(5));
        const previous = pending.get(poll[1]);
        if (!previous) return fail(404, "RESPONSE_UNKNOWN");
        if (poll[2]) {
          previous.data = { object: "response", id: poll[1], status: "cancelled" };
          return respond(200, previous.data);
        }
        if (take("poll-429")) return fail(429, "RATE_LIMITED");
        Object.assign(row, previous.report);
        return respond(200, previous.data, previous.report.firstTokenMs + previous.report.decodeMs);
      }
      if (method !== "POST" || !adapter) return fail(404, "UNKNOWN_ENDPOINT");
      row.operation = "generate";
      row.adapter = adapter;
      row.generation = ++generations;
      if (take("429")) return fail(429, "RATE_LIMITED");
      if (take("timeout")) return fail(408, "TIMEOUT", clock.timeoutMs / timeScale);
      const answer = turn(fixture, body, toolScript);
      row.role = answer.role;
      if (answer.role === "make" && take("broken")) {
        const file = answer.value?.args?.files?.find?.(f => f.name === "make");
        const broken = "int main() { return missing_symbol; }";
        if (file) file.code = broken;
        else answer.value = broken;
        row.injected = "broken";
      }
      if (answer.value?.name === "submit_artifacts" && text(body.messages?.[0]).includes("prefer plain C++ blocks"))
        answer.value = blockReply(answer.value);
      const report = simulation(body, answer, adapter, fixture.difficulty, clock);
      if (delaySeed != null) {
        const total = answerDelay(delaySeed, answer.role, answer.value, timeScale);
        report.firstTokenMs = Math.min(report.firstTokenMs, total);
        report.decodeMs = total - report.firstTokenMs;
      }
      const usage = usageFor(adapter, report);
      const data = envelope(adapter, "resp_" + generations, answer, usage);
      if (adapter === "responses" && body.background) {
        pending.set(data.id, { report, data });
        if (pending.size > 512) pending.delete(pending.keys().next().value);
        if ((recoverFirst && generations === 1) || remaining.includes("poll-429"))
          return respond(200, { id: data.id, object: "response", status: "queued" });
      }
      if (!row.injected && take("truncated")) row.injected = "truncated";
      else Object.assign(row, report);
      return respond(200, data, report.firstTokenMs + report.decodeMs, body.stream === true, report.firstTokenMs);
    } catch (error) {
      return fail(
        400,
        [
          "INVALID_PROVIDER_TIMING",
          "SCHEMA_MISMATCH",
          "TOOL_SCHEMA_MISMATCH",
          "UNKNOWN_PROMPT",
          "UNKNOWN_PROGRAM",
          "MISSING_PROGRAM",
          "UNKNOWN_CHALLENGE"
        ].includes(error.message)
          ? error.message
          : "INVALID_REQUEST"
      );
    }
  }
  return { request, log, timing: clock };
}

export async function startProvider(options) {
  let script = responder(options);
  const server = http.createServer(async (req, res) => {
    const start = performance.now();
    const disconnected = new AbortController();
    res.once("close", () => disconnected.abort());
    const wait = milliseconds => pause(milliseconds, undefined, { signal: disconnected.signal });
    let response;
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 16 * 1024 * 1024) throw new Error("REQUEST_TOO_LARGE");
        chunks.push(chunk);
      }
      response = script.request(req.method, req.url, chunks.length ? JSON.parse(Buffer.concat(chunks)) : {});
      const { row, waitMs, stream, status, data, firstTokenMs } = response;
      const truncated = row.injected === "truncated";
      res.writeHead(status, { "Content-Type": stream ? "text/event-stream" : "application/json" });
      if (stream) {
        const parts = frames(row.adapter, data);
        if (truncated) parts.length = Math.ceil(parts.length / 2);
        await wait(firstTokenMs);
        for (const [i, part] of parts.entries()) {
          if (i)
            await wait(
              Math.max(0, start + firstTokenMs + ((waitMs - firstTokenMs) * i) / (parts.length - 1) - performance.now())
            );
          if (res.destroyed) break;
          res.write(part);
        }
      } else {
        await wait(waitMs);
        const payload = JSON.stringify(data);
        res.write(truncated ? payload.slice(0, Math.floor(payload.length / 2)) : payload);
      }
      res.end();
    } catch {
      if (disconnected.signal.aborted) {
        if (response) response.row.aborted = true;
        return;
      }
      if (!res.headersSent) res.writeHead(400);
      res.end();
    } finally {
      if (response) response.row.elapsedMs = duration(start);
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    url: "http://127.0.0.1:" + server.address().port,
    get log() {
      return script.log;
    },
    reset(failures = []) {
      script = responder({ ...options, failures });
    },
    timing: script.timing,
    async close() {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    }
  };
}
