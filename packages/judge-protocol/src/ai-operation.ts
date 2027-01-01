/*
 * Recoverable AI runs and their replay (review Part III, H07/W03). A completed run reports how it was made: under which
 * AI execution contract, on which runtime, and what it took from earlier attempts of the same operation instead of
 * doing it again (`AiExecutionRecord`), and the exact bytes of every case it made (`AiCorpusCase`). The backend reuses
 * a completed run only under the current contract, and publishes the record with the test data.
 *
 * A replay runs one kept failure again: the same check of the same input, a few times, with the job's programs as
 * they are now. Whether it failed the same way each time says whether the failure reproduces.
 */
import { AI_INPUT_BYTES, AI_OUTPUT_BYTES } from "./ai-transfer";
import { validGeneratorDraw, type AiGeneratorDraw } from "./ai-dataset";
import { aiCompilerDiagnostic, type CompilerInputs } from "./ai-compiler";
import { validVerificationReport, type AiVerificationReport } from "./ai-verification";
import { AI_PROGRAM_ROLE, parseAiBuildReport, type AiBuildReport } from "./ai-build";
import {
  AI_EXECUTION_STATUSES,
  AI_FAILURE_KINDS,
  AI_FAILURE_VERDICTS,
  type AiExecutionMeasure,
  type AiFailureKind,
  type AiFailureVerdict
} from "./ai-observation";

const SHA256 = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const isCount = (value: unknown, maximum = 1e9): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= maximum;
const isTime = (value: unknown): value is string =>
  typeof value === "string" && value.length <= 40 && !Number.isNaN(Date.parse(value));
const text = (value: unknown, limit: number) => (typeof value === "string" ? value.slice(0, limit) : "");

/** What a runner ran a run with: its program (SHA-256 of its sources), its sandbox image and architecture. */
export interface AiRuntimeIdentity {
  judgeProgram: string;
  sandboxImage: string;
  arch: string;
  /** Hash of Node, OS, kernel and CPU identity; absent in legacy records. */
  environment?: string;
}

export interface AiReceiptCounts {
  executions: number;
  comparisons: number;
  legality: number;
  fresh: number;
  reusedTiming: number;
}

/** A job attempt's private sample set. Keys are canonical file names, independent of local transport paths. */
export interface AiSampleSnapshot {
  id: string;
  hashes: Record<string, string>;
  /** Canonical input names whose entire pair stays independent evidence. */
  protectedInputs?: string[];
}

export function parseAiReceiptCounts(value: unknown): AiReceiptCounts | null {
  if (
    !isObject(value) ||
    !["executions", "comparisons", "legality", "fresh", "reusedTiming"].every(key => isCount(value[key]))
  )
    return null;
  return {
    executions: value.executions as number,
    comparisons: value.comparisons as number,
    legality: value.legality as number,
    fresh: value.fresh as number,
    reusedTiming: value.reusedTiming as number
  };
}

/** A parsed execution record, including legacy records without quality or receipt versions. */
export interface AiExecutionRecord {
  // The AI execution contract it was made under (AI_EXECUTION_PROTOCOL_VERSION): only a result of the current one is
  // reused
  contract: number;
  qualityPolicy?: number;
  receiptVersion?: number;
  // The physical attempt: new for each time the programs ran, also of the same judge task
  attemptId: string;
  runtime: AiRuntimeIdentity;
  startedAt: string;
  finishedAt: string;
  // Programs taken from the job's earlier builds instead of compiled again (same source, options, headers and
  // runtime), and inputs taken from an interrupted attempt of the same operation instead of generated again
  reuse: { builds: number; inputs: number };
  /** Successful run's actual cache misses, paired with reuse above. Missing on older judges. */
  work?: { freshBuilds: number; freshSeeds: number };
  receipts?: AiReceiptCounts;
  builds?: AiBuildReport;
  verification?: AiVerificationReport;
}

/** Every newly emitted record carries all three current contract versions. */
export interface CurrentAiExecutionRecord extends AiExecutionRecord {
  contract: typeof import("./index").AI_EXECUTION_PROTOCOL_VERSION;
  qualityPolicy: typeof import("./index").AI_QUALITY_POLICY_VERSION;
  receiptVersion: typeof import("./index").AI_RECEIPT_VERSION;
}

/** Compatibility parser; consumers must separately check versions before reusing a legacy record. */
export function parseAiExecutionRecord(value: unknown): AiExecutionRecord | null {
  if (!isObject(value) || !isObject(value.runtime) || !isObject(value.reuse)) return null;
  const { runtime, reuse } = value;
  if (
    !isCount(value.contract, 1000) ||
    typeof value.attemptId !== "string" ||
    !UUID.test(value.attemptId) ||
    typeof runtime.judgeProgram !== "string" ||
    !SHA256.test(runtime.judgeProgram) ||
    (runtime.environment !== undefined &&
      (typeof runtime.environment !== "string" || !SHA256.test(runtime.environment))) ||
    typeof runtime.sandboxImage !== "string" ||
    !/^[0-9a-zA-Z._-]{1,128}$/.test(runtime.sandboxImage) ||
    typeof runtime.arch !== "string" ||
    !/^[0-9a-z_]{1,16}$/.test(runtime.arch) ||
    !isTime(value.startedAt) ||
    !isTime(value.finishedAt) ||
    !isCount(reuse.builds, 1000) ||
    !isCount(reuse.inputs)
  )
    return null;
  const receipts = parseAiReceiptCounts(value.receipts);
  const verification = value.verification as AiVerificationReport;
  if (verification !== undefined && !validVerificationReport(verification)) return null;
  const builds = parseAiBuildReport(value.builds);
  if (value.builds !== undefined && !builds) return null;
  return {
    contract: value.contract,
    ...(isCount(value.qualityPolicy, 1000) ? { qualityPolicy: value.qualityPolicy } : {}),
    ...(isCount(value.receiptVersion, 1000) ? { receiptVersion: value.receiptVersion } : {}),
    attemptId: value.attemptId.toLowerCase(),
    runtime: {
      judgeProgram: runtime.judgeProgram as string,
      sandboxImage: runtime.sandboxImage,
      arch: runtime.arch,
      ...(runtime.environment ? { environment: runtime.environment as string } : {})
    },
    startedAt: value.startedAt,
    finishedAt: value.finishedAt,
    reuse: { builds: reuse.builds, inputs: reuse.inputs },
    ...(isObject(value.work) && isCount(value.work.freshBuilds, 1000) && isCount(value.work.freshSeeds)
      ? { work: { freshBuilds: value.work.freshBuilds, freshSeeds: value.work.freshSeeds } }
      : {}),
    ...(builds ? { builds } : {}),
    ...(verification && { verification }),
    ...(receipts ? { receipts } : {})
  };
}

/** Private, optional extension. Never accept an old worker's completion for an exclusion request. */
export interface AiHoldoutExclusion {
  version: 1;
  retired: string[];
}
export function validHoldoutExclusion(value: unknown): value is AiHoldoutExclusion {
  return (
    isObject(value) &&
    value.version === 1 &&
    Array.isArray(value.retired) &&
    value.retired.length > 0 &&
    value.retired.length <= 1024 &&
    value.retired.every(digest => typeof digest === "string" && SHA256.test(digest))
  );
}

/** A case a run made: its files, and whether it's the generator's case or an adversarial one that replaced it. */
export interface AiCorpusCase {
  caseOrigin?: "protected_holdout";
  // From 1: the files <index>.in and <index>.out
  index: number;
  subtask: number;
  // The case index the generator was run with; not a seed (see AiFailureObservation)
  scenarioIndex: number;
  origin: "generated" | "adversarial";
  // Seeded search. Earlier judges only searched with make and omitted this field.
  generator?: "make" | "quality-small-make";
  input: { sha256: string; size: number };
  output: { sha256: string; size: number };
}

const isFileHash = (value: unknown, limit: number): value is { sha256: string; size: number } =>
  isObject(value) && SHA256.test(String(value.sha256)) && isCount(value.size, limit);

/** A run's cases, one for each of its `count` cases in order; null if they aren't that. */
export function parseAiCorpus(value: unknown, count: number): AiCorpusCase[] | null {
  if (!Array.isArray(value) || value.length !== count) return null;
  const cases: AiCorpusCase[] = [];
  for (const [position, item] of value.entries()) {
    if (
      !isObject(item) ||
      item.index !== position + 1 ||
      !isCount(item.subtask, 1000) ||
      !isCount(item.scenarioIndex, 2147483647) ||
      !["generated", "adversarial"].includes(item.origin as string) ||
      (item.generator !== undefined &&
        (item.origin !== "adversarial" || (item.generator !== "make" && item.generator !== "quality-small-make"))) ||
      !isFileHash(item.input, AI_INPUT_BYTES) ||
      !isFileHash(item.output, AI_OUTPUT_BYTES)
    )
      return null;
    cases.push({
      index: item.index,
      subtask: item.subtask,
      scenarioIndex: item.scenarioIndex,
      // Only generated and adversarial final cases are accepted here, including from older workers.
      caseOrigin: "protected_holdout",
      origin: item.origin as AiCorpusCase["origin"],
      ...(item.generator !== undefined && { generator: item.generator as AiCorpusCase["generator"] }),
      input: { sha256: item.input.sha256, size: item.input.size },
      output: { sha256: item.output.sha256, size: item.output.size }
    });
  }
  return cases;
}

// Replay

export const AI_REPLAY_CHECKS = [
  // Compile the program again
  "compile",
  // Run the input validator on the input, with the subtask and case index it was checked with
  "validate",
  // Run a generator with the subtask and case index it was run with (it draws fresh randomness)
  "generate",
  // Run the program on the input
  "run",
  // Run the program on the input and compare its output, as the run compared it, with the kept output ("expected"),
  // with another program's output, or with itself ("self": the checker must accept it)
  "compare",
  // Run the checker on the kept input, output and compared output
  "checker"
] as const;
export type AiReplayCheck = (typeof AI_REPLAY_CHECKS)[number];

export const AI_REPLAY_LIMITS = Object.freeze({
  // Runs of one replay, and programs it compiles
  repeat: 3,
  programs: 4
});

/** What a replay runs, as the backend sends it with operation "replay". */
export interface AiReplayRequest {
  check: AiReplayCheck;
  // The program whose failure is replayed
  role: string;
  // "compare": what its output is compared with
  against?: "expected" | "self" | string;
  // "checker": whether the checker must reject the output (the run's malformed probe) or just give a verdict
  expect?: "reject" | "verdict";
  // "validate" and "generate": the arguments the program was run with
  subtask?: number;
  caseIndex?: number;
  generatorDraw?: AiGeneratorDraw;
  // The kept files, by their names among the request's files
  files: { input?: string; expected?: string; actual?: string };
  repeat: number;
  // The sources of the programs it runs, by role
  programs: Record<string, string>;
}

const REPLAY_FILE = /^replay\.(?:input|expected|actual)$/;

// The output the differential check gives a custom checker, which it must reject: a failure with it as its output is
// replayed as a checker that must reject it
export const AI_MALFORMED_OUTPUT = "\0LLMOJ_INVALID_OUTPUT_!@#\xff\n";

/** Checks a replay request field by field; returns why it isn't valid, or null. */
export function aiReplayRequestError(value: unknown): string | null {
  if (!isObject(value)) return "Invalid replay";
  const { check, role, against, expect, files, programs } = value;
  if (!(AI_REPLAY_CHECKS as readonly unknown[]).includes(check)) return "Invalid replay check";
  if (typeof role !== "string" || !AI_PROGRAM_ROLE.test(role)) return "Invalid replay program";
  if (!isCount(value.repeat, AI_REPLAY_LIMITS.repeat) || (value.repeat as number) < 1) return "Invalid replay count";
  if (!isObject(programs) || !Object.keys(programs).length || Object.keys(programs).length > AI_REPLAY_LIMITS.programs)
    return "Invalid replay programs";
  for (const [name, source] of Object.entries(programs))
    if (!AI_PROGRAM_ROLE.test(name) || typeof source !== "string" || source.length > 512 * 1024)
      return "Invalid replay program source";
  if (
    !isObject(files) ||
    Object.entries(files).some(
      ([name, file]) =>
        !["input", "expected", "actual"].includes(name) || typeof file !== "string" || !REPLAY_FILE.test(file)
    )
  )
    return "Invalid replay files";
  const needs: Record<AiReplayCheck, string[]> = {
    compile: [role],
    validate: ["validator"],
    generate: [role],
    run: [role],
    compare: [role],
    checker: ["checker"]
  };
  if (needs[check as AiReplayCheck].some(name => typeof programs[name] !== "string"))
    return "A replayed program is missing";
  if (check === "compare") {
    if (against !== "expected" && against !== "self" && (typeof against !== "string" || !AI_PROGRAM_ROLE.test(against)))
      return "Invalid replay comparison";
    if (
      against === "expected" ? !files.expected : against !== "self" && typeof programs[against as string] !== "string"
    )
      return "The compared output is missing";
  }
  if (check === "checker" && (!files.actual || !files.expected || !["reject", "verdict"].includes(expect as string)))
    return "Invalid checker replay";
  if (["validate", "run", "compare", "checker"].includes(check as string) && !files.input)
    return "The replayed input is missing";
  if (
    ["validate", "generate"].includes(check as string) &&
    (!isCount(value.subtask, 1000) || !isCount(value.caseIndex, 2147483647))
  )
    return "Invalid replay arguments";
  if (value.generatorDraw !== undefined && (check !== "generate" || !validGeneratorDraw(value.generatorDraw, role)))
    return "Invalid generator draw";
  return null;
}

/** One run of a replay: whether the check failed again, and how. */
export interface AiReplayRun {
  outcome: "failed" | "passed";
  kind?: AiFailureKind;
  verdict?: AiFailureVerdict;
  summary: string;
  execution?: AiExecutionMeasure;
}

export const AI_REPLAY_OUTCOMES = [
  // Every run failed as the kept failure did
  "reproduced",
  // No run failed
  "not_reproduced",
  // Some runs failed and some didn't, or they failed in different ways
  "unstable",
  // Every run failed, all in the same other way
  "different"
] as const;
export type AiReplayOutcome = (typeof AI_REPLAY_OUTCOMES)[number];

/** Whether a replay's runs reproduced a failure of `kind`. */
export function aiReplayOutcome(kind: AiFailureKind, runs: AiReplayRun[]): AiReplayOutcome {
  const failed = runs.filter(run => run.outcome === "failed");
  if (!failed.length) return "not_reproduced";
  if (failed.length < runs.length) return "unstable";
  if (failed.every(run => run.kind === kind)) return "reproduced";
  return failed.every(run => run.kind === failed[0].kind) ? "different" : "unstable";
}

function parseMeasure(value: unknown): AiExecutionMeasure | undefined {
  if (!isObject(value) || !(AI_EXECUTION_STATUSES as readonly unknown[]).includes(value.status)) return undefined;
  const measure: AiExecutionMeasure = { status: value.status as AiExecutionMeasure["status"] };
  if (value.timing === "fresh" || value.timing === "reused") measure.timing = value.timing;
  if (Number.isSafeInteger(value.exitCode)) measure.exitCode = value.exitCode as number;
  if (value.termination === "exited" || value.termination === "signaled") measure.termination = value.termination;
  for (const key of ["timeMs", "memoryBytes", "timeLimitMs", "memoryLimitBytes"] as const)
    if (typeof value[key] === "number" && Number.isFinite(value[key]) && (value[key] as number) >= 0)
      measure[key] = value[key] as number;
  return measure;
}

/** A replay's runs as a runner reports them, checked field by field; null if they aren't `repeat` valid runs. */
export function parseAiReplayRuns(value: unknown, repeat: number, compiler?: CompilerInputs): AiReplayRun[] | null {
  if (!Array.isArray(value) || value.length !== repeat) return null;
  const runs: AiReplayRun[] = [];
  for (const item of value) {
    if (!isObject(item) || !["failed", "passed"].includes(item.outcome as string)) return null;
    if (item.kind !== undefined && !(AI_FAILURE_KINDS as readonly unknown[]).includes(item.kind)) return null;
    if (item.verdict !== undefined && !(AI_FAILURE_VERDICTS as readonly unknown[]).includes(item.verdict)) return null;
    const execution = parseMeasure(item.execution);
    const summary = text(item.summary, 2000);
    runs.push({
      outcome: item.outcome as AiReplayRun["outcome"],
      ...(item.outcome === "failed" ? { kind: (item.kind as AiFailureKind) || "unclassified" } : {}),
      ...(item.verdict ? { verdict: item.verdict as AiFailureVerdict } : {}),
      summary: compiler && summary ? aiCompilerDiagnostic(summary, compiler).slice(0, 2000) : summary,
      ...(execution ? { execution } : {})
    });
  }
  return runs;
}
