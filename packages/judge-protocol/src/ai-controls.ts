import { aiContractDigest, parseAiExecutionProfiles, type AiExecutionProfiles } from "./ai-profile";
import { aiProfileRole } from "./ai-build";

// Expected labels and defect families stay with the independent evaluator.
// All payloads are canonical base64, including malformed binary inputs.
export type ControlItem =
  | { kind: "validator"; subtask: number; input: string }
  | { kind: "checker"; subtask: number; input: string; answer: string; actual: string }
  | { kind: "case"; subtask: number; input: string; answer: string; reference?: true };

export interface ControlPlan {
  version: 1;
  basis: string;
  items: ControlItem[];
  programs: { role: string; source: string; subtasks: number[] }[];
}

export interface ControlRequest {
  operation: "controls";
  jobId: string;
  problemType: "Traditional";
  profiles: AiExecutionProfiles;
  buildReceipts: { version: 1 };
  controls: ControlPlan;
  cases: [];
  validatorCode?: string;
  checkerCode?: string;
  checker?: unknown;
}

export const CONTROL_WALL_MS = 300000;
export const CONTROL_BYTES = 6 * 1024 * 1024;
export const CONTROL_ITEMS = 256;

export function controlPrograms(request: ControlRequest): [string, string][] {
  const entries: [string, string][] = [];
  if (request.validatorCode) entries.push(["validator", request.validatorCode]);
  if (request.checkerCode) entries.push(["checker", request.checkerCode]);
  for (const { role, source } of request.controls.programs) entries.push([role, source]);
  return entries;
}

function bytes(value: string) {
  return (
    typeof value === "string" &&
    value.length <= CONTROL_BYTES &&
    Buffer.from(value, "base64").toString("base64") === value
  );
}
const subtask = (n: number) => Number.isSafeInteger(n) && n > 0 && n <= 1000;
const code = (s: string) => typeof s === "string" && s.trim().length > 0 && Buffer.byteLength(s) <= 262144;
function comparison(value: unknown) {
  const c = value as { type: string; caseSensitive?: boolean; precision?: number };
  return (
    c &&
    ((["tokens", "lines"].includes(c.type) && typeof c.caseSensitive === "boolean" && Object.keys(c).length === 2) ||
      (["binary", "integers"].includes(c.type) && Object.keys(c).length === 1) ||
      (c.type === "floats" &&
        Number.isSafeInteger(c.precision) &&
        Number(c.precision) > 0 &&
        Object.keys(c).length === 2))
  );
}
const allowed = new Set([
  "operation",
  "operationKey",
  "jobId",
  "problemType",
  "requiredQualityPolicy",
  "requiredReceiptVersion",
  "cases",
  "profiles",
  "buildReceipts",
  "controls",
  "validatorCode",
  "checkerCode",
  "checker"
]);
export function validControls(request: ControlRequest) {
  const plan = request?.controls;
  const profiles = parseAiExecutionProfiles(request?.profiles);
  if (
    !profiles ||
    request.operation !== "controls" ||
    request.problemType !== "Traditional" ||
    request.buildReceipts?.version !== 1 ||
    Object.keys(request.buildReceipts).length !== 1 ||
    !Array.isArray(request.cases) ||
    request.cases.length ||
    Object.keys(request).some(key => !allowed.has(key)) ||
    plan?.version !== 1 ||
    Object.keys(plan).length !== 4 ||
    !/^[a-f0-9]{64}$/.test(plan.basis) ||
    !Array.isArray(plan.items) ||
    !plan.items.length ||
    plan.items.length > CONTROL_ITEMS ||
    !Array.isArray(plan.programs) ||
    plan.programs.length > 8 ||
    Buffer.byteLength(JSON.stringify(plan)) > CONTROL_BYTES ||
    (!request.validatorCode && !request.checkerCode) ||
    (request.checker !== undefined && !comparison(request.checker)) ||
    (request.validatorCode !== undefined && !code(request.validatorCode)) ||
    (request.checkerCode !== undefined && (!code(request.checkerCode) || request.checker !== undefined))
  )
    return false;
  if (
    !plan.programs.every(
      p =>
        p &&
        Object.keys(p).length === 3 &&
        typeof p.role === "string" &&
        /^(std|quality-alt-[0-2]|quality-challenge-[0-3])$/.test(p.role) &&
        code(p.source) &&
        Array.isArray(p.subtasks) &&
        p.subtasks.length > 0 &&
        p.subtasks.length <= 1000 &&
        p.subtasks.every(subtask) &&
        new Set(p.subtasks).size === p.subtasks.length &&
        plan.items.some(item => item?.kind === "case" && p.subtasks.includes(item.subtask))
    ) ||
    new Set(plan.programs.map(p => p.role)).size !== plan.programs.length ||
    controlPrograms(request).some(([role]) => !profiles.roles[aiProfileRole(role)])
  )
    return false;
  if (
    !plan.items.every(item => {
      if (!item || !subtask(item.subtask) || !bytes(item.input)) return false;
      const keys = Object.keys(item).length;
      if (item.kind === "validator") return !!request.validatorCode && keys === 3;
      if (!bytes(item.answer) || (!request.checkerCode && !request.checker)) return false;
      if (item.kind === "checker") return keys === 5 && bytes(item.actual);
      return (
        item.kind === "case" &&
        (keys === 4
          ? item.reference === undefined
          : keys === 5 &&
            item.reference === true &&
            item.answer === "" &&
            plan.programs.some(p => p.role === "std" && p.subtasks.includes(item.subtask))) &&
        !!request.validatorCode &&
        plan.programs.some(p => p.subtasks.includes(item.subtask))
      );
    })
  )
    return false;
  return new Set(plan.items.map(item => aiContractDigest(item))).size === plan.items.length;
}

export type ControlRun = { role: string; timeMs: number | null; memoryBytes: number | null } & (
  | { verdict: "accept" | "reject" }
  | { verdict: "score"; score: number }
  | { verdict: "TLE" | "MLE" | "RE"; trial: number }
);
export interface ControlReport {
  version: 1;
  basis: string;
  rows: { index: number; runs: ControlRun[] }[];
}

export function validControlReport(request: ControlRequest, report: ControlReport) {
  if (
    !validControls(request) ||
    report?.version !== 1 ||
    report.basis !== aiContractDigest(request.controls) ||
    Object.keys(report).length !== 3 ||
    !Array.isArray(report.rows) ||
    report.rows.length !== request.controls.items.length
  )
    return false;
  return report.rows.every((row, index) => {
    const item = request.controls.items[index];
    if (
      !row ||
      row.index !== index ||
      Object.keys(row).length !== 2 ||
      !Array.isArray(row.runs) ||
      row.runs.length > 26 ||
      !row.runs.every(
        r =>
          r &&
          typeof r.role === "string" &&
          Object.keys(r).length === (r.verdict === "accept" || r.verdict === "reject" ? 4 : 5) &&
          (r.role === "checker" && !request.checkerCode
            ? r.timeMs === null && r.memoryBytes === null
            : typeof r.timeMs === "number" &&
              Number.isFinite(r.timeMs) &&
              r.timeMs >= 0 &&
              r.timeMs <= 1e9 &&
              typeof r.memoryBytes === "number" &&
              Number.isSafeInteger(r.memoryBytes) &&
              r.memoryBytes >= 0) &&
          (r.verdict === "score"
            ? Number.isFinite(r.score) && r.score >= 0 && r.score <= 100
            : ["accept", "reject", "TLE", "MLE", "RE"].includes(r.verdict))
      )
    )
      return false;
    let i = 0;
    if (item.kind !== "checker") {
      const v = row.runs[i++];
      if (v?.role !== "validator" || !["accept", "reject"].includes(v.verdict)) return false;
      if (item.kind === "validator" || v.verdict === "reject") return row.runs.length === i;
    }
    const check = row.runs[i++];
    if (check?.role !== "checker" || check.verdict !== "score") return false;
    if (item.kind === "case" && check.score === 100) {
      for (const program of request.controls.programs) {
        if (!program.subtasks.includes(item.subtask)) continue;
        const run = row.runs[i++];
        if (run?.role !== program.role || !["score", "TLE", "MLE", "RE"].includes(run.verdict)) return false;
        if ("trial" in run && run.trial !== 0) return false;
        if (run.verdict === "RE" && run.trial !== 0) return false;
        if (run.verdict === "TLE" || run.verdict === "MLE") {
          if (run.trial !== 0) return false;
          for (let repeat = 0; repeat < 2; repeat++) {
            const next = row.runs[i++];
            if (next?.role !== run.role || next.verdict !== run.verdict || next.trial !== repeat + 1) return false;
          }
        }
      }
    }
    return i === row.runs.length;
  });
}
