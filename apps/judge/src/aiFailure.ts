/*
 * What an AI run's failure knows about itself (review Part III, H01). Each place a failure passes through adds what it
 * knows: the sandbox run its program, verdict and measurements, a comparison the data compared, the quality checks
 * the role of the program checked and the case. The runner then keeps it, with its evidence, before it cleans up
 * (see aiEvidence.ts). Pure: the quality checks' tests load it without the judge.
 */
import { AsyncLocalStorage } from "async_hooks";

import type {
  AiArtifactClassification,
  AiArtifactRole,
  AiCaseOrigin,
  AiExecutionMeasure,
  AiGeneratorDraw,
  AiExpectedBasis,
  AiFailureKind,
  AiFailureVerdict
} from "@libreoj/judge-protocol";

// In memory, or a file that exists until the failure is kept
export type EvidenceData = Buffer | { path: string };

export interface FailureDetails {
  kind?: AiFailureKind;
  phase?: string;
  role?: string;
  candidate?: string;
  subject?: string;
  subtask?: number;
  scenarioIndex?: number;
  generator?: "make" | "quality-small-make";
  generatorDraw?: AiGeneratorDraw;
  score?: number;
  verdict?: AiFailureVerdict;
  expectedBasis?: AiExpectedBasis;
  execution?: AiExecutionMeasure;
  selfEval?: true;
  search?: { attempts: number; budget: number; stoppedBy: "budget" | "capacity" };
  relation?: "small_counterexample";
  // All derivatives, including compiler/checker diagnostics, inherit the case boundary.
  caseOrigin?: AiCaseOrigin;
  classification?: AiArtifactClassification;
  data?: Partial<Record<AiArtifactRole, EvidenceData>>;
  // Observations that didn't end the run but explain it, e.g. small counterexamples of challenges that survived
  related?: FailureDetails[];
}

// A sibling stopped this launch. It has no verdict or failure evidence.
export class NotStarted extends Error {}

const DETAILS = "aiFailureDetails";

// `base` with the fields `over` sets
function merge(base: FailureDetails, over: FailureDetails): FailureDetails {
  const merged: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(over)) if (value !== undefined) merged[key] = value;
  if (base.caseOrigin && over.caseOrigin && base.caseOrigin !== over.caseOrigin)
    merged.caseOrigin = [base.caseOrigin, over.caseOrigin].includes("protected_holdout")
      ? "protected_holdout"
      : "unknown";
  // The private generator invocation has no evidence bytes, even when an
  // outer handler adds its own context to the failure.
  if (merged.generatorDraw) delete merged.data;
  else if (base.data || over.data) merged.data = { ...base.data, ...over.data };
  return merged as FailureDetails;
}

export function detailsOf(error: unknown): FailureDetails | undefined {
  return error && typeof error === "object" ? (error as Record<string, FailureDetails>)[DETAILS] : undefined;
}

/**
 * Adds what's known here to a failure, without replacing what a place closer to it already said: the sandbox knows
 * better than its caller which program failed.
 */
export function describe<T>(error: T, details: FailureDetails): T {
  if (!error || typeof error !== "object" || error instanceof NotStarted) return error;
  (error as Record<string, FailureDetails>)[DETAILS] = merge(details, detailsOf(error) || {});
  return error;
}

/** A new failure that replaces `cause` (e.g. "this challenge isn't valid"), with its evidence and `details` on top. */
export function reclassify<T extends Error>(error: T, cause: unknown, details: FailureDetails): T {
  if (cause instanceof NotStarted) throw cause;
  (error as unknown as Record<string, FailureDetails>)[DETAILS] = merge(detailsOf(cause) || {}, details);
  return error;
}

/** Runs `work`, adding `details` to its failure. */
// A batch may run different groups concurrently. Nested checks inherit the outer case
// even when a comparison adds only the role or expected output to the failure context.
const currentGroup = new AsyncLocalStorage<number>();
export const runningSubtask = () => currentGroup.getStore();
export async function within<T>(details: FailureDetails, work: () => Promise<T>): Promise<T> {
  try {
    return await (details.subtask === undefined ? work() : currentGroup.run(details.subtask, work));
  } catch (error) {
    throw describe(error, details);
  }
}

// Never log arbitrary exception text. It may include source, program output or case values.
const runnerDiagnostics = new Set([
  "A grader requires Communication",
  "A replay requires execution profiles",
  "A retired case cannot supply exhaustive coverage",
  "AI generation queue is full",
  "AI_CAPABILITY_UNSUPPORTED",
  "Communication manager source is required",
  "Evidence isn't a regular file",
  "Expected 5–1000 test cases",
  "Generated data exceeds the 32 MiB input, 16 MiB output or 8 GiB job limit",
  "Generated data exceeds the 16 MiB/file or 8 GiB/job limit",
  "Incomplete finite domain",
  "Incomplete protocol session",
  "Independent replacement unavailable",
  "Insufficient disk space for adversarial case replacement",
  "Insufficient disk space: generation reserves 2 GiB for the server",
  "Insufficient space for sample validation",
  "Interactor source is required",
  "Invalid AI generator",
  "Invalid AI operation",
  "Invalid AI workspace",
  "Invalid AI workspace group",
  "Invalid Self Eval link role",
  "Invalid Self Eval publication check",
  "Invalid boundary qualification families",
  "Invalid build admission",
  "Invalid build policy",
  "Invalid challenge roles",
  "Invalid dataset assignment",
  "Invalid development operation",
  "Invalid development report",
  "Invalid draw",
  "Invalid execution memory limit",
  "Invalid execution profiles",
  "Invalid execution time limit",
  "Invalid extra source filename",
  "Invalid extra source files",
  "Invalid generated input",
  "Invalid generator assignment",
  "Invalid generator input",
  "Invalid holdout exclusion",
  "Invalid job UUID",
  "Invalid operation",
  "Invalid operation key",
  "Invalid peer mutation",
  "Invalid problem type",
  "Invalid protocol operation",
  "Invalid protocol report",
  "Invalid protocol sample",
  "Invalid protocol symbol table",
  "Invalid quality candidate ID",
  "Invalid quality challenge metadata",
  "Invalid quality differential subtask or seed",
  "Invalid receipt job",
  "Invalid reference checker",
  "Invalid reference execution memory limit",
  "Invalid reference execution time limit",
  "Invalid reference file IO",
  "Invalid replay check",
  "Invalid replay dataset",
  "Invalid replay input",
  "Invalid replay snapshot",
  "Invalid sample",
  "Invalid sample file",
  "Invalid sample file or sample exceeds 256 MiB",
  "Invalid sample filename",
  "Invalid sample snapshot",
  "Invalid source code size",
  "Invalid subtask or seed",
  "Invalid verification controls",
  "Invalid verification policy",
  "Invalid verification result",
  "Invalid whole-program role",
  "Job already running",
  "Missing AI operation key",
  "Missing control measurement",
  "Missing control verdict",
  "NO_REFERENCE_SAMPLES",
  "Only compilation and input validation are replayed for interactive and communication problems",
  "Output is not a regular file or exceeds size limit",
  "Protocol compiler unavailable",
  "Protocol execution budget exhausted",
  "Protocol symbol inspection failed",
  "Quality adversarial search is limited to 32 additional attempts",
  "Quality candidate IDs must be distinct",
  "Quality differential case seeds must be distinct in each subtask",
  "Quality solutions must have independently written sources",
  "Quality verification is only supported for Traditional generation",
  "Quality verification requires 1–3 alternative correct solutions",
  "Quality verification requires 1–4 executable challenges",
  "Quality verification requires 64–1000 small differential cases",
  "Quality verification requires at least one incorrect-solution challenge",
  "Reallocate the closed validator domain",
  "Replacement data exceeds generation size limits",
  "Request exceeds the 16 MiB limit",
  "Sample changed while reading",
  "Sample digest mismatch",
  "Sample output exceeds 256 MiB",
  "Samples exceed 8 GiB",
  "Small differential cases must cover every subtask",
  "The reference solution's profile and file IO differ",
  "Too many concurrent differential inputs",
  "Too many protocol samples",
  "Too many sample files",
  "Too many samples",
  "Traditional generation requires an input validator",
  "Traditional generation requires quality verification v1",
  "Unexpected development operation",
  "Unexpected generated file",
  "Unexpected protocol operation",
  "Unexpected verification controls",
  "Unstable control result",
  "Unsupported shared qualification request",
  "Unsupported task contract",
  "Verification controls inconclusive",
  "Verification limit exceeded"
]);
export function runnerDiagnostic(error: unknown): string {
  const message = (error as Error)?.message;
  return runnerDiagnostics.has(message) ? message : "AI execution failed";
}
