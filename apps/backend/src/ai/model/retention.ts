import { aiSite } from "../configuration/site";
import { AiError } from "../ai.types";

export const retentionModes = ["none", "continuation", "background"] as const;
export type Retention = (typeof retentionModes)[number];

export function siteRetention(): Retention {
  const mode = aiSite().providerRetention;
  if (!retentionModes.includes(mode as Retention)) throw new AiError("INVALID_SITE_MODEL_POLICY");
  return mode as Retention;
}
export function stricterRetention(...modes: Retention[]): Retention {
  const enforced = retentionModes[Math.min(...[siteRetention(), ...modes].map(m => retentionModes.indexOf(m)))];
  if (!enforced) throw new AiError("PROVIDER_RETENTION_DENIED");
  return enforced;
}

function hasContinuation(body: Record<string, unknown>) {
  const items = body.input ?? body.messages;
  return (
    !!body.include ||
    (Array.isArray(items) &&
      items.some(
        item =>
          item?.role === "tool" ||
          item?.tool_calls ||
          item?.reasoning_content ||
          ["reasoning", "function_call", "function_call_output"].includes(item?.type) ||
          (Array.isArray(item?.content) &&
            item.content.some((part: { type: string }) =>
              ["tool_use", "tool_result", "thinking", "redacted_thinking"].includes(part?.type)
            ))
      ))
  );
}

export function requireRetention(
  body: Record<string, unknown>,
  mode: Retention,
  background: boolean,
  continuation?: boolean
) {
  if (
    (background && mode !== "background") ||
    (mode === "none" && (continuation || hasContinuation(body))) ||
    body.background ||
    body.store ||
    body.previous_response_id ||
    body.conversation ||
    body.prompt_cache_retention ||
    (mode !== "background" && body.cache_control)
  )
    throw new AiError("PROVIDER_RETENTION_DENIED");
}
