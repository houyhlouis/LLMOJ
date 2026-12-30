import { standardSectionId } from "@libreoj/judge-protocol";

import {
  checkNode,
  clean,
  find,
  heading as headingText,
  incomplete,
  label,
  type PageNode,
  resourceLabel,
  significant,
  unsupported
} from "../dom";
import { markdown, sampleBytes } from "../markdown";
import { checkLanguage, type Statement } from "../statement";

export function readLimits(statement: Statement, value: string): boolean {
  if (!/^(?:time limit|memory limit|时间限制|空间限制|内存限制)\s*[:：]/i.test(value)) return false;
  if (value.length > 512) unsupported("limits");
  for (const part of value.split(/[/;；]/).map(s => s.trim())) {
    const match = /^(time limit|memory limit|时间限制|空间限制|内存限制)\s*[:：]\s*(.*)$/i.exec(part);
    if (!match) unsupported("limits");
    statement.limit(/^(?:time|时间)/i.test(match[1]) ? "time" : "memory", match[2]);
  }
  return true;
}

function checkDownload(body: PageNode[], number: number) {
  if (
    body.some(n =>
      /下发文件|样例(?:数据|文件)?下载|下载样例|附件|\b(?:attachments?|download|provided files?)\b/i.test(label(n))
    )
  )
    unsupported("attachment", number);
}

export function samplePart(statement: Statement, side: "input" | "output", body: PageNode[], number?: number) {
  const nodes = body.filter(significant);
  const current = statement.next;
  if (nodes.filter(n => n.tag === "pre").length > 1) incomplete("sample_pairing", current);
  if (nodes[0]?.tag !== "pre") {
    checkDownload(nodes, current);
    incomplete(side === "input" ? "sample_input" : "sample_output", current);
  }
  statement.sample(side, sampleBytes(nodes[0], current), number);
  if (nodes.length > 1) {
    if (side === "input") incomplete("sample_pairing", current);
    statement.section(
      statement.locale === "en_US" ? `Sample Explanation ${current}` : `样例解释 ${current}`,
      markdown(nodes.slice(1))
    );
  }
}

function download(nodes: PageNode[]) {
  const anchors: PageNode[] = [];
  const visit = (node: PageNode) => {
    checkNode(node);
    if (node.tag === "a") {
      if (
        node.children.some(child => child.tag !== "#text") ||
        !/^(?:样例(?:数据|文件)?下载|下载样例(?:数据|文件)?|(?:download )?sample (?:data|files?)(?: download)?)$/i.test(
          label(node)
        )
      )
        unsupported("attachment");
      anchors.push(node);
    } else if (node.tag === "p" || node.tag === "div") node.children.filter(significant).forEach(visit);
    else unsupported("attachment");
  };
  nodes.filter(significant).forEach(visit);
  if (!anchors.length || anchors.some(node => !node.attrs.href || /\.(?:pdf|cpp|h)(?:$|[?#])/i.test(node.attrs.href)))
    unsupported("attachment");
}

function numberOf(value: string) {
  if (!value) return undefined;
  if (/^[一二三四五六七八九十]$/.test(value)) return "一二三四五六七八九十".indexOf(value) + 1;
  return Number(value);
}

function example(heading: string) {
  const middle =
    /^(?:sample|example|样例|示例)\s*#?\s*(\d{1,3}|[一二三四五六七八九十])\s*(input|output|输入|输出)$/i.exec(heading);
  if (middle) return { input: /^(?:input|输入)$/i.test(middle[2]), number: numberOf(middle[1]) };
  const match =
    /^(?:(?:sample|example|样例|示例)\s*(input|output|输入|输出)|(input|output|输入|输出)\s*(?:sample|example|样例|示例))\s*#?\s*(\d{1,3}|[一二三四五六七八九十])?$/i.exec(
      heading
    );
  if (!match) return undefined;
  return { input: /^(?:input|输入)$/i.test(match[1] || match[2]), number: numberOf(match[3]) };
}

/** Classify visible lines without splitting the original markup across formatting tags. */
function descriptionLines(nodes: PageNode[]) {
  const parts: string[] = [];
  function visit(node: PageNode, pre = false) {
    const { tag } = node;
    if (tag === "#text") {
      parts.push(pre ? node.value : node.value.replace(/\n/g, " "));
      return;
    }
    if (tag === "script" && !/^math\/tex/i.test(node.attrs.type)) return;
    const block = /^(?:br|hr|p|div|section|center|blockquote|details|summary|ul|ol|li|pre|table|tr|th|td)$/.test(tag);
    if (block) parts.push("\n");
    for (const child of node.children) visit(child, pre || tag === "pre");
    if (block) parts.push("\n");
  }
  for (const node of nodes) visit(node);
  const lines = parts
    .join("")
    .split("\n")
    .map(line => line.trim())
    .filter(Boolean);
  const source = /^Source\s*[:：]/i;
  return { attribution: source.test(lines[0]), description: lines.some(line => !source.test(line)) };
}

const spans = ({ attrs }: PageNode) => (attrs.colspan ?? "1") !== "1" || (attrs.rowspan ?? "1") !== "1";

function checkDialogue(table: PageNode) {
  const [header, ...rows] = find(table, n => n.tag === "tr")
    .map(row => row.children.filter(n => n.tag === "th" || n.tag === "td"))
    .filter(cells => cells.length);
  // A cell across several columns moves the ones after it
  if (header?.some(spans)) unsupported("type");
  for (const [column, name] of ["Input", "Output"].entries()) {
    const title = header?.[column];
    if (title?.tag !== "th" || label(title) !== name) unsupported("type");
    let message = false;
    for (const row of rows) {
      const cell = row[column];
      if (cell?.tag !== "td" || spans(cell)) unsupported("type");
      if (label(cell)) message = true;
    }
    if (!message) unsupported("type");
  }
}

export function readSection(statement: Statement, title: string, nodes: PageNode[], prefix: PageNode[] = []) {
  const heading = clean(title).replace(/[:：]$/, "");
  if (heading.length > 120) unsupported("size");
  const id = standardSectionId(heading);
  if (id && id !== "limitsAndHints" && /[\u3400-\u9fff]/.test(heading) !== (statement.locale === "zh_CN"))
    unsupported("language");
  const sample = example(heading);
  if (sample) {
    samplePart(statement, sample.input ? "input" : "output", nodes, sample.number);
    return;
  }
  if (heading === "Input and Output" || heading === "Sample Input and Output") {
    if (heading === "Sample Input and Output") {
      const tables = nodes.filter(n => n.tag === "table");
      if (tables.length !== 1) unsupported("type");
      checkDialogue(tables[0]);
    }
    if (statement.sections.some(s => s.sectionTitle === heading)) incomplete("unknown_content");
    statement.section(heading, markdown(nodes));
    return;
  }
  const explanation = /^(?:样例|示例)\s*#?\s*(\d{1,3})\s*(?:解释|说明)$/.exec(heading);
  if (explanation) {
    if (!statement.samples.length || Number(explanation[1]) !== statement.samples.length)
      incomplete("sample_pairing", statement.next);
    statement.section(heading, markdown(nodes));
    return;
  }
  if (/^(?:downloads?|附件|下载)$/i.test(heading)) {
    download(nodes);
    return;
  }
  if (/^(?:problem|statement|题面)?\s*pdf/i.test(heading)) unsupported("pdf");
  if (/^(?:output[ -]only|submit[ -]answer|提交答案)/i.test(heading)) unsupported("answer_only");
  if (/^(?:time limit|memory limit|时间限制|空间限制|内存限制)$/i.test(heading)) {
    readLimits(statement, `${heading}: ${nodes.map(resourceLabel).join(" ")}`);
    return;
  }
  if (
    !standardSectionId(heading) &&
    !/^(?:(?:problem )?background|scor(?:e|ing)(?: rules?)?|points?|subtasks?(?: [0-9]+)?|(?:sample |example )?explanations?(?: [0-9]+)?|interaction|communication|time limit notice|clarifications?|restrictions|题目背景|背景|限制与约定|数据范围与约定|数据规模和约定|说明\/提示|评分(?:方法|标准|规则)?|子任务(?:\s*\d+)?|样例(?:解释|说明)\s*\d*|交互格式|通信协议)$/i.test(
      heading
    )
  )
    incomplete("unknown_content");
  const remaining = nodes.filter(n => {
    if (n.tag !== "p" || !/^(?:time limit|memory limit|时间限制|空间限制|内存限制)\s*[:：]/i.test(label(n)))
      return true;
    readLimits(statement, resourceLabel(n));
    return false;
  });
  if (
    remaining.length !== nodes.length &&
    !remaining.some(significant) &&
    (standardSectionId(heading) === "limitsAndHints" || heading === "限制与约定")
  )
    return;
  const body = [markdown(prefix), markdown(remaining)].filter(Boolean).join("\n\n");
  if (id === "description" && !descriptionLines(prefix).description && !descriptionLines(remaining).description)
    incomplete("description");
  statement.section(heading, body);
}

/** UOJ-style headings have two levels for samples. A group's number binds both labels. */
export function readArticle(statement: Statement, article: PageNode) {
  checkNode(article);
  checkLanguage(article, statement.locale);
  const headings = article.children.filter(n => /^h[1-6]$/.test(n.tag));
  if (
    headings.some(n => /^(?:implementation details|实现细节)$/i.test(label(n))) &&
    article.children.some(n =>
      /\b(?:submit|grader|header files?|implement the function)\b|提交|函数|评测库/i.test(label(n))
    )
  )
    unsupported("type");
  let heading = "";
  let prefix: PageNode[] = [];
  let body: PageNode[] = [];
  let group: { number?: number; level: number; next: number };
  let level = 0;
  function flush() {
    if (!heading && !body.some(significant)) return;
    const outer = /^(?:examples?|samples?|样例(?:数据)?|示例)\s*#?\s*(\d{1,3}|[一二三四五六七八九十])?$/i.exec(heading);
    const side = /^(input|output|输入|输出|输入格式|输出格式)(?:\s*#?\s*(\d{1,3}))?$/i.exec(heading);
    if (outer) {
      checkDownload(body, statement.next);
      if (body.some(significant)) incomplete("sample_pairing", statement.next);
      group = { number: numberOf(outer[1]), level, next: statement.next };
      if (group.number !== undefined && group.number !== statement.next) incomplete("sample_pairing", statement.next);
    } else if (group && level > group.level && side) {
      const number = numberOf(side[2]) ?? group.number;
      if (group.number !== undefined && number !== group.number) incomplete("sample_pairing", statement.next);
      samplePart(statement, /^(?:input|输入)/i.test(side[1]) ? "input" : "output", body, number);
    } else {
      if (group && level <= group.level) {
        if (statement.next === group.next) incomplete("sample_output", statement.next);
        group = undefined;
      }
      readSection(statement, heading || (statement.locale === "zh_CN" ? "题目描述" : "Description"), body, prefix);
    }
    prefix = [];
    body = [];
  }
  for (const node of article.children) {
    checkNode(node);
    if (/^h[1-6]$/.test(node.tag)) {
      const nextHeading = headingText(node).replace(/[:：]$/, "");
      // Keep the heading's line boundary even when adjacent text has no enclosing paragraph.
      const lead = descriptionLines(body);
      if (!heading && standardSectionId(nextHeading) === "description" && lead.attribution && !lead.description) {
        prefix = body;
        body = [];
      } else flush();
      heading = nextHeading;
      if (!heading) incomplete("unknown_content");
      level = Number(node.tag[1]);
    } else if (node.tag !== "hr") body.push(node);
  }
  flush();
  if (group && statement.next === group.next && !body.length && /^(?:samples?|examples?|样例|示例)/i.test(heading))
    incomplete("sample_input", statement.next);
}
