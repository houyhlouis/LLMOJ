import { AsyncLocalStorage } from "async_hooks";

import { AiError } from "./ai.types";

const credentials = new AsyncLocalStorage<{ keys: string[]; beforeSpend?: () => Promise<void> }>();
export function protectWorkflow<T>(keys: string[], work: () => T, beforeSpend?: () => Promise<void>) {
  return credentials.run({ keys: keys.filter(Boolean), beforeSpend }, work);
}
export async function checkLiveBinding() {
  await credentials.getStore()?.beforeSpend?.();
}

// Inspect decoded strings and the exact block joins the adapters can consume. Never log a rejected value.
export function inspectProviderData(value: unknown, ...additional: string[]) {
  const keys = [...new Set([...additional, ...(credentials.getStore()?.keys || [])].filter(Boolean))];
  if (!keys.length) return;
  let remaining = 250000;
  let bytes = 96 * 1024 * 1024;
  const blocked = () => {
    throw new AiError("PROVIDER_DATA_BLOCKED");
  };
  function visit(item: unknown, depth: number) {
    if (--remaining < 0 || depth > 40) blocked();
    if (typeof item === "string") {
      bytes -= item.length;
      if (bytes < 0 || keys.some(key => (key.length < 8 ? item === key : item.includes(key)))) blocked();
      const json = item
        .trim()
        .replace(/^```(?:json)?\s*/i, "")
        .replace(/\s*```$/, "");
      if (/^[[{"]/.test(json)) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(json);
        } catch {
          return;
        }
        visit(parsed, depth + 1);
      }
      return;
    }
    if (!item || typeof item !== "object") return;
    if (Array.isArray(item)) {
      const texts: string[] = [];
      for (const child of item) {
        visit(child, depth + 1);
        if (typeof child === "string") texts.push(child);
        else if (typeof child?.text === "string") texts.push(child.text);
      }
      if (texts.length > 1) {
        visit(texts.join(""), depth + 1);
        visit(texts.join("\n"), depth + 1);
      }
    } else
      for (const [key, child] of Object.entries(item)) {
        if (keys.some(k => k.length >= 8 && key.includes(k))) blocked();
        visit(child, depth + 1);
      }
  }
  visit(value, 0);
  const response = value as { output?: Array<{ content?: unknown[] }> };
  if (Array.isArray(response?.output) && response.output.length > 1)
    visit(
      response.output.flatMap(block => (Array.isArray(block?.content) ? block.content : [])),
      0
    );
}
