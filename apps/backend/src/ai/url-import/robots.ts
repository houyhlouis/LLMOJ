import { interruptible, PREVIEW_MS } from "./limits";
import { UrlImportError } from "./types";

export const PRODUCT = "LLMOJ-Import";
const SHORT_CACHE_MS = 3 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

type Rule = { path: string; allow: boolean };

// RFC 9309 compares octets. An encoded slash, for instance, stays distinct from a slash.
function normalize(value: string) {
  return value.replace(/%[\da-f]{2}|[^\x21-\x7e]+/gi, part => {
    if (!part.startsWith("%")) return encodeURIComponent(part);
    const char = String.fromCharCode(parseInt(part.slice(1), 16));
    return /[a-z0-9._~-]/i.test(char) ? char : part.toUpperCase();
  });
}

function rulesForProduct(text: string): Rule[] {
  const specific: Rule[] = [];
  const fallback: Rule[] = [];
  let group: Rule[] | undefined;
  let hasRules = false;
  let matched = false;
  for (const [line] of text.matchAll(/[^\r\n]+/g)) {
    const field = line.split("#", 1)[0];
    const colon = field.indexOf(":");
    if (colon < 0) continue;
    const name = field.slice(0, colon).trim().toLowerCase();
    const value = field.slice(colon + 1).trim();
    if (name === "user-agent") {
      if (hasRules) group = undefined;
      hasRules = false;
      if (value.toLowerCase() === PRODUCT.toLowerCase()) {
        group = specific;
        matched = true;
      } else if (value === "*" && !group) group = fallback;
    } else if (name === "allow" || name === "disallow") {
      if (value && !value.startsWith("/")) continue;
      hasRules = true;
      if (group && value) group.push({ path: normalize(value).replace(/\*+/g, "*"), allow: name === "allow" });
    }
  }
  return matched ? specific : fallback;
}

// Only * and a final $ are special. Search literal fragments in order so that a remote
// rule cannot cause exponential regular expression backtracking.
function matches(path: string, rule: string) {
  const exact = rule.endsWith("$");
  const parts = (exact ? rule.slice(0, -1) : rule).split("*");
  if (!path.startsWith(parts[0])) return false;
  let offset = parts[0].length;
  if (parts.length === 1) return !exact || path.length === offset;
  for (let i = 1; i < parts.length; ++i) {
    const part = parts[i];
    if (exact && i === parts.length - 1) return path.length - offset >= part.length && path.endsWith(part);
    const at = path.indexOf(part, offset);
    if (at === -1) return false;
    offset = at + part.length;
  }
  return true;
}

function allows(rules: Rule[], requestPath: string) {
  const path = normalize(requestPath);
  let longest = 0;
  let allowed = true;
  for (const rule of rules) {
    const { length } = rule.path;
    if ((length > longest || (length === longest && rule.allow)) && matches(path, rule.path)) {
      longest = length;
      allowed = rule.allow;
    }
  }
  return allowed;
}

type Policy = { until: number; rules?: Rule[]; throttled?: boolean };
type Pending = { controller: AbortController; readers: number; result: Promise<Policy> };

/** One policy per approved HTTPS origin. Only the last reader can cancel an in-flight fetch. */
export class Robots {
  private readonly cache = new Map<string, Policy>();
  private readonly pending = new Map<string, Pending>();

  private async policy(host: string, signal: AbortSignal, fetch: (shared: AbortSignal) => Promise<string>) {
    const cached = this.cache.get(host);
    if (cached && cached.until > Date.now()) return cached;
    let pending = this.pending.get(host);
    if (!pending) {
      const controller = new AbortController();
      // Overlapping readers can leave and join. They cannot extend the lifetime of the socket.
      const timer = setTimeout(() => controller.abort(), PREVIEW_MS);
      const result = fetch(controller.signal)
        .then(rulesForProduct)
        .then<Policy, Policy>(
          rules => ({ rules, until: Date.now() + (rules.some(rule => !rule.allow) ? SHORT_CACHE_MS : DAY_MS) }),
          error => {
            const retry = error instanceof UrlImportError && error.reason === "upstream" && error.retryAfterSeconds;
            return retry
              ? { throttled: true, until: Date.now() + retry * 1000 }
              : { until: Date.now() + SHORT_CACHE_MS };
          }
        )
        .then(policy => {
          clearTimeout(timer);
          if (this.pending.get(host)?.controller === controller) {
            this.cache.set(host, policy);
            this.pending.delete(host);
          }
          return policy;
        });
      pending = { controller, readers: 0, result };
      this.pending.set(host, pending);
    }
    pending.readers++;
    try {
      return await interruptible(signal, pending.result);
    } finally {
      if (--pending.readers === 0 && this.pending.get(host) === pending && !pending.controller.signal.aborted) {
        this.pending.delete(host);
        pending.controller.abort();
      }
    }
  }

  async check(host: string, path: string, signal: AbortSignal, fetch: (shared: AbortSignal) => Promise<string>) {
    const policy = await this.policy(host, signal, fetch).catch(() => null);
    if (policy?.throttled)
      throw new UrlImportError(
        "URL_RATE_LIMITED",
        "upstream",
        undefined,
        Math.max(1, Math.ceil((policy.until - Date.now()) / 1000))
      );
    if (!policy?.rules) throw new UrlImportError("URL_ACCESS_DENIED", "policy_unavailable");
    if (!allows(policy.rules, path)) throw new UrlImportError("URL_ACCESS_DENIED", "robots");
  }
}
