import type { decide } from "./engine";
import { obligationNames, type Author } from "./policy";

type Decision = Awaited<ReturnType<typeof decide>>;
type Destination = { kind: "prompt" | "tool"; author: Author } | { kind: "log" | "view" };

// Model input is deliberately less detailed than a private author report.
// No projection accepts untrusted text, counters, file handles or observations.
const outcomes = ["pass", "fail", "inconclusive"] as const;
const allowed = new Set(obligationNames);
const authors: Author[] = [
  "solution",
  "oracle",
  "alternative",
  "generator",
  "validator",
  "checker",
  "challenge",
  "helper"
];

export function verificationView(report: Decision, to: Destination) {
  const state = outcomes.find(o => o === report?.outcome) || "inconclusive";
  if (to.kind === "log") return { version: 1, state };
  const obligations = (Array.isArray(report?.obligations) ? report.obligations : [])
    .slice(0, 32)
    .filter(entry => allowed.has(entry?.id) && outcomes.includes(entry.outcome));
  if (to.kind === "view")
    return {
      version: 1,
      state,
      similar: report?.similar === true,
      obligations: obligations.map(({ id, outcome }) => ({ id, outcome }))
    };
  if ((to.kind === "tool" || to.kind === "prompt") && "author" in to && authors.includes(to.author)) {
    const failures = obligations.filter(o => o.outcome === "fail" && o.route === to.author);
    return { version: 1, repair: failures.map(o => o.id) };
  }
  return { version: 1 };
}
