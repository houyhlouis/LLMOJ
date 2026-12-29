import http from "http";
import https from "https";
import { promises as dns } from "dns";
import { isIP } from "net";

import { currentModelDispatch, structuredOutputBody } from "./ai-model-dispatch";
import { searchSessions } from "./ai-search-session";
import { inspectProviderData, checkLiveBinding } from "./ai-source-safety";
import { safeHttpError } from "./ai-search-diagnostics";

import { AiError, LlmConfiguration, SearchConfiguration } from "./ai.types";

import {
  meterProviderRequest,
  AiRequestMetadata,
  currentAiRuntime,
  withAiRuntime,
  awaitAiActive,
  aiCancellationError,
  isBillableRequest,
  estimateTokens,
  IMAGE_TOKEN_ESTIMATE
} from "./ai-runtime";
import { recoverableResponse, responsesRecoveryEnabled } from "./ai-responses";
import { validateLlmConfiguration } from "./ai-validation";
import { boundedModel, workflowRequest } from "./configuration/budget";
import { taskRequest } from "./model/budget";
import { rejectCredential } from "./model/provider-evidence";
import { stricterRetention, requireRetention } from "./model/retention";

import { isPublicAddress } from "../common/public-address";

export { isPublicAddress };

export interface ProviderStream {
  write(chunk: Buffer): void;
  finish(): ProviderResponse;
  json(text: string): ProviderResponse;
}

interface ProviderTransport {
  method?: "DELETE";
  validate?: (response: ProviderResponse) => void;
  stream?: ProviderStream;
  postStarted: boolean;
  beforeSend?: (payload: unknown) => Promise<void>;
}

export interface ProviderUsage {
  total_tokens?: unknown;
  input_tokens?: unknown;
  prompt_tokens?: unknown;
  output_tokens?: unknown;
  completion_tokens?: unknown;
  input_tokens_details?: { cached_tokens?: unknown };
  prompt_tokens_details?: { cached_tokens?: unknown };
  output_tokens_details?: { reasoning_tokens?: unknown };
  completion_tokens_details?: { reasoning_tokens?: unknown };
  prompt_cache_hit_tokens?: unknown;
  cache_read_input_tokens?: unknown;
  cache_creation_input_tokens?: unknown;
  prompt_cache_miss_tokens?: unknown;
  credits?: unknown;
}
export interface ProviderResponse {
  model?: string;
  system_fingerprint?: string;
  id?: string;
  object?: string;
  status?: string;
  error?: unknown;
  stop_reason?: string;
  results?: Array<{ title?: string; url?: string; content?: unknown }>;
  usage?: ProviderUsage;
  data?: Array<{ id?: string }>;
  has_more?: boolean;
  last_id?: string;
  incomplete_details?: { reason?: string };
  output_text?: string;
  content?: Array<{ type?: string; text?: string }>;
  output?: Array<{ content?: Array<{ type?: string; text?: string }> }>;
  choices?: Array<{ finish_reason?: string; message?: { content?: string } }>;
  result?: {
    usage?: ProviderUsage;
    _meta?: { usage?: ProviderUsage };
    isError?: boolean;
    protocolVersion?: string;
    tools?: Array<{ name: string; inputSchema?: { properties?: Record<string, unknown> } }>;
    content?: unknown;
  };
}

function normalizedHostname(host: string): string | null {
  try {
    return new URL(`http://${isIP(host) === 6 ? `[${host}]` : host}/`).hostname.replace(/^\[|\]$/g, "");
  } catch {
    return null;
  }
}

/**
 * Private or local endpoints the server administrator allows for every user, as a comma- or space-separated
 * list of hosts with optional ports: `HYHOJ_AI_PRIVATE_HOSTS="llm.lan, 10.0.0.5:8000, [fd00::5]:8080"`.
 */
export function isAllowedPrivateHost(url: URL, env: Record<string, string | undefined> = process.env): boolean {
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  return (env.HYHOJ_AI_PRIVATE_HOSTS || "")
    .split(/[\s,]+/)
    .filter(Boolean)
    .some(entry => {
      const [, host, entryPort] = /^\[([^\]]+)\](?::(\d+))?$/.exec(entry) ||
        /^([^:]+):(\d+)$/.exec(entry) || [entry, entry, undefined];
      return normalizedHostname(host) === hostname && (!entryPort || Number(entryPort) === Number(port));
    });
}

/** A URL may never contain a secret. Keys are added to the outgoing request only. */
export function validateBaseUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new AiError("INVALID_BASE_URL");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash)
    throw new AiError("INVALID_BASE_URL");
  return url;
}

function decodedEvents(text: string) {
  return text
    .replace(/\r\n?/g, "\n")
    .split(/\n\n/)
    .map(event => {
      const lines = event.split(/\r?\n/);
      const data = lines
        .filter(line => line.startsWith("data:"))
        .map(line => line.slice(5).trimStart())
        .join("\n")
        .trim();
      if (!data || data === "[DONE]") return null;
      const value = JSON.parse(data);
      const type =
        value.type ||
        lines
          .find(line => line.startsWith("event:"))
          ?.slice(6)
          .trim();
      return { type, value };
    })
    .filter(Boolean);
}

/** Both non-streaming blank-line keepalives and SSE comments are valid provider traffic. */
export function parseProviderResponse(text: string, contentType: string): ProviderResponse | null {
  if (!contentType.toLowerCase().includes("text/event-stream")) return text.trim() ? JSON.parse(text) : null;
  const events = decodedEvents(text);
  const terminal = events
    .filter(event => ["response.completed", "response.incomplete", "response.failed"].includes(event.type))
    .pop();
  if (terminal) {
    if (!terminal.value.response || typeof terminal.value.response !== "object")
      throw new AiError("INVALID_PROVIDER_RESPONSE");
    return { ...terminal.value.response, status: terminal.type.slice("response.".length) };
  }
  if (events.some(event => String(event.type).startsWith("response."))) throw new AiError("MODEL_OUTPUT_INCOMPLETE");
  // MCP is JSON-RPC over SSE. Notifications and keepalive comments are not the RPC result.
  return events.filter(event => event.value.jsonrpc === "2.0" && event.value.id != null).pop()?.value || null;
}

function dispatch<T>(send: (resolve: (value: T) => void, reject: (reason: unknown) => void) => void): Promise<T> {
  const start = currentAiRuntime()?.startProviderRequest;
  if (!start) return new Promise<T>(send);
  // Only request construction and req.end() run under the fence. Once handed off,
  // the response still owns settlement even if releasing the read lock fails.
  return new Promise<T>((resolve, reject) => {
    start(() => resolve(new Promise<T>(send))).catch(reject);
  });
}

async function rawProviderRequest(
  urlText: string,
  headers: Record<string, string>,
  body: unknown,
  timeout: number,
  onSent: () => void,
  transport?: ProviderTransport,
  billable = false
): Promise<{ data: ProviderResponse | null; headers: http.IncomingHttpHeaders }> {
  const stream = transport?.stream;
  const signal = currentAiRuntime()?.signal;
  if (signal?.aborted) throw aiCancellationError(signal);
  const url = new URL(urlText);
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const records = isIP(hostname)
    ? [{ address: hostname, family: isIP(hostname) }]
    : await awaitAiActive(
        dns.lookup(hostname, { all: true }).catch(() => {
          throw new AiError("PROVIDER_NETWORK_ERROR");
        }),
        signal
      );
  if (signal?.aborted) throw aiCancellationError(signal);
  if (!records.length) throw new AiError("PROVIDER_NETWORK_ERROR");
  // Every resolved address is checked, and the connection is pinned to these addresses below. A private or
  // local destination is reachable from the server, not from the user, so it needs the server's permission.
  const privateDestination = records.some(record => !isPublicAddress(record.address));
  const context = currentAiRuntime();
  if (context?.checkEndpoint) await context.checkEndpoint(url, privateDestination);
  else if (privateDestination && !isAllowedPrivateHost(url) && !(await context?.allowPrivateNetwork?.()))
    throw new AiError("PRIVATE_ENDPOINT_BLOCKED");
  if (billable) await context?.checkActive?.();
  if (billable || context?.jobId) await checkLiveBinding();
  if (billable) {
    await transport?.beforeSend?.(body);
    await taskRequest.getStore()?.recheck?.();
  }
  if (signal?.aborted) throw aiCancellationError(signal);
  const data = body === undefined ? null : JSON.stringify(body);
  return await dispatch((resolve, reject) => {
    if (signal?.aborted) throw aiCancellationError(signal);
    const req = (url.protocol === "https:" ? https : http).request(
      url,
      {
        signal,
        // A pooled connection can outlive the address set approved for this request.
        agent: false,
        method: transport?.method ?? (data === null ? "GET" : "POST"),
        headers: {
          Accept: "application/json",
          ...headers,
          ...(data === null
            ? {}
            : { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data).toString() })
        },
        lookup: (_name, options, cb) => {
          if ((options as { all?: boolean }).all)
            (cb as unknown as (error: Error | null, addresses: Array<{ address: string; family: number }>) => void)(
              null,
              records.map(record => ({ address: record.address, family: record.family }))
            );
          else cb(null, records[0].address, records[0].family);
        }
      },
      response => {
        let size = 0;
        const chunks: Buffer[] = [];
        const contentType = response.headers["content-type"] || "";
        const ok = response.statusCode >= 200 && response.statusCode < 300;
        const streaming = ok && stream && contentType.toLowerCase().includes("text/event-stream");
        let failed = false;
        response.on("data", (chunk: Buffer) => {
          if (failed) return;
          size += chunk.length;
          try {
            if (size > 16 * 1024 * 1024) throw new AiError("PROVIDER_RESPONSE_TOO_LARGE");
            if (streaming) stream.write(chunk);
            else chunks.push(chunk);
          } catch (error) {
            failed = true;
            const failure = error instanceof AiError ? error : new AiError("INVALID_PROVIDER_RESPONSE");
            reject(failure);
            req.destroy(failure);
          }
        });
        response.on("error", () =>
          reject(signal?.aborted ? aiCancellationError(signal) : new AiError("PROVIDER_NETWORK_ERROR"))
        );
        response.on("end", () => {
          if (failed) return;
          if (!ok) {
            const secrets = Object.values(headers)
              .flatMap(value => [value, value.replace(/^Bearer\s+/i, "")])
              .concat(typeof body === "object" && body ? [(body as Record<string, unknown>).api_key as string] : []);
            const error = safeHttpError(
              response.statusCode,
              transport ? undefined : response.headers["x-request-id"] || response.headers["request-id"],
              secrets
            );
            const retry = response.headers["retry-after"]?.trim();
            if (response.statusCode === 429 && retry) {
              const seconds = /^\d+$/.test(retry)
                ? Number(retry)
                : retry.endsWith(" GMT")
                  ? Math.max(0, Math.ceil((Date.parse(retry) - Date.now()) / 1000))
                  : NaN;
              if (Number.isSafeInteger(seconds)) error.retryAfterSeconds = seconds;
            }
            const identifier = (value: unknown) =>
              typeof value === "string" &&
              /^[A-Za-z0-9_.:-]{1,128}$/.test(value) &&
              !secrets.some(secret => secret && value.includes(secret))
                ? value
                : undefined;
            let providerCode: string;
            try {
              if (!transport)
                providerCode = identifier(JSON.parse(Buffer.concat(chunks).toString("utf8"))?.error?.code);
            } catch {
              /* Untrusted provider text is not retained. */
            }
            const allFields = body && typeof body === "object" && !Array.isArray(body) ? Object.keys(body) : [];
            const fields = allFields
              .filter(field => /^[A-Za-z0-9_]{1,80}$/.test(field))
              .sort()
              .slice(0, 32);
            error.providerDiagnostics = {
              requestMethod: data === null ? "GET" : "POST",
              requestFields: fields,
              requestFieldsOmitted: allFields.length - fields.length,
              requestBodyBytes: data === null ? 0 : Buffer.byteLength(data),
              providerMessageOmitted: true,
              httpStatus: response.statusCode,
              providerCode,
              requestId: error.requestId,
              requestShapeVersion: 1
            };
            reject(error);
            return;
          }
          try {
            const parsed = streaming
              ? stream.finish()
              : stream
                ? stream.json(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)))
                : parseProviderResponse(Buffer.concat(chunks).toString("utf8"), contentType);
            const key = headers.Authorization?.replace(/^Bearer /i, "") || headers["x-api-key"];
            if (!transport?.validate) rejectCredential(parsed, key);
            inspectProviderData(parsed, key, headers["Mcp-Session-Id"]);
            transport?.validate?.(parsed);
            resolve({ data: parsed, headers: response.headers });
          } catch (error) {
            reject(error instanceof AiError ? error : new AiError("INVALID_PROVIDER_RESPONSE"));
          }
        });
      }
    );
    const timer = setTimeout(() => req.destroy(new AiError("PROVIDER_TIMEOUT")), timeout);
    req.on("close", () => clearTimeout(timer));
    req.on("error", error =>
      reject(
        signal?.aborted
          ? aiCancellationError(signal)
          : error instanceof AiError
            ? error
            : new AiError("PROVIDER_NETWORK_ERROR")
      )
    );
    onSent();
    if (data !== null) {
      if (transport) transport.postStarted = true;
      const task = taskRequest.getStore();
      if (task && billable) task.sent = true;
      req.write(data);
    }
    req.end();
  });
}

/**
 * DNS is checked and pinned for each request; redirects are intentionally not followed. Private and local
 * destinations need an approval (Site management, or `HYHOJ_AI_PRIVATE_HOSTS`) or a runtime context that allows
 * them (site administrators).
 */
export async function providerRequest(
  urlText: string,
  headers: Record<string, string>,
  body?: unknown,
  timeout?: number,
  metadata?: AiRequestMetadata,
  transport?: ProviderTransport
): Promise<{ data: ProviderResponse | null; headers: http.IncomingHttpHeaders }> {
  const runtime = currentAiRuntime();
  if (runtime?.jobId && metadata && (isBillableRequest(metadata) || metadata.operation === "responses.poll")) {
    const request = workflowRequest(runtime.ownerId, runtime.jobId, metadata, body);
    if (request)
      return await taskRequest.run(request, () =>
        providerRequest(urlText, headers, body, timeout, { ...metadata, generationId: request.generationId }, transport)
      );
  }
  return await meterProviderRequest(
    metadata
      ? {
          ...metadata,
          ...(metadata.stageId === undefined && currentModelDispatch()
            ? { stageId: currentModelDispatch().stageId ?? null }
            : {})
        }
      : metadata,
    onSent =>
      rawProviderRequest(
        urlText,
        headers,
        body,
        timeout ?? 300000,
        onSent,
        transport,
        !!metadata && isBillableRequest(metadata)
      )
  );
}

function endpoint(baseUrl: string, path: string) {
  return `${validateBaseUrl(baseUrl).toString().replace(/\/$/, "")}/${path}`;
}
function authorization(config: LlmConfiguration) {
  if (!config.apiKey) throw new AiError("LLM_NOT_CONFIGURED");
  return config.type === "anthropic"
    ? { "x-api-key": config.apiKey, "anthropic-version": "2023-06-01" }
    : { Authorization: `Bearer ${config.apiKey}` };
}
export async function listModels(config: LlmConfiguration): Promise<string[]> {
  const result: string[] = [];
  let after = "";
  for (let page = 0; page < 20; page++) {
    const url = endpoint(config.baseUrl, "models") + (after ? `?after_id=${encodeURIComponent(after)}` : "");
    // eslint-disable-next-line no-await-in-loop -- Each step depends on prior results, cancellation checks, or retry state.
    const { data } = await providerRequest(url, authorization(config), undefined, 30000, {
      target: "llm",
      provider: config.type,
      host: new URL(config.baseUrl).hostname,
      model: config.model,
      operation: "models"
    });
    rejectCredential(data, config.apiKey);
    if (!Array.isArray(data?.data)) throw new AiError("MODEL_DISCOVERY_UNSUPPORTED");
    for (const model of data.data) if (typeof model.id === "string") result.push(model.id);
    if (config.type !== "anthropic" || !data.has_more || !data.last_id) break;
    after = data.last_id;
  }
  return [...new Set(result)].sort();
}
function providerParameters(config: LlmConfiguration) {
  const effort = config.reasoning?.trim();
  const maxTokens = config.maxTokens || 16384;
  const body: Record<string, unknown> = { model: config.model };
  if (config.type === "anthropic") {
    body.max_tokens = maxTokens;
    if (effort && effort !== "none") {
      if (/^\d+$/.test(effort)) {
        const budget = Number(effort);
        if (budget < 1024 || budget >= maxTokens) throw new AiError("INVALID_REASONING_BUDGET");
        body.thinking = { type: "enabled", budget_tokens: budget };
      } else {
        body.thinking = { type: "adaptive" };
        body.output_config = { effort };
      }
    }
  } else if (config.type === "responses") {
    body.store = false;
    body.max_output_tokens = maxTokens;
    if (effort) body.reasoning = { effort };
  } else {
    // Reasoning models use max_completion_tokens; classic compatible services use max_tokens.
    const openai = new URL(config.baseUrl).hostname === "api.openai.com";
    body[openai ? "max_completion_tokens" : "max_tokens"] = maxTokens;
    if (effort) {
      const host = new URL(config.baseUrl).hostname;
      if (host === "api.deepseek.com") {
        body.thinking = { type: effort === "none" ? "disabled" : "enabled" };
        if (effort !== "none") body.reasoning_effort = effort;
      } else if (host.endsWith("dashscope.aliyuncs.com")) {
        body.enable_thinking = effort !== "none" && Number(effort) !== 0;
        if (body.enable_thinking && /^\d+$/.test(effort)) body.thinking_budget = Number(effort);
      } else if (host === "openrouter.ai") {
        body.reasoning = effort === "none" ? { enabled: false } : { effort };
      } else body.reasoning_effort = effort;
    }
  }
  return body;
}

export function modelParameters(config: LlmConfiguration) {
  return providerParameters(boundedModel(config));
}

export async function requestGeneration(
  config: LlmConfiguration,
  body: Record<string, unknown>,
  reserveTokens: number,
  options: {
    background: boolean;
    stream?: ProviderStream;
    continuation?: boolean;
    probeBackground?: (step: "background" | "retrieval" | "cancellation", ok: boolean) => void;
  }
) {
  if (options.background && !responsesRecoveryEnabled(config)) throw new AiError("PROVIDER_RETENTION_DENIED");
  rejectCredential(body, config.apiKey);
  const headers = authorization(config);
  const path =
    config.type === "anthropic" ? "messages" : config.type === "responses" ? "responses" : "chat/completions";
  const url = endpoint(config.baseUrl, path);
  const transport: ProviderTransport = {
    validate: response => rejectCredential(response, config.apiKey),
    stream: options.stream,
    postStarted: false,
    beforeSend: async payload => {
      const current = stricterRetention((await currentAiRuntime()?.retention?.()) ?? "background");
      requireRetention(body, current, options.background, options.continuation);
      if (config.type === "chat" && current !== "background" && (payload as { store?: boolean }).store !== false)
        throw new AiError("PROVIDER_RETENTION_DENIED");
    }
  };
  return await recoverableResponse(
    config,
    body,
    async (suffix, payload, operation, identity) => {
      const result = await providerRequest(
        url + suffix,
        options.stream && payload?.stream ? { ...headers, Accept: "text/event-stream" } : headers,
        payload,
        operation === "responses.poll" ? 30000 : 1800000,
        {
          target: "llm",
          provider: config.type,
          host: new URL(config.baseUrl).hostname,
          model: config.model,
          operation,
          ...identity,
          ...(operation === "generate" ? { reserveTokens } : {})
        },
        suffix
          ? {
              ...transport,
              validate: data => {
                rejectCredential(data, config.apiKey);
                if (data?.id !== suffix.split("/")[1]) throw new AiError("INVALID_PROVIDER_RESPONSE");
              }
            }
          : transport
      );
      return result.data;
    },
    {
      background: options.background,
      continuation: options.continuation,
      postStarted: () => transport.postStarted,
      reportUnknown: !!options.stream,
      probeBackground: options.probeBackground
    }
  );
}

export async function generateText(
  config: LlmConfiguration,
  system: string,
  prompt: string,
  image?: string
): Promise<string> {
  if (!config.model) throw new AiError("MODEL_NOT_CONFIGURED");
  validateLlmConfiguration(config);
  config = boundedModel(config);
  const maxTokens = config.maxTokens || 16384;
  // Jobs without an operation key hash JSON.stringify(body). Keep the original
  // insertion order, including the position of the optional reasoning fields.
  const parameters = providerParameters(config);
  const body: Record<string, unknown> = { model: config.model };
  if (config.type === "anthropic") {
    const content: Record<string, unknown>[] = [{ type: "text", text: prompt }];
    if (image) {
      const match = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=]+)$/.exec(image);
      if (!match) throw new AiError("INVALID_IMAGE");
      content.push({ type: "image", source: { type: "base64", media_type: match[1], data: match[2] } });
    }
    body.max_tokens = maxTokens;
    body.system = system;
    body.messages = [{ role: "user", content }];
  } else if (config.type === "responses") {
    body.instructions = system;
    body.store = false;
    body.max_output_tokens = maxTokens;
    body.input = [
      {
        role: "user",
        content: [{ type: "input_text", text: prompt }, ...(image ? [{ type: "input_image", image_url: image }] : [])]
      }
    ];
  } else {
    body.messages = [
      { role: "system", content: system },
      {
        role: "user",
        content: image
          ? [
              { type: "text", text: prompt },
              { type: "image_url", image_url: { url: image } }
            ]
          : prompt
      }
    ];
  }
  Object.assign(body, parameters, structuredOutputBody(config, currentModelDispatch()?.output));
  // High-effort generations can run beyond the old five-minute deadline. Search/model discovery keep their shorter limits.
  const reserveTokens =
    maxTokens + estimateTokens(system) + estimateTokens(prompt) + (image ? IMAGE_TOKEN_ESTIMATE : 0);
  const retention = stricterRetention((await currentAiRuntime()?.retention?.()) ?? "background");
  const data = await requestGeneration(config, body, reserveTokens, {
    background: retention === "background" && responsesRecoveryEnabled(config)
  });
  let text: string;
  if (config.type === "anthropic") {
    if (data?.stop_reason === "max_tokens") throw new AiError("MODEL_OUTPUT_TRUNCATED");
    text = data?.content
      ?.filter(x => x.type === "text")
      .map(x => x.text)
      .join("\n");
  } else if (config.type === "responses") {
    if (data?.status === "incomplete" && data?.incomplete_details?.reason === "max_output_tokens")
      throw new AiError("MODEL_OUTPUT_TRUNCATED");
    if (["incomplete", "failed", "cancelled", "in_progress", "queued"].includes(data?.status) || data?.error)
      throw new AiError("MODEL_OUTPUT_INCOMPLETE");
    text =
      data?.output_text ||
      data?.output
        ?.flatMap(x => x.content || [])
        .filter(x => x.type === "output_text")
        .map(x => x.text)
        .join("\n");
  } else {
    if (data?.choices?.[0]?.finish_reason === "length") throw new AiError("MODEL_OUTPUT_TRUNCATED");
    text = data?.choices?.[0]?.message?.content;
  }
  if (typeof text !== "string" || !text.trim()) throw new AiError("EMPTY_MODEL_OUTPUT");
  rejectCredential(text, config.apiKey);
  inspectProviderData(text, config.apiKey);
  return text;
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- Legacy model callers validate different JSON schemas after parsing; retain this compatibility boundary.
export function parseModelJson(text: string): any {
  const cleaned = text
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "");
  try {
    const value = JSON.parse(cleaned);
    inspectProviderData(value);
    return value;
  } catch (error) {
    if (error instanceof AiError) throw error;
    throw new AiError("INVALID_MODEL_JSON");
  }
}
export async function searchWeb(config: SearchConfiguration, query: string): Promise<string> {
  if (!config.apiKey) throw new AiError("SEARCH_NOT_CONFIGURED");
  const context = currentAiRuntime();
  const url = validateBaseUrl(config.baseUrl);
  const check = async () => {
    await context?.checkActive?.();
    await checkLiveBinding();
    await context?.checkEndpoint?.(url, false);
    if (context?.signal?.aborted) throw aiCancellationError(context.signal);
  };
  const owner = context?.ownerId;
  const endpointCheck = context?.checkEndpoint;
  const independent = !!taskRequest.getStore() || !context?.jobId;
  if (config.type === "tavily")
    return await searchSessions.query(owner, config, query, {
      check,
      independent,
      direct: async () => {
        const { data } = await providerRequest(
          endpoint(config.baseUrl, "search"),
          { Authorization: `Bearer ${config.apiKey}` },
          {
            query: query.slice(0, 400),
            max_results: 5,
            search_depth: "advanced",
            include_answer: false,
            include_usage: true
          },
          60000,
          { target: "search", provider: "tavily", host: new URL(config.baseUrl).hostname, operation: "search" }
        );
        if (!Array.isArray(data?.results)) throw new AiError("INVALID_SEARCH_RESPONSE");
        return JSON.stringify(
          data.results.map(x => ({ title: x.title, url: x.url, content: String(x.content).slice(0, 6000) }))
        );
      }
    });
  // Tavily's hosted MCP authenticates via its documented query parameter; never return it to clients.
  if (url.hostname === "mcp.tavily.com") url.searchParams.set("tavilyApiKey", config.apiKey);
  const headers: Record<string, string> = {
    Authorization: `Bearer ${config.apiKey}`,
    Accept: "application/json, text/event-stream"
  };

  const sessionHeaders = (id?: string, version?: string) => ({
    ...headers,
    ...(id ? { "Mcp-Session-Id": id } : {}),
    ...(version ? { "MCP-Protocol-Version": version } : {})
  });
  return await searchSessions.query(owner, config, query, {
    check,
    independent,
    rpc: async (body, id, version) => {
      const response = await providerRequest(url.toString(), sessionHeaders(id, version), body, 60000, {
        target: "search",
        provider: "mcp",
        host: url.hostname,
        operation: String(body.method)
      });
      const session = response.headers["mcp-session-id"];
      if (session) inspectProviderData(session, config.apiKey);
      return { data: response.data, session: session ? String(session) : undefined };
    },
    close: async (id, version) => {
      await withAiRuntime({ ownerId: owner, checkEndpoint: endpointCheck, record: async () => undefined }, () =>
        providerRequest(url.toString(), sessionHeaders(id, version), undefined, 3000, undefined, {
          method: "DELETE",
          postStarted: false
        })
      );
    }
  });
}

/** Only known background-cancellation capabilities are used; compatible APIs may not implement this operation. */
export async function cancelProviderResponse(
  config: LlmConfiguration,
  responseId: string,
  identity: AiRequestMetadata
) {
  if (config.type !== "responses" || new URL(config.baseUrl).hostname !== "api.openai.com")
    throw new AiError("PROVIDER_CANCEL_UNSUPPORTED");
  if (!/^[A-Za-z0-9_-]{1,255}$/.test(responseId)) throw new AiError("INVALID_PROVIDER_RESPONSE");
  const { data } = await providerRequest(
    `${endpoint(config.baseUrl, "responses")}/${encodeURIComponent(responseId)}/cancel`,
    authorization(config),
    {},
    30000,
    identity,
    {
      postStarted: false,
      validate: result => {
        rejectCredential(result, config.apiKey);
        if (result?.id !== responseId) throw new AiError("INVALID_PROVIDER_RESPONSE");
      }
    }
  );
  return data;
}
