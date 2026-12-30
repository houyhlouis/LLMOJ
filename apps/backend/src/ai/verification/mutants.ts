import type { ControlReport } from "@libreoj/judge-protocol";

import { sourceDigest } from "./authorship";
import { unproven } from "./evidence";
import type { Family } from "./policy";
import type { Defect } from "./coverage";

// A site is selected in a reviewed correct source by the independent
// evaluator. Syntax alone cannot establish that the resulting program is wrong.
export const substitutions = {
  endpoint: [
    ["<", "<="],
    [">", ">="],
    ["<=", "<"],
    [">=", ">"]
  ],
  range: [
    ["long long", "int"],
    ["int64_t", "int32_t"]
  ],
  duplicates: [
    ["multiset", "set"],
    ["upper_bound", "lower_bound"]
  ],
  greedy: [
    ["min", "max"],
    ["max", "min"],
    ["greater", "less"]
  ],
  state: [
    ["+=", "="],
    ["|=", "="],
    ["max", "min"]
  ],
  graph: [
    ["undirected = true", "undirected = false"],
    ["directed = false", "directed = true"]
  ],
  complexity: [
    ["unordered_set", "set"],
    ["unordered_map", "map"]
  ],
  stability: [
    ["long double", "float"],
    ["double", "float"]
  ],
  certificate: [
    ["reverse", "sort"],
    ["next_permutation", "prev_permutation"]
  ]
} as const satisfies Record<Exclude<Family, "protocol">, readonly (readonly [string, string])[]>;

export function mutant(
  source: string,
  site: {
    family: keyof typeof substitutions;
    substitution: number;
    offset: number;
    digest: string;
    ordinal: number;
    subtasks: number[];
  }
): Defect {
  const { family, offset, ordinal, subtasks } = site;
  const pair = substitutions[family]?.[site.substitution];
  if (
    !pair ||
    !Number.isInteger(site.substitution) ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !Number.isInteger(ordinal) ||
    ordinal < 0 ||
    ordinal >= 4 ||
    Buffer.byteLength(source) > 262144 ||
    site.digest !== sourceDigest(source) ||
    !source.startsWith(pair[0], offset)
  )
    throw unproven();
  const [from, to] = pair;
  const end = offset + from.length;
  if (/^\w/.test(from) && (/\w/.test(source[offset - 1] || "") || /\w/.test(source[end] || ""))) throw unproven();
  return {
    family,
    role: `quality-challenge-${ordinal}`,
    kind: family === "complexity" ? "slow" : "wrong",
    subtasks: [...subtasks],
    source: source.slice(0, offset) + to + source.slice(end)
  };
}

// Pick one ordinary expression per family. Exclude strings, preprocessor
// lines and comments, and avoid changing a loop's termination condition.
export function referenceMutants(source: string, subtasks: number[]) {
  const visible = source.replace(/^\s*#.*$|\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/gm, m =>
    " ".repeat(m.length)
  );
  const candidates: Defect[] = [];
  const digest = sourceDigest(source);
  const take = (family: keyof typeof substitutions, index: number, offset: number) => {
    if (offset < 0 || !source.startsWith(substitutions[family][index][0], offset)) return;
    candidates.push(
      mutant(source, { family, substitution: index, offset, digest, ordinal: candidates.length, subtasks })
    );
  };
  const test = /\bif\s*\([^;{}\n()]*?(<=|>=|<(?!<)|>(?!>))/.exec(visible);
  if (test)
    take(
      "endpoint",
      substitutions.endpoint.findIndex(([x]) => x === test[1]),
      test.index + test[0].length - test[1].length
    );
  take("range", 0, visible.search(/\blong long\s+\w+\s*[=;,]/));
  take("duplicates", 1, visible.search(/\bupper_bound\s*\(/));
  take("state", 0, visible.search(/\+=/));
  return candidates;
}

// The challenge author cannot label their own failures. A control for a
// family is a corroborated input that exposes that particular reference edit.
// Require an ordinary control in the same subtask and reject ambiguous runs.
export function familyControl(
  target: Defect,
  probe: Defect,
  controls: { subtask: number; input: string }[],
  reference: ControlReport["rows"],
  challenge: ControlReport["rows"]
) {
  if (!probe || probe.family !== target.family || target.kind !== "wrong") return false;
  const score = (row: ControlReport["rows"][number], role: string) => {
    const runs = row?.runs.filter(r => r.role === role);
    return runs?.length === 1 && runs[0].verdict === "score" ? runs[0].score : undefined;
  };
  const caught = new Map<number, Set<string>>();
  const ordinary = new Map<number, Set<string>>();
  for (const [i, { subtask, input }] of controls.entries()) {
    if (!target.subtasks.includes(subtask)) continue;
    const a = reference[i];
    const b = challenge[i];
    if (
      [a, b].some(
        r => r?.index !== i || r.runs[0]?.verdict !== "accept" || score(r, "std") !== 100 || score(r, "checker") !== 100
      )
    )
      return false;
    const expected = score(a, probe.role);
    const observed = score(b, target.role);
    if ((expected !== 0 && expected !== 100) || (observed !== 0 && observed !== 100)) return false;
    if (expected === 100 && observed !== 100) return false;
    if (expected !== observed) continue;
    const group = expected === 0 ? caught : ordinary;
    if (!group.has(subtask)) group.set(subtask, new Set());
    group.get(subtask).add(input);
  }
  return [...caught].some(([id, inputs]) => [...(ordinary.get(id) || [])].some(input => !inputs.has(input)));
}
