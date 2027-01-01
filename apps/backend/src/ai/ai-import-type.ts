import { linkedInterface } from "./ai-judge-detection";
import { AiError, AiStatementText } from "./ai.types";

export type AiImportProblemType = "Traditional" | "Interaction" | "Communication";
interface AiImportExtracted {
  problemType?: AiImportProblemType | "SubmitAnswer";
  localizedContents?: Array<
    AiStatementText & { description?: string; input?: string; output?: string; limitsAndHints?: string }
  >;
}

function prose(value: string): string {
  let fence: { marker: string; length: number } | null = null;
  const lines: string[] = [];
  for (const line of String(value || "").split(/\r?\n/)) {
    const delimiter = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (fence) {
      if (delimiter && delimiter[1][0] === fence.marker && delimiter[1].length >= fence.length && !delimiter[2].trim())
        fence = null;
      continue;
    }
    if (delimiter) {
      fence = { marker: delimiter[1][0], length: delimiter[1].length };
      continue;
    }
    lines.push(line.replace(/(`+)[\s\S]*?\1/g, "").replace(/\*\*|__/g, ""));
  }
  return lines.join("\n");
}
// Protocol cues call for classification. They cannot by themselves choose a judge or a communication ABI.
export function needsProtocolReview(value: string) {
  // Code can demonstrate a protocol even though it cannot declare a problem type.
  const text = value.replace(/\*\*|__/g, "");
  if (/\bendl\b/i.test(text) && /\b(?:judge|jury|repl(?:y|ies))\b|裁判|评测|回复|应答/i.test(text)) return true;
  return /\b(?:interactive|interactor|interaction|flush(?:es|ed|ing)?|fflush|grader|callbacks?|run[ -]twice|output[ -]only|submit[ -]answer|encoder|decoder)\b|(?:\bjudge\b|\bjury\b)[^\n]{0,80}\b(?:answers?|responds?|returns?|repl(?:y|ies)|quer(?:y|ies)|sends?)\b|\b(?:quer(?:y|ies)|ask|send|print|receive|read|talk|communicate)\b[^\n]{0,80}\b(?:judge|jury)\b|交互|评测(?:机|程序)|裁判[^\n]{0,40}(?:回答|回复|返回|应答)|交互库|刷新(?:输出|缓冲)|清空缓冲|回调|运行两次|通信题|通讯题|提交答案|编解码|编码器|解码器/i.test(
    text
  );
}
export function declaredAiProblemType(value: string): AiImportProblemType | "SubmitAnswer" | undefined {
  const text = prose(value);
  for (const [type, en, zh] of [
    ["SubmitAnswer", "(?:output[ -]only|submit[ -]answer)", "(?:提交答案|输出型)"],
    ["Communication", "(?:communication|run[ -]twice(?: communication)?)", "(?:通信|通讯)"],
    ["Interaction", "(?:interactive|interaction)", "交互(?:式)?"]
  ]) {
    if (
      new RegExp(
        `\\bthis\\s+is\\s+(?:(?:a|an)\\s+)?${en}\\s+(?:problem|task)\\b|\\b(?:this|the)\\s+(?:problem|task)\\s+is\\s+(?:(?:a|an)\\s+)?${en}\\b`,
        "i"
      ).test(text) ||
      new RegExp(`^\\s*#{0,6}\\s*(?:problem|task)\\s*type\\s*[:：]\\s*${en}\\b`, "im").test(text) ||
      new RegExp(`(?:本题|这道题|本问题)\\s*(?:是|为|属于)\\s*(?:一[道个]\\s*)?${zh}(?:题|问题)`).test(text) ||
      new RegExp(`^\\s*#{0,6}\\s*(?:题目类型|题型)\\s*[:：]\\s*${zh}`, "m").test(text) ||
      (type === "Interaction" && /^\s*#{1,6}\s*(?:Interaction|交互格式)\s*#*\s*$/im.test(text)) ||
      (type === "Communication" && /^\s*#{1,6}\s*(?:Communication|通信协议)\s*#*\s*$/im.test(text))
    )
      return type as AiImportProblemType | "SubmitAnswer";
  }
  return undefined;
}
export function resolveAiImportType(
  markdown: string,
  extracted?: AiImportExtracted,
  requested?: AiImportProblemType
): AiImportProblemType {
  const original = declaredAiProblemType(markdown);
  const byLanguage = (Array.isArray(extracted?.localizedContents) ? extracted.localizedContents : []).map(content => [
    content?.description,
    content?.input,
    content?.output,
    content?.limitsAndHints,
    ...(Array.isArray(content?.contentSections)
      ? content.contentSections.filter(s => s?.type === "Text").map(s => s.text)
      : [])
  ]);
  const extractedDeclaration = byLanguage
    .flat()
    .map(value => (typeof value === "string" ? declaredAiProblemType(value) : undefined))
    .find(Boolean);
  const classified = extracted?.problemType;
  if (classified != null && !["Traditional", "Interaction", "Communication", "SubmitAnswer"].includes(classified))
    throw new AiError("AI_IMPORT_TYPE_UNSUPPORTED");
  if (original === "SubmitAnswer" || extractedDeclaration === "SubmitAnswer" || classified === "SubmitAnswer")
    throw new AiError("AI_IMPORT_TYPE_UNSUPPORTED");
  if (requested && original && requested !== original) throw new AiError("AI_PROBLEM_TYPE_MISMATCH");
  if (requested === "Traditional" && (extractedDeclaration || (classified && classified !== "Traditional")))
    throw new AiError("AI_PROBLEM_TYPE_MISMATCH");
  // The header, entry point and callback instructions often live in separate sections.
  const linked =
    linkedInterface(markdown) ||
    byLanguage.some(parts => linkedInterface(parts.filter(value => typeof value === "string").join("\n")));
  if (linked && !original && !extractedDeclaration && classified !== "Communication") {
    if (requested && requested !== "Interaction") throw new AiError("AI_PROBLEM_TYPE_MISMATCH");
    return "Interaction";
  }
  return requested || original || extractedDeclaration || classified || "Traditional";
}

/** Older callers can still explicitly require traditional-only behavior. */
export function hasUnsupportedAiImportType(value: string): boolean {
  return !!declaredAiProblemType(value);
}
export function assertTraditionalAiImport(markdown: string, extracted?: AiImportExtracted): void {
  if (resolveAiImportType(markdown, extracted) !== "Traditional") throw new AiError("AI_IMPORT_TRADITIONAL_ONLY");
}
