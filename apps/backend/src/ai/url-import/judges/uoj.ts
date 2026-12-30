import { readArticle } from "./sections";

import {
  checkNode,
  clean,
  find,
  has,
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
import { language, Statement } from "../statement";

export function problemHeader({ doc, identify, target }: Page) {
  const headers = find(doc, n => /^h[12]$/.test(n.tag) && (has(n, "page-header") || has(n, "problem-title")));
  if (!headers.length) incomplete("title");
  const header = one(headers);
  for (const node of find(
    doc,
    n => n.attrs["data-problem-id"] !== undefined || (n.attrs["data-type"] === "P" && has(n, "uoj-click-zan-block"))
  ))
    identify(node.attrs["data-problem-id"] || node.attrs["data-id"]);
  for (const node of find(doc, n => n.tag === "a" && /^\/problem\/\d+\/statistics$/.test(n.attrs.href)))
    identify(node.attrs.href.split("/")[2]);
  const title = /^(?:#|Problem\s+#?)(\d+)[.:\s-]+(.*)$/i.exec(label(header));
  if (!title) incomplete("title");
  if (title[1] !== target.problemKey) mismatch();
  return title[2];
}

export function articleIn(tab: PageNode): PageNode {
  checkNode(tab);
  const articles = tab.children.filter(
    n => n.tag === "article" || has(n, "uoj-article") || has(n, "problem-statement")
  );
  if (!articles.length) {
    if (
      /\bPDF\b/i.test(label(tab)) ||
      find(
        tab,
        n => n.attrs.type === "application/pdf" || /\.pdf(?:$|[?#])/i.test(n.attrs.href || n.attrs.src || n.attrs.data)
      ).length
    )
      unsupported("pdf");
    if (find(tab, n => n.attrs.download !== undefined || /\.zip(?:$|[?#])/i.test(n.attrs.href)).length)
      unsupported("attachment");
  }
  const article = one(articles);
  for (const node of tab.children.filter(significant)) {
    if (node === article) continue;
    checkNode(node);
    if (/\.pdf(?:$|[?#])/i.test(node.attrs.href) || /\bPDF\b/i.test(label(node))) unsupported("pdf");
    incomplete("unknown_content");
  }
  return article;
}

export function articleLanguage(doc: PageNode, article: PageNode) {
  const locale = article.attrs.lang || article.attrs["data-lang"] || article.parent.attrs.lang;
  const first = article.children.find(n => /^h[1-6]$/.test(n.tag));
  const hints = first ? clean(text(first)) : "";
  const inferred = /[\u3400-\u9fff]/.test(hints) ? "zh" : /^[a-z]/i.test(hints) ? "en" : "";
  const selected = language(locale || inferred || find(doc, n => n.tag === "html")[0]?.attrs.lang);
  if (inferred && language(inferred) !== selected) unsupported("language");
  return selected;
}

export function uoj(page: Page): Statement {
  const title = problemHeader(page);
  const tab = one(find(page.doc, n => n.attrs.id === "tab-statement"));
  const article = articleIn(tab);
  const statement = new Statement(articleLanguage(page.doc, article), title);
  readArticle(statement, article);
  return statement;
}
