import { standardSectionId } from "@libreoj/judge-protocol";

import {
  checkNode,
  clean,
  find,
  incomplete,
  label,
  mismatch,
  one,
  type Page,
  type PageNode,
  significant,
  text,
  unsupported
} from "../dom";
import { sourceMarkdown } from "../markdown";
import { checkLanguage, language, Statement } from "../statement";
import { UrlImportError } from "../types";

type RecordValue = Record<string, unknown>;
function object(value: unknown): RecordValue {
  if (!value || typeof value !== "object" || Array.isArray(value)) unsupported("layout");
  return value as RecordValue;
}

// Reject duplicate keys before JSON.parse can silently overwrite a field.
function context(source: string): RecordValue {
  const stack: Set<string>[] = [];
  let tokens = 0;
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (c === "{" || c === "[") {
      if (stack.length >= 64) unsupported("size");
      stack.push(new Set());
    } else if (c === "}" || c === "]") stack.pop();
    else if (c === '"') {
      const start = i;
      while (++i < source.length && source[i] !== '"') if (source[i] === "\\") i++;
      let end = i + 1;
      while (end < source.length && /\s/.test(source[end])) end++;
      if (source[end] === ":") {
        const keys = stack[stack.length - 1];
        const name = JSON.parse(source.slice(start, i + 1));
        if (keys?.has(name)) incomplete("unknown_content");
        keys?.add(name);
      }
    } else if (c !== ",") continue;
    if (++tokens > 60000) unsupported("size");
  }
  const data = object(JSON.parse(source));
  if (data.status === 404) throw new UrlImportError("URL_NOT_FOUND", "missing");
  if (data.status === 401) throw new UrlImportError("URL_ACCESS_DENIED", "sign_in");
  if (data.status === 403) throw new UrlImportError("URL_ACCESS_DENIED", "restricted");
  if (data.template !== "problem.show" || data.status !== 200) unsupported("layout");
  return object(object(data.data).problem);
}

function comparable(value: string) {
  return value.replace(/\r\n?/g, "\n").trim().normalize("NFC");
}

// The article is a shortened copy of the Markdown. Its HTML stripper also
// removes angle-bracketed fragments in fenced examples (including C++ headers).
function visibleHint(value: string) {
  let depth = 0;
  let result = "";
  for (let i = 0; i < value.length; i++) {
    if (value[i] === "<" && !/\s/.test(value[i + 1])) depth++;
    else if (depth && value[i] === ">") depth--;
    else if (!depth) result += value[i];
  }
  return result;
}

function checkArticle(article: PageNode, source: RecordValue) {
  checkNode(article);
  checkLanguage(article, language(String(source.locale)));
  const seen = new Set<string>();
  for (const section of article.children.filter(significant)) {
    if (section.tag === "h1") continue;
    if (section.tag !== "section") incomplete("unknown_content");
    const [heading, ...body] = section.children.filter(significant);
    if (heading?.tag !== "h2") incomplete("unknown_content");
    const name = label(heading);
    const field = /^(?:题目背景|background|problem background)$/i.test(name)
      ? "background"
      : (
          { description: "description", input: "formatI", output: "formatO", limitsAndHints: "hint" } as Record<
            string,
            string
          >
        )[standardSectionId(name)] || (/^说明\/提示$/.test(name) ? "hint" : undefined);
    if (!field || seen.has(field)) incomplete("unknown_content");
    seen.add(field);
    for (const node of body) {
      checkNode(node);
      const emptyFormat = (field === "formatI" || field === "formatO") && source[field] === null;
      if (
        (node.tag !== "div" && node.tag !== "#text") ||
        node.children.some(child => {
          if (child.tag === "#text") return false;
          checkNode(child);
          return (
            !emptyFormat ||
            child.tag !== "i" ||
            child.children.some(n => n.tag !== "#text") ||
            !/^(?:无|None)$/i.test(text(child).trim())
          );
        })
      )
        incomplete("unknown_content");
    }
    const shown = comparable(body.map(text).join("\n"));
    const raw = source[field];
    const full = typeof raw === "string" ? comparable(raw) : "";
    if (full === shown) continue;
    if ((field === "formatI" || field === "formatO") && raw === null && /^(?:无|None)$/i.test(shown)) continue;
    // Luogu renders a stripped article beside the original Markdown. Verify the entire
    // code-bearing section including every other byte, then retain the original headers.
    if (full.includes("```") && visibleHint(full) === shown) continue;
    if (
      field === "hint" &&
      shown &&
      (full.startsWith(shown) ||
        (full.includes("```") && full.length > shown.length && visibleHint(full).startsWith(shown)))
    )
      continue;
    incomplete("truncated");
  }
}

function limit(values: unknown, kind: "time" | "memory") {
  if (!Array.isArray(values) || values.length === 0) incomplete(kind === "time" ? "time_limit" : "memory_limit");
  if (
    values.length > 10000 ||
    values.some(
      value =>
        !Number.isSafeInteger(value) ||
        value <= 0 ||
        (kind === "time" ? value > 60000 : value > 4096 * 1024 || value % 1024 !== 0)
    )
  )
    unsupported("limits");
  return values;
}

export function luogu({ doc, identify }: Page): Statement {
  const script = one(find(doc, n => n.attrs.id === "lentille-context"));
  checkNode(script);
  if (script.tag !== "script" || script.attrs.type !== "application/json") unsupported("layout");
  const problem = context(script.children.map(n => n.value).join(""));
  if (typeof problem.pid !== "string") mismatch();
  identify(problem.pid);
  const articles = find(doc, n => n.tag === "article");
  const titles = find(articles.length ? one(articles) : doc, n => n.tag === "h1");
  if (!titles.length) incomplete("title");
  const header = one(titles);
  const displayed = /^(\S+)\s+(.+)$/.exec(label(header));
  if (!displayed) incomplete("title");
  identify(displayed[1]);
  if (problem.attachments != null && (!Array.isArray(problem.attachments) || problem.attachments.length > 100))
    unsupported("attachment");
  if ((Array.isArray(problem.acceptLanguages) && !problem.acceptLanguages.length) || problem.type === "SubmitAnswer")
    unsupported("answer_only");
  const source = object(problem.contenu ?? problem.content);
  const fields = ["name", "background", "description", "formatI", "formatO", "hint", "locale"];
  const metadata = [
    "pid",
    "type",
    "name",
    "difficulty",
    "fullScore",
    "tags",
    "totalSubmit",
    "totalAccepted",
    "flag",
    "provider",
    "vjudge",
    "contenu",
    "content",
    "attachments",
    "showScore",
    "acceptSolution",
    "acceptLanguages",
    "samples",
    "limits"
  ];
  if (Object.keys(problem).some(key => !metadata.includes(key))) incomplete("unknown_content");
  if (Object.keys(source).some(key => !fields.includes(key))) incomplete("unknown_content");
  if (problem.content && source !== problem.content) {
    const variant = object(problem.content);
    if (Object.keys(variant).some(key => !fields.includes(key))) incomplete("unknown_content");
    if (variant.locale === source.locale && fields.some(key => variant[key] !== source[key])) mismatch();
  }
  if (problem.vjudge != null) {
    const mirror = object(problem.vjudge);
    if (typeof mirror.id !== "string" || typeof problem.type !== "string" || problem.pid !== problem.type + mirror.id)
      mismatch();
    // For mirrored tasks Luogu may display a translated statement with the original hint.
    if (
      source.hint === null &&
      problem.content &&
      articles.length &&
      find(articles[0], n => n.tag === "h2" && /^(?:说明\/提示|提示|Hints?)$/i.test(label(n))).length
    )
      source.hint = object(problem.content).hint;
  }
  const locale = language(String(source.locale));
  if (typeof source.name !== "string") incomplete("title");
  const statement = new Statement(locale, clean(source.name));
  statement.recoverable = true;
  if (Array.isArray(problem.attachments) && problem.attachments.length)
    statement.review.attachments = problem.attachments.map((item, i) => {
      const record = object(item);
      const name = record.filename ?? record.name;
      return typeof name === "string" && /^[\p{L}\p{N}_. ()\[\]-]{1,140}$/u.test(name) ? name : `File ${i + 1}`;
    });
  const limits = problem.limits == null ? {} : object(problem.limits);
  const times = limit(limits.time, "time");
  const memories = limit(limits.memory, "memory");
  if (times.length !== memories.length) unsupported("limits");
  // Maxima are preview defaults only. A mixed profile always requires an explicit reviewed policy.
  statement.limit("time", `${Math.max(...times)} ms`);
  statement.limit("memory", `${Math.max(...memories)} KiB`);
  const limitsByPair = new Map<string, { timeMs: number; memoryMiB: number; count: number }>();
  for (const [index, timeMs] of times.entries()) {
    const memoryMiB = memories[index] / 1024;
    const key = `${timeMs}-${memoryMiB}`;
    const row = limitsByPair.get(key) ?? { timeMs, memoryMiB, count: 0 };
    row.count++;
    limitsByPair.set(key, row);
    if (limitsByPair.size > 1000) unsupported("limits");
  }
  if (limitsByPair.size > 1) statement.review.limits = [...limitsByPair.values()];
  function field(key: string, title: string, required = false) {
    const value = source[key];
    if (value != null && typeof value !== "string") incomplete("unknown_content");
    if (typeof value === "string" && value.trim()) statement.section(title, sourceMarkdown(value));
    else if (required) statement.section(title, "");
  }
  field("background", locale === "zh_CN" ? "题目背景" : "Background");
  field("description", "Description", true);
  if (!Object.prototype.hasOwnProperty.call(source, "formatI")) incomplete("input_format");
  if (!Object.prototype.hasOwnProperty.call(source, "formatO")) incomplete("output_format");
  field("formatI", "Input");
  field("formatO", "Output");
  if (problem.samples === null) problem.samples = [];
  if (!Array.isArray(problem.samples)) incomplete("samples");
  for (const pair of problem.samples) {
    if (!Array.isArray(pair) || pair.length > 2) incomplete("sample_pairing", statement.next);
    const number = statement.next;
    statement.sample("input", pair[0], number);
    statement.sample("output", pair[1], number);
  }
  if (!Object.prototype.hasOwnProperty.call(source, "hint")) incomplete("truncated");
  field("hint", locale === "zh_CN" ? "说明/提示" : "Hints");
  if (articles.length) checkArticle(articles[0], source);
  return statement;
}
