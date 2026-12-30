import { randomUUID } from "crypto";

import { buildTurn, parseTurn } from "./adapters";
import type { ModelOperation, ToolDefinition, Turn } from "./contracts";
import type { Continuation } from "./continuation";
import { quote } from "./limits";
import {
  adapterRevision,
  capabilities,
  modelBinding,
  type Capability,
  type Observations,
  type Proof,
  type Retention
} from "./settings";
import { ModelStream } from "./stream";
import { checkOutput, observedModel, type ProviderEvidence } from "./provider-evidence";
import { object, parseJson } from "./validation";

import { dispatch, structuredOutputBody } from "../ai-model-dispatch";
import { requestGeneration, validateBaseUrl } from "../ai-provider";
import { providerBindingHash, responsesRecoveryEnabled } from "../ai-responses";
import { currentAiRuntime, withAiRuntime, IMAGE_TOKEN_ESTIMATE } from "../ai-runtime";
import { AiError, type LlmConfiguration } from "../ai.types";
import { usageSnapshot } from "../observability/accounting";

const budget = { generations: 14, inputTokens: 24576, outputTokens: 1792, seconds: 60 };
const ttl = 7 * 86400000;
const tool: ToolDefinition = {
  name: "read_file",
  description: "Synthetic test only. Return the value of line 1 or 2.",
  schema: {
    type: "object",
    properties: { line: { type: "integer", enum: [1, 2] } },
    required: ["line"],
    additionalProperties: false
  },
  parse(value) {
    if (value.line !== 1 && value.line !== 2) throw new AiError("INVALID_TOOL_CALL");
    return value;
  }
};
const spec = {
  name: "test",
  schema: {
    type: "object",
    properties: { value: { type: "string", enum: ["OK"] } },
    additionalProperties: false,
    required: ["value"]
  }
};
// One synthetic pixel. No file, attachment or URL is read.
const pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";

export function preview(config: LlmConfiguration, retention: Retention) {
  validateBaseUrl(config.baseUrl);
  if (!config.model || !config.apiKey) throw new AiError("LLM_NOT_CONFIGURED");
  return {
    provider: config.type,
    endpoint: config.baseUrl,
    model: config.model,
    reasoning: config.reasoning || "",
    retention,
    background: retention === "background" && responsesRecoveryEnabled(config),
    budget,
    sends: [
      "fixedPrompts",
      "syntheticTool",
      "syntheticPixel",
      ...(retention === "none" ? [] : ["syntheticResult", "providerContinuation"])
    ],
    estimate: quote(config.type, config.model, budget.inputTokens, budget.outputTokens),
    capabilities,
    revision: adapterRevision,
    validDays: 7
  };
}

interface ProbeOptions {
  action?: boolean;
  tools?: boolean;
  stream?: boolean;
  structured?: boolean;
  continuation?: Continuation;
  marker?: string;
  output?: number;
  image?: boolean;
  cache?: boolean;
  reasoning?: boolean;
  background?: boolean;
}

/** Only booleans and numeric counters cross the probe boundary. Generated tool calls are never executed. */
export async function probe(config: LlmConfiguration, retention: Retention, id: string): Promise<Proof> {
  const plan = preview(config, retention);
  const runtime = currentAiRuntime();
  if (
    !runtime?.checkActive ||
    !runtime.admit ||
    !runtime.record ||
    !runtime.claimResponse ||
    !runtime.saveResponse ||
    !runtime.checkEndpoint ||
    !runtime.nextResponseAttempt
  )
    throw new AiError("TURN_STORAGE_UNAVAILABLE");
  const signal = AbortSignal.timeout(budget.seconds * 1000);
  const results = Object.fromEntries(capabilities.map(c => [c, "untested"])) as Observations;
  const mark = (key: Capability, passed: boolean) => {
    results[key] = passed ? "passed" : "failed";
  };
  const left = { ...budget };
  let stopped = false;
  let observed: ProviderEvidence = {};
  const sessionId = randomUUID();
  const run = async (prompt: string, options: ProbeOptions = {}) => {
    if ((options.reasoning || options.tools) && Number(config.reasoning) >= (options.output ?? 128))
      throw new AiError("INVALID_REASONING_BUDGET");
    const generationId = randomUUID();
    const op: ModelOperation = {
      version: 1,
      kind: "model",
      id: randomUUID(),
      jobId: id,
      ownerId: runtime.ownerId,
      sessionId,
      attempt: 1,
      fence: "1",
      leaseOwner: id,
      workspaceHead: "0".repeat(64),
      deadline: new Date(Date.now() + 60000).toISOString(),
      limits: { toolCalls: 2, argumentBytes: 128, resultBytes: 512 }
    };
    const output = options.output ?? 128;
    const selected = {
      ...config,
      reasoning: options.reasoning || options.tools ? config.reasoning : "",
      maxTokens: output
    };
    const turn: Turn = {
      version: 1,
      operationId: op.id,
      generationId,
      binding: providerBindingHash(config),
      model: config.model,
      goal: "verify",
      role: "verifier",
      instructions: "Compatibility test. Follow the instruction exactly.",
      messages: [{ role: "user", content: prompt }],
      tools: options.tools || options.action ? [tool] : [],
      outputLimit: output,
      reasoningBudget: selected.reasoning ?? "",
      retention: { provider: options.background ? "background" : "none", continuationMs: 0 },
      mode: options.action ? "action" : "native",
      background: !!options.background,
      signal,
      results: (options.continuation?.pending ?? []).map(pair => ({
        ...pair,
        status: "ok",
        measurements: {},
        changed: [],
        diagnostics: [{ code: "VALUE", text: options.marker }],
        evidence: [],
        truncated: false
      }))
    };
    const { body, history } = buildTurn(selected, turn, op, options.continuation);
    if (retention === "none") delete body.include;
    if (!options.stream) {
      delete body.stream;
      delete body.stream_options;
    }
    if (options.structured)
      Object.assign(
        body,
        config.type === "anthropic"
          ? { output_config: { format: { type: "json_schema", schema: spec.schema } } }
          : structuredOutputBody({ ...config, structuredOutput: "json_schema" }, spec)
      );
    if (options.cache) body.cache_control = { type: "ephemeral" };
    if (options.image) {
      const url = `data:image/png;base64,${pixel}`;
      if (config.type === "responses")
        body.input = [
          {
            role: "user",
            content: [
              { type: "input_text", text: prompt },
              { type: "input_image", image_url: url }
            ]
          }
        ];
      else
        body.messages = [
          {
            role: "user",
            content: [
              { type: "text", text: prompt },
              config.type === "anthropic"
                ? { type: "image", source: { type: "base64", media_type: "image/png", data: pixel } }
                : { type: "image_url", image_url: { url } }
            ]
          }
        ];
    }
    if (config.type === "chat" && retention !== "background") body.store = false;
    const payload = options.background ? { ...body, background: true, store: false } : body;
    const input = Buffer.byteLength(JSON.stringify(payload)) + 128 + (options.image ? IMAGE_TOKEN_ESTIMATE : 0);
    if (input > left.inputTokens || output > left.outputTokens || left.generations <= 0)
      throw new AiError("MODEL_CHECK_LIMIT");
    left.inputTokens -= input;
    left.outputTokens -= output;
    left.generations--;
    let heldInput = input;
    let heldOutput = output;
    let textDelta = false;
    const stream = new ModelStream(config.type, delta => {
      if (delta) textDelta = true;
    });
    const data = await withAiRuntime(
      {
        ...runtime,
        signal,
        // No provider-supplied identifiers or diagnostics are needed for later recovery of a disposable check.
        saveResponse: (hash, value) => runtime.saveResponse(hash, { ...value, responseId: "" }),
        record: async (record, reservation) => {
          delete record.diagnostics;
          const extraInput = Math.max(0, (record.inputTokens ?? 0) - heldInput);
          const extraOutput = Math.max(0, (record.outputTokens ?? 0) - heldOutput);
          heldInput += extraInput;
          heldOutput += extraOutput;
          left.inputTokens -= extraInput;
          left.outputTokens -= extraOutput;
          await runtime.record(record, reservation);
        }
      },
      () =>
        dispatch.run({ stageId: op.id, generationId, operationKey: op.id, model: config.model }, () =>
          requestGeneration(selected, body, input + output, {
            stream,
            background: !!options.background,
            continuation: !!options.continuation,
            ...(options.background ? { probeBackground: mark } : {})
          })
        )
    );
    observed = observedModel(data, observed);
    checkOutput(data, config.type, output);
    const { reported, normalized } = usageSnapshot(data, config.type);
    if (normalized.input != null && normalized.output != null) mark("usage", true);
    if (normalized.read != null && normalized.input != null && normalized.read <= normalized.input)
      mark("cacheRead", true);
    if (reported.cache_creation_input_tokens != null && config.type === "anthropic") mark("cacheWrite", true);
    const limited =
      !!data &&
      !data.error &&
      (data.stop_reason === "max_tokens" ||
        data.choices?.[0]?.finish_reason === "length" ||
        (data.status === "incomplete" && data.incomplete_details?.reason === "max_output_tokens")) &&
      (normalized.output == null || normalized.output <= output);
    if (options.output || options.background)
      return { limited, state: undefined, text: "", calls: [], textDelta, stream };
    const parsed = parseTurn(selected, turn, op, data, history);
    return { ...parsed, text: parsed.text.trim(), limited, textDelta, stream };
  };
  const test = async (key: Capability, work: () => Promise<boolean>) => {
    if (stopped || signal.aborted) return;
    try {
      mark(key, await work());
    } catch (error) {
      if (error instanceof AiError && error.code === "PROVIDER_MODEL_CHANGED") throw error;
      if (error instanceof AiError && error.code === "INVALID_REASONING_BUDGET") return;
      if (error instanceof AiError && error.code === "PROVIDER_OUTPUT_LIMIT_EXCEEDED") {
        mark("outputLimit", false);
        stopped = true;
      }
      if (error instanceof AiError && error.code === "MODEL_CHECK_LIMIT") {
        stopped = true;
        return;
      }
      if (
        error instanceof AiError &&
        [
          "AI_BUDGET_EXCEEDED",
          "AI_PAUSED",
          "AI_BUSY",
          "AI_REQUEST_EXCEEDS_BUDGET",
          "PERMISSION_DENIED",
          "PRIVATE_ENDPOINT_BLOCKED",
          "ENDPOINT_NOT_APPROVED",
          "MODEL_SETTINGS_CHANGED"
        ].includes(error.code)
      )
        throw error;
      if (
        error instanceof AiError &&
        (error.providerDiagnostics?.httpStatus === 429 ||
          ["PROVIDER_ACKNOWLEDGEMENT_UNKNOWN", "PROVIDER_TIMEOUT", "PROVIDER_NETWORK_ERROR"].includes(error.code))
      )
        stopped = true;
      mark(key, false);
    }
  };
  const ok = "Reply only OK.";
  await test("text", async () => (await run(ok)).text === "OK");
  await test("stream", async () => {
    const r = await run(ok, { stream: true });
    return r.text === "OK" && r.textDelta;
  });
  const one = "Call read_file once for line 1. When its result arrives, reply with the VALUE text only.";
  await test("action", async () => {
    const r = await run("Return one tool action for read_file, line 1.", { action: true });
    return r.calls.length === 1 && r.calls[0].args.line === 1;
  });
  let state: Continuation;
  await test("single", async () => {
    const r = await run(one, { tools: true });
    if (r.calls.length !== 1 || r.calls[0].args.line !== 1) return false;
    state = r.state;
    return true;
  });
  await test("parallel", async () => {
    const r = await run("Call read_file twice in parallel, once for each line 1 and 2.", { tools: true });
    return r.calls.length === 2 && new Set(r.calls.map(call => call.args.line)).size === 2;
  });
  await test("arguments", async () => {
    const r = await run(one, { tools: true, stream: true });
    return r.calls.length === 1 && r.calls[0].args.line === 1 && r.stream.argumentDeltas > 0;
  });
  if (retention === "none") {
    results.roundTrip = "blocked";
    results.continuation = "blocked";
  } else if (state) {
    const marker = randomUUID().slice(0, 8);
    await test("roundTrip", async () => (await run(one, { tools: true, continuation: state, marker })).text === marker);
    const next = randomUUID().slice(0, 8);
    await test("continuation", async () => {
      const r = await run(one, { tools: true, continuation: state, marker: next, stream: true });
      return r.textDelta && r.text === next;
    });
  }
  await test("structured", async () => {
    const r = await run("Return a JSON object matching the supplied schema.", { structured: true });
    const value = object(parseJson(r.text));
    return Object.keys(value).length === 1 && value.value === "OK";
  });
  await test("outputLimit", async () =>
    (await run("Write the numbers from 1 to 100 in order.", { output: 16 })).limited);
  await test("context", async () => {
    const value = randomUUID().slice(0, 8);
    return (await run(`Code ${value}.${" test".repeat(384)} Repeat only the initial code.`)).text === value;
  });
  await test("image", async () =>
    (await run("Name the pixel color, uppercase English only.", { image: true })).text === "WHITE");
  if (config.reasoning && config.reasoning !== "none")
    await test("reasoning", async () => (await run(ok, { reasoning: true })).text === "OK");
  if (retention !== "background") results.cacheControl = "blocked";
  else if (config.type === "anthropic")
    await test("cacheControl", async () => (await run(ok, { cache: true })).text === "OK");
  if (plan.background) {
    await test("background", async () => {
      await run("Count from 1 to 100.", { background: true });
      return results.background === "passed";
    });
  } else if (retention !== "background") {
    results.background = "blocked";
    results.retrieval = "blocked";
    results.cancellation = "blocked";
  }
  if (left.generations < budget.generations) {
    for (const key of ["usage", "cacheRead", "cacheWrite"] as const)
      if (results[key] === "untested" && (key !== "cacheWrite" || config.type === "anthropic")) mark(key, false);
  }
  const now = Date.now();
  return {
    id,
    revision: adapterRevision,
    binding: modelBinding(config),
    observed,
    endpoint: config.baseUrl,
    provider: config.type,
    model: config.model,
    reasoning: config.reasoning || "",
    retention,
    checkedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + ttl).toISOString(),
    results
  };
}
