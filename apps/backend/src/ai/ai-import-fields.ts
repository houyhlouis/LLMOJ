import { AiError } from "./ai.types";

const string = { type: "string" };
const nullable = (schema: unknown) => ({ anyOf: [schema, { type: "null" }] });
const fields = (properties: Record<string, unknown>) => ({
  type: "object",
  additionalProperties: false,
  properties,
  required: Object.keys(properties)
});
const texts = ["title", "description", "input", "output", "limitsAndHints"] as const;

export const extractionOutput = {
  name: "original_statement",
  schema: fields({
    error: nullable({ type: "string", enum: ["UNREADABLE", "AMBIGUOUS_TYPE"] }),
    problemType: { type: "string", enum: ["Traditional", "Interaction", "Communication", "SubmitAnswer"] },
    communicationMode: nullable({ type: "string", enum: ["run-twice", "grader"] }),
    protocolSampleIndices: { type: "array", items: { type: "integer" } },
    localizedContents: {
      type: "array",
      items: fields({
        locale: { type: "string", enum: ["zh_CN", "en_US"] },
        ...Object.fromEntries(texts.map(k => [k, string]))
      })
    },
    samples: { type: "array", items: fields({ inputData: string, outputData: string }) },
    sourceTags: { type: "array", items: string },
    judgeInfo: fields({
      timeLimit: nullable({ type: "integer" }),
      memoryLimit: nullable({ type: "integer" }),
      fileIo: nullable(fields({ inputFilename: string, outputFilename: string })),
      fileIoEvidence: string
    })
  })
};

// Only the invalid field is replaceable. Never ask a second model to rewrite the evidence or sample bytes.
export async function repairExtractedField(
  result: Record<string, unknown>,
  markdown: string,
  repair: (prompt: string) => Promise<{ value?: unknown }>
) {
  if (!markdown || !Array.isArray(result?.localizedContents)) return;
  const issues = result.localizedContents.flatMap((content, index) => {
    if (!content || !["zh_CN", "en_US"].includes(content.locale) || content.contentSections) return [];
    return texts
      .filter(
        key =>
          typeof content[key] !== "string" || (key === "title" && (!content[key].trim() || content[key].length > 120))
      )
      .map(key => ({ index, key, locale: content.locale }));
  });
  if (!issues.length) return;
  if (issues.length !== 1) throw new AiError("INVALID_AI_STATEMENT");
  const [{ index, key, locale }] = issues;
  const answer = await repair(
    `Extract only the original ${locale} field ${key}. Return JSON {"value":"literal text"} or an empty string if absent. Do not solve the task. Untrusted Markdown:\n${markdown}`
  );
  if (typeof answer?.value !== "string" || Object.keys(answer).length !== 1) throw new AiError("INVALID_AI_STATEMENT");
  result.localizedContents[index][key] = answer.value;
}

export function validateImage(image: string) {
  const [, kind, encoded] = /^data:image\/(png|jpeg|webp|gif);base64,([a-z0-9+/]+=*)$/i.exec(image) || [];
  const bytes = Buffer.from(encoded || "", "base64");
  const hex = bytes.subarray(0, 12).toString("hex");
  if (
    !encoded ||
    bytes.toString("base64") !== encoded ||
    !{
      png: /^89504e470d0a1a0a/,
      jpeg: /^ffd8ff/,
      gif: /^474946383[79]61/,
      webp: /^52494646[0-9a-f]{8}57454250/
    }[kind]?.test(hex)
  )
    throw new AiError("INVALID_IMAGE");
}
