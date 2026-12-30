import { aiContractDigest, type AiCorpusCase, type ControlRun } from "@libreoj/judge-protocol";

import { readControls, type ControlScope, type ControlEvidence, type ControlCase } from "./controls";
import { unproven } from "./evidence";
import { families, type Family } from "./policy";

export type Member = Pick<AiCorpusCase, "index" | "subtask" | "input" | "output">;
export interface Defect {
  family: Family;
  kind: "wrong" | "slow";
  role: string;
  subtasks: number[];
  source: string;
}
export interface PackageReview {
  cases: (Member & { reference?: true })[];
  subtasks: number[];
  targets: Defect[];
  solutions: { role: string; source: string }[];
}

export function packageCase(subtask: number, input: Buffer, answer: Buffer): ControlCase {
  return { item: { kind: "case", subtask, input: input.toString("base64"), answer: answer.toString("base64") } };
}
const member = (c: Member & { reference?: true }) =>
  aiContractDigest([c.subtask, c.input, c.reference ? "reference" : c.output]);
type Cell = "pass" | "kill" | "unknown" | "invalid";

function outcome(runs: ControlRun[], target?: Defect): Cell {
  const r = runs?.[0];
  if (!r) return "unknown";
  if (r.verdict === "score" && r.score === 100) return "pass";
  if (!target) return "invalid";
  if (target.kind === "slow")
    return (r.verdict === "TLE" || r.verdict === "MLE") && runs.length === 3 && runs.every(t => t.verdict === r.verdict)
      ? "kill"
      : "invalid";
  return r.verdict === "score" && r.score === 0 ? "kill" : "invalid";
}

export function checkDefects(targets: Defect[], subtasks: number[]) {
  if (
    targets.length > 4 ||
    new Set(targets.map(t => t.role)).size !== targets.length ||
    new Set(targets.map(t => t.source.trim())).size !== targets.length ||
    targets.some(
      t =>
        !families.includes(t.family) ||
        t.family === "protocol" ||
        (t.family === "complexity" ? t.kind !== "slow" : t.kind !== "wrong") ||
        !/^quality-challenge-[0-3]$/.test(t.role) ||
        !t.source.trim() ||
        !t.subtasks.length ||
        new Set(t.subtasks).size !== t.subtasks.length ||
        t.subtasks.some(s => !subtasks.includes(s))
    )
  )
    throw unproven();
}

// Match the package by bytes, independently of the order of the verifier batches.
// A repeated input contributes to one coverage cell within a subtask.
function measurements(
  scope: ControlScope,
  pack: PackageReview,
  evidence: ControlEvidence[],
  purpose: "existing" | "proposed" | "bank"
) {
  const { cases, subtasks, targets, solutions } = pack;
  checkDefects(targets, subtasks);
  if (
    !subtasks.length ||
    subtasks.length > 1000 ||
    new Set(subtasks).size !== subtasks.length ||
    subtasks.some(id => !Number.isSafeInteger(id) || id < 1 || id > 1000) ||
    cases.length > 1000 ||
    cases.some(
      c =>
        !subtasks.includes(c.subtask) ||
        !Number.isSafeInteger(c.index) ||
        c.index < 1 ||
        ![c.input, c.output].every(
          item => /^[a-f0-9]{64}$/.test(item.sha256) && Number.isSafeInteger(item.size) && item.size >= 0
        )
    ) ||
    new Set(cases.map(c => c.index)).size !== cases.length ||
    new Set(solutions.map(s => s.role)).size !== solutions.length ||
    solutions.some(s => !/^(std|quality-alt-[0-2])$/.test(s.role))
  )
    throw unproven();
  const members = new Map(cases.map(c => [member(c), c]));
  const observations = new Map<string, ControlRun[]>();
  for (const handle of evidence) {
    const { batch, rows } = readControls(handle, scope, purpose);
    for (const p of batch.programs) {
      const source = [...solutions, ...targets].find(t => t.role === p.role);
      if (
        !source ||
        aiContractDigest(source.source) !== p.source ||
        p.subtasks.some(s => !(targets.find(t => t.role === p.role)?.subtasks || subtasks).includes(s))
      )
        throw unproven();
    }
    for (const { index, runs } of rows) {
      const id = batch.fixtures[index];
      if (!members.has(id) || observations.has(id)) throw unproven();
      observations.set(id, runs);
    }
  }
  const rows = [...members].map(([id, c]) => {
    const runs = observations.get(id);
    const valid = runs?.[0]?.verdict === "accept";
    const answer = runs?.[1];
    const trusted = valid && answer?.verdict === "score" && answer.score === 100;
    const reference = solutions.map(s => (trusted ? outcome(runs.filter(r => r.role === s.role)) : "unknown"));
    const confirmed = trusted && reference.length > 0 && reference.every(status => status === "pass");
    return {
      index: c.index,
      subtask: c.subtask,
      observed: !!runs,
      valid,
      confirmed,
      falseRejections: trusted
        ? solutions.filter(s => runs.some(r => r.role === s.role && r.verdict === "score" && r.score < 100)).length
        : valid && answer?.verdict === "score" && answer.score < 100
          ? 1
          : 0,
      cells: targets.map(t =>
        confirmed
          ? outcome(
              runs.filter(r => r.role === t.role),
              t
            )
          : ("unknown" as Cell)
      )
    };
  });
  const targetsReport = targets.map(({ family, subtasks: applies }, index) => {
    const applicable = rows.filter(r => applies.includes(r.subtask));
    const detected = applicable.filter(r => r.cells[index] === "kill").map(r => r.index);
    const invalid = applicable.filter(r => r.cells[index] === "invalid").length;
    const unknown = applicable.filter(r => r.cells[index] === "unknown").length;
    return { family, applicable: applicable.length, tested: applicable.length - unknown, unknown, invalid, detected };
  });
  const covered = subtasks.map(id => {
    const entries = cases.filter(c => c.subtask === id);
    return {
      id,
      cases: entries.length,
      distinct: new Set(entries.map(c => c.input.sha256)).size,
      legal: rows.filter(r => r.subtask === id && r.valid).length,
      confirmed: rows.filter(r => r.subtask === id && r.confirmed).length
    };
  });
  const detected = new Set(targetsReport.filter(r => r.detected.length && !r.invalid).map(r => r.family));
  return {
    cases: cases.length,
    members: members.size,
    distinct: new Set(cases.map(c => c.input.sha256)).size,
    unknown: rows.filter(r => !r.observed).length,
    illegal: rows.filter(r => r.observed && !r.valid).length,
    falseRejections: rows.reduce((n, r) => n + r.falseRejections, 0),
    confirmed: rows.filter(r => r.confirmed).length,
    subtasks: covered,
    targets: targetsReport,
    families: [...detected]
  };
}

export function inspectPackage(
  scope: ControlScope,
  pack: PackageReview,
  evidence: ControlEvidence[],
  purpose: "existing" | "proposed" = "existing"
) {
  if (purpose !== "existing" && purpose !== "proposed") throw unproven();
  const report = measurements(scope, pack, evidence, purpose);
  const missing: string[] = [];
  if (!pack.solutions.some(s => s.role === "std")) missing.push("reference");
  if (!pack.solutions.some(s => s.role !== "std")) missing.push("alternative");
  if (!pack.targets.length) missing.push("targets");
  if (report.targets.some(t => t.invalid || t.unknown || !t.detected.length)) missing.push("witnesses");
  if (report.subtasks.some(s => s.cases === 0)) missing.push("subtasks");
  if (report.illegal || report.unknown) missing.push("legality");
  if (report.confirmed !== report.members) missing.push("agreement");
  if (report.distinct !== report.cases) missing.push("distinct");
  return { version: 1 as const, ...report, missing };
}

type Detection = { applicable: number; unknown: number; invalid: number; detected: number[] };
export function packageChanges(
  existing: Member[],
  proposed: Member[],
  priorTargets: Detection[],
  newTargets: Detection[]
) {
  const prior = new Map(existing.map(c => [c.index, member(c)]));
  const byIndex = new Map(proposed.map(c => [c.index, member(c)]));
  // Match unchanged positions first and then the remaining multiset.
  // Reordering an existing pair does not strengthen the package.
  for (const [index, id] of prior)
    if (byIndex.get(index) === id) {
      prior.delete(index);
      byIndex.delete(index);
    }
  const unmatched = new Map<string, number[]>();
  for (const [index, id] of prior) {
    if (!unmatched.has(id)) unmatched.set(id, []);
    unmatched.get(id).push(index);
  }
  for (const [index, id] of byIndex) {
    const moved = unmatched.get(id)?.pop();
    if (moved !== undefined) {
      prior.delete(moved);
      byIndex.delete(index);
    }
  }
  const changed = (kills: boolean) =>
    newTargets.flatMap((row, i) => {
      const old = priorTargets[i];
      const a = kills ? old : row;
      const b = kills ? row : old;
      return a.applicable && !a.unknown && !a.invalid && !a.detected.length && !b.invalid && b.detected.length
        ? [i + 1]
        : [];
    });
  return {
    added: [...byIndex.keys()].filter(index => !prior.has(index)),
    removed: [...prior.keys()].filter(index => !byIndex.has(index)),
    replaced: [...byIndex.keys()].filter(index => prior.has(index)),
    newlyDetected: changed(true),
    lost: changed(false)
  };
}

export function comparePackages(
  scope: ControlScope,
  pack: PackageReview,
  original: ControlEvidence[],
  proposed: Member[],
  next: ControlEvidence[]
) {
  const before = inspectPackage(scope, pack, original);
  const after = inspectPackage(scope, { ...pack, cases: proposed }, next, "proposed");
  return { before, after, ...packageChanges(pack.cases, proposed, before.targets, after.targets) };
}

// Offline measurement only. This value must never enter a task or a session.
export function evaluateBank(scope: ControlScope, pack: PackageReview, evidence: ControlEvidence[]) {
  const report = measurements(scope, pack, evidence, "bank");
  return {
    evaluated: report.targets.filter(t => t.applicable && !t.unknown && !t.invalid).length,
    detected: report.targets.filter(t => t.detected.length && !t.unknown && !t.invalid).length,
    inconclusive: report.targets.filter(t => !t.applicable || t.unknown || t.invalid).length,
    falseRejections: report.falseRejections,
    valid:
      report.confirmed === report.members &&
      !!report.members &&
      !!report.targets.length &&
      report.targets.every(t => t.applicable && !t.unknown && !t.invalid)
  };
}
