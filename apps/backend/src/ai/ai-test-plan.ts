import { aiContractDigest, type AiOutputComparison } from "@libreoj/judge-protocol";

import type { AiProblemSnapshot } from "./ai-artifact-publisher.service";
import { parseAiImportHints } from "./ai-import-hints";
import { checkProposalShape } from "./ai-plan-schema";
import { outputCaseRule } from "./ai-output-rules";
import { normalizeAiPublicInterface } from "./ai-protocol";
import { hasFloatingOutputTolerance } from "./ai-reference";
import { parseTaskContract } from "./ai-task-contract";
import type { AiJobEntity } from "./ai.entity";
import { AiError } from "./ai.types";

import type { Checker } from "../problem-type/common/checker";

type Row = Record<string, unknown>;
type FileIo = { inputFilename: string; outputFilename: string } | null;
type Subtask = { id: number; points: number; constraints?: string; coverage?: string[] };
export type TestPlan = {
  subtasks: Subtask[];
  needsSpj: boolean;
  timeLimitMs: number;
  memoryLimitMiB: number;
  outputComparison: "tokens" | "lines";
  caseSensitive: boolean;
  fileIo: FileIo;
  spjReason?: string;
  protocolInputFormat?: string;
  protocolDescription?: string;
  publicInterface?: string;
  communicationMode?: "grader" | "run-twice";
};
const invalid = (): never => {
  throw new AiError("INVALID_TEST_PLAN");
};
const record = (value: unknown, keys: string[]): Row => {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(k => !keys.includes(k)))
    invalid();
  return value as Row;
};
const integer = (value: unknown, max: number): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= max;
const fields = [
  "subtasks",
  "needsSpj",
  "spjReason",
  "caseSensitive",
  "outputComparison",
  "timeLimitMs",
  "memoryLimitMiB",
  "fileIo",
  "protocolInputFormat",
  "protocolDescription",
  "publicInterface",
  "communicationMode"
];

function decodeSubtasks(value: unknown, resumed: boolean): Subtask[] {
  if (!Array.isArray(value) || !value.length || value.length > 1000) return invalid();
  const ids = new Set<number>();
  let score = 0;
  const subtasks = value.map(item => {
    const { id, points, constraints, coverage } = record(item, ["id", "points", "constraints", "coverage"]);
    if (!integer(id, 1000) || ids.has(id) || typeof points !== "number" || !Number.isFinite(points) || points <= 0)
      return invalid();
    ids.add(id);
    score += points;
    const row: Subtask = { id, points };
    if (!resumed || constraints !== undefined) {
      if (typeof constraints !== "string" || !constraints.trim()) return invalid();
      row.constraints = constraints;
    }
    if (!resumed || coverage !== undefined) {
      if (
        !Array.isArray(coverage) ||
        coverage.length > 12 ||
        coverage.some(c => typeof c !== "string" || !c.trim() || c.length > 4000)
      )
        return invalid();
      row.coverage = [...coverage];
    }
    return row;
  });
  if (Math.abs(score - 100) > 0.00001) throw new AiError("INVALID_SUBTASK_SCORES");
  return subtasks;
}

function decodeInterface(value: unknown) {
  if (typeof value === "object" && value !== null) {
    const spec = record(value, ["functions", "callbacks", "publicHeaderFilenames", "header"]);
    if (spec.header != null && typeof spec.header !== "string") invalid();
    for (const group of [spec.functions, spec.callbacks])
      if (Array.isArray(group)) for (const fn of group) record(fn, ["name", "signature"]);
  }
  const result = normalizeAiPublicInterface(value);
  if (!result) throw new AiError("INVALID_AI_PROTOCOL");
  return result;
}

function validateFields(value: unknown) {
  const proposal = record(value, fields);
  if (
    typeof proposal.needsSpj !== "boolean" ||
    (proposal.caseSensitive != null && typeof proposal.caseSensitive !== "boolean") ||
    (proposal.outputComparison != null &&
      proposal.outputComparison !== "tokens" &&
      proposal.outputComparison !== "lines") ||
    (proposal.communicationMode != null &&
      proposal.communicationMode !== "run-twice" &&
      proposal.communicationMode !== "grader")
  )
    invalid();
  for (const key of ["spjReason", "protocolInputFormat", "protocolDescription"])
    if (proposal[key] != null && typeof proposal[key] !== "string") invalid();
  for (const key of ["timeLimitMs", "memoryLimitMiB"])
    if (proposal[key] != null && typeof proposal[key] !== "number") invalid();
  if (proposal.fileIo != null) {
    const io = record(proposal.fileIo, ["inputFilename", "outputFilename"]);
    if (typeof io.inputFilename !== "string" || typeof io.outputFilename !== "string") invalid();
  }
  if (proposal.publicInterface != null) decodeInterface(proposal.publicInterface);
  return proposal;
}

/** Discard old derived keys before a resumed worker can include the plan in a prompt or checkpoint. */
export function cleanSavedPlan(state: AiJobEntity["state"]) {
  if (state.planProposal?.candidate !== undefined) checkProposalShape(state.planProposal.candidate);
  if (state.qualityPlan) checkProposalShape(state.qualityPlan);
  if (!state.plan) return;
  // Older checkpoints could contain the extracted protocol before a test plan existed.
  if (state.plan.taskContract && Object.keys(state.plan).length === 1) {
    state.pendingTaskContract = parseTaskContract(state.plan.taskContract);
    delete state.plan;
    return;
  }
  if (
    Object.prototype.hasOwnProperty.call(state.plan, "builtinChecker") ||
    Object.prototype.hasOwnProperty.call(state.plan, "taskContract")
  ) {
    state.plan = { ...state.plan };
    delete state.plan.builtinChecker;
    delete state.plan.taskContract;
    state.warnings = [...new Set([...(state.warnings || []), "INVALID_TEST_PLAN"])];
  }
  try {
    validateFields(state.plan);
    decodeSubtasks(state.plan.subtasks, true);
  } catch (error) {
    delete state.plan;
    throw error;
  }
}

/** Only the importing job's untouched, newly created placeholder can be replaced automatically. */
export function initialJudging(job: Pick<AiJobEntity, "id">, problemId: number, info: AiProblemSnapshot["judgeInfo"]) {
  // The importing job registers private samples after draft creation.
  const settings = { ...info };
  delete settings.hiddenSamples;
  return aiContractDigest({ jobId: job.id, problemId, settings });
}

export function configuredChecker(
  job: Pick<AiJobEntity, "id" | "action" | "state">,
  snapshot: AiProblemSnapshot
): Checker | undefined {
  const info = snapshot.judgeInfo;
  if (
    job.action === "import" &&
    job.state.initialJudging &&
    job.state.initialJudging === initialJudging(job, snapshot.id, info)
  )
    return undefined;
  const current = info?.checker;
  if (current == null) return undefined;
  switch (current.type) {
    case "integers":
    case "binary":
      return { type: current.type };
    case "floats":
      if (!integer(current.precision, Number.MAX_SAFE_INTEGER)) return invalid();
      return { type: "floats", precision: current.precision };
    case "lines":
    case "tokens":
      if (typeof current.caseSensitive !== "boolean") return invalid();
      return { type: current.type, caseSensitive: current.caseSensitive };
    case "custom":
      if (!current.filename) throw new AiError("AI_PROTOCOL_HELPER_MISSING");
      if (current.language !== "cpp" || current.interface !== "testlib")
        throw new AiError("AI_PROTOCOL_HELPER_UNSUPPORTED");
      return structuredClone(current);
    default:
      return invalid();
  }
}

/** Resolve the model's proposal before persisting anything. Only the server supplies the effective I/O and checker. */
export function resolveTestPlan(
  job: AiJobEntity,
  snapshot: AiProblemSnapshot,
  value: unknown,
  options: { resumed: boolean; fileIo: FileIo; problemType: string; communicationMode: "grader" | "run-twice" }
): TestPlan {
  const proposed = validateFields(value);
  const hints = parseAiImportHints(job.input.markdown || "");
  const time =
    snapshot.judgeInfo.timeLimit ?? hints.timeLimit ?? proposed.timeLimitMs ?? (options.resumed ? 1000 : undefined);
  const memory =
    snapshot.judgeInfo.memoryLimit ??
    hints.memoryLimit ??
    proposed.memoryLimitMiB ??
    (options.resumed ? 256 : undefined);
  if (!integer(time, 60000) || !integer(memory, 4096)) throw new AiError("INVALID_AI_RESOURCE_LIMITS");
  const plan: TestPlan = {
    subtasks: decodeSubtasks(proposed.subtasks, options.resumed),
    needsSpj: proposed.needsSpj === true,
    timeLimitMs: time,
    memoryLimitMiB: memory,
    fileIo: options.fileIo,
    outputComparison: proposed.outputComparison === "lines" ? "lines" : "tokens",
    caseSensitive: proposed.caseSensitive !== false
  };
  if (typeof proposed.spjReason === "string") plan.spjReason = proposed.spjReason;
  if (options.problemType !== "Traditional") {
    const { protocolInputFormat, protocolDescription } = proposed;
    if (
      typeof protocolInputFormat !== "string" ||
      !protocolInputFormat.trim() ||
      typeof protocolDescription !== "string" ||
      !protocolDescription.trim()
    )
      throw new AiError("INVALID_AI_PROTOCOL");
    plan.protocolInputFormat = protocolInputFormat;
    plan.protocolDescription = protocolDescription;
    if (
      proposed.publicInterface != null ||
      (options.problemType === "Communication" && options.communicationMode === "grader")
    )
      plan.publicInterface = decodeInterface(proposed.publicInterface);
    plan.communicationMode = options.communicationMode;
    plan.needsSpj = false;
    return plan;
  }
  const current = configuredChecker(job, snapshot);
  if (current) {
    plan.needsSpj = current.type === "custom";
    if (current.type === "tokens" || current.type === "lines") {
      plan.outputComparison = current.type;
      plan.caseSensitive = current.caseSensitive;
    }
    return plan;
  }
  const rule = outputCaseRule(snapshot.statements);
  if (rule.caseSensitive != null) plan.caseSensitive = rule.caseSensitive;
  else if (rule.uncertain)
    job.state.warnings = [...new Set([...(job.state.warnings || []), "OUTPUT_CASE_REVIEW_RECOMMENDED"])];
  if (hasFloatingOutputTolerance(snapshot.statements)) {
    plan.needsSpj = true;
    const instruction =
      "Apply the exact stated floating-point tolerance and absolute/relative rule; reject NaN, infinity, malformed and excess tokens. Never invent an epsilon.";
    if (!plan.spjReason?.includes(instruction))
      plan.spjReason = [plan.spjReason, instruction].filter(Boolean).join(" ");
  }
  return plan;
}

export function runnerChecker(
  job: AiJobEntity,
  snapshot: AiProblemSnapshot,
  plan: Pick<TestPlan, "needsSpj" | "caseSensitive" | "outputComparison"> = job.state.plan
): AiOutputComparison | undefined {
  const current = configuredChecker(job, snapshot);
  if (current) return current.type === "custom" ? undefined : current;
  if (plan.needsSpj) return undefined;
  return { type: plan.outputComparison === "lines" ? "lines" : "tokens", caseSensitive: plan.caseSensitive !== false };
}
