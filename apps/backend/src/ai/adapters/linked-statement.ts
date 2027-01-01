import { standardSectionId, standardSections } from "@libreoj/judge-protocol";

import { recognizeLinked } from "./linked";

import type { AiEditorLocalizedContent as Content } from "../ai-editor-template";

import { Locale } from "../../common/locale.type";
import { ProblemContentSectionType as Kind } from "../../problem/problem-content.interface";

/** Local directions for the linked submission. The sample grader's stdin description remains an example. */
export const hackDirections = {
  [Locale.en_US]: {
    input:
      'Submit C++ without a `main` function. Use `#include "hack.h"` or use the declarations in the statement. The grader calls `hack()` once per scenario. Use `collisions` for queries and leave standard input to the grader.',
    output:
      "Return the hidden bucket count $n$ from each call to `hack()`. The grader handles output. The cost limit resets on each call."
  },
  [Locale.zh_CN]: {
    input:
      '请提交 C++ 代码，无需编写 `main` 函数。可以使用 `#include "hack.h"` 或题面中的函数声明。评测程序会对每组数据调用一次 `hack()`。请通过 `collisions` 进行询问，标准输入由评测程序处理。',
    output: "每次调用 `hack()` 时返回隐藏的桶数 $n$。输出由评测程序处理，每次调用的花费单独计算。"
  }
};

// Luogu P12541 has an x in the denominator of the row defining q. Only fix
// this exact scoring expression in the identified profile. Keep the authenticated
// source unchanged and bind the corrected preview to its own statement digest.
function costVariable(markdown: string) {
  let fence = "";
  return markdown
    .split("\n")
    .map(line => {
      const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
      if (marker) {
        if (!fence) fence = marker;
        else if (marker.startsWith(fence)) fence = "";
        return line;
      }
      if (fence || !/^\s*\|[^|]*\bq\b[^|]*\|/.test(line) || !line.includes("\\log_{50}")) return line;
      return line.replace(/(\\frac\{10\^(?:6|\{6\})\}\{\s*)x(?=\s*-\s*90000\s*\})/, "$1q");
    })
    .join("\n");
}

export function linkedStatement(contents: Content[]): Content[] {
  const text = contents.flatMap(c => c.contentSections.filter(s => s.type === Kind.Text).map(s => s.text)).join("\n");
  if (recognizeLinked(text)?.kind !== "apio-hack") return contents;
  return contents.map(content => {
    const sections = content.contentSections.map(s =>
      s.type === Kind.Text && s.text ? { ...s, text: costVariable(s.text) } : { ...s }
    );
    const index = (id: string) =>
      sections.findIndex(s => s.type === Kind.Text && standardSectionId(s.sectionTitle) === id);
    for (const id of ["input", "output"] as const) {
      const value = hackDirections[content.locale][id];
      const existing = sections[index(id)];
      if (existing) {
        if (!existing.text?.trim()) existing.text = value;
        continue;
      }
      if (sections.filter(s => s.type === Kind.Text).length >= 20) continue;
      const next = sections.findIndex(
        s =>
          s.type === Kind.Sample ||
          standardSectionId(s.sectionTitle) === "limitsAndHints" ||
          (id === "input" && standardSectionId(s.sectionTitle) === "output")
      );
      sections.splice(next < 0 ? sections.length : next, 0, {
        type: Kind.Text,
        sectionTitle: standardSections.find(s => s.id === id).heading[content.locale],
        text: value
      });
    }
    return { ...content, contentSections: sections };
  });
}
