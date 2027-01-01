import type { AiDataset, AiPurpose } from "./ai-dataset";
import { AI_PROGRAM_ROLE, type AiBuildInputs, type AiBuildItem } from "./ai-build";
import { aiContractDigest } from "./ai-profile";

import { validDomain, type AiFiniteDomain } from "./ai-domain";

export interface AiDevelopmentInput {
  subtask: number;
  input: string;
}

export const AI_DEVELOPMENT_BYTES = 512 * 1024;

function validDevelopment(inputs?: AiDevelopmentInput[]) {
  return (
    inputs === undefined ||
    (Array.isArray(inputs) &&
      inputs.length <= 1000 &&
      inputs.every(
        row =>
          row &&
          Object.keys(row).length === 2 &&
          Number.isSafeInteger(row.subtask) &&
          row.subtask > 0 &&
          row.subtask <= 1000 &&
          typeof row.input === "string" &&
          Buffer.byteLength(row.input) <= 4096
      ) &&
      new Set(inputs.map(row => `${row.subtask}:${row.input}`)).size === inputs.length &&
      Buffer.byteLength(JSON.stringify(inputs)) <= AI_DEVELOPMENT_BYTES)
  );
}

export interface AiVerificationPolicy {
  version: 1;
  developmentCases?: number;
  official?: 1;
  /** Include the reference meaning on successful custom and floating target comparisons. */
  targetMeanings?: 1;
  officialBasis?: string;
  /** SHA-256 of the mathematical task, including its public interface. */
  task: string;
  /** Earlier development inputs forbidden in the independent cohort. */
  exclude?: string[];
  /** Private starting points only. These must be validated again on collision. */
  development?: AiDevelopmentInput[];
  /** First subtask with a known small counterexample per target, or zero. Search order only. */
  smallFailures?: number[];
  exhaustive?: AiFiniteDomain[];
  /** Only a single, automatic correctness predicate can consume a kept success. */
  repair?: true;
  files?: Partial<Record<"input" | "actual" | "expected", string>>;
}

export type AiCheckPhase =
  | "sample"
  | "independent"
  | "differential"
  | "boundary"
  | "holdout"
  | "search"
  | "exhaustive"
  | "repair"
  | "domain"
  | "diagnostic"
  | "contention"
  | "confirmation";

export type AiCheckBasis = "official_sample" | "reference_output" | "candidate_oracle" | "checker_probe";

export interface AiCheck {
  subtask?: number;
  phase: AiCheckPhase;
  trial?: number;
  draw?: { purpose: AiPurpose; ordinal: number; repeat: 0 | 1 };
  role: string;
  input: string;
  size: number;
  args: string[];
  /** For a comparison the role identifies the producer, and output is the actual digest. */
  output?: string;
  /** Comparator-normalized output for challenge diversity. Never a cache or proof identity. */
  answerDigest?: string;
  /** Reference meaning for successful floating and custom small checks. */
  expectedMeaning?: string;
  expected?: string;
  basis?: AiCheckBasis;
  score?: number;
  outcome: "pass" | "WA" | "RE" | "TLE" | "MLE" | "failed" | "unknown";
  timeMs?: number;
  memoryBytes?: number;
  inProcess?: true;
  /** Point directly to the original fresh observation, never to another use. */
  origin?: { attempt: string; ordinal: number };
}

export interface AiPreparationCounts {
  copies: number;
  bytes: number;
  builds: number;
  inputs: number;
  comparisons: number;
}

export interface AiVerificationReport {
  version: 1;
  checks: AiCheck[];
  discovery?: AiFiniteDomain;
  development?: AiDevelopmentInput[];
  preparation?: AiPreparationCounts;
}

const hash = (s: unknown): s is string => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
const uuid = (s: unknown): s is string =>
  typeof s === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(s);
const count = (n: number, max: number) => Number.isSafeInteger(n) && n >= 0 && n <= max;
export const AI_CHECK_LIMIT = 100000;
function validPreparation(counts: AiPreparationCounts) {
  return (
    counts &&
    Object.keys(counts).length === 5 &&
    count(counts.bytes, Number.MAX_SAFE_INTEGER) &&
    [counts.builds, counts.inputs, counts.comparisons].every(n => count(n, AI_CHECK_LIMIT * 4)) &&
    counts.copies === counts.builds + counts.inputs + counts.comparisons
  );
}

const phases = new Set([
  "sample",
  "independent",
  "differential",
  "boundary",
  "holdout",
  "search",
  "exhaustive",
  "repair",
  "domain",
  "diagnostic",
  "contention",
  "confirmation"
]);
const outcomes = new Set(["pass", "WA", "RE", "TLE", "MLE", "failed", "unknown"]);
const bases = new Set(["official_sample", "reference_output", "candidate_oracle", "checker_probe"]);

export function validVerificationPolicy(value: AiVerificationPolicy, confirmed: string[] = []) {
  return (
    value?.version === 1 &&
    (value.targetMeanings === undefined || (value.targetMeanings === 1 && value.official === 1)) &&
    (value.official === undefined
      ? value.officialBasis === undefined
      : value.official === 1 && hash(value.officialBasis)) &&
    (value.developmentCases === undefined || (count(value.developmentCases, 64) && value.developmentCases >= 16)) &&
    hash(value.task) &&
    validDevelopment(value.development) &&
    (value.smallFailures === undefined ||
      (Array.isArray(value.smallFailures) &&
        value.smallFailures.length <= 4 &&
        value.smallFailures.every(n => count(n, 1000)))) &&
    (value.repair === undefined || value.repair === true) &&
    (value.files === undefined ||
      (!!value.files &&
        typeof value.files === "object" &&
        Object.entries(value.files).every(
          ([key, digest]) => ["input", "expected", "actual"].includes(key) && hash(digest)
        ))) &&
    (value.exclude === undefined ||
      (Array.isArray(value.exclude) && value.exclude.length <= 100000 && value.exclude.every(hash))) &&
    Array.isArray(confirmed) &&
    confirmed.length <= 4096 &&
    confirmed.every(uuid) &&
    (value.exhaustive === undefined ||
      (Array.isArray(value.exhaustive) &&
        value.exhaustive.length <= 1000 &&
        value.exhaustive.every(validDomain) &&
        new Set(value.exhaustive.map(d => d.subtask)).size === value.exhaustive.length))
  );
}

const fields = new Set([
  "role",
  "draw",
  "trial",
  "subtask",
  "phase",
  "input",
  "args",
  "size",
  "output",
  "answerDigest",
  "expectedMeaning",
  "expected",
  "basis",
  "score",
  "outcome",
  "timeMs",
  "memoryBytes",
  "inProcess",
  "origin"
]);
export function validVerificationReport(value: AiVerificationReport) {
  return (
    value?.version === 1 &&
    Object.keys(value).every(key => ["version", "checks", "discovery", "development", "preparation"].includes(key)) &&
    validDevelopment(value.development) &&
    (value.preparation === undefined || validPreparation(value.preparation)) &&
    (value.discovery === undefined || (validDomain(value.discovery) && !!value.discovery.proof)) &&
    Array.isArray(value.checks) &&
    value.checks.length <= AI_CHECK_LIMIT &&
    value.checks.every(
      item =>
        item &&
        Object.keys(item).every(key => fields.has(key)) &&
        phases.has(item.phase) &&
        (item.subtask === undefined || (count(item.subtask, 1000) && item.subtask > 0)) &&
        (item.trial === undefined || (item.phase === "confirmation" && (item.trial === 1 || item.trial === 2))) &&
        (item.draw === undefined ||
          (item.draw &&
            Object.keys(item.draw).length === 3 &&
            ["development", "qualification", "holdout", "final", "search"].includes(item.draw.purpose) &&
            count(item.draw.ordinal, 7) &&
            count(item.draw.repeat, 1))) &&
        outcomes.has(item.outcome) &&
        (item.score === undefined ||
          (!!item.basis &&
            Number.isFinite(item.score) &&
            item.score >= 0 &&
            item.score < 100 &&
            item.outcome === (item.score === 0 ? "WA" : "failed"))) &&
        typeof item.role === "string" &&
        AI_PROGRAM_ROLE.test(item.role) &&
        (item.expectedMeaning === undefined ||
          (!!item.answerDigest && item.outcome === "pass" && hash(item.expectedMeaning))) &&
        (item.answerDigest === undefined ||
          (!!item.basis && item.role.startsWith("quality-challenge-") && hash(item.answerDigest))) &&
        hash(item.input) &&
        count(item.size, 256 * 1024 * 1024) &&
        Array.isArray(item.args) &&
        item.args.length <= 3 &&
        item.args.every(s => typeof s === "string" && s.length <= 128) &&
        (item.output === undefined ? item.outcome !== "pass" : hash(item.output)) &&
        (item.basis === undefined
          ? item.expected === undefined
          : bases.has(item.basis) && hash(item.expected) && hash(item.output)) &&
        (item.timeMs === undefined || (Number.isFinite(item.timeMs) && item.timeMs >= 0 && item.timeMs <= 1e9)) &&
        (item.memoryBytes === undefined || count(item.memoryBytes, Number.MAX_SAFE_INTEGER)) &&
        (item.inProcess === undefined ||
          (item.inProcess === true &&
            !!item.basis &&
            !item.origin &&
            item.timeMs == null &&
            item.memoryBytes == null)) &&
        (item.origin === undefined ||
          (item.outcome === "pass" &&
            uuid(item.origin?.attempt) &&
            Object.keys(item.origin).length === 2 &&
            count(item.origin.ordinal, AI_CHECK_LIMIT - 1) &&
            item.timeMs === undefined &&
            item.memoryBytes === undefined))
    )
  );
}

export interface AiCheckRequest extends AiBuildInputs {
  dataset?: AiDataset;
  problemType?: string;
  checker?: unknown;
  verification?: AiVerificationPolicy;
  confirmedAttempts?: string[];
}

export function executable(item: AiBuildItem | undefined) {
  if (!item?.binary) throw new Error("Unproven executable");
  return aiContractDigest({ key: item.key, binary: item.binary });
}

/** The build key binds profile, runtime, compiler, protocol and dependencies. A
 * comparison additionally depends on both producers and the exact decision rule. */
export function checkSubject(
  request: AiCheckRequest,
  builds: ReadonlyMap<string, AiBuildItem>,
  item: Pick<AiCheck, "role" | "input" | "size" | "args" | "expected" | "basis" | "output" | "draw" | "subtask">
) {
  if (!request.verification) throw new Error("Missing verification policy");
  const { role, input, size, args, expected, output, basis } = item;
  const checker = builds.get("checker");
  const reference = basis === "reference_output" ? "std" : basis === "candidate_oracle" ? "quality-oracle" : undefined;
  return {
    version: 1,
    task: request.verification.task,
    interface: aiContractDigest({ type: request.problemType, contract: request.taskContract }),
    kind: basis ? "comparison" : "run",
    role,
    program: executable(builds.get(role)),
    ...(item.subtask && { subtask: item.subtask, limits: request.profiles?.subtaskLimits?.[item.subtask - 1] }),
    ...(item.draw && { dataset: request.dataset, purpose: item.draw.purpose, ordinal: item.draw.ordinal }),
    input,
    size,
    args,
    ...(basis && {
      expected,
      actual: output,
      basis,
      reference: reference ? executable(builds.get(reference)) : null,
      comparator: checker
        ? { helper: executable(checker) }
        : { builtin: request.checker || { type: "lines", caseSensitive: true } }
    })
  };
}

export function permitsReuse(item: Pick<AiCheck, "phase" | "role">) {
  return (
    ["sample", "boundary", "differential", "repair", "exhaustive"].includes(item.phase) &&
    !["make", "quality-small-make", "interactor", "manager", "checker"].includes(item.role)
  );
}
