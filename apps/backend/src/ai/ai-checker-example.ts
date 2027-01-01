import { aiContractDigest, type AiOutputComparison, type AiExecutionProfiles } from "@libreoj/judge-protocol";

import { AuthoringError } from "./ai-authoring-validation";
import type { CheckerMode } from "./ai-initial-plan";
import { AiError } from "./ai.types";
import { checkerFixtures, type Fixture } from "./verification/fixtures";

export interface CheckerExample {
  subtask: number;
  input: string;
  answer: string;
  alternative: string;
  wrong: string;
  outside?: string;
  partial?: string;
  score?: number;
}
function bad(): never {
  throw new AuthoringError("type_mismatch", "checkerExample");
}
const tokens = (s: string) => s.trim().split(/\s+/).join(" ");

/** These public development fixtures are authored with the plan, independently
 * of the checker source. Their exact bytes and expected labels stay out of
 * all later program-generation prompts. */
export function readCheckerExample(value: unknown, mode: CheckerMode, groups: number): CheckerExample {
  const e = value as CheckerExample;
  const fields = [
    "input",
    "answer",
    "alternative",
    "wrong",
    ...(mode === "points" ? ["partial"] : mode === "tolerance" ? ["outside"] : [])
  ];
  if (
    !e ||
    !Number.isSafeInteger(e.subtask) ||
    e.subtask < 1 ||
    e.subtask > groups ||
    Object.keys(e).length !== fields.length + (mode === "points" ? 2 : 1) ||
    fields.some(k => typeof e[k] !== "string" || !e[k].trim() || e[k].includes("\0") || Buffer.byteLength(e[k]) > 16384)
  )
    bad();
  if (mode === "points" && (!Number.isFinite(e.score) || !(e.score > 0 && e.score < 100))) bad();
  const outputs = fields.slice(1).map(k => tokens(e[k]));
  if ((mode === "points" || mode === "special") && outputs[0] === outputs[1]) outputs.splice(1, 1);
  if (new Set(outputs).size !== outputs.length) bad();
  if (mode === "tolerance") {
    const rows = [e.answer, e.alternative, e.outside].map(t => tokens(t).split(" "));
    if (rows.some(r => r.length !== rows[0].length)) bad();
    const changed = rows[0].map((v, i) => i).filter(i => rows[0][i] !== rows[1][i] || rows[0][i] !== rows[2][i]);
    if (changed.length !== 1) bad();
    const [ref, inside, outside] = rows.map(r => Number(r[changed[0]]));
    if (
      ![ref, inside, outside].every(Number.isFinite) ||
      ref === inside ||
      Math.abs(ref - inside) >= Math.abs(ref - outside)
    )
      bad();
  }
  return structuredClone(e);
}

export function checkerExamples(mode: CheckerMode, e: CheckerExample): Fixture[] {
  const { input, answer, subtask, alternative, wrong } = e;
  const fixtures = checkerFixtures({
    input,
    answer,
    subtask,
    alternatives: alternative === answer ? [] : [alternative],
    exactBinary: alternative === answer,
    numeric: mode === "tolerance",
    invalid: [
      { label: "semantic", actual: wrong },
      ...(mode === "points" ? [{ label: "partial" as const, actual: e.partial, score: e.score }] : [])
    ],
    ...(mode === "tolerance" && { edges: [{ label: "absolute" as const, inside: alternative, outside: e.outside }] })
  });
  return [
    {
      label: "legal",
      expected: true,
      item: { kind: "validator", subtask, input: Buffer.from(input).toString("base64") }
    },
    ...fixtures
  ];
}

export function checkerBatch(
  jobId: string,
  mode: CheckerMode,
  e: CheckerExample,
  run: { profiles: AiExecutionProfiles; checkerCode?: string; checker?: AiOutputComparison; validatorCode: string }
) {
  const fixtures = checkerExamples(mode, e);
  return {
    purpose: "fixtures" as const,
    fixtures,
    programs: [],
    scope: {
      jobId,
      profiles: run.profiles,
      validatorCode: run.validatorCode,
      checkerCode: run.checkerCode,
      checker: run.checker,
      policy: aiContractDigest({ version: 1, mode }),
      revision: aiContractDigest({ fixtures, checker: run.checkerCode || run.checker, validator: run.validatorCode })
    }
  };
}

export function checkExampleScores(
  fixtures: Fixture[],
  rows: { index: number; runs: { verdict: string; score?: number }[] }[]
) {
  if (
    fixtures.length !== rows.length ||
    fixtures.some(({ item, expected }, i) => {
      const row = rows[i];
      if (row?.index !== i || row.runs.length !== 1) return true;
      const run = row.runs[0];
      return item.kind === "validator"
        ? run.verdict !== "accept"
        : run.verdict !== "score" ||
            typeof expected !== "number" ||
            !Number.isFinite(run.score) ||
            (expected === 0 || expected === 100 ? run.score !== expected : Math.abs(run.score - expected) > 1e-6);
    })
  )
    throw new AiError("AI_CHECKER_CONTROL_FAILED");
}
