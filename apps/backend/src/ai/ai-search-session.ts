import { createHash, randomUUID } from "crypto";

import { type ProviderResponse } from "./ai-provider";
import { AiError, type SearchConfiguration } from "./ai.types";
import { safeMcpError } from "./ai-search-diagnostics";
import { inspectProviderData } from "./ai-source-safety";

export type Rpc = (
  body: Record<string, unknown>,
  session?: string,
  protocol?: string
) => Promise<{ data: ProviderResponse; session?: string }>;
type Tool = { name: string; key: string; limit: boolean };
type Session = { id?: string; protocol: string; tool?: Tool; next: number };
type Client = {
  ready?: Promise<Session>;
  active: number;
  waiting: Array<() => void>;
  calls: Map<string, Promise<string>>;
  docs: Map<string, { expires: number; value: string }>;
  until: number;
  close?: (session: string, protocol: string) => Promise<void>;
};
export const searchBinding = (config: SearchConfiguration) =>
  createHash("sha256")
    .update(JSON.stringify([config.type, config.baseUrl, config.apiKey, config.tool]))
    .digest("hex");
const invalidSession = (error: unknown) =>
  (error as { httpStatus?: number })?.httpStatus === 404 ||
  (error instanceof AiError && error.code === "MCP_INVALID_SESSION");
async function invoke(rpc: Rpc, state: Session, method: string, params: unknown) {
  const id = method === "notifications/initialized" ? undefined : ++state.next;
  const result = await rpc({ jsonrpc: "2.0", ...(id ? { id } : {}), method, params }, state.id, state.protocol);
  if (id && String(result.data?.id) !== String(id)) throw new AiError("INVALID_SEARCH_RESPONSE");
  if (result.data?.error) {
    const { code, message } = result.data.error as { code?: number; message?: string };
    if (
      (code === -32001 || code === -32000) &&
      /^(?:(?:invalid|expired|unknown|missing) (?:mcp[ -])?session(?: id)?|(?:mcp[ -])?session(?: id)? (?:not found|expired|is invalid))[.!]?$/i.test(
        String(message).trim()
      )
    )
      throw new AiError("MCP_INVALID_SESSION");
    throw safeMcpError(result.data.error);
  }
  if (result.session) {
    if (!/^[!-~]{1,256}$/.test(result.session) || (state.id && state.id !== result.session))
      throw new AiError("INVALID_SEARCH_RESPONSE");
    state.id = result.session;
  }
  return result.data?.result;
}

async function initialize(rpc: Rpc, toolName: string) {
  const state: Session = { protocol: "2025-03-26", next: 0 };
  const response = await invoke(rpc, state, "initialize", {
    protocolVersion: state.protocol,
    capabilities: {},
    clientInfo: { name: "LLMOJ", version: "1.0" }
  });
  if (response?.protocolVersion && !/^\d{4}-\d{2}-\d{2}$/.test(response.protocolVersion))
    throw new AiError("INVALID_SEARCH_RESPONSE");
  state.protocol = response?.protocolVersion || state.protocol;
  await invoke(rpc, state, "notifications/initialized", {});
  const available = await invoke(rpc, state, "tools/list", {});
  const tool =
    Array.isArray(available?.tools) &&
    available.tools.find(t => typeof t?.name === "string" && (toolName ? t.name === toolName : /search/i.test(t.name)));
  if (!tool) throw new AiError("MCP_SEARCH_TOOL_NOT_FOUND");
  const props = tool.inputSchema?.properties || {};
  state.tool = {
    name: tool.name,
    key: ["query", "search_query", "q"].find(key => Object.prototype.hasOwnProperty.call(props, key)) || "query",
    limit: Object.prototype.hasOwnProperty.call(props, "max_results")
  };
  return state;
}
export class SearchSessions {
  private clients = new Map<string, Client>();
  private async retire(client: Client) {
    const session = await client.ready?.catch(() => null);
    if (session?.id) await client.close?.(session.id, session.protocol).catch(() => undefined);
    client.docs.clear();
  }
  async expire() {
    const idle = [...this.clients].filter(([, client]) => !client.calls.size && client.until <= Date.now());
    for (const [key] of idle) this.clients.delete(key);
    await Promise.all(idle.map(([, client]) => this.retire(client)));
  }
  async close() {
    const clients = [...this.clients.values()];
    this.clients.clear();
    await Promise.all(clients.map(c => this.retire(c)));
  }
  async query(
    owner: number,
    config: SearchConfiguration,
    query: string,
    request: {
      independent?: boolean;
      rpc?: Rpc;
      close?: Client["close"];
      direct?: () => Promise<string>;
      check: () => Promise<void>;
    }
  ) {
    await request.check();
    const identity = owner ? `${owner}:${searchBinding(config)}` : null;
    const now = Date.now();
    for (const [key, c] of this.clients)
      if (!c.calls.size && (c.until < now || (this.clients.size >= 64 && !this.clients.has(identity)))) {
        this.clients.delete(key);
        this.retire(c).catch(() => undefined);
      }
    const client: Client = this.clients.get(identity) ?? {
      active: 0,
      waiting: [],
      calls: new Map(),
      docs: new Map(),
      until: 0,
      close: request.close
    };
    if (identity) {
      if (!this.clients.has(identity) && this.clients.size >= 64) throw new AiError("AI_BUSY");
      this.clients.set(identity, client);
    }
    client.until = now + 300000;
    const key = query.trim().slice(0, 400);
    // Explicit tool invocations have separate budget ledgers and must each pass reservation.
    const callId = request.independent ? randomUUID() : key;
    if (!client.calls.has(callId) && client.calls.size >= 32) throw new AiError("AI_BUSY");
    const cached = !request.independent && client.docs.get(key);
    if (cached && cached.expires > now) {
      inspectProviderData(cached.value, config.apiKey);
      return cached.value;
    }
    const run = async () => {
      if (client.active >= 2) await new Promise<void>(resolve => client.waiting.push(resolve));
      else client.active++;
      try {
        await request.check();
        const search = async () => {
          if (request.direct) return await request.direct();
          for (let attempt = 0; attempt < 2; attempt++) {
            client.ready ??= initialize(request.rpc, config.tool);
            const opening = client.ready;
            let session: Session;
            try {
              // eslint-disable-next-line no-await-in-loop -- Reconnect only after explicit rejection of a stale session.
              session = await opening;
              const { name, key: field, limit } = session.tool;
              // eslint-disable-next-line no-await-in-loop -- Each request has an independent ID and budget.
              const result = await invoke(request.rpc, session, "tools/call", {
                name,
                arguments: { [field]: key, ...(limit ? { max_results: 5 } : {}) }
              });
              if (!result || result.isError) throw new AiError("MCP_SEARCH_FAILED");
              inspectProviderData(result, config.apiKey);
              return JSON.stringify(result.content || result).slice(0, 40000);
            } catch (error) {
              if (
                client.ready === opening &&
                (!session ||
                  invalidSession(error) ||
                  ["PROVIDER_TIMEOUT", "PROVIDER_NETWORK_ERROR"].includes(error?.code))
              )
                delete client.ready;
              if (!session?.id || !invalidSession(error) || attempt) throw error;
              // eslint-disable-next-line no-await-in-loop -- Refresh permissions before opening the replacement session.
              await request.check();
            }
          }
          throw new AiError("MCP_SEARCH_FAILED");
        };
        const value = await search();
        await request.check();
        inspectProviderData(value, config.apiKey);
        if (request.independent) return value;
        if (client.docs.size >= 16) client.docs.delete(client.docs.keys().next().value);
        client.docs.set(key, { expires: Date.now() + 120000, value });
        return value;
      } finally {
        const next = client.waiting.shift();
        if (next) next();
        else client.active--;
        client.calls.delete(callId);
      }
    };
    if (!client.calls.has(callId)) client.calls.set(callId, run());
    const value = await client.calls.get(callId);
    await request.check();
    inspectProviderData(value, config.apiKey);
    return value;
  }
}
export const searchSessions = new SearchSessions();
