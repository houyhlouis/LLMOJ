import type { AiJobEntity } from "./ai.entity";
import { AiError } from "./ai.types";
import type { TaskInput, TaskState } from "./ai-task-definition";
import type { AiStageAttempt } from "./ai-workflow-state";

// Append-only vocabulary. Never use the provider's keys, compiler output or sample data as labels.
export const validationReasons = [
  "unknown_key",
  "missing_field",
  "type_mismatch",
  "invalid_json",
  "out_of_range",
  "id_duplicate",
  "score_total",
  "coverage_too_many",
  "text_too_long",
  "empty_text",
  "resource_limits",
  "protocol_conflict",
  "invalid_envelope",
  "empty_program",
  "program_too_large",
  "missing_entry",
  "target_infeasible",
  "public_baseline",
  "private_baseline",
  "replacement_invalid"
] as const;
export const validationFields = [
  "plan",
  "subtasks",
  "subtask",
  "scoringType",
  "dependencies",
  "id",
  "points",
  "constraints",
  "coverage",
  "needsSpj",
  "spjReason",
  "checkerExample",
  "caseSensitive",
  "outputComparison",
  "timeLimitMs",
  "memoryLimitMiB",
  "fileIo",
  "inputFilename",
  "outputFilename",
  "protocolInputFormat",
  "protocolDescription",
  "publicInterface",
  "communicationMode",
  "program",
  "target"
] as const;
export const validationRoles = [
  "plan",
  "plan-repair",
  "make",
  "checker",
  "validator",
  "interactor",
  "manager",
  "grader",
  "std",
  "small-make",
  "oracle",
  "alternative",
  "challenge",
  "challenge-repair",
  "target-replacement"
] as const;
export const validationStages = ["initial_plan", "program", "preflight", "target_selection"] as const;
export const validationActions = ["correct", "replace", "review"] as const;
export const publicVerdicts = ["WA", "TLE", "MLE", "RE"] as const;
export type ValidationField = (typeof validationFields)[number];
export type ValidationReason = (typeof validationReasons)[number];
export type ValidationRole = (typeof validationRoles)[number];
export type RecoveryRole = "plan-repair" | "challenge-repair" | "target-replacement";
export interface AuthoringIssue {
  stage: (typeof validationStages)[number];
  role: ValidationRole;
  attempt: number;
  reason: ValidationReason;
  field: ValidationField;
  next: (typeof validationActions)[number];
  remaining: number;
  index?: number; // zero based subtask
  ordinal?: number; // one based challenge
  bytes?: number;
  limit?: number;
  sample?: number; // one based PUBLIC example
  verdict?: (typeof publicVerdicts)[number];
}
export interface AuthoringValidation {
  version: 1;
  initialRejected: number;
  programsRejected: number;
  baselines: number;
  history: AuthoringIssue[];
}
export interface AuthoringRecovery {
  status: "pending" | "accepted" | "exhausted";
  issue: AuthoringIssue;
  generationId?: string;
  targetIds?: string[];
  basis?: string;
}
export function recoveryEnabled(input: TaskInput, state: TaskState) {
  return (
    input?.authoring === 1 &&
    input.features?.dispatch === 1 &&
    !input.verification &&
    !input.protocol &&
    (input.features.authoringRecovery === 1 || state.authoringRecoveryVersion === 1)
  );
}
export function pendingCorrection(state: TaskState, role: string): AuthoringRecovery | undefined {
  const item = state.authoringRepairs?.[role.replace(/^testdata\./, "")];
  return item?.status === "pending" ? item : undefined;
}
export function retainedCorrections(state: TaskState) {
  return [...Object.values(state.authoringRepairs || {}), state.differentialPlan].flatMap(item =>
    item?.status === "pending" && item.generationId ? [item.generationId] : []
  );
}
export class AuthoringError extends AiError {
  constructor(
    public reason: ValidationReason,
    public field: ValidationField,
    public index?: number,
    public limit?: number,
    code = "INVALID_TEST_PLAN"
  ) {
    super(code);
  }
}
export function planError(error: unknown): AuthoringError | undefined {
  if (error instanceof AuthoringError) return error;
  if (!(error instanceof AiError)) return undefined;
  switch (error.code) {
    case "INVALID_MODEL_JSON":
      return new AuthoringError("invalid_json", "plan", undefined, undefined, error.code);
    case "INVALID_AI_RESOURCE_LIMITS":
      return new AuthoringError("resource_limits", "plan", undefined, undefined, error.code);
    case "INVALID_AI_PROTOCOL":
      return new AuthoringError("protocol_conflict", "plan", undefined, undefined, error.code);
    case "INVALID_SUBTASK_SCORES":
      return new AuthoringError("score_total", "points", undefined, 100, error.code);
    default:
      return undefined;
  }
}
const HISTORY = 16;
export function rejectAuthoring(
  job: AiJobEntity,
  issue: Omit<AuthoringIssue, "attempt" | "remaining">,
  requestDigest?: string
) {
  const { state } = job;
  state.authoringValidation ||= {
    version: 1,
    initialRejected: 0,
    programsRejected: 0,
    baselines: 0,
    history: []
  };
  const validation = state.authoringValidation;
  const record: AuthoringIssue = {
    ...issue,
    attempt: job.attempt || 0,
    remaining: issue.next === "review" ? 0 : 1
  };
  if (record.stage === "initial_plan") validation.initialRejected++;
  if (record.stage === "program") validation.programsRejected++;
  if (record.stage === "preflight") validation.baselines++;
  validation.history = [...validation.history, record].slice(-HISTORY);
  const stages: AiStageAttempt[] = state.workflow?.stages || [];
  const stage = stages
    .slice()
    .reverse()
    .find(
      s =>
        s.stage === `testdata.${record.role}` &&
        s.status === "completed" &&
        (!requestDigest || requestDigest === s.renderedDigest)
    );
  const rendered = requestDigest ?? stage?.renderedDigest;
  if (record.stage !== "preflight" && rendered) {
    record.bytes ??= stage?.outputBytes;
    (state.rejectedRequests ||= {})[`${record.role}.${record.ordinal || 0}`] = rendered;
  }
  return record;
}

const natural = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0 && (n as number) <= 1e9;
/** Reconstruct, never spread from a stored JSON checkpoint to an API or evidence export. */
export function visibleValidation(state: TaskState): AuthoringValidation | undefined {
  const value = state.authoringValidation;
  if (value?.version !== 1 || !Array.isArray(value.history)) return undefined;
  const history: AuthoringIssue[] = [];
  for (const item of value.history.slice(-HISTORY)) {
    if (
      !item ||
      !validationStages.includes(item.stage) ||
      !validationRoles.includes(item.role) ||
      !validationActions.includes(item.next) ||
      !validationFields.includes(item.field) ||
      !validationReasons.includes(item.reason) ||
      !natural(item.attempt)
    )
      continue;
    const { stage, role, reason, attempt, field, next } = item;
    const record: AuthoringIssue = {
      stage,
      role,
      reason,
      attempt,
      field,
      next,
      remaining: item.remaining === 1 ? 1 : 0
    };
    if (natural(item.ordinal) && item.ordinal >= 1 && item.ordinal <= 4) record.ordinal = item.ordinal;
    if (reason !== "private_baseline") {
      for (const key of ["index", "bytes", "limit"] as const) if (natural(item[key])) record[key] = item[key];
      if (
        reason === "public_baseline" &&
        natural(item.sample) &&
        item.sample &&
        publicVerdicts.includes(item.verdict)
      ) {
        record.sample = item.sample;
        record.verdict = item.verdict;
      }
    }
    history.push(record);
  }
  const count = (n: number) => (natural(n) ? n : 0);
  return {
    version: 1,
    initialRejected: count(value.initialRejected),
    programsRejected: count(value.programsRejected),
    baselines: count(value.baselines),
    history
  };
}

export const PROGRAM_BYTES = 256 * 1024;
export function programRole(role: string): ValidationRole {
  if (role.startsWith("quality-challenge-")) return "challenge";
  if (role.startsWith("quality-alt-")) return "alternative";
  const name = role.replace(/^quality-/, "") as ValidationRole;
  if (!validationRoles.includes(name)) throw new AiError("INVALID_GENERATED_CODE");
  return name;
}

/** Admission only. The compiler, linker and judge remain authoritative. */
export function decodeProgram(text: string, library = false, challenge = false) {
  const reject = (reason: ValidationReason): never => {
    throw new AuthoringError(
      reason,
      "program",
      undefined,
      reason === "program_too_large" ? PROGRAM_BYTES : undefined,
      reason === "target_infeasible" ? "AI_TARGET_INFEASIBLE" : "INVALID_GENERATED_CODE"
    );
  };
  let source = typeof text === "string" ? text.trim() : "";
  if (challenge && source === "TARGET_INFEASIBLE") reject("target_infeasible");
  if (source.startsWith("~~~") || source.includes("```")) {
    const fenced = /^```(?:cpp|c\+\+)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i.exec(source);
    if (!fenced || fenced[1].includes("```")) reject("invalid_envelope");
    source = fenced[1].trim();
  }
  if (!source) reject("empty_program");
  if (Buffer.byteLength(source) > PROGRAM_BYTES) reject("program_too_large");
  // Ignore comments, character/string literals and escaped newlines in a line comment.
  const tokens = source
    .replace(/\\\r?\n/g, "")
    .replace(
      /\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|R"([^\s()\\]{0,16})\([\s\S]*?\)\1"|"(?:\\[\s\S]|[^"\\\r\n])*"|(?:\b[uUL])?'(?:\\.|[^'\\\r\n])+'/g,
      " "
    );
  if (!library && !/\bmain\s*\(/.test(tokens)) reject("missing_entry");
  return source;
}

/** An owner may request a new design. A protected sample never triggers another model call. */
function redesignAllowed(job: AiJobEntity) {
  const { state, input } = job;
  return (
    job.status === "failed" &&
    input?.engine === "legacy" &&
    recoveryEnabled(input, state) &&
    state.dataset?.version === 1 &&
    !!state.plan &&
    !state.pinnedReference &&
    !state.protectedBaseline &&
    !state.generated &&
    !state.testdataManifestId &&
    !!state.testdataSnapshotHash &&
    !!state.qualityPlan?.targets?.length &&
    !!state.makeCode
  );
}

export function generatorPolicy(job: AiJobEntity) {
  if (!recoveryEnabled(job.input, job.state) || !job.state.dataset) return 0;
  const feature = job.input.features?.generatorDiversity;
  const version = job.state.generatorDiversityVersion;
  if (version === 3 || feature === 3) return 3;
  if (version === 2 || feature === 2) return 2;
  return version === 1 || feature === 1 ? 1 : 0;
}

export function disjointCoverage(job: AiJobEntity) {
  return generatorPolicy(job) >= 2;
}

export function canRedesignGenerator(job: AiJobEntity) {
  const review = job.state.repair?.review;
  return (
    redesignAllowed(job) &&
    // Only an explicit owner decision can move an older redesign onto the bounded draw schedule.
    (!job.state.generatorRedesigned ||
      ((job.state.generatorDiversityVersion === 1 || job.state.generatorDiversityVersion === 2) &&
        generatorPolicy(job) < 3)) &&
    review?.kind === "insufficient_case_capacity" &&
    review.reason === "CAPACITY" &&
    review.role === "make" &&
    review.phase === "generate"
  );
}

/** This covers both development preflight and final differential verification. No failure details enter the prompt. */
export function canRedesignDifferential(job: AiJobEntity) {
  const { state } = job;
  const blocking = state.workflow?.blocking;
  return (
    redesignAllowed(job) &&
    !state.differentialPlan &&
    !!state.qualityArtifacts?.smallMakeCode &&
    !!state.qualityArtifacts?.oracleCode &&
    blocking?.kind === "qualification_failed" &&
    blocking.failureKind === "insufficient_case_capacity" &&
    blocking.role === "quality-small-make"
  );
}

export function diverseDifferential(job: AiJobEntity) {
  return (
    recoveryEnabled(job.input, job.state) &&
    !!job.state.dataset &&
    (job.input.features?.differentialDiversity === 1 ||
      job.state.differentialDiversityVersion === 1 ||
      job.state.differentialPlan?.version === 1)
  );
}
