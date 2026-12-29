import { readArticle, readLimits } from "./sections";

import { articleIn, articleLanguage, problemHeader } from "./uoj";

import {
  checkNode,
  find,
  has,
  incomplete,
  label,
  one,
  type Page,
  type PageNode,
  resourceLabel,
  significant,
  unsupported
} from "../dom";
import { language, Statement } from "../statement";

function translated(node: PageNode) {
  return (
    has(node, "translation-notice") ||
    node.attrs["data-original"] === "false" ||
    /(?:ai|machine|automatic)(?:[ -]generated)?[ -]translat|translat(?:ed|ion) (?:by|using) (?:ai|a machine|(?:chat)?gpt)|机器翻译|AI ?翻译/i.test(
      label(node)
    )
  );
}

function select(tab: PageNode, requested: string) {
  checkNode(tab);
  const variants = tab.children.filter(n => !!n.attrs["data-lang"] || /^statement-/.test(n.attrs.id));
  if (!variants.length) {
    if (translated(tab)) unsupported("translated");
    return articleIn(tab);
  }
  if (tab.children.filter(significant).length !== variants.length) incomplete("unknown_content");
  const matches = variants.filter(n => {
    const lang = n.attrs["data-lang"] || n.attrs.id.slice("statement-".length);
    return requested
      ? /^(?:en|zh|zh-cn)$/i.test(lang) && language(lang) === language(requested)
      : n.attrs["data-original"] === "true";
  });
  if (matches.length !== 1) unsupported("language");
  const active = matches[0];
  if (translated(active)) unsupported("translated");
  return active.tag === "article" ? active : articleIn(active);
}

export function qoj(page: Page): Statement {
  const { doc, target } = page;
  const title = problemHeader(page);
  const requested = target.request.split("/statement/")[1];
  for (const banner of find(doc, n => has(n, "alert") || has(n, "translation-notice")))
    if (translated(banner)) unsupported("translated");
  const tabs = find(doc, n => n.attrs.id === "tab-statement");
  const article = tabs.length
    ? select(one(tabs), requested)
    : one(find(doc, n => has(n, "uoj-article") || has(n, "problem-statement")));
  if (translated(article)) unsupported("translated");
  const locale = articleLanguage(doc, article);
  if (requested && language(requested) !== locale) unsupported("language");
  const statement = new Statement(locale, title);
  for (const field of find(
    doc,
    n =>
      has(n, "time-limit") ||
      has(n, "memory-limit") ||
      has(n, "problem-limits") ||
      (has(n, "badge") && has(n.parent, "row") && has(n.parent.parent, "uoj-content"))
  )) {
    if (has(field, "badge") && !/^(?:Time Limit|Memory Limit|Total points)\s*:/i.test(label(field))) continue;
    const value = resourceLabel(field).replace(/ limit per test/gi, " limit");
    if (/^Total points\s*:/i.test(value)) {
      if (!/^Total points\s*:\s*\d+$/i.test(value)) incomplete("unknown_content");
      statement.section("Score", value);
      continue;
    }
    if (!readLimits(statement, value)) {
      if (has(field, "problem-limits")) unsupported("limits");
      statement.limit(has(field, "time-limit") ? "time" : "memory", value);
    }
  }
  readArticle(statement, article);
  return statement;
}
