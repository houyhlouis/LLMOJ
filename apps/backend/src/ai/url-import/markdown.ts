import { checkNode, find, has, incomplete, type PageNode, significant, text, unsupported } from "./dom";

const limit = 500000;

function plain(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/[\\`*_[\]~!]/g, "\\$&");
}

function formula(value: string, display = false): string {
  const source = value.trim();
  if (
    !source ||
    source.length > 16384 ||
    /\\(?:href|url|includegraphics|html\w+|require|input|def|newcommand)\b|<\/?[a-z][^<>\n]*>/i.test(source)
  )
    unsupported("formula");
  let braces = 0;
  for (let i = 0; i < source.length; i++) {
    if (source[i] === "\\") i++;
    else if (source[i] === "{") braces++;
    else if (source[i] === "$" || (source[i] === "}" && --braces < 0)) unsupported("formula");
  }
  if (braces) unsupported("formula");
  return display ? `\n$$\n${source}\n$$\n` : `$${source}$`;
}

// Old Codeforces pages contain one formula as a tree of italic letters,
// mathematical symbols and script indices, with no original TeX annotation.
const operators: Record<string, string> = {
  "≤": "\\le",
  "≥": "\\ge",
  "≠": "\\ne",
  "·": "\\cdot",
  "⋅": "\\cdot",
  "×": "\\times",
  "…": "\\ldots",
  "⋯": "\\cdots",
  "±": "\\pm",
  "∈": "\\in",
  "∉": "\\notin",
  "∞": "\\infty",
  "→": "\\to",
  "⇒": "\\Rightarrow",
  "≈": "\\approx",
  "÷": "\\div"
};

function oldMath(node: PageNode): string {
  checkNode(node);
  if (node.tag === "#text") {
    if (/[\\{}$#&_~^%]/.test(node.value)) unsupported("formula");
    return node.value.replace(/−/g, "-").replace(/[≤≥≠·⋅×…⋯±∈∉∞→⇒≈÷]/g, c => ` ${operators[c]} `);
  }
  const value = node.children.map(oldMath).join("");
  if (!value.trim()) unsupported("formula");
  if (node.tag === "sub" || node.tag === "sup") return `${node.tag === "sub" ? "_" : "^"}{${value.trim()}}`;
  if (has(node, "tex-font-style-tt")) return `\\texttt{${value}}`;
  if (node.tag === "i" || has(node, "tex-span") || has(node, "tex-font-style-it")) return value;
  return unsupported("formula");
}

function link(name: string, target = ""): string {
  if (/\.pdf(?:$|[?#])/i.test(target) || /\bPDF\b/i.test(name)) unsupported("pdf");
  if (
    /\.(?:zip|gz|rar|7z|tar|h|hpp|cpp|java|py|in|out|txt|dat)(?:$|[?#])|\/downloads?(?:[/.?]|$)/i.test(target) ||
    /附件|下载|\b(?:attachments?|download|grader)\b/i.test(name)
  )
    unsupported("attachment");
  if (!name.trim()) incomplete("unknown_content");
  if (!/^https:\/\/[^\s()[\]<>`\\]+$/i.test(target) || !URL.canParse(target) || target.length > 2048) return name;
  const url = new URL(target);
  if (url.username || url.password) return name;
  return `[${name}](${url.href})`;
}

/** Take the original delimiters off once. Rendered MathJax/KaTeX descendants never enter this path. */
function inline(value: string, fromMarkdown = false): string {
  let from = 0;
  let out = "";
  function copy(end: number) {
    const part = value.slice(from, end);
    if (fromMarkdown) {
      if (/<(?:img|svg|picture)\b/i.test(part)) unsupported("image");
      if (/<\/?[a-z!][^<>\n]*>/i.test(part) || /\]\s*\[/.test(part)) incomplete("unknown_content");
      return part;
    }
    return plain(part);
  }
  for (let i = 0; i < value.length; i++) {
    const c = value[i];
    if (fromMarkdown && c === "`") {
      const start = i;
      while (value[i + 1] === "`") i++;
      const mark = value.slice(start, i + 1);
      const end = value.indexOf(mark, i + 1);
      if (end < 0) incomplete("unknown_content");
      out += copy(start) + value.slice(start, end + mark.length);
      i = end + mark.length - 1;
      from = i + 1;
    } else if (fromMarkdown && c === "[") {
      if (value[i - 1] === "!") unsupported("image");
      const end = value.indexOf("]", i + 1);
      if (end < 0) incomplete("unknown_content");
      if (value[end + 1] !== "(") {
        if (value[end + 1] === ":" || value[end + 1] === "[") incomplete("unknown_content");
        i = end;
        continue;
      }
      const close = value.indexOf(")", end + 2);
      if (close < 0) incomplete("unknown_content");
      const name = value.slice(i + 1, end);
      if (name.includes("![")) unsupported("image");
      if (name.includes("[")) incomplete("unknown_content");
      out += copy(i) + link(plain(name), value.slice(end + 2, close));
      from = close + 1;
      i = close;
    } else if (c === "\\" && value[i + 1] === "$") {
      out += `${copy(i)}\\$`;
      from = i + 2;
      i++;
    } else if (c === "$" || (c === "\\" && (value[i + 1] === "(" || value[i + 1] === "["))) {
      const mark =
        c === "$"
          ? value.startsWith("$$$", i)
            ? "$$$"
            : value.startsWith("$$", i)
              ? "$$"
              : "$"
          : value.slice(i, i + 2);
      const stop = mark === "\\(" ? "\\)" : mark === "\\[" ? "\\]" : mark;
      const start = i + mark.length;
      let end = value.indexOf(stop, start);
      while (end > start && value[end - 1] === "\\") end = value.indexOf(stop, end + stop.length);
      if (end < 0) unsupported("formula");
      out += copy(i) + formula(value.slice(start, end), mark === "$$" || mark === "\\[");
      from = end + stop.length;
      i = from - 1;
    }
  }
  return out + copy(value.length);
}

/** Structured Markdown is already decoded. Preserve fences and literal code, check links outside them. */
export function sourceMarkdown(value: string): string {
  if (value.length > limit) unsupported("size");
  const out: string[] = [];
  let pending: string[] = [];
  let fence = "";
  for (const line of value.replace(/\r\n?/g, "\n").split("\n")) {
    if (line.length > 16384) unsupported("size");
    if (fence) {
      out.push(line);
      const close = /^ {0,3}(`+|~+)\s*$/.exec(line);
      if (close && close[1][0] === fence[0] && close[1].length >= fence.length) fence = "";
      continue;
    }
    const open = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (open) {
      if (pending.length) out.push(inline(pending.join("\n"), true));
      pending = [];
      out.push(line);
      [, fence] = open;
    } else if (
      !/^\[!\[\]\(https:\/\/cdn\.luogu\.com\.cn\/upload\/image_hosting\/[\w.-]+\)\]\(https:\/\/item\.taobao\.com\/[^()\s]+\)$/.test(
        line.trim()
      )
    ) {
      // An empty promotional banner linking to the store is outside the statement.
      pending.push(line);
    }
  }
  if (fence) incomplete("truncated");
  if (pending.length) out.push(inline(pending.join("\n"), true));
  return out.join("\n").trim();
}

function literal(node: PageNode, number: number): string {
  checkNode(node);
  if (node.tag === "#text") return node.value;
  if (node.tag === "br") return "\n";
  if (!["code", "span", "b", "strong"].includes(node.tag)) incomplete("sample_pairing", number);
  return node.children.map(child => literal(child, number)).join("");
}

function preChildren(pre: PageNode) {
  checkNode(pre);
  const children = pre.children.slice();
  // HTML discards exactly one LF when it immediately follows the opening pre tag.
  if (pre.initialLF) children[0] = { ...children[0], value: children[0].value.slice(1) };
  return children;
}

export function sampleBytes(pre: PageNode, number: number): string {
  const nodes = preChildren(pre);
  if (!nodes.some(node => has(node, "test-example-line"))) return nodes.map(node => literal(node, number)).join("");
  const lines: string[] = [];
  for (const row of nodes.filter(significant)) {
    checkNode(row);
    if (!has(row, "test-example-line")) incomplete("sample_pairing", number);
    const line = row.children.map(child => literal(child, number)).join("");
    lines.push(line.endsWith("\n") ? line : `${line}\n`);
  }
  const sample = lines.join("");
  if (pre.attrs["data-content"] !== undefined && pre.attrs["data-content"] !== sample)
    incomplete("sample_pairing", number);
  return sample;
}

function table(node: PageNode, render: (nodes: PageNode[]) => string): string {
  const rows: PageNode[] = [];
  function collect(group: PageNode) {
    checkNode(group);
    const children = group.children.filter(significant);
    // Some tables start a new tbody directly after an empty tr. htmlparser2
    // nests the following group under that row. Only skip empty separators.
    if (group.tag === "tr") {
      if (!children.length) return;
      if (children.length === 1 && children[0].tag === "tbody") collect(children[0]);
      else rows.push(group);
    } else if (["thead", "tbody", "tfoot"].includes(group.tag)) children.forEach(collect);
    else unsupported("table");
  }
  node.children.filter(significant).forEach(collect);
  if (!rows.length || rows.length > 512) unsupported("table");
  const grid: string[][] = rows.map(() => []);
  let bytes = 0;
  rows.forEach((row, r) => {
    checkNode(row);
    if (row.tag !== "tr") unsupported("table");
    let column = 0;
    for (const cell of row.children.filter(significant)) {
      checkNode(cell);
      if (cell.tag !== "td" && cell.tag !== "th") unsupported("table");
      const span = (value: string) =>
        value === undefined ? 1 : /^[1-9]\d?$/.test(value) ? Number(value) : unsupported("table");
      const height = span(cell.attrs.rowspan);
      const width = span(cell.attrs.colspan);
      while (grid[r][column] !== undefined) column++;
      if (column + width > 64 || r + height > rows.length || find(cell, n => n.tag === "table").length)
        unsupported("table");
      const content = render(cell.children).trim().replace(/\|/g, "\\|");
      if (content.includes("\n")) unsupported("table");
      bytes += content.length * height * width;
      if (bytes > limit) unsupported("size");
      for (let i = r; i < r + height; i++) {
        for (let j = column; j < column + width; j++) {
          if (grid[i][j] !== undefined) unsupported("table");
          grid[i][j] = content;
        }
      }
      column += width;
    }
  });
  if (!grid[0].length || grid.some(row => row.length !== grid[0].length || row.includes(undefined)))
    unsupported("table");
  grid.splice(
    1,
    0,
    grid[0].map(() => "---")
  );
  return grid.map(row => `| ${row.join(" | ")} |`).join("\n");
}

function typeset(node: PageNode) {
  return (
    /^(?:MathJax(?:_Preview|_Display)?|mjx-chtml)$/.test(node.attrs.class?.split(" ")[0]) ||
    node.tag === "mjx-container"
  );
}

function texScript(node: PageNode) {
  return node.tag === "script" && /^math\/tex(?:;\s*mode=display)?$/i.test(node.attrs.type);
}

function renderNodes(nodes: PageNode[], pre = false): string {
  const parts: string[] = [];
  let length = 0;
  let pendingSource = false;
  for (const node of nodes) {
    if (typeset(node)) {
      pendingSource = true;
      continue;
    }
    if (pendingSource) {
      if (!significant(node)) continue;
      if (!texScript(node)) unsupported("formula");
      pendingSource = false;
    }
    checkNode(node);
    const { tag, attrs, children } = node;
    const contents = () => renderNodes(children, pre);
    let part: string;
    if (tag === "#text") part = inline(pre ? node.value : node.value.replace(/[ \t\n\f]+/g, " "));
    else if (has(node, "tex-span")) part = formula(oldMath(node).replace(/\s+/g, " "));
    else if (tag === "var") {
      if (children.some(child => child.tag !== "#text")) unsupported("formula");
      part = formula(text(node));
    } else if (texScript(node)) part = formula(children.map(text).join(""), /display/i.test(attrs.type));
    else if (has(node, "katex") || has(node, "katex-display") || tag === "math") {
      const sources = find(node, n => n.tag === "annotation" && n.attrs.encoding === "application/x-tex");
      if (sources.length !== 1 || sources[0].children.some(n => n.tag !== "#text")) unsupported("formula");
      part = formula(text(sources[0]), has(node, "katex-display") || attrs.display === "block");
    } else if (tag === "script") {
      if (/math|tex/i.test(attrs.type)) unsupported("formula");
      continue;
    } else if (tag === "br") part = pre ? "\n" : "  \n";
    else if (tag === "hr") part = "\n\n---\n\n";
    else if (tag === "a") {
      if (attrs.download !== undefined) unsupported("attachment");
      part = link(contents(), attrs.href);
    } else if (tag === "pre") {
      const body = preChildren(node);
      if (find(node, n => n.tag === "var" || texScript(n) || has(n, "katex")).length) {
        part = `\n\n${renderNodes(body, true).replace(/\n/g, "  \n")}\n\n`;
      } else {
        for (const child of find(node, n => n.tag !== "#text")) {
          checkNode(child);
          if (!["br", "code", "span", "b", "i", "strong", "em"].includes(child.tag)) incomplete("unknown_content");
        }
        const source = body.map(text).join("");
        const fence = source.includes("```") ? "~~~" : "```";
        if (source.includes(fence)) incomplete("unknown_content");
        part = `\n\n${fence}\n${source}${source.endsWith("\n") ? "" : "\n"}${fence}\n\n`;
      }
    } else if (tag === "code" || tag === "tt" || tag === "samp" || tag === "kbd" || has(node, "tex-font-style-tt")) {
      const code = text(node);
      if (code.includes("`") || children.some(child => child.tag !== "#text")) incomplete("unknown_content");
      part = `\`${code}\``;
    } else if (
      ["strong", "b", "em", "i", "del", "s"].includes(tag) ||
      has(node, "tex-font-style-it") ||
      has(node, "tex-font-style-bf")
    ) {
      const mark =
        tag === "strong" || tag === "b" || has(node, "tex-font-style-bf")
          ? "**"
          : tag === "s" || tag === "del"
            ? "~~"
            : "*";
      part = mark + contents() + mark;
    } else if (tag === "sup" || tag === "sub") {
      if (children.some(child => child.tag !== "#text")) unsupported("formula");
      part = formula(`${tag === "sup" ? "^" : "_"}{${text(node)}}`);
    } else if (tag === "ul" || tag === "ol") {
      if (attrs.reversed !== undefined || (attrs.start !== undefined && !/^\d{1,6}$/.test(attrs.start)))
        incomplete("unknown_content");
      const lines: string[] = [];
      let indent = "";
      for (const li of children.filter(significant)) {
        checkNode(li);
        if ((li.tag === "ul" || li.tag === "ol") && lines.length) {
          const nested = renderNodes([li]).trim();
          lines[lines.length - 1] += `\n${indent}${nested.replace(/\n/g, `\n${indent}`)}`;
          continue;
        }
        if (li.tag !== "li" || li.attrs.value !== undefined) incomplete("unknown_content");
        const prefix = tag === "ol" ? `${Number(attrs.start || 1) + lines.length}. ` : "- ";
        indent = " ".repeat(prefix.length);
        lines.push(prefix + renderNodes(li.children).trim().replace(/\n/g, `\n${indent}`));
      }
      part = `\n\n${lines.join("\n")}\n\n`;
    } else if (tag === "details") {
      const [summary, ...body] = children.filter(significant);
      if (summary?.tag !== "summary" || !body.length) incomplete("unknown_content");
      checkNode(summary);
      const title = renderNodes(summary.children).trim();
      const detail = renderNodes(body).trim();
      if (!title || !detail) incomplete("unknown_content");
      part = `\n\n**${title}**\n\n${detail}\n\n`;
    } else if (tag === "table") part = `\n\n${table(node, renderNodes)}\n\n`;
    else if (tag === "blockquote") part = `\n\n> ${contents().trim().replace(/\n/g, "\n> ")}\n\n`;
    else if (["p", "div", "section", "center"].includes(tag)) part = `\n\n${contents().trim()}\n\n`;
    else if (["span", "font", "u", "small", "mark", "abbr"].includes(tag)) part = contents();
    else incomplete("unknown_content");
    if (!pre && parts.length) {
      const last = parts.length - 1;
      if (parts[last].endsWith("\n\n")) part = part.trimStart();
      else if (part.startsWith("\n\n")) parts[last] = parts[last].trimEnd();
    }
    length += part.length;
    if (length > limit) unsupported("size");
    if (part) parts.push(part);
  }
  if (pendingSource) unsupported("formula");
  return parts.join("");
}

export function markdown(nodes: PageNode[]): string {
  return renderNodes(nodes).trim();
}
