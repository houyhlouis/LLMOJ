import { choice, digest, integer, list, object, optional, positive, refine, string, type Parsed } from "../v2/schema";

// A proposal carries programs and claims. It has no fields for fixtures, outcomes, budgets or access.
const source = refine(
  string(262144),
  s => Buffer.byteLength(s) <= 262144 && !s.includes("\0") && /\bmain\s*\(/.test(s)
);
export const batchProposal = object({
  manifest: digest,
  algorithm: string(4000),
  invariants: string(4000),
  files: list(
    object({
      name: choice(
        "std",
        "make",
        "validator",
        "checker",
        "quality-oracle",
        "quality-small-make",
        "quality-alt-0",
        "quality-challenge-0",
        "quality-challenge-1",
        "quality-challenge-2",
        "quality-challenge-3"
      ),
      code: source
    }),
    8
  ),
  labels: optional(
    list(object({ id: digest, accepted: choice("yes", "no", "uncertain"), reason: string(1000) }), 4000)
  ),
  subtasks: optional(list(object({ id: positive, points: integer(1, 100), constraints: string(4000) }), 1000, 1)),
  targets: optional(
    list(
      object({
        family: choice(
          "endpoint",
          "range",
          "duplicates",
          "greedy",
          "state",
          "graph",
          "complexity",
          "stability",
          "certificate"
        ),
        algorithm: string(4000),
        reason: string(2000),
        subtasks: list(positive, 1000, 1),
        construction: string(4000)
      }),
      4,
      1
    )
  ),
  cases: optional(
    list(
      object({
        subtask: positive,
        input: string(65536),
        answer: string(65536),
        illegal: string(65536, undefined, undefined, 0),
        reason: string(2000),
        whitespace: choice("strict", "tokens"),
        alternative: optional(string(65536)),
        invalid: optional(string(65536, undefined, undefined, 0)),
        bounds: optional(list(object({ index: integer(0, 65535), min: string(51), max: string(51) }), 32)),
        edges: optional(
          list(object({ label: choice("absolute", "relative"), inside: string(65536), outside: string(65536) }), 8)
        )
      }),
      1000,
      1
    )
  ),
  smallInputStrategy: optional(string(4000))
});
export type BatchProposal = Parsed<typeof batchProposal>;
export function isBatchGoal(goal: string) {
  return ["data", "strengthen", "validator", "checker", "repair"].includes(goal);
}
