import type { AiQualityRequest } from "../ai-testdata-quality";
import { AiError } from "../ai.types";

export interface Selection {
  matrix: { case: number; killed: string[]; passed: string[] }[];
  challengeResults: { id: string; verdict: string; killedBy: number; tested: number; kills: number }[];
  replacements?: { case: number; kills: string[]; moved: string[]; source: string }[];
  fuzzPassed: number;
  fuzzDistinct: number;
}
export type Target = Pick<AiQualityRequest["challenges"][number], "id" | "kind" | "subtasks">;

// A summary is an index into observations. It cannot establish a kill by itself.
export function selectionRows(
  report: Selection,
  targets: Target[],
  cases: { subtask: number; seed?: number }[],
  complete: boolean
) {
  const fail = () => {
    throw new AiError("TESTDATA_QUALITY_GATE_FAILED", "Incomplete test selection");
  };
  if (
    !Array.isArray(report?.matrix) ||
    !Array.isArray(report.challengeResults) ||
    report.challengeResults.length !== targets.length ||
    report.matrix.length > cases.length
  )
    fail();
  const rows = new Map<number, Selection["matrix"][number]>();
  for (const row of report.matrix) {
    const item = row && cases[row.case - 1];
    if (
      !item ||
      !Number.isSafeInteger(row.case) ||
      rows.has(row.case) ||
      !Array.isArray(row.killed) ||
      !Array.isArray(row.passed)
    )
      fail();
    const applicable = targets.filter(t => t.subtasks.includes(item.subtask));
    const tested = [...row.killed, ...row.passed];
    if (
      new Set(tested).size !== tested.length ||
      tested.some(id => !applicable.some(t => t.id === id)) ||
      (complete && row.killed.length && tested.length !== applicable.length)
    )
      fail();
    rows.set(row.case, row);
  }
  if (complete && (report.fuzzPassed !== report.fuzzDistinct || !Array.isArray(report.replacements))) fail();
  const last = new Map<number, string[]>();
  for (const item of report.replacements || []) {
    if (
      !Array.isArray(item.kills) ||
      !Array.isArray(item.moved) ||
      (complete && !(cases[item.case - 1]?.seed > 2)) ||
      item.moved.some(id => !item.kills.includes(id))
    )
      fail();
    last.set(item.case, item.kills);
  }
  if (complete)
    for (const [index, kills] of last) {
      const row = rows.get(index);
      if (!row || kills.length !== row.killed.length || kills.some(id => !row.killed.includes(id))) fail();
    }
  return targets.map(target => {
    const witness = report.challengeResults.find(c => c.id === target.id);
    const kills = report.matrix.filter(row => row.killed.includes(target.id));
    const passes = report.matrix.filter(row => row.passed.includes(target.id));
    if (
      !witness ||
      !kills.some(row => row.case === witness.killedBy) ||
      kills.length !== witness.kills ||
      witness.tested !== kills.length + passes.length ||
      (target.kind === "slow" && !["TLE", "MLE"].includes(witness.verdict)) ||
      (complete && target.kind === "wrong" && witness.verdict !== "WA")
    )
      fail();
    const applicable = cases.filter(c => target.subtasks.includes(c.subtask)).length;
    return {
      applicable,
      tested: witness.tested,
      unknown: applicable - witness.tested,
      kills: kills.length,
      witnesses: kills.map(row => row.case)
    };
  });
}
