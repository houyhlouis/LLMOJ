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
export const initialIo = closed({ inputFilename: text, outputFilename: text });
function shape(type: string, mode: string) {
  return closed({
    subtasks: { type: "array", minItems: 1, maxItems: limits.subtasks, items: initialSubtask },
    needsSpj: { type: "boolean" },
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
export function initialContract(type: string, mode: string) {
  const schema = shape(type, mode);
  const output: AiModelOutput = { name: "initial_test_plan_v1", schema };
  const instructions = [
    `Initial plan v1. Return one JSON object with ALL and ONLY these keys: ${schema.required.join(", ")}.`,
    "No explanations or extra fields anywhere. Only fileIo and spjReason can be null.",
    "fileIo must match the supplied null or object with exactly inputFilename and outputFilename, both nonempty strings.",
    "spjReason is a string or null. needsSpj and caseSensitive are booleans. outputComparison is exactly tokens or lines.",
    `timeLimitMs and memoryLimitMiB are positive integers up to ${limits.time} and ${limits.memory} respectively.`,
    `subtasks is an array of 1 to ${limits.subtasks} objects with exactly ${initialSubtask.required.join(", ")}.`,
    `Each id is a unique integer 1..${
      limits.id
    }. points is a positive JSON number, summing to 100 across all subtasks.`,
    `constraints is a nonempty string. coverage is an array of 0..${limits.coverage} nonempty strings, each at most ${
      limits.item
    } UTF-16 units. Group related ideas within the limit. Do not add keys such as name, rationale, count or checker.`,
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
