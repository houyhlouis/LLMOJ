import { aiSite } from "../configuration/site";
import type { ProviderResponse } from "../ai-provider";
import type { AiRequestMetadata } from "../ai-runtime";
import type { AiUsageEntity } from "../ai-usage.entity";

const amount = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER ? value : null;
const count = (value: unknown) => (Number.isSafeInteger(value) ? amount(value) : null);

export function reportedUsage(data: ProviderResponse) {
  // eslint-disable-next-line no-underscore-dangle -- MCP defines the wire field as _meta.
  const u = data?.usage || data?.result?.usage || data?.result?._meta?.usage;
  return {
    total_tokens: count(u?.total_tokens),
    input_tokens: count(u?.input_tokens),
    prompt_tokens: count(u?.prompt_tokens),
    output_tokens: count(u?.output_tokens),
    completion_tokens: count(u?.completion_tokens),
    input_tokens_details: { cached_tokens: count(u?.input_tokens_details?.cached_tokens) },
    prompt_tokens_details: { cached_tokens: count(u?.prompt_tokens_details?.cached_tokens) },
    cache_read_input_tokens: count(u?.cache_read_input_tokens),
    cache_creation_input_tokens: count(u?.cache_creation_input_tokens),
    prompt_cache_hit_tokens: count(u?.prompt_cache_hit_tokens),
    prompt_cache_miss_tokens: count(u?.prompt_cache_miss_tokens),
    output_tokens_details: { reasoning_tokens: count(u?.output_tokens_details?.reasoning_tokens) },
    completion_tokens_details: { reasoning_tokens: count(u?.completion_tokens_details?.reasoning_tokens) },
    credits: amount(u?.credits)
  };
}

type Report = ReturnType<typeof reportedUsage>;

/** Transport semantics come from the admitted request. Compatible endpoints sometimes
 * emit several families of counters on the same response. */
export function normalizeUsage(raw: Report, provider: string, invalidTotal = false) {
  const chat = provider === "chat";
  const messages = provider === "anthropic";
  const responses = provider === "responses";
  const inclusive = chat || responses;
  const ordinary = chat ? raw.prompt_tokens : messages || responses ? raw.input_tokens : null;
  const output = chat ? raw.completion_tokens : messages || responses ? raw.output_tokens : null;
  const reasoning = chat
    ? raw.completion_tokens_details.reasoning_tokens
    : responses
      ? raw.output_tokens_details.reasoning_tokens
      : null;
  const read = chat
    ? (raw.prompt_tokens_details.cached_tokens ?? raw.prompt_cache_hit_tokens ?? raw.cache_read_input_tokens)
    : responses
      ? raw.input_tokens_details.cached_tokens
      : messages
        ? raw.cache_read_input_tokens
        : null;
  const write = messages ? raw.cache_creation_input_tokens : ordinary == null ? null : 0;
  const input = !messages
    ? ordinary
    : ordinary == null || read == null || write == null
      ? null
      : count(ordinary + read + write);
  const uncached = messages
    ? ordinary
    : input != null && read != null
      ? count(input - read)
      : chat
        ? raw.prompt_cache_miss_tokens
        : null;
  const contradiction =
    inclusive &&
    (invalidTotal ||
      (raw.total_tokens != null && (input == null || output == null || input + output !== raw.total_tokens)));
  const credits = provider === "mcp" || provider === "tavily" ? raw.credits : null;
  if (contradiction)
    return {
      input: null,
      uncached: null,
      read: null,
      write: null,
      output: null,
      reasoning: null,
      credits,
      complete: false
    };
  const complete =
    input != null &&
    uncached != null &&
    read != null &&
    write != null &&
    uncached + read + write === input &&
    output != null &&
    (reasoning == null || reasoning <= output) &&
    (!chat ||
      ((raw.prompt_cache_miss_tokens == null || raw.prompt_cache_miss_tokens === uncached) &&
        (raw.prompt_cache_hit_tokens == null || raw.prompt_cache_hit_tokens === read)));
  return { input, uncached, read, write, output, reasoning, credits, complete };
}

export function usageSnapshot(data: ProviderResponse, provider: string) {
  const reported = reportedUsage(data);
  const normalized = normalizeUsage(
    reported,
    provider,
    data?.usage?.total_tokens !== undefined && reported.total_tokens == null
  );
  return { reported, normalized };
}

export function validDate(value: unknown): string | null {
  return typeof value === "string" &&
    /^\d{4}-\d\d-\d\d$/.test(value) &&
    !Number.isNaN(Date.parse(value)) &&
    new Date(value).toISOString().startsWith(value)
    ? value
    : null;
}

export function prices(key: string, config?: string) {
  try {
    const table = config === undefined ? aiSite().prices : JSON.parse(config || "null");
    const date = validDate(table?.date);
    if (!date || typeof table.currency !== "string" || !/^[A-Z]{3}$/.test(table.currency)) return null;
    const m = table.models?.[key];
    return {
      date,
      currency: String(table.currency),
      input: amount(m?.input),
      read: amount(m?.read),
      write: amount(m?.write),
      output: amount(m?.output),
      reasoning: amount(m?.reasoning === undefined ? m?.output : m.reasoning),
      searchCredit: amount(table.searchCredit)
    };
  } catch {
    return null;
  }
}

export function requestAccounting(data: ProviderResponse, metadata: AiRequestMetadata, config?: string) {
  const { reported, normalized } = usageSnapshot(data, metadata.provider);
  const { uncached, read, write, output, reasoning, credits } = normalized;
  const visible = output != null && reasoning != null ? count(output - reasoning) : null;
  const search = metadata.target === "search";
  const complete = search ? credits != null : normalized.complete;
  const table =
    metadata.price === undefined ? prices(`${metadata.provider}/${metadata.model}`, config) : metadata.price;
  let cost: number = null;
  const terminal = !["queued", "in_progress"].includes(data?.status);
  if (terminal && complete && table) {
    if (search && table.searchCredit != null) cost = amount(credits * table.searchCredit);
    if (
      !search &&
      table.input != null &&
      table.output != null &&
      table.reasoning != null &&
      (visible != null || table.output === table.reasoning) &&
      (!read || table.read != null) &&
      (!write || table.write != null)
    )
      cost = amount(
        (uncached * table.input +
          read * table.read +
          write * table.write +
          (visible == null ? output * table.output : visible * table.output + reasoning * table.reasoning)) /
          1e6
      );
  }
  return {
    version: 1 as const,
    reported,
    normalized,
    visible,
    complete,
    cost,
    currency: table?.currency ?? null,
    priceTableVersion: table?.date ?? null,
    terminal
  };
}
export type Accounting = ReturnType<typeof requestAccounting>;

function preferSnapshot(next: AiUsageEntity, prior: AiUsageEntity) {
  if (!prior) return true;
  const strength = (row: AiUsageEntity) =>
    row.accounting?.terminal
      ? row.accounting.complete
        ? 3
        : row.accounting.normalized?.input != null || row.accounting.normalized?.output != null
          ? 2
          : 1
      : 0;
  if (strength(next) !== strength(prior)) return strength(next) > strength(prior);
  // Persisted ordinals survive a restart. Keep the comparison transitive even when
  // the ledger contains older reports without ordinals mixed with current rows.
  if ((next.requestAttempt ?? -1) !== (prior.requestAttempt ?? -1))
    return (next.requestAttempt ?? -1) > (prior.requestAttempt ?? -1);
  const total = (row: AiUsageEntity) =>
    (row.accounting?.normalized?.input ?? 0) + (row.accounting?.normalized?.output ?? 0);
  if (total(next) !== total(prior)) return total(next) > total(prior);
  const timestamp = (row: AiUsageEntity) => Number(new Date(row.createdAt)) || 0;
  return timestamp(next) !== timestamp(prior) ? timestamp(next) > timestamp(prior) : next.id > prior.id;
}

const categories = ["input", "uncached", "read", "write", "output", "reasoning"] as const;

/** Settlement adds only a positive delta per cumulative category. A later, smaller
 * report cannot undo that debit. Keep the high-water marks for inspection but
 * never price an inconsistent response, even if the last report recovers. */
function reconcileResponse(group: AiUsageEntity[]): AiUsageEntity {
  const selected = group.reduce((prior, row) => (preferSnapshot(row, prior) ? row : prior));
  if (group.length === 1 || !selected.accounting) return selected;
  const normalized = { ...selected.accounting.normalized };
  let decreased = false;
  const ordered = group.slice().sort((a, b) => (a.requestAttempt ?? -1) - (b.requestAttempt ?? -1));
  for (const field of categories) {
    let peak: number = null;
    for (const row of ordered) {
      const value = count(row.accounting?.normalized?.[field]);
      if (value == null) continue;
      if (peak != null && value < peak && row.requestAttempt != null) decreased = true;
      peak = Math.max(peak ?? 0, value);
    }
    if (normalized[field] != null && peak > normalized[field]) {
      decreased = true;
      normalized[field] = peak;
    }
  }
  if (!decreased) return selected;
  return {
    ...selected,
    accounting: { ...selected.accounting, normalized, visible: null, complete: false, cost: null }
  };
}

/** Retain each physical snapshot for inspection. Count only a completed response once, even across restarts. */
export function accountRequests(requests: AiUsageEntity[], truncated = false) {
  const responses = new Map<string, AiUsageEntity[]>();
  const byGeneration = new Map<string, string>();
  for (const row of requests) {
    if (row.generationId && row.responseHash) byGeneration.set(row.generationId, row.responseHash);
  }
  for (const row of requests) {
    if (row.target === "search") {
      if (["search", "tools/call"].includes(row.operation)) responses.set(row.id, [row]);
      continue;
    }
    if (!["generate", "responses.poll", "responses.cancel"].includes(row.operation)) continue;
    // A POST with no acknowledged handle remains its own possible charge. A failed
    // retrieval, however, cannot create another charge on a known response.
    const key = row.responseHash || (row.operation === "generate" ? row.id : byGeneration.get(row.generationId));
    if (!key) continue;
    if (!responses.has(key)) responses.set(key, []);
    responses.get(key).push(row);
  }
  const rows = [...responses.values()].map(reconcileResponse);
  const models = rows.filter(row => row.target === "llm");
  const searches = rows.filter(row => row.target === "search");
  const covered = rows.filter(row => row.accounting?.terminal && row.accounting.complete);
  const complete = rows.length > 0 && !truncated && covered.length === rows.length;
  const dates = new Set(rows.map(row => validDate(row.accounting?.priceTableVersion)));
  const currency = rows[0]?.accounting?.currency;
  const priced =
    complete &&
    typeof currency === "string" &&
    /^[A-Z]{3}$/.test(currency) &&
    rows.every(row => row.accounting.currency === currency && amount(row.accounting.cost) != null);
  function total(field: "input" | "uncached" | "read" | "write" | "output" | "reasoning") {
    if (
      !models.length ||
      truncated ||
      models.some(row => !row.accounting?.terminal || count(row.accounting.normalized?.[field]) == null)
    )
      return null;
    return count(models.reduce((sum, row) => sum + row.accounting.normalized[field], 0));
  }
  const output = total("output");
  const reasoning = total("reasoning");
  return {
    requests: rows.length,
    covered: covered.length,
    complete,
    truncated,
    input: total("input"),
    uncached: total("uncached"),
    read: total("read"),
    write: total("write"),
    output,
    reasoning,
    visible: output != null && reasoning != null ? count(output - reasoning) : null,
    searchCredits:
      !truncated && searches.length && searches.every(row => amount(row.accounting?.normalized?.credits) != null)
        ? amount(searches.reduce((sum, row) => sum + row.accounting.normalized.credits, 0))
        : null,
    cost: priced ? amount(rows.reduce((sum, row) => sum + row.accounting.cost, 0)) : null,
    currency: priced ? currency : null,
    priceTableVersion: dates.size === 1 ? [...dates][0] : null
  };
}
