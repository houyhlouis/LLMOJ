import { aiContractDigest, type ControlItem } from "@libreoj/judge-protocol";

import { AiError } from "../ai.types";

export type InputFault =
  | "missing"
  | "excess"
  | "range"
  | "overflow"
  | "negative-size"
  | "duplicate"
  | "permutation"
  | "disconnected"
  | "cycle"
  | "operation"
  | "aggregate"
  | "encoding"
  | "subtask"
  | "semantic";
export type OutputFault =
  "missing" | "excess" | "objective" | "certificate" | "nonfinite" | "absolute" | "relative" | "partial" | "semantic";
export type Fixture = {
  item: ControlItem;
  label: "legal" | "boundary" | "whitespace" | "correct" | "alternative" | "equivalent" | InputFault | OutputFault;
  expected: boolean | number;
  boundary?: true;
  semantic?: true;
};

// The contract comes from the independent fixture author. Never infer legality
// from a candidate validator's response or an unreviewed prose constraint.
export interface InputContract {
  subtask: number;
  valid: string;
  boundaries: string[];
  whitespace: "tokens" | "strict";
  bounds?: { index: number; min: string; max: string; size?: boolean }[];
  distinct?: number[][];
  permutation?: number[];
  tree?: [number, number][];
  mutations: { label: InputFault; input: string }[];
}

const encoded = (text: string | Buffer) => Buffer.from(text).toString("base64");
const bad = () => new AiError("INVALID_AI_QUALITY_PLAN", "Contradictory or incomplete verification fixtures");
function unique(fixtures: Fixture[]) {
  const seen = new Map<string, Fixture>();
  for (const fixture of fixtures) {
    const id = aiContractDigest(fixture.item);
    const prior = seen.get(id);
    if (prior && prior.expected !== fixture.expected) throw bad();
    if (!prior) seen.set(id, fixture);
    // A singleton has just one legal input. Preserve its second obligation
    // without issuing a duplicate control.
    else if (fixture.label === "semantic") prior.semantic = true;
    else if (fixture.label === "boundary" && prior.label === "legal") prior.boundary = true;
  }
  return [...seen.values()];
}

export function whitespaceVariant(input: string) {
  return ` \t${(input.match(/\S+/gu) || []).join("  \t")} \r\n`;
}

export function validatorFixtures(spec: InputContract): Fixture[] {
  const { subtask, valid } = spec;
  if (
    !valid ||
    Buffer.byteLength(valid) > 65536 ||
    !spec.boundaries.length ||
    !["tokens", "strict"].includes(spec.whitespace) ||
    !spec.mutations.length ||
    spec.mutations.length > 128 ||
    spec.boundaries.length > 32 ||
    (spec.bounds?.length || 0) > 32 ||
    (spec.distinct?.length || 0) > 32
  )
    throw bad();
  const matches = [...valid.matchAll(/\S+/gu)];
  if (!matches.length) throw bad();
  const token = (i: number) => {
    if (!Number.isInteger(i) || !matches[i]) throw bad();
    return matches[i][0];
  };
  const edits = (values: [number, string][]) => {
    let text = valid;
    for (const [i, replacement] of values.sort((a, b) => b[0] - a[0])) {
      const n = token(i).length;
      const offset = matches[i].index;
      text = text.slice(0, offset) + replacement + text.slice(offset + n);
    }
    return text;
  };
  const fixtures: Fixture[] = [];
  let bytes = 0;
  const add = (label: Fixture["label"], text: string | Buffer, expected = false) => {
    bytes += Buffer.byteLength(text);
    if (Buffer.byteLength(text) > 1024 * 1024 || bytes > 4 * 1024 * 1024) throw bad();
    fixtures.push({ item: { kind: "validator", subtask, input: encoded(text) }, label, expected });
  };
  add("legal", valid, true);
  for (const example of spec.boundaries) add("boundary", example, true);
  add("whitespace", whitespaceVariant(valid), spec.whitespace === "tokens");
  add("missing", edits([[matches.length - 1, ""]]));
  add("excess", `${valid} 0\n`);
  add("encoding", Buffer.concat([Buffer.from([0xff]), Buffer.from(valid)]));
  for (const { index, min, max, size } of spec.bounds || []) {
    if (
      ![min, max, token(index)].every(n => /^-?\d{1,50}$/.test(n)) ||
      BigInt(token(index)) < BigInt(min) ||
      BigInt(token(index)) > BigInt(max)
    )
      throw bad();
    add("range", edits([[index, String(BigInt(min) - BigInt(1))]]));
    add("range", edits([[index, String(BigInt(max) + BigInt(1))]]));
    add("overflow", edits([[index, "9".repeat(80)]]));
    if (size && BigInt(min) >= BigInt(0)) add("negative-size", edits([[index, "-1"]]));
  }
  for (const group of spec.distinct || []) {
    if (group.length < 2) throw bad();
    add("duplicate", edits([[group[1], token(group[0])]]));
  }
  if (spec.permutation?.length) add("permutation", edits([[spec.permutation[0], String(spec.permutation.length + 1)]]));
  if (spec.tree?.length) {
    const [u, v] = spec.tree[0];
    add("cycle", edits([[v, token(u)]]));
    if (spec.tree.length > 1) {
      const [x, y] = spec.tree[1];
      add(
        "disconnected",
        edits([
          [x, token(u)],
          [y, token(v)]
        ])
      );
    }
  }
  for (const { label, input } of spec.mutations) add(label, input);
  return unique(fixtures);
}

export interface OutputContract {
  subtask: number;
  input: string;
  answer: string;
  alternatives: string[];
  invalid: { label: OutputFault; actual: string; score?: number }[];
  // The advisor supplies the *reviewed* expected verdicts for either
  // tolerance convention. No production comparator defines its own tests.
  edges?: { label: "absolute" | "relative"; inside: string; outside: string }[];
  numeric?: boolean;
  precision?: number;
  exactBinary?: boolean;
}

export function checkerFixtures(spec: OutputContract): Fixture[] {
  const { subtask, input, answer } = spec;
  if (
    !answer.trim() ||
    spec.alternatives.length > 32 ||
    spec.invalid.length > 128 ||
    (spec.edges?.length || 0) > 8 ||
    !spec.invalid.length ||
    [input, answer].some(s => Buffer.byteLength(s) > 65536)
  )
    throw bad();
  const fixtures: Fixture[] = [];
  let bytes = 0;
  const add = (label: Fixture["label"], actual: string, expected: number) => {
    bytes += Buffer.byteLength(input) + Buffer.byteLength(answer) + Buffer.byteLength(actual);
    if (
      bytes > 4 * 1024 * 1024 ||
      Buffer.byteLength(actual) > 1024 * 1024 ||
      !Number.isFinite(expected) ||
      expected < 0 ||
      expected > 100
    )
      throw bad();
    fixtures.push({
      item: { kind: "checker", subtask, input: encoded(input), answer: encoded(answer), actual: encoded(actual) },
      label,
      expected
    });
  };
  add("correct", answer, 100);
  add("missing", "", 0);
  add("excess", `${answer} extra\n`, 0);
  for (const other of spec.alternatives) add("alternative", other, 100);
  if (spec.numeric) {
    for (const token of ["nan", "inf", "-inf"]) add("nonfinite", answer.replace(/\S+/, token), 0);
    if (/^-?\d+$/.test(answer.trim())) add("equivalent", answer.replace(/\d/, "0$&"), 100);
  }
  for (const { label, inside, outside } of spec.edges || []) {
    add(label, inside, 100);
    add(label, outside, 0);
  }
  for (const { label, actual, score = 0 } of spec.invalid) {
    if (score >= 100 || (label === "partial" ? score <= 0 : score !== 0)) throw bad();
    add(label, actual, score);
  }
  // Synthetic answers exercise each tolerance independently of a problem's output scale.
  if (spec.precision !== undefined) {
    if (!Number.isInteger(spec.precision) || spec.precision < 0 || spec.precision > 100) throw bad();
    const epsilon = 10 ** -spec.precision + 1e-15;
    for (const label of ["absolute", "relative"] as const) {
      const basis = label === "absolute" ? 0 : 1024;
      for (const inside of [true, false]) {
        const actual = String(basis + (inside ? 0.75 : 1.25) * epsilon * Math.max(1, basis));
        fixtures.push({
          item: {
            kind: "checker",
            subtask,
            input: encoded(input),
            answer: encoded(String(basis)),
            actual: encoded(actual)
          },
          label,
          expected: inside ? 100 : 0
        });
      }
    }
  }
  const result = unique(fixtures);
  if (!spec.exactBinary && !result.some(row => row.label !== "correct" && row.expected === 100)) throw bad();
  return result;
}
