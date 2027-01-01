import { AuthoringError, type ValidationField } from "./ai-authoring-validation";
import type { AiModelOutput } from "./ai-model-dispatch";

export const initialLimits = {
  subtasks: 1000,
  id: 1000,
  coverage: 12,
  item: 4000,
  time: 60000,
  memory: 4096
} as const;
const limits = initialLimits;
const closed = (properties: Record<string, unknown>) => ({
  type: "object",
  properties,
  required: Object.keys(properties),
  additionalProperties: false
});
const text = { type: "string", minLength: 1 };
const range = (maximum: number) => ({ type: "integer", minimum: 1, maximum });
export const initialSubtask = closed({
  id: range(limits.id),
  points: { type: "number", minimum: 0, maximum: 100 },
  constraints: text,
  coverage: { type: "array", maxItems: limits.coverage, items: { ...text, maxLength: limits.item } }
});
export const initialGroup = closed({
  ...initialSubtask.properties,
  scoringType: { type: "string", enum: ["Sum", "GroupMin", "GroupMul"] },
  dependencies: { type: "array", items: range(limits.id), maxItems: limits.subtasks - 1 },
  timeLimitMs: { anyOf: [range(limits.time), { type: "null" }] },
  memoryLimitMiB: { anyOf: [range(limits.memory), { type: "null" }] }
});
export const initialIo = closed({ inputFilename: text, outputFilename: text });
export type CheckerMode = "constructive" | "tolerance" | "points" | "special";
const exampleText = { ...text, maxLength: 16384 };
function shape(type: string, mode: string, groups: boolean, check?: CheckerMode) {
  return closed({
    subtasks: { type: "array", minItems: 1, maxItems: limits.subtasks, items: groups ? initialGroup : initialSubtask },
    needsSpj: { type: "boolean" },
    ...(check && {
      checkerExample: closed({
        subtask: range(limits.subtasks),
        input: exampleText,
        answer: exampleText,
        alternative: exampleText,
        wrong: exampleText,
        ...(check === "tolerance" && { outside: exampleText }),
        ...(check === "points" && {
          partial: exampleText,
          score: { type: "number", exclusiveMinimum: 0, exclusiveMaximum: 100 }
        })
      })
    }),
    spjReason: { type: ["string", "null"] },
    caseSensitive: { type: "boolean" },
    outputComparison: { type: "string", enum: ["tokens", "lines"] },
    timeLimitMs: range(limits.time),
    memoryLimitMiB: range(limits.memory),
    fileIo: { anyOf: [initialIo, { type: "null" }] },
    ...(type !== "Traditional" && { protocolInputFormat: text, protocolDescription: text }),
    ...(type === "Communication" && {
      communicationMode: { type: "string", enum: [mode] },
      ...(mode === "grader" && { publicInterface: text })
    })
  });
}
export function initialContract(type: string, mode: string, version: 1 | 2 = 1, check?: CheckerMode) {
  const groups = version === 2;
  const schema = shape(type, mode, groups, check);
  const output: AiModelOutput = { name: groups ? "initial_test_plan_v2" : "initial_test_plan_v1", schema };
  const instructions = [
    `Initial plan v${version}. Return one JSON object with ALL and ONLY these keys: ${schema.required.join(", ")}.`,
    groups
      ? "Each group includes scoringType, dependencies and nullable limits. Sum adds case points. GroupMin takes the lowest case score, including all-tests-required or maximum-cost groups. GroupMul multiplies normalized scores. Use Sum by default only where no other method is stated. Use ordered consecutive IDs from 1, with dependencies an array of DISTINCT earlier one-based IDs, normally []. Use null for each group timeLimitMs and memoryLimitMiB unless the source explicitly assigns group limits. An explicit local uniform override takes priority. Never infer per-group limits from counts or unrelated source case numbers."
      : "No explanations or extra fields anywhere. Only fileIo and spjReason can be null.",
    "fileIo must match the supplied null or object with exactly inputFilename and outputFilename, both nonempty strings.",
    "spjReason is a string or null. needsSpj and caseSensitive are booleans. outputComparison is exactly tokens or lines.",
    `timeLimitMs and memoryLimitMiB are positive integers up to ${limits.time} and ${limits.memory} respectively.`,
    `subtasks is an array of 1 to ${limits.subtasks} objects with exactly ${(groups ? initialGroup : initialSubtask).required.join(", ")}.`,
    `Each id is a unique integer 1..${
      limits.id
    }. points is a positive JSON number, summing to 100 across all subtasks.`,
    `constraints is a nonempty string. coverage is an array of 0..${limits.coverage} nonempty strings, each at most ${
      limits.item
    } UTF-16 units. Group related ideas within the limit. Do not add keys such as name, rationale, count or checker.`,
    ...(check
      ? [
          "Set needsSpj=true. Include checkerExample with one tiny, legal, self-contained input, its 1-based subtask and full-credit answer. Put a well-formed semantically incorrect answer scoring zero in wrong. Each value is a complete file with trailing newline. Do not use hidden test data.",
          check === "special"
            ? "Repeat answer in alternative when the full-credit output is unique. Otherwise provide a distinct valid alternative."
            : check === "constructive"
              ? "Put another distinct valid full-credit output for that same input in alternative. The token sequence must differ. Choose a non-unique example."
              : check === "tolerance"
                ? "In alternative give the complete output just inside the stated tolerance boundary. In outside give the output just beyond it. Keep the same format and base values."
                : "Put another valid full-credit representation in alternative. Give a legitimate partially correct output in partial, and its exact per-case score from 0 to 100 (exclusive) in score."
        ]
      : []),
    ...(type !== "Traditional" ? ["Protocol fields are nonempty strings."] : [])
  ].join(" ");
  return { output, instructions, fields: schema.required as ValidationField[] };
}

export function initialRecord(value: unknown, keys: string[], field: ValidationField, index?: number, strict = false) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new AuthoringError("type_mismatch", field, index);
  if (Object.keys(value).some(k => !keys.includes(k))) throw new AuthoringError("unknown_key", field, index);
  if (strict)
    for (const key of keys)
      if (!Object.prototype.hasOwnProperty.call(value, key))
        throw new AuthoringError("missing_field", key as ValidationField, index);
  return value as Record<string, unknown>;
}
