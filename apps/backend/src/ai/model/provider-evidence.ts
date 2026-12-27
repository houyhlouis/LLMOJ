import { createHash } from "crypto";

import type { ProviderResponse } from "../ai-provider";
import { AiError } from "../ai.types";

const keys = ["model", "system_fingerprint"] as const;
export type ProviderEvidence = Partial<Record<(typeof keys)[number], string>>;

// Aliases need not equal the provider's resolved model. Only compare reports for the same binding.
export function observedModel(data: ProviderResponse, prior: ProviderEvidence = {}) {
  const evidence = { ...prior };
  for (const key of keys) {
    const value = data?.[key];
    if (value == null || value === "") continue;
    if (typeof value !== "string" || value.length > 512) throw new AiError("INVALID_PROVIDER_RESPONSE");
    const digest = createHash("sha256").update(value).digest("hex");
    if (prior[key] && prior[key] !== digest) throw new AiError("PROVIDER_MODEL_CHANGED");
    evidence[key] = digest;
  }
  return evidence;
}

export function checkOutput(data: ProviderResponse, provider: string, limit: number) {
  const output = provider === "chat" ? data?.usage?.completion_tokens : data?.usage?.output_tokens;
  if (typeof output === "number" && output > limit) throw new AiError("PROVIDER_OUTPUT_LIMIT_EXCEEDED");
}

const escapes: Record<string, string> = { b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };
/** Credentials belong only in the transport headers. Never replay a provider's echo of its own key. */
export function rejectCredential(data: unknown, key: string) {
  if (!key || data == null) return;
  const encoded = JSON.stringify(key);
  let text = JSON.stringify(data);
  if (text.includes(key.length < 8 ? encoded : encoded.slice(1, -1))) throw new AiError("PROVIDER_DATA_BLOCKED");
  // Legacy text may itself be JSON. Inspect JSON string escapes before any
  // downstream parser can turn them back into credential bytes.
  for (let i = 0; i < 3 && text.includes("\\"); i++) {
    text = text.replace(/\\(?:u[\da-fA-F]{4}|["\\/bfnrt])/g, escape =>
      escape[1] === "u" ? String.fromCharCode(parseInt(escape.slice(2), 16)) : (escapes[escape[1]] ?? escape[1])
    );
    if (text.includes(key.length < 8 ? encoded : key)) throw new AiError("PROVIDER_DATA_BLOCKED");
  }
}

export function guardedText(key: string, emit: (text: string) => void) {
  let pending = "";
  let escaped = false;
  return {
    write(delta: string) {
      // Keep the entire escaped suffix private until the joined, decoded
      // result has passed the same validation as non-streamed responses.
      if (key && (escaped || delta.includes("\\"))) {
        escaped = true;
        pending += delta;
        return;
      }
      const text = pending + delta;
      if (key && text.includes(key)) throw new AiError("PROVIDER_DATA_BLOCKED");
      // Withhold a possible key prefix when transport chunks split a credential.
      let length = Math.min(text.length, key.length - 1);
      while (length > 0 && !text.endsWith(key.slice(0, length))) length--;
      pending = length > 0 ? text.slice(-length) : "";
      if (pending.length < text.length) emit(text.slice(0, text.length - pending.length));
    },
    finish() {
      if (pending) {
        rejectCredential(pending, key);
        emit(pending);
      }
      pending = "";
    }
  };
}
