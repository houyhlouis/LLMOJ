import { aiContractDigest } from "@libreoj/judge-protocol";

import { type BatchProposal } from "./batch";
import { checkerFixtures, validatorFixtures, whitespaceVariant, type Fixture } from "./fixtures";
import { artifact, reviewedControls, type GoalChoice } from "./goals-schema";
import type { Obligation } from "./policy";
import type { ControlScope } from "./controls";
import { packageCase, type PackageReview } from "./coverage";
import { sourceDigest } from "./authorship";

import type { AiProblemSnapshot } from "../ai-artifact-publisher.service";
import { finiteInputs } from "../ai-qualification";
import { AiError } from "../ai.types";

export type EvidenceSource = "samples" | "derived" | "independent" | "reviewed";
export class Missing extends AiError {
  constructor(
    readonly obligation: Obligation,
    readonly missing: string
  ) {
    super("AI_REVIEW_REQUIRED");
  }
}
type Facts = {
  choice: GoalChoice;
  subtasks: number[];
  scope: ControlScope;
  samples: AiProblemSnapshot["samples"];
  independent?: BatchProposal["cases"];
  std?: string;
  oracle?: string;
  alternative?: string;
  labels?: BatchProposal["labels"];
  domain?: Map<number, Set<string>>;
};
type Expected = { subtask: number; input: string; answer: string; reference?: true };
// Only a literal byte enumeration settles the whitespace question. A
// numeric range or a validator's own closure cannot certify its whitespace.
export function publicDomains(snapshot: AiProblemSnapshot, n: number) {
  const out = new Map<number, Set<string>>();
  if (!snapshot.statements?.length) return out;
  const statements = snapshot.statements.map(s => {
    const inputs = s.contentSections?.filter(
      p => p.type === "Text" && /^(input|input format|输入|输入格式)$/i.test(p.sectionTitle?.trim() ?? "")
    );
    const rows = new Map<number, string[]>();
    if (inputs?.length !== 1) return rows;
    const text = inputs[0].text?.trim() ?? "";
    const collect = (id: number, value: string) => {
      if (id < 1 || id > n) return;
      rows.set(id, !rows.has(id) && value.startsWith("Finite inputs:") ? finiteInputs(value) : null);
    };
    if (n === 1) collect(1, text);
    else
      for (const line of text.split(/\r?\n/)) {
        const part = /^Subtask ([1-9]\d*): (.*)$/i.exec(line);
        if (part) collect(Number(part[1]), part[2]);
      }
    return rows;
  });
  for (const [id, inputs] of statements[0]) {
    if (!inputs) continue;
    const digest = aiContractDigest(inputs);
    if (statements.every(rows => rows.has(id) && aiContractDigest(rows.get(id)) === digest))
      out.set(id, new Set(inputs));
  }
  return out;
}
export function labelQuestions(claims: BatchProposal["cases"], choice: GoalChoice, sampleInput?: string) {
  const questions = new Map<
    string,
    { question: { id: string; subtask: number; input: string; output?: string }; kind: string; accept: boolean }
  >();
  for (const c of claims ?? []) {
    if (choice.controls?.some(r => r.subtask === c.subtask)) continue;
    const add = (kind: string, input: string, accept: boolean, output?: string) => {
      const value = { subtask: c.subtask, input, ...(output !== undefined && { output }) };
      const id = aiContractDigest(value);
      questions.set(id, { question: { id, ...value }, kind, accept });
    };
    add("legal", c.input, true);
    if (artifact(choice) !== "checker") {
      add("illegal", c.illegal, false);
      add("whitespace", whitespaceVariant(sampleInput || c.input), c.whitespace === "tokens");
    }
    if (artifact(choice) !== "validator") {
      if (c.alternative !== undefined) add("alternative", c.input, true, c.alternative);
      if (c.invalid !== undefined) add("invalid", c.input, false, c.invalid);
    }
  }
  return [...questions.values()].sort((a, b) => a.question.id.localeCompare(b.question.id));
}
const code = (s: string) => Buffer.from(s).toString("base64");

function spellings(answer: string, kind: string) {
  const first = answer.match(/\S+/)?.[0];
  if (!first) throw new Missing("checkerControls", "answer");
  if (kind === "binary") return { alternatives: [], wrong: `${answer} ` };
  if (kind === "tokens") return { alternatives: [` ${answer}`], wrong: answer.replace(first, `${first}x`) };
  if (kind === "lines")
    return {
      alternatives: [answer.endsWith("\n") ? answer.slice(0, -1) : `${answer}\n`],
      wrong: answer.replace(first, `${first}x`)
    };
  if (kind === "integers" && /^-?\d+$/.test(first))
    return {
      alternatives: [answer.replace(/\d/, "0$&")],
      wrong: answer.replace(first, String(BigInt(first) === BigInt(0) ? 1 : 0))
    };
  if (kind === "floats" && Number.isFinite(Number(first)))
    return {
      alternatives: [` ${answer}`],
      wrong: answer.replace(first, Number(first) === 0 ? "1000" : String(-2 * Number(first)))
    };
  return null;
}
export function examples({
  choice,
  subtasks,
  scope,
  samples,
  independent,
  std,
  oracle,
  alternative,
  labels,
  domain
}: Facts) {
  const reviewed = new Map((choice.controls ?? []).map(row => [row.subtask, row]));
  const kind = scope.checker?.type;
  const validator = artifact(choice) !== "checker";
  const checker = artifact(choice) !== "validator";
  const official = validator && checker;
  const precision = scope.checker?.type === "floats" ? scope.checker.precision : undefined;
  const questions = labelQuestions(independent, choice, subtasks.length === 1 ? samples[0]?.inputData : undefined);
  const corroborate = (subtask: number, outputs: boolean) => {
    for (const { question, kind: label, accept } of questions) {
      if (question.subtask !== subtask || (!outputs && question.output !== undefined)) continue;
      if (question.output === undefined && domain?.has(subtask)) {
        if (domain.get(subtask).has(question.input) !== accept)
          throw new Missing("validatorControls", `subtask-${subtask}-${label}`);
        continue;
      }
      const votes = (labels || []).filter(v => v.id === question.id);
      if (votes.length !== 1 || !votes[0].reason.trim() || votes[0].accepted !== (accept ? "yes" : "no"))
        throw new Missing(
          question.output !== undefined ? "checkerControls" : "validatorControls",
          `subtask-${subtask}-${label}`
        );
    }
  };
  if ([...reviewed.keys()].some(k => !subtasks.includes(k))) throw new Missing("plan", "subtask");
  const sources = new Set<EvidenceSource>(["derived"]);
  const comparison = new Set<EvidenceSource>(["derived"]);
  const fixtures = new Map<string, Fixture>();
  let bytes = 0;
  function add(f: Fixture) {
    const key = aiContractDigest(f.item);
    const old = fixtures.get(key);
    if (old && old.expected !== f.expected)
      throw new Missing(f.item.kind === "validator" ? "validatorControls" : "checkerControls", "conflicting-examples");
    if (!old) {
      bytes += Buffer.byteLength(JSON.stringify(f));
      if (bytes > 8 * 1024 * 1024 || fixtures.size >= 16000) throw new Missing("validatorControls", "fixture-limit");
      fixtures.set(key, f);
    } else if (f.semantic || f.label === "semantic") old.semantic = true;
    else if (f.label === "boundary" && old.label === "legal") old.boundary = true;
  }
  const pairs: Expected[] = [];
  const claims = independent ?? [];
  for (const subtask of subtasks) {
    const row = reviewed.get(subtask);
    const claim = claims.find(c => c.subtask === subtask);
    const known = samples.filter(
      sample => subtasks.length === 1 || sample.inputData === row?.input || sample.inputData === claim?.input
    );
    for (const sample of known) {
      const input = code(sample.inputData);
      sources.add("samples");
      if (checker) comparison.add("samples");
      if (validator) add({ item: { kind: "validator", subtask, input }, label: "legal", expected: true });
      if (checker) {
        const answer = code(sample.outputData);
        add({ item: { kind: "checker", subtask, input, answer, actual: answer }, label: "correct", expected: 100 });
      }
    }
    if (row) {
      sources.add("reviewed");
      if (checker) comparison.add("reviewed");
      for (const f of reviewedControls({ ...choice, controls: [row] }, kind, precision)) add(f);
      if (official) {
        if (!std || !oracle || !alternative) throw new Missing("agreement", "independent-programs");
        pairs.push({ subtask, input: row.input, answer: row.answer });
        if (row.boundary !== row.input) pairs.push({ subtask, input: row.boundary, answer: "", reference: true });
      }
      continue;
    }
    const sample = known[0];
    const exact = sample && spellings(sample.outputData, kind);
    if (validator || !exact) {
      if (
        !claim?.reason.trim() ||
        claim.illegal === undefined ||
        !claim.answer.trim() ||
        claims.filter(c => c.subtask === subtask).length !== 1
      )
        throw new Missing(validator ? "validatorControls" : "checkerControls", "independent-example");
      if (!std || !oracle || std.trim() === oracle.trim()) throw new Missing("agreement", "independent-programs");
      if (samples.some(s => s.inputData === claim.illegal) && subtasks.length === 1)
        throw new Missing("validatorControls", "conflicting-examples");
      corroborate(subtask, checker && !kind);
      sources.add("independent");
      if (checker && !exact) comparison.add("independent");
      pairs.push({ subtask, input: claim.input, answer: claim.answer });
      if (validator) {
        const valid = sample?.inputData || claim.input;
        for (const f of validatorFixtures({
          subtask,
          valid,
          whitespace: claim.whitespace,
          boundaries: [claim.input],

          mutations: [{ label: "semantic", input: claim.illegal }]
        }))
          add(f);
      }
    }
    if (checker) {
      const answer = exact ? sample.outputData : claim.answer;
      const input = exact ? sample.inputData : claim.input;
      const built = exact || spellings(answer, kind);
      if (!built && (!claim?.alternative || claim.invalid === undefined))
        throw new Missing("checkerControls", "alternative-output");

      for (const f of checkerFixtures({
        subtask,
        input,
        answer,
        alternatives: built?.alternatives ?? [claim.alternative],
        invalid: [{ label: "semantic", actual: built?.wrong ?? claim.invalid }],
        numeric: kind === "floats" || kind === "integers",
        precision,
        exactBinary: kind === "binary"
      }))
        add(f);
    }
  }
  const controlCases = pairs.map(({ subtask, input, answer, reference }) => {
    const c = packageCase(subtask, Buffer.from(input), Buffer.from(answer));
    if (reference) c.item.reference = true;
    return c;
  });
  const corroboration: PackageReview = pairs.length
    ? {
        cases: pairs.map(({ subtask, input, answer, reference }, i) => ({
          ...(reference && { reference }),
          index: i + 1,
          subtask,
          input: { sha256: sourceDigest(input), size: Buffer.byteLength(input) },
          output: { sha256: sourceDigest(answer), size: Buffer.byteLength(answer) }
        })),
        subtasks: [...new Set(pairs.map(p => p.subtask))],
        solutions: [
          { role: "std", source: std },
          { role: "quality-alt-0", source: oracle },
          ...(official ? [{ role: "quality-alt-1", source: alternative }] : [])
        ],
        targets: []
      }
    : undefined;
  return {
    fixtures: [...fixtures.values()],
    sources: [...sources],
    comparison: [...comparison],
    corroboration,
    controlCases
  };
}
export function basis(id: string, sources: EvidenceSource[], comparison: EvidenceSource[]) {
  if (id === "checker" || id === "checkerControls") return comparison;
  if (["validatorControls", "legality", "validator", "regression"].includes(id)) return sources;
  if (id === "samples")
    return sources.includes("samples") ? ["samples"] : sources.filter(s => s === "reviewed" || s === "independent");
  if (["oracle", "alternative", "agreement", "differential"].includes(id)) return ["independent"];
  return ["derived"];
}
