import { readSection, samplePart } from "./sections";

import {
  checkNode,
  clean,
  find,
  has,
  heading as headingText,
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
import { markdown } from "../markdown";
import { checkLanguage, language, Statement } from "../statement";

function headerValue(node: PageNode, expected: RegExp): string {
  const [property, ...rest] = node.children.filter(significant);
  if (!property || !has(property, "property-title") || rest.some(n => n.tag !== "#text")) incomplete("unknown_content");
  if (!expected.test(headingText(property))) incomplete("unknown_content");
  return clean(rest.map(text).join(""));
}

function readHeader(root: PageNode, index: string): Statement {
  const [header] = root.children.filter(significant);
  if (!header || !has(header, "header")) unsupported("layout");
  checkNode(header);
  const fields = header.children.filter(significant);
  const titles = fields.filter(n => has(n, "title"));
  if (!titles.length) incomplete("title");
  const title = /^([A-Za-z]\d*)\.\s*(.*)$/.exec(headingText(one(titles)));
  if (!title || title[1].toUpperCase() !== index) mismatch();
  const statement = new Statement(language("en"), title[2]);
  let input: string;
  let output: string;
  for (const node of fields) {
    checkNode(node);
    if (node === titles[0]) continue;
    if (has(node, "time-limit")) statement.limit("time", headerValue(node, /^time limit(?: per test)?$/i));
    else if (has(node, "memory-limit")) statement.limit("memory", headerValue(node, /^memory limit(?: per test)?$/i));
    else if (has(node, "input-file") && input === undefined) input = headerValue(node, /^input(?: file)?$/i);
    else if (has(node, "output-file") && output === undefined) output = headerValue(node, /^output(?: file)?$/i);
    else if (has(node, "time-limit-notice")) statement.section("Time Limit Notice", markdown([node]));
    else incomplete("unknown_content");
  }
  if (!input || !output) unsupported("file_io");
  const stdin = /^(?:standard input|stdin)$/i.test(input);
  const stdout = /^(?:standard output|stdout)$/i.test(output);
  if (stdin !== stdout || (!stdin && ![input, output].every(name => /^[a-zA-Z0-9_.-]+$/.test(name))))
    unsupported("file_io");
  statement.io = `Input file: ${input}\nOutput file: ${output}`;
  return statement;
}

function examples(statement: Statement, nodes: PageNode[]) {
  if (!nodes.length) incomplete("samples");
  for (const group of nodes) {
    checkNode(group);
    if (!has(group, "sample-test")) incomplete("unknown_content");
    const blocks = group.children.filter(significant);
    if (!blocks.length) incomplete("sample_input", statement.next);
    for (const block of blocks) {
      checkNode(block);
      const side = has(block, "input") ? "input" : has(block, "output") ? "output" : undefined;
      if (!side || (has(block, "input") && has(block, "output"))) incomplete("sample_pairing", statement.next);
      const [title, ...body] = block.children.filter(significant);
      if (!title || !has(title, "title")) incomplete("sample_pairing", statement.next);
      const caption = clean(
        title.children
          .filter(n => !has(n, "input-output-copier"))
          .map(text)
          .join("")
      );
      const match = /^(input|output)(?: #?(\d{1,3}))?$/i.exec(caption);
      if (!match || match[1].toLowerCase() !== side) incomplete("sample_pairing", statement.next);
      samplePart(statement, side, body, match[2] ? Number(match[2]) : undefined);
    }
    if (blocks.length % 2) incomplete("sample_output", statement.next);
  }
}

export function codeforces({ doc, target, identify }: Page): Statement {
  const root = one(find(doc, n => has(n, "problem-statement")));
  checkNode(root);
  const [contest, index] = target.problemKey.split("/");
  let contestId: string;
  let problemIndex: string;
  for (let n = root; n; n = n.parent) {
    const id = n.attrs["data-contest-id"] || n.attrs.contestid;
    const code = n.attrs.problemindex || n.attrs["data-problem-index"];
    if ((id && id !== contest) || (code && code.toUpperCase() !== index)) mismatch();
    contestId ||= id;
    problemIndex ||= code;
    if (n.attrs.lang && language(n.attrs.lang) !== "en_US") unsupported("language");
  }
  for (const title of find(doc, n => n.tag === "title")) {
    const pageId = /^Problem - (\d+)([A-Za-z]\d*) - Codeforces$/.exec(label(title));
    if (pageId && (pageId[1] !== contest || pageId[2].toUpperCase() !== index)) mismatch();
  }
  // A contest heading plus the statement holder identifies the task independently of both titles.
  for (const link of find(doc, n => n.tag === "a" && n.parent.tag === "th")) {
    const round = /^(?:https:\/\/codeforces\.com)?\/contest\/(\d+)\/?$/.exec(link.attrs.href);
    if (!round) continue;
    if (round[1] !== contest) mismatch();
    [, contestId] = round;
  }
  if (contestId && problemIndex) identify(`${contestId}/${problemIndex.toUpperCase()}`);
  for (const node of find(doc, n => n.tag === "form" && !!n.attrs.action)) {
    const action = /^\/(?:contest\/(\d+)\/submit|problemset\/submit\/(\d+))\/([a-z]\d*)$/i.exec(node.attrs.action);
    if (action) identify(`${action[1] || action[2]}/${action[3].toUpperCase()}`);
  }
  const statement = readHeader(root, index);
  checkLanguage(root, statement.locale);
  for (const box of find(doc, n => has(n, "sidebox") && has(n, "highlight-blue"))) {
    const [caption, ...body] = box.children.filter(significant);
    if (
      caption &&
      has(caption, "caption") &&
      /\bAttention$/i.test(label(caption)) &&
      body.some(n => /\b(?:time limit|execution time)\b/i.test(label(n)))
    )
      statement.section("Time Limit Notice", markdown(body));
  }
  for (const node of root.children.filter(significant).slice(1)) {
    checkNode(node);
    if (has(node, "time-limit-notice")) {
      statement.section("Time Limit Notice", markdown([node]));
      continue;
    }
    if (node.tag === "div" && !node.attrs.class && !node.attrs.id) {
      statement.section("Description", markdown(node.children));
      continue;
    }
    const [title, ...body] = node.children.filter(significant);
    if (!title || !has(title, "section-title")) {
      markdown([node]);
      incomplete("unknown_content");
    }
    const heading = headingText(title);
    if (has(node, "sample-tests") && /^Examples?$/i.test(heading)) examples(statement, body);
    else if (
      (has(node, "input-specification") && heading === "Input") ||
      (has(node, "output-specification") && heading === "Output") ||
      (has(node, "note") && /^Notes?$/.test(heading)) ||
      (has(node, "interaction") && heading === "Interaction") ||
      (has(node, "scoring") && heading === "Scoring")
    )
      readSection(statement, heading, body);
    else incomplete("unknown_content");
  }
  statement.tags = find(doc, n => has(n, "tag-box")).map(label);
  return statement;
}
