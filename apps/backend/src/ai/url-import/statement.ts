import { aiContractDigest, sampleHeading, standardSectionId, standardSections } from "@libreoj/judge-protocol";

import { clean, incomplete, type PageNode, unsupported } from "./dom";
import { UrlImportError, type UrlMaterial } from "./types";

import { linkedInterface } from "../ai-judge-detection";
import { type AiEditorSection, canonicalizeAiEditorStatement } from "../ai-editor-template";
import { type ImportedStatement } from "../ai-import-extraction";
import { parseAiImportHints } from "../ai-import-hints";
import { detectImportFileIoEvidence } from "../ai-import-metadata";
import { declaredAiProblemType, needsProtocolReview, resolveAiImportType } from "../ai-import-type";
import { Locale } from "../../common/locale.type";
import { ProblemContentSectionType as Kind } from "../../problem/problem-content.interface";

export function statementDigest({
  localizedContents,
  samples,
  problemType,
  communicationMode,
  judgeInfo
}: ImportedStatement): string {
  return aiContractDigest({
    localizedContents,
    samples,
    problemType,
    ...(communicationMode && { communicationMode }),
    judgeInfo
  });
}

export function language(value: string): Locale {
  if (/^zh(?:[-_]cn)?$/i.test(value)) return Locale.zh_CN;
  if (/^en(?:[-_](?:us|gb))?$/i.test(value)) return Locale.en_US;
  return unsupported("language");
}

export function checkLanguage(root: PageNode, locale: Locale) {
  const words = locale === Locale.en_US ? /[a-z]{2}/i : /\p{Script=Han}/u;
  const prose = (node?: PageNode) => node?.tag === "#text" && words.test(node.value);
  function visit(n: PageNode, index: number) {
    // Permit a short name or quotation only next to prose in the selected language.
    if (
      n !== root &&
      n.tag === "span" &&
      n.children.length === 1 &&
      n.children[0].tag === "#text" &&
      n.children[0].value.trim().length <= 8 &&
      (prose(n.parent.children[index - 1]) || prose(n.parent.children[index + 1]))
    )
      return;
    for (const lang of [n.attrs.lang, n.attrs["xml:lang"]])
      if (lang !== undefined && language(lang) !== locale) unsupported("language");
    n.children.forEach(visit);
  }
  visit(root, 0);
}

function resource(kind: "time" | "memory", raw: string): number {
  if (raw.length > 96) unsupported("limits");
  const value = raw
    .replace(/megabytes?/i, "MB")
    .replace(/kilobytes?/i, "KB")
    .replace(/gigabytes?/i, "GB");
  const number = /^(\d+(?:\.\d+)?)\s*([a-zA-Z]+|毫秒|秒)$/.exec(value.trim());
  if (!number) unsupported("limits");
  try {
    const hints = parseAiImportHints(`${kind} limit: ${value.trim()}`);
    const parsed = kind === "time" ? hints.timeLimit : hints.memoryLimit;
    const unit = number[2].toLowerCase();
    // Compare the original decimal exactly with the editor's whole-unit limit.
    const [whole, fraction = ""] = number[1].split(".");
    const numerator = kind === "time" ? (/^(?:m|毫)/.test(unit) ? 1 : 1000) : unit.startsWith("g") ? 1024 : 1;
    const denominator = unit.startsWith("k") ? 1024 : 1;
    if (
      !parsed ||
      BigInt(whole + fraction) * BigInt(numerator) !==
        BigInt(parsed * denominator) * BigInt(10) ** BigInt(fraction.length)
    )
      unsupported("limits");
    return parsed;
  } catch {
    return unsupported("limits");
  }
}

function typeOf(title: string, sections: AiEditorSection[]) {
  const parts = sections.filter(s => s.type === Kind.Text).map(s => `## ${s.sectionTitle}\n${s.text}`);
  const prose = parts.join("\n");
  const declarations = new Set(parts.map(declaredAiProblemType).filter(Boolean));
  // The shared classifier gives communication priority. Check for an interaction
  // declaration in the same paragraph as well, without changing its prose rules.
  if (
    declarations.has("Communication") &&
    parts.some(
      part => declaredAiProblemType(part.replace(/communication|run[ -]twice|通信|通讯/gi, "_")) === "Interaction"
    )
  )
    unsupported("type");
  if (
    declarations.has("SubmitAnswer") ||
    /\b(?:output[ -]only|submit[ -]answer)\b|提交答案|输出型/i.test(`${title}\n${prose}`)
  )
    unsupported("answer_only");
  if (declarations.size > 1) unsupported("type");
  const problemType = resolveAiImportType(prose);
  // Check each section, including code. An unrelated code example using endl and a
  // warning about a malfunctioning judge in another section don't form a dialogue.
  if (
    problemType === "Traditional" &&
    [title, ...parts].some(part => needsProtocolReview(part.replace(/评测机(?=出(?:了)?问题|故障)/g, "系统")))
  )
    unsupported("type");
  if (
    problemType === "Interaction" &&
    !linkedInterface(prose) &&
    !/\b(?:queries|query|reply|replies|responses?|flush|fflush|interactor|ask|judge|jury)\b|询问|提问|回答|答复|裁判|评测机|刷新|交互格式/i.test(
      prose
    )
  )
    unsupported("type");
  let communicationMode: ImportedStatement["communicationMode"];
  if (problemType === "Communication") {
    const twice = /\b(?:run[ -]twice|(?:first|second) (?:run|execution))\b|运行两次|两次运行|第[一二]次运行/i.test(
      prose
    );
    const grader = /\b(?:grader|callbacks?)\b|评测库|回调/i.test(prose);
    if (twice === grader || (grader && !/\b\w{1,128} *\([^()\n]*\)/.test(prose))) unsupported("type");
    communicationMode = twice ? "run-twice" : "grader";
  }
  return { problemType, ...(communicationMode && { communicationMode }) };
}

function fileSettings(header: string, sections: AiEditorSection[], traditional: boolean) {
  const body = sections
    .filter(s => s.type === Kind.Text)
    .map(s => s.text.replace(/\\_/g, "_"))
    .join("\n");
  try {
    const labels = detectImportFileIoEvidence(header);
    const content = detectImportFileIoEvidence(body);
    if (header && labels.kind === "unspecified") unsupported("file_io");
    if (
      labels.kind !== "unspecified" &&
      content.kind !== "unspecified" &&
      JSON.stringify(labels.fileIo) !== JSON.stringify(content.fileIo)
    )
      unsupported("file_io");
    const fileIo = labels.fileIo || content.fileIo;
    if (fileIo && !traditional) unsupported("file_io");
    return traditional ? { fileIo } : {};
  } catch {
    return unsupported("file_io");
  }
}

function boundProse(value: string) {
  // Bound work in the editor's general-purpose Markdown and evidence recognizers too.
  if (
    value.length > 500000 ||
    /\s{128}|`{32}/.test(value) ||
    value.split("\n").some(line => line.length > 8192) ||
    (value.match(/`+|\\[[(]/g)?.length || 0) > 1000
  )
    unsupported("size");
  if (value.includes("\0") || /[\ud800-\udfff]/u.test(value)) incomplete("truncated");
}

/** Keep source order and separate score, constraint and explanation sections on the structured draft path. */
export class Statement {
  readonly sections: AiEditorSection[] = [];
  readonly samples: ImportedStatement["samples"] = [];
  private readonly fields = new Set<string>();
  private pending?: { value: string; numbered: boolean };
  private numbered?: boolean;
  private readonly labels = { time: "", memory: "" };
  private readonly limits: Pick<ImportedStatement["judgeInfo"], "timeLimit" | "memoryLimit"> = {};
  readonly review: NonNullable<UrlMaterial["review"]> = {};
  recoverable = false;
  io = "";
  tags: string[] = [];

  constructor(
    readonly locale: Locale,
    readonly title: string
  ) {
    if (!title?.trim()) incomplete("title");
    if (title.length > 120) unsupported("size");
  }

  get next() {
    return this.samples.length + 1;
  }

  limit(kind: "time" | "memory", value: string) {
    const raw = clean(
      clean(value)
        .replace(/^\$(.*)\$$/, "$1")
        .replace(/\\(?:texttt|text|mathrm)\{([a-zA-Z]+)\}/g, " $1")
        .replace(/\\[, ]/g, " ")
    );
    if (!raw) incomplete(kind === "time" ? "time_limit" : "memory_limit");
    const key = kind === "time" ? "timeLimit" : "memoryLimit";
    const parsed = resource(kind, raw);
    if (this.limits[key] !== undefined && this.limits[key] !== parsed) unsupported("limits");
    this.limits[key] = parsed;
    if (!this.labels[kind]) this.labels[kind] = raw;
  }

  section(heading: string, body: string) {
    const id = standardSectionId(heading);
    if (this.pending) incomplete("sample_output", this.next);
    if (id === "sample") incomplete("sample_pairing", this.next);
    if (this.sections.length - this.samples.length >= 20 || heading.length > 120) unsupported("size");
    let sectionTitle = heading;
    if (id && id !== "limitsAndHints") {
      if (this.fields.has(id)) incomplete("unknown_content");
      sectionTitle = standardSections.find(section => section.id === id).heading[this.locale];
      this.fields.add(id);
    }
    if (!body.trim())
      incomplete(
        id === "description"
          ? "description"
          : id === "input"
            ? "input_format"
            : id === "output"
              ? "output_format"
              : "unknown_content"
      );
    boundProse(body);
    // Conversion has already recognized the TeX delimiters. Escaped brackets now denote literal text.
    this.sections.push({ sectionTitle, type: Kind.Text, text: body.trim() });
  }

  sample(side: "input" | "output", value: string, number?: number) {
    if (this.next > 100) unsupported("size");
    if (this.pending && side === "input" && number === this.next + 1) incomplete("sample_output", this.next);
    const numbered = number !== undefined;
    if (numbered && number !== this.next) incomplete("sample_pairing", this.next);
    if (typeof value !== "string") incomplete(side === "input" ? "sample_input" : "sample_output", this.next);
    if (value.includes("\0") || /[\ud800-\udfff]/u.test(value)) incomplete("truncated", this.next);
    if (side === "input") {
      if (this.pending) incomplete(numbered ? "sample_pairing" : "sample_output", this.next);
      if (this.numbered !== undefined && numbered !== this.numbered) incomplete("sample_pairing", this.next);
      this.numbered = numbered;
      this.pending = { value, numbered };
      return;
    }
    if (!this.pending) incomplete("sample_input", this.next);
    if (this.pending.numbered !== numbered) incomplete("sample_pairing", this.next);
    if (this.pending.value.length + value.length > 1000000) unsupported("size");
    this.sections.push({ type: Kind.Sample, sectionTitle: "", text: "", sampleId: this.samples.length });
    this.samples.push({ inputData: this.pending.value, outputData: value });
    this.pending = undefined;
  }

  finish(): Pick<UrlMaterial, "resourceLabels" | "statement" | "sourceTags" | "review"> {
    if (this.pending) incomplete("sample_output", this.next);
    if (!this.fields.has("description")) incomplete("description");
    const missing: NonNullable<UrlMaterial["review"]>["missing"] = [];
    let type: ReturnType<typeof typeOf>;
    try {
      type = typeOf(this.title, this.sections);
    } catch (error) {
      if (!this.recoverable || !(error instanceof UrlImportError) || error.reason !== "type") throw error;
      missing.push("type");
      type = { problemType: "Interaction", communicationMode: undefined };
    }
    const text = this.sections.map(section => section.text).join("\n");
    const linked = type.problemType === "Interaction" && !!linkedInterface(text);
    if (linked) this.review.linked = true;
    const protocol = this.sections.some(s => /^(?:interaction|communication|交互格式|通信协议)$/i.test(s.sectionTitle));
    const combined = this.sections.some(s => s.sectionTitle === "Input and Output");
    const dialogue = this.sections.some(s => s.sectionTitle === "Sample Input and Output");
    if ((combined || dialogue) && (type.problemType !== "Interaction" || !combined)) unsupported("type");
    if (!protocol && !combined)
      for (const id of ["input", "output"] as const) {
        if (this.fields.has(id)) continue;
        if (!this.recoverable && !linked) incomplete(id === "input" ? "input_format" : "output_format");
        missing.push(id);
      }
    if (!this.samples.length && !dialogue) {
      if (!this.recoverable && type.problemType === "Traditional") incomplete("samples");
      missing.push("samples");
    }
    if (missing.length) this.review.missing = missing;
    if (type.problemType !== "Traditional") {
      this.review.samples = dialogue
        ? "dialogue"
        : linked
          ? "harness"
          : this.samples.length
            ? "unclassified"
            : "absent";
    }
    if (!this.labels.time) incomplete("time_limit");
    if (!this.labels.memory) incomplete("memory_limit");
    for (const section of this.sections)
      if (section.type === Kind.Sample)
        section.sectionTitle = sampleHeading(this.locale, section.sampleId, this.samples.length);
    const localizedContents = [{ locale: this.locale, title: this.title, contentSections: this.sections }];
    const statement: ImportedStatement = {
      localizedContents,
      samples: this.samples,
      ...type,
      judgeInfo: { ...this.limits, ...fileSettings(this.io, this.sections, type.problemType === "Traditional") }
    };
    // Validate against the editor as well. Only unstructured imports replace headings with the combined template.
    try {
      canonicalizeAiEditorStatement(statement);
    } catch {
      unsupported("size");
    }
    return {
      statement,
      ...(Object.keys(this.review).length && { review: this.review }),
      resourceLabels: this.labels,
      sourceTags: this.tags.filter(tag => tag && tag.length <= 80).slice(0, 30)
    };
  }
}
