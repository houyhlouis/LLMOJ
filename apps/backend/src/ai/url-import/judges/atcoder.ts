import { readLimits, readSection } from "./sections";

import { contestPoints, localScoreNote, sourceScoreHeading } from "../../ai-contest-points";

import {
  checkNode,
  clean,
  find,
  has,
  heading as headingText,
  incomplete,
  label,
  one,
  type Page,
  type PageNode,
  resourceLabel,
  significant,
  text,
  unsupported
} from "../dom";
import { markdown } from "../markdown";
import { checkLanguage, language, Statement } from "../statement";

function readEnglish(statement: Statement, node: PageNode) {
  checkNode(node);
  if (node.tag === "hr") return;
  if (node.tag === "div" && (has(node, "part") || has(node, "io-style"))) {
    node.children.filter(significant).forEach(child => readEnglish(statement, child));
    return;
  }
  if (node.tag === "p" && /^(?:Score|Points)\s*:/i.test(label(node))) {
    const score = markdown([node]);
    const points = contestPoints([{ sectionTitle: sourceScoreHeading, text: score }]);
    statement.section(sourceScoreHeading, points ? `${score}\n\n${localScoreNote}` : score);
    return;
  }
  if (node.tag !== "section") {
    markdown([node]);
    incomplete("unknown_content");
  }
  const [heading, ...body] = node.children.filter(significant);
  if (!heading || !/^h[2-4]$/.test(heading.tag)) incomplete("unknown_content");
  checkNode(heading);
  readSection(statement, headingText(heading), body);
}

export function atcoder({ doc, identify }: Page): Statement {
  const root = one(find(doc, n => n.attrs.id === "task-statement"));
  checkNode(root);
  const titles = find(doc, n => has(n, "h2") || (n.tag === "h2" && has(n, "task-title")));
  if (!titles.length) incomplete("title");
  const header = one(titles);
  const title = clean(
    header.children
      .filter(child => {
        if (child.tag !== "a" || !has(child, "btn")) return true;
        const task = /^\/contests\/([^/]+)\/tasks\/([^/]+)\/editorial$/.exec(child.attrs.href);
        if (task) identify(`${task[1]}/${task[2]}`);
        return false;
      })
      .map(text)
      .join("")
  ).replace(/^[A-Za-z0-9]+ -\s*/, "");
  const statement = new Statement(language("en"), title);
  const adjacent = root.parent.children;
  const index = adjacent.indexOf(root);
  for (const node of adjacent.slice(0, index).filter(n => n.tag === "p")) {
    if (!readLimits(statement, resourceLabel(node)) && node.children.some(significant)) incomplete("unknown_content");
  }
  const variants: PageNode[] = [];
  for (const child of root.children.filter(significant)) {
    if (has(child, "lang")) {
      checkNode(child);
      variants.push(...child.children.filter(significant));
    } else variants.push(child);
  }
  const english = variants.filter(n => has(n, "lang-en") || n.attrs.lang === "en");
  if (english.length !== 1 || variants.filter(n => has(n, "lang-ja")).length > 1) unsupported("language");
  for (const variant of variants) {
    if (variant === english[0]) {
      checkNode(variant);
      checkLanguage(variant, statement.locale);
      if (has(variant, "lang-ja") || (variant.attrs.lang && language(variant.attrs.lang) !== statement.locale))
        unsupported("language");
      variant.children.filter(significant).forEach(node => readEnglish(statement, node));
    } else if (!has(variant, "lang-ja") && variant.attrs.lang !== "ja") incomplete("unknown_content");
  }
  return statement;
}
