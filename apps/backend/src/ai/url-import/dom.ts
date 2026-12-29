import { Parser } from "htmlparser2";

import { type AdmittedUrl, type UrlReason, UrlImportError } from "./types";

export function unsupported(reason: UrlReason<"URL_FORMAT_UNSUPPORTED">, sample?: number): never {
  throw new UrlImportError("URL_FORMAT_UNSUPPORTED", reason, sample);
}

export function incomplete(reason: UrlReason<"URL_INCOMPLETE">, sample?: number): never {
  throw new UrlImportError("URL_INCOMPLETE", reason, sample);
}

export function mismatch(): never {
  throw new UrlImportError("URL_ID_MISMATCH", "identity");
}

export interface PageNode {
  tag: string;
  attrs: Record<string, string>;
  value: string;
  children: PageNode[];
  parent?: PageNode;
  implied?: boolean;
  initialLF?: boolean;
}

/** Bound the tree as it is built, including non-statement content. No resource loading or browser environment. */
export function documentTree(html: string): PageNode {
  if (typeof html !== "string" || Buffer.byteLength(html) > 2 * 1024 * 1024) unsupported("size");
  if (!html.trim() || /[\ud800-\udfff\ufffd]/u.test(html) || html.includes("\0")) incomplete("truncated");
  const root: PageNode = { tag: "#document", attrs: {}, children: [], value: "" };
  let current = root;
  let depth = 0;
  let count = 0;
  let length = 0;
  let firstToken = false;
  const names = new Set<string>();
  const add = (tag: string, attrs: Record<string, string>, value = "") => {
    if (++count > 30000) unsupported("size");
    const node: PageNode = { tag, attrs, children: [], parent: current, value };
    current.children.push(node);
    return node;
  };
  const parser = new Parser({
    onattribute(name) {
      if (names.size >= 128) unsupported("size");
      if (names.has(name) && /^(?:id|class|href|lang|content|property|data-problem-id|rowspan|colspan)$/.test(name))
        unsupported("layout");
      names.add(name);
    },
    onopentag(tag, attrs) {
      if (++depth > 64) unsupported("size");
      names.clear();
      current = add(tag, attrs);
      firstToken = tag === "pre";
    },
    oncomment() {
      firstToken = false;
    },
    onprocessinginstruction() {
      firstToken = false;
    },
    ontext(value) {
      if (firstToken && value.startsWith("\n")) current.initialLF = true;
      firstToken = false;
      length += value.length;
      if (length > 1500000) unsupported("size");
      const last = current.children[current.children.length - 1];
      if (last?.tag === "#text") last.value += value;
      else add("#text", {}, value);
    },
    onclosetag(_tag, implied) {
      firstToken = false;
      current.implied = implied;
      current = current.parent;
      depth--;
    }
  });
  parser.end(html.replace(/\r\n?/g, "\n"));
  return root;
}

export function find(node: PageNode, test: (child: PageNode) => boolean): PageNode[] {
  const found: PageNode[] = [];
  const visit = (parent: PageNode) => {
    for (const child of parent.children) {
      if (test(child)) found.push(child);
      visit(child);
    }
  };
  visit(node);
  return found;
}

export function has(node: PageNode, name: string): boolean {
  return !!node.attrs.class?.split(/\s+/).includes(name);
}

export function one(nodes: PageNode[]): PageNode {
  if (nodes.length > 1) mismatch();
  if (!nodes.length) unsupported("layout");
  return nodes[0];
}

export function clean(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

export function text(node: PageNode): string {
  if (node.tag === "#text") return node.value;
  if (node.tag === "br") return "\n";
  if (node.tag === "script" || node.tag === "style") return "";
  return node.children.map(text).join("");
}

export function label(node: PageNode): string {
  return clean(text(node));
}

export function significant(node: PageNode): boolean {
  return node.tag !== "#text" || !!node.value.trim();
}

export function checkNode(node: PageNode) {
  const { tag, attrs } = node;
  if (node.implied && /^(?:html|div|article|section|table|pre|code|var|script|span|h[1-6])$/.test(tag))
    incomplete("truncated");
  if (tag === "img" || tag === "picture" || tag === "svg" || tag === "canvas") unsupported("image");
  if (/^(?:embed|iframe|object|audio|video)$/.test(tag)) {
    if (
      attrs.type === "application/pdf" ||
      attrs.id === "statements-pdf" ||
      /\.pdf(?:$|[?#])/i.test(attrs.src || attrs.data)
    )
      unsupported("pdf");
    unsupported("attachment");
  }
  if (
    attrs.hidden !== undefined ||
    has(node, "hidden") ||
    has(node, "d-none") ||
    /(?:display\s*:\s*none|visibility\s*:\s*hidden)/i.test(attrs.style) ||
    /^(?:form|textarea|input|button|select|template|noscript|style)$/.test(tag)
  )
    incomplete("unknown_content");
  if (has(node, "truncated") || has(node, "read-more") || attrs["data-truncated"] === "true") incomplete("truncated");
}

/** Headings and labels cannot be flattened if an embedded resource would disappear. */
export function heading(node: PageNode): string {
  checkNode(node);
  for (const child of find(node, n => n.tag !== "#text")) {
    checkNode(child);
    if (!["span", "b", "i", "em", "strong"].includes(child.tag)) incomplete("unknown_content");
  }
  const name = label(node);
  if (name.length > 120) unsupported("size");
  return name;
}

export function resourceLabel(node: PageNode): string {
  checkNode(node);
  for (const n of find(node, c => c.tag !== "#text")) {
    checkNode(n);
    if (!["strong", "b", "span"].includes(n.tag) || n.attrs["aria-hidden"] === "true") unsupported("limits");
  }
  return label(node);
}

export interface Page {
  doc: PageNode;
  target: AdmittedUrl;
  identify: (key: string) => void;
}
