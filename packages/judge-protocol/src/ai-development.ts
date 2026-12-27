import { aiContractDigest } from "./ai-profile";

export const developmentPrograms = [
  "std",
  "make",
  "validator",
  "checker",
  "quality-oracle",
  "quality-small-make",
  "quality-alt-0",
  "quality-challenge-0"
] as const;
export type DevelopmentProgram = (typeof developmentPrograms)[number];
const kinds = [
  "compile",
  "run_program",
  "run_samples",
  "generate_cases",
  "validate_cases",
  "differential_test",
  "stress_test",
  "replay_failure",
  "minimize_failure"
] as const;
export type DevelopmentKind = (typeof kinds)[number];
export type DevelopmentPredicate = "mismatch" | "runtime" | "time" | "memory";
export type DevelopmentCase = { input: string; expected?: string };
export interface DevelopmentPlan {
  version: 1;
  operationId: string;
  kind: DevelopmentKind;
  programs: Partial<Record<DevelopmentProgram, string>>;
  subject: DevelopmentProgram;
  cases: DevelopmentCase[];
  args: string[];
  subtask: number;
  first: number;
  count: number;
  predicate?: DevelopmentPredicate;
  limits: { cases: number; bytes: number; launches: number; wallMs: number; cpuMs: number };
}
export const developmentMax = { cases: 1000, bytes: 32 * 1024 * 1024, launches: 6000, wallMs: 600000, cpuMs: 1200000 };
export const developmentDataBytes = 256 * 1024;
export interface DevelopmentReport {
  version: 1;
  phase: "development";
  plan: string;
  status: "ok" | "failed" | "limit" | "unreproduced" | "unstable";
  counts: DevelopmentPlan["limits"] & {
    passed: number;
    distinct: number;
    comparisons: number;
    maxMs: number;
    peakBytes: number;
    medianMs: number;
    p95Ms: number;
  };
  generated: string[];
  outputs: string[];
  failure?: {
    index: number;
    verdict: DevelopmentPredicate | "invalid" | "compile" | "generator" | "oracle";
    input: string;
    expected?: string;
    actual?: string;
    diagnostic?: string;
  };
  truncated: boolean;
}

function keys(value: object, names: string) {
  return (
    !!value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).every(key => names.split(" ").includes(key))
  );
}
const integer = (n: number, min: number, max: number) => Number.isSafeInteger(n) && n >= min && n <= max;
const string = (s: string) =>
  typeof s === "string" && Buffer.byteLength(s) <= developmentDataBytes && Buffer.from(s).toString() === s;
const resources = Object.keys(developmentMax) as (keyof typeof developmentMax)[];

export function validDevelopment(p: DevelopmentPlan): boolean {
  if (
    !keys(p, "version operationId kind programs subject cases args subtask first count predicate limits") ||
    typeof p.operationId !== "string" ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(p.operationId) ||
    p.version !== 1 ||
    !kinds.includes(p.kind) ||
    !keys(p.programs, developmentPrograms.join(" ")) ||
    !developmentPrograms.includes(p.subject) ||
    !p.programs[p.subject] ||
    !Object.values(p.programs).every(s => string(s) && s.trim()) ||
    !keys(p.limits, resources.join(" ")) ||
    !resources.every(k => integer(p.limits[k], 1, developmentMax[k])) ||
    !integer(p.first, 1, 1000000) ||
    !integer(p.subtask, 1, 1000) ||
    !integer(p.count, 1, p.limits.cases) ||
    !Array.isArray(p.cases) ||
    p.cases.length > p.count ||
    !p.cases.every(
      c => keys(c, "input expected") && string(c.input) && (c.expected === undefined || string(c.expected))
    ) ||
    Buffer.byteLength(JSON.stringify(p.cases)) > developmentDataBytes ||
    !Array.isArray(p.args) ||
    p.args.length > 8 ||
    (p.kind === "stress_test" ? p.args.length !== 1 : p.args.length > 0 && p.kind !== "run_program") ||
    !p.args.every(a => typeof a === "string" && /^[a-zA-Z0-9._+-]{1,64}$/.test(a))
  )
    return false;
  const { kind, programs, cases, predicate, subject } = p;
  const witness = kind === "minimize_failure" || kind === "replay_failure";
  if (witness ? !["mismatch", "runtime", "time", "memory"].includes(predicate ?? "") : predicate !== undefined)
    return false;
  if (kind === "compile") return !cases.length;
  if (kind === "generate_cases") return ["make", "quality-small-make"].includes(subject) && !cases.length;
  if (kind === "validate_cases") return subject === "validator" && cases.length === p.count;
  if (kind === "run_program") return subject !== "checker" && cases.length === p.count;
  if (!["std", "quality-oracle", "quality-alt-0", "quality-challenge-0"].includes(subject)) return false;
  if (kind === "run_samples") return cases.length === p.count && cases.every(c => typeof c.expected === "string");
  if (witness)
    return (
      cases.length === 1 &&
      !!programs.validator &&
      (predicate !== "mismatch" ||
        (kind === "replay_failure" && cases[0].expected !== undefined) ||
        (subject !== "quality-oracle" && !!programs["quality-oracle"]))
    );
  return (
    !cases.length &&
    !!(programs.make || programs["quality-small-make"]) &&
    !!programs.validator &&
    (kind === "stress_test" || (subject !== "quality-oracle" && !!programs["quality-oracle"]))
  );
}

export function validDevelopmentReport(p: DevelopmentPlan, r: DevelopmentReport) {
  if (
    !validDevelopment(p) ||
    !keys(r, "version phase plan status counts generated outputs failure truncated") ||
    r.version !== 1 ||
    r.phase !== "development" ||
    r.plan !== aiContractDigest(p) ||
    !["ok", "failed", "limit", "unreproduced", "unstable"].includes(r.status) ||
    typeof r.truncated !== "boolean" ||
    ![r.generated, r.outputs].every(items => Array.isArray(items) && items.length <= p.count && items.every(string)) ||
    Buffer.byteLength(JSON.stringify(r)) > 2 * developmentDataBytes
  )
    return false;
  const c = r.counts;
  const f = r.failure;
  const counters = [
    ...resources,
    "passed",
    "distinct",
    "comparisons",
    "maxMs",
    "peakBytes",
    "medianMs",
    "p95Ms"
  ] as const;
  return (
    keys(c, counters.join(" ")) &&
    counters.every(k => integer(c[k], 0, Number.MAX_SAFE_INTEGER)) &&
    resources.every(k => c[k] <= p.limits[k] || (r.status === "limit" && ["wallMs", "cpuMs", "bytes"].includes(k))) &&
    c.cases <= p.count &&
    c.passed <= c.cases &&
    c.distinct <= c.cases &&
    c.comparisons <= c.cases &&
    c.medianMs <= c.p95Ms &&
    c.p95Ms <= c.maxMs &&
    (r.status !== "ok" || (p.kind === "compile" ? c.cases === 0 : c.cases === p.count && c.passed === c.cases)) &&
    (p.kind === "generate_cases" ? r.generated.length === c.passed : r.generated.length === 0) &&
    (p.kind === "run_program" || !r.outputs.length) &&
    (f
      ? r.status !== "ok" &&
        keys(f, "index verdict input expected actual diagnostic") &&
        integer(f.index, 0, p.count - 1) &&
        ["invalid", "compile", "generator", "oracle", "mismatch", "runtime", "time", "memory"].includes(f.verdict) &&
        string(f.input) &&
        [f.expected, f.actual, f.diagnostic].every(s => s === undefined || string(s))
      : r.status !== "failed")
  );
}
