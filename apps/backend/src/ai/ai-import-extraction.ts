import { join, dirname } from "path";

import { standardSectionId } from "@libreoj/judge-protocol";

import { type AiEditorStatement } from "./ai-editor-template";
import { parseAiImportHints } from "./ai-import-hints";
import { detectImportFileIoEvidence } from "./ai-import-metadata";
import { needsProtocolReview, resolveAiImportType, type AiImportProblemType } from "./ai-import-type";
import { AiError } from "./ai.types";
import { resolveAiFileIo } from "./ai-file-io";
import { checkedSnapshot } from "./ai-url-material";
import type { UrlMaterial } from "./url-import/types";

import { Locale } from "../common/locale.type";
import { ProblemContentSectionType as Kind } from "../problem/problem-content.interface";
import { readPackageZip } from "../problem/problem-package";
import type { ProblemTypeFactoryService } from "../problem-type/problem-type-factory.service";

export type ImportedStatement = AiEditorStatement & {
  problemType: AiImportProblemType;
  judgeInfo: ReturnType<typeof parseAiImportHints>;
  communicationMode?: "run-twice" | "grader";
};

export async function packageStatement(zip: string, types: ProblemTypeFactoryService): Promise<ImportedStatement> {
  const { data } = await readPackageZip(zip, join(dirname(zip), "native"), types, false);
  if (data.type === "SubmitAnswer") throw new AiError("AI_IMPORT_TYPE_UNSUPPORTED");
  const { timeLimit, memoryLimit, fileIo, grader } = data.judgeInfo;
  const { localizedContents, samples } = data.statement;
  const result: ImportedStatement = {
    localizedContents: localizedContents.map(({ locale, title, contentSections }) => ({
      locale,
      title,
      contentSections: contentSections.map(s => ({ ...s, text: s.text ?? "" }))
    })),
    samples,
    problemType: data.type as AiImportProblemType,
    ...(data.type === "Communication" ? { communicationMode: grader ? "grader" : "run-twice" } : {}),
    judgeInfo: {
      timeLimit: timeLimit as number,
      memoryLimit: memoryLimit as number,
      ...(data.type === "Traditional"
        ? { fileIo: resolveAiFileIo({ fileIo: fileIo as ImportedStatement["judgeInfo"]["fileIo"] }) }
        : {})
    }
  };
  if (Buffer.byteLength(JSON.stringify(result)) > 4 * 1024 * 1024) throw new AiError("INVALID_AI_STATEMENT");
  return result;
}

type Part = { title: string; lines: string[] };
const sample =
  /^(?:(?:sample|example)\s*(input|output)|(input|output)\s*(?:sample|example)|样例\s*(输入|输出)|(输入|输出)\s*样例)\s*#?\s*(\d*)\s*[:：]?$/i;
const metadata =
  /^(?:time\s*limit|时间限制|memory\s*limit|内存限制|空间限制|file\s*io|filename|文件名|(?:input|output) file|(?:输入|输出)文件)\s*[:：=]/i;

// Require an entire fence. Keep every byte between its delimiters, including trailing spaces and CRLF.
function literal(lines: string[]) {
  const start = lines.findIndex(line => line.trim());
  const open = lines[start]?.match(/^ {0,3}(`{3,}|~{3,})[^\r\n]*\r?\n$/);
  let end = lines.length - 1;
  while (end > start && !lines[end].trim()) end--;
  const close = lines[end]?.trim();
  if (!open || end <= start || close.length < open[1].length || [...close].some(c => c !== open[1][0]))
    throw new AiError("INVALID_AI_SAMPLE");
  const content = lines.slice(start + 1, end);
  if (content.some(line => line.trimStart().startsWith(open[1]) && [...line.trim()].every(c => c === open[1][0])))
    throw new AiError("INVALID_AI_SAMPLE");
  return content.join("");
}

function parseMarkdown(
  markdown: string,
  requested?: AiImportProblemType,
  mode?: ImportedStatement["communicationMode"]
): ImportedStatement | undefined {
  if (!markdown.trim()) return undefined;
  if (markdown.includes("\0") || Buffer.from(markdown).toString() !== markdown)
    throw new AiError("INVALID_AI_STATEMENT");
  const parts: Part[] = [{ title: "", lines: [] }];
  let fence = "";
  let start = 0;
  const headings: number[] = [];
  for (const line of markdown.replace(/^\uFEFF/, "").match(/[^\n]*\n|[^\n]+$/g) || []) {
    const at = start;
    start += line.length;
    const delim = line.match(/^ {0,3}(`{3,}|~{3,})/);
    const marker = fence[0];
    if (delim && !fence) [, fence] = delim;
    else if (fence && line.trim().startsWith(fence) && [...line.trim()].every(c => c === marker)) fence = "";
    const heading = !fence && /^ {0,3}(#{1,3})[ \t]+(.+?)\s*$/.exec(line);
    if (heading && (heading[1].length < 3 || sample.test(heading[2]))) {
      if (heading[1] === "#") headings.push(at);
      parts.push({ title: heading[2], lines: [] });
    } else parts[parts.length - 1].lines.push(line);
  }
  if (headings.length === 2) {
    const raw = markdown.replace(/^\uFEFF/, "");
    const a = parseMarkdown(raw.slice(0, headings[1]), requested, mode);
    const b = parseMarkdown(raw.slice(headings[1]), requested, mode);
    if (!a || !b || a.localizedContents[0].locale === b.localizedContents[0].locale) return undefined;
    if (a.problemType !== b.problemType) throw new AiError("AI_PROBLEM_TYPE_MISMATCH");
    if (a.samples.length && b.samples.length && JSON.stringify(a.samples) !== JSON.stringify(b.samples))
      throw new AiError("INVALID_AI_SAMPLE");
    for (const key of ["timeLimit", "memoryLimit"] as const) {
      if (a.judgeInfo[key] != null && b.judgeInfo[key] != null && a.judgeInfo[key] !== b.judgeInfo[key])
        throw new AiError("INVALID_AI_RESOURCE_LIMITS");
    }
    const judgeInfo = { ...a.judgeInfo, ...b.judgeInfo };
    if (a.problemType === "Traditional") {
      const first = a.judgeInfo.fileIo;
      const second = b.judgeInfo.fileIo;
      if (first !== undefined && second !== undefined && JSON.stringify(first) !== JSON.stringify(second))
        throw new AiError(first && second ? "INVALID_AI_FILE_IO" : "UNVERIFIED_AI_FILE_IO");
    }
    return {
      problemType: a.problemType,
      ...(a.communicationMode && { communicationMode: a.communicationMode }),
      localizedContents: [...a.localizedContents, ...b.localizedContents],
      samples: a.samples.length ? a.samples : b.samples,
      judgeInfo
    };
  }
  if (parts.length < 3 || headings.length !== 1) return undefined;
  const [, title, ...sections] = parts;
  const tail = sections[sections.length - 1].lines;
  const footer: string[] = [];
  while (tail.length && (!tail[tail.length - 1].trim() || metadata.test(tail[tail.length - 1].trim())))
    footer.push(tail.pop());
  const introductory = title.lines.filter(line => line.trim() && !metadata.test(line.trim()));
  if (introductory.length) {
    if (sections.some(part => standardSectionId(part.title) === "description")) return undefined;
    sections.unshift({
      title: /[\u3400-\u9fff]/.test(sections[0].title) ? "题目描述" : "Description",
      lines: title.lines.filter(line => !metadata.test(line.trim()))
    });
  }
  const header = [...parts[0].lines, ...title.lines.filter(line => metadata.test(line.trim())), ...footer]
    .map(s => s.trim())
    .filter(Boolean);
  if (header.some(line => !metadata.test(line))) return undefined;
  const judgeInfo: ImportedStatement["judgeInfo"] = {};
  for (const line of header) {
    if (/[;；]/.test(line)) return undefined;
    const hints = parseAiImportHints(line);
    if (/^(file|文件名)/i.test(line) && !/[:：=]\s*(?:\x60[^\s\x60]+\x60|[^\s\x60]+)$/.test(line)) return undefined;
    if (/^(?:input|output|输入|输出)/i.test(line) && !/[:：=]\s*\S+/.test(line)) return undefined;
    for (const key of ["timeLimit", "memoryLimit"] as const)
      if (hints[key] != null) {
        if (judgeInfo[key] != null && hints[key] !== judgeInfo[key]) throw new AiError("INVALID_AI_RESOURCE_LIMITS");
        judgeInfo[key] = hints[key];
      }
    if (/^(time|memory|时间|内存|空间)/i.test(line) && !hints.timeLimit && !hints.memoryLimit) return undefined;
  }
  const problemType = resolveAiImportType(markdown, undefined, requested);
  if (
    (!requested && problemType === "Traditional" && needsProtocolReview(markdown)) ||
    (problemType === "Communication" && !mode) ||
    (mode && problemType !== "Communication")
  )
    return undefined;
  if (problemType === "Traditional") {
    // The trailing badges have been separated from their section, including a final sample.
    const evidence = detectImportFileIoEvidence([...header, markdown].join("\n"));
    if (header.some(line => !/^(time|memory|时间|内存|空间)/i.test(line)) && evidence.kind === "unspecified")
      return undefined;
    if (evidence.kind !== "unspecified") judgeInfo.fileIo = evidence.fileIo;
  } else if (header.some(line => !/^(time|memory|时间|内存|空间)/i.test(line))) return undefined;
  const contentSections: AiEditorStatement["localizedContents"][number]["contentSections"] = [];
  const samples: AiEditorStatement["samples"] = [];
  const seen = new Set<string>();
  let pending: { id: string; inputData: string };
  let ambiguous = false;
  const ids = new Set<string>();
  for (const [index, part] of sections.entries()) {
    const match = sample.exec(part.title);
    if (match) {
      const label = match.slice(1, 5).find(Boolean);
      const id = match[5] || String(samples.length + 1);
      if (/^(input|输入)$/i.test(label)) {
        if (pending || ids.has(id)) throw new AiError("INVALID_AI_SAMPLE");
        pending = { id, inputData: literal(part.lines) };
      } else {
        if (!pending || pending.id !== id) throw new AiError("INVALID_AI_SAMPLE");
        ids.add(id);
        contentSections.push({
          type: Kind.Sample,
          sectionTitle: /[\u3400-\u9fff]/.test(part.title) ? `样例 ${id}` : `Sample ${id}`,
          sampleId: samples.length,
          text: ""
        });
        samples.push({ inputData: pending.inputData, outputData: literal(part.lines) });
        pending = undefined;
      }
      continue;
    }
    if (pending) throw new AiError("INVALID_AI_SAMPLE");
    const text = part.lines.join("").trim();
    const key = standardSectionId(part.title);
    if (key === "sample" && !text && sample.test(sections[index + 1]?.title || "")) continue;
    if (!text || part.lines.some(line => metadata.test(line.trim()))) ambiguous = true;
    if (key === "sample" || /^(?:tags?|source|标签|来源|sample\b|样例)/i.test(part.title)) ambiguous = true;
    if (key) {
      if (seen.has(key)) ambiguous = true;
      seen.add(key);
    }
    contentSections.push({ type: Kind.Text, sectionTitle: part.title, text });
  }
  if (pending || samples.length > 100) throw new AiError("INVALID_AI_SAMPLE");
  if (fence || ambiguous || !["description", "input", "output"].every(k => seen.has(k))) return undefined;
  const locale = /[\u3400-\u9fff]/.test(sections.map(s => s.title).join("")) ? Locale.zh_CN : Locale.en_US;
  return {
    problemType,
    ...(mode && { communicationMode: mode }),
    localizedContents: [{ title: title.title, locale, contentSections }],
    samples,
    judgeInfo
  };
}

export function extractMarkdown(
  markdown: string,
  requested?: AiImportProblemType,
  mode?: ImportedStatement["communicationMode"]
): ImportedStatement | undefined {
  const result = parseMarkdown(markdown, requested, mode);
  // Default to standard streams only after comparing all explicit declarations.
  if (result?.problemType === "Traditional") result.judgeInfo.fileIo ??= null;
  return result;
}

export type StructuredImport = { nativeStatement?: ImportedStatement; urlMaterial?: UrlMaterial };

export function deterministicStatement(
  input: StructuredImport & {
    markdown?: string;
    image?: string;
    attachmentToken?: string;
    attachmentSelection?: unknown;
    problemType?: AiImportProblemType;
    communicationMode?: ImportedStatement["communicationMode"];
  }
) {
  if (input.urlMaterial !== undefined) {
    if (
      [input.nativeStatement, input.markdown, input.image, input.attachmentToken, input.attachmentSelection].some(
        v => v !== undefined
      )
    )
      throw new AiError("INVALID_IMPORT_MATERIAL");
    const { statement } = checkedSnapshot(input.urlMaterial);
    if (
      (input.problemType && input.problemType !== statement.problemType) ||
      (input.communicationMode && input.communicationMode !== statement.communicationMode)
    )
      throw new AiError("INVALID_IMPORT_MATERIAL");
    return statement;
  }
  return (
    input.nativeStatement ??
    (!input.image ? extractMarkdown(input.markdown || "", input.problemType, input.communicationMode) : undefined)
  );
}
