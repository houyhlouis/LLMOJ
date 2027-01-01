import { aiContractDigest, type AiOutputComparison } from "@libreoj/judge-protocol";

import type { AiProblemSnapshot } from "./ai-artifact-publisher.service";
import { AuthoringError, recoveryEnabled, type ValidationField } from "./ai-authoring-validation";
import {
  type CheckerMode,
  initialContract,
  initialLimits,
  initialRecord,
  initialSubtask,
  initialGroup,
  initialIo
} from "./ai-initial-plan";
import { COVERAGE_SCORE_TOLERANCE } from "./ai-case-allocation";
import { readCheckerExample } from "./ai-checker-example";
import { multipleAnswers, specialJudge, sourceScoringStyle } from "./ai-judge-detection";
import { parseAiImportHints } from "./ai-import-hints";
import { checkProposalShape } from "./ai-plan-schema";
import { outputCaseRule } from "./ai-output-rules";
import { normalizeAiPublicInterface } from "./ai-protocol";
import { hasFloatingOutputTolerance } from "./ai-reference";
import { parseTaskContract } from "./ai-task-contract";
import type { AiJobEntity } from "./ai.entity";
import { AiError } from "./ai.types";

import type { Checker } from "../problem-type/common/checker";

type FileIo = { inputFilename: string; outputFilename: string } | null;
type Subtask = {
  id: number;
  points: number;
  constraints?: string;
  coverage?: string[];
  scoringType?: "Sum" | "GroupMin" | "GroupMul";
  dependencies?: number[];
  timeLimitMs?: number | null;
  memoryLimitMiB?: number | null;
};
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
const record = (value: unknown, keys: string[]) => initialRecord(value, keys, "publicInterface");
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

function decodeSubtasks(items: unknown, resumed: boolean, coverageMode = false, groups = false): Subtask[] {
  if (!Array.isArray(items))
    throw new AuthoringError(items === undefined ? "missing_field" : "type_mismatch", "subtasks");
  if (!items.length || items.length > initialLimits.subtasks)
    throw new AuthoringError("out_of_range", "subtasks", undefined, initialLimits.subtasks);
  const ids = new Set<number>();
  let score = 0;
  const subtasks = items.map((item, index) => {
    const value = initialRecord(
      item,
      (groups ? initialGroup : initialSubtask).required,
      "subtask",
      index,
      !resumed || groups
    );
    const { id, points, constraints, coverage } = value;
    if (!integer(id, initialLimits.id))
      throw new AuthoringError(
        typeof id === "number" ? "out_of_range" : "type_mismatch",
        "id",
        index,
        initialLimits.id
      );
    if (ids.has(id)) throw new AuthoringError("id_duplicate", "id", index);
    if (typeof points !== "number") throw new AuthoringError("type_mismatch", "points", index);
    if (!Number.isFinite(points) || points <= 0) throw new AuthoringError("out_of_range", "points", index);
    ids.add(id);
    score += points;
    const row: Subtask = { id, points };
    if (groups) {
      if (id !== index + 1) throw new AuthoringError("out_of_range", "id", index);
      const { scoringType, dependencies } = value;
      if (scoringType !== "Sum" && scoringType !== "GroupMin" && scoringType !== "GroupMul")
        throw new AuthoringError("type_mismatch", "scoringType", index);
      if (
        !Array.isArray(dependencies) ||
        dependencies.length > index ||
        new Set(dependencies).size !== dependencies.length ||
        dependencies.some(d => !integer(d, index))
      )
        throw new AuthoringError("out_of_range", "dependencies", index);
      row.scoringType = scoringType;
      row.dependencies = [...dependencies].sort((a, b) => a - b);
      for (const key of ["timeLimitMs", "memoryLimitMiB"] as const) {
        const limit = key === "timeLimitMs" ? initialLimits.time : initialLimits.memory;
        const resource = value[key];
        if (resource !== null && !integer(resource, limit))
          throw new AuthoringError("out_of_range", key, index, limit, "INVALID_AI_RESOURCE_LIMITS");
        row[key] = resource as number | null;
      }
    }
    if (!resumed || constraints !== undefined) {
      if (typeof constraints !== "string") throw new AuthoringError("type_mismatch", "constraints", index);
      if (!constraints.trim()) throw new AuthoringError("empty_text", "constraints", index);
      row.constraints = constraints;
    }
    if (!resumed || coverage !== undefined) {
      if (!Array.isArray(coverage)) throw new AuthoringError("type_mismatch", "coverage", index);
      if (coverage.length > initialLimits.coverage)
        throw new AuthoringError("coverage_too_many", "coverage", index, initialLimits.coverage);
      for (const c of coverage) {
        if (typeof c !== "string") throw new AuthoringError("type_mismatch", "coverage", index);
        if (!c.trim()) throw new AuthoringError("empty_text", "coverage", index);
        if (c.length > initialLimits.item)
          throw new AuthoringError("text_too_long", "coverage", index, initialLimits.item);
      }
      row.coverage = [...coverage];
    }
    return row;
  });
  if (Math.abs(score - 100) > (coverageMode ? COVERAGE_SCORE_TOLERANCE : 0.00001))
    throw new AuthoringError("score_total", "points", undefined, 100, "INVALID_SUBTASK_SCORES");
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

function validateFields(value: unknown, required?: ValidationField[]) {
  const proposal = initialRecord(value, required || fields, "plan", undefined, !!required);
  const bad = (key: ValidationField): never => {
    throw new AuthoringError(proposal[key] === undefined ? "missing_field" : "type_mismatch", key);
  };
  if (typeof proposal.needsSpj !== "boolean") bad("needsSpj");
  if ((required || proposal.caseSensitive != null) && typeof proposal.caseSensitive !== "boolean") bad("caseSensitive");
  if (
    (required || proposal.outputComparison != null) &&
    proposal.outputComparison !== "tokens" &&
    proposal.outputComparison !== "lines"
  )
    bad("outputComparison");
  if (
    proposal.communicationMode != null &&
    proposal.communicationMode !== "run-twice" &&
    proposal.communicationMode !== "grader"
  )
    bad("communicationMode");
  for (const key of ["spjReason", "protocolInputFormat", "protocolDescription"] as const)
    if (proposal[key] != null && typeof proposal[key] !== "string") bad(key);
  for (const key of ["timeLimitMs", "memoryLimitMiB"] as const) {
    if ((required || proposal[key] != null) && typeof proposal[key] !== "number") bad(key);
    const limit = key === "timeLimitMs" ? initialLimits.time : initialLimits.memory;
    if (required && !integer(proposal[key], limit))
      throw new AuthoringError("out_of_range", key, undefined, limit, "INVALID_AI_RESOURCE_LIMITS");
  }
  if (proposal.fileIo != null) {
    const io = initialRecord(proposal.fileIo, initialIo.required, "fileIo", undefined, true);
    for (const key of ["inputFilename", "outputFilename"] as const) {
      if (typeof io[key] !== "string") throw new AuthoringError("type_mismatch", key);
      if (required && !io[key].trim()) throw new AuthoringError("empty_text", key);
    }
  }
  if (proposal.publicInterface != null) {
    if (required && typeof proposal.publicInterface !== "string") bad("publicInterface");
    decodeInterface(proposal.publicInterface);
  }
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
    decodeSubtasks(state.plan.subtasks, true, false, state.plan.subtasks?.[0]?.scoringType !== undefined);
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
export function requiredCheckerTest(
  job: Pick<AiJobEntity, "input">,
  snapshot: AiProblemSnapshot
): CheckerMode | undefined {
  if (job.input?.scoringPlanVersion !== 2 || job.input?.verification || snapshot.type !== "Traditional")
    return undefined;
  const mode = job.input.judgeReview?.checker;
  if (mode === "points") return "points";
  const text = snapshot.statements?.flatMap(s => s.contentSections?.map(c => c.text) || []).join("\n") || "";
  if (mode === "constructive" || multipleAnswers(text)) return "constructive";
  if (mode === "tolerance" || hasFloatingOutputTolerance(snapshot.statements)) return "tolerance";
  if (specialJudge(text) || (mode === "existing" && snapshot.judgeInfo?.checker?.type === "custom")) return "special";
  return undefined;
}

export function resolveTestPlan(
  job: AiJobEntity,
  snapshot: AiProblemSnapshot,
  value: unknown,
  options: { resumed: boolean; fileIo: FileIo; problemType: string; communicationMode: "grader" | "run-twice" }
): TestPlan {
  const strict = !options.resumed && recoveryEnabled(job.input, job.state);
  const check = requiredCheckerTest(job, snapshot);
  const proposed = validateFields(
    value,
    strict
      ? initialContract(options.problemType, options.communicationMode, job.input.scoringPlanVersion, check).fields
      : undefined
  );
  if (strict && options.problemType === "Communication" && proposed.communicationMode !== options.communicationMode)
    throw new AuthoringError("protocol_conflict", "communicationMode", undefined, undefined, "INVALID_AI_PROTOCOL");
  const hints = parseAiImportHints(job.input.markdown || "");
  const time =
    snapshot.judgeInfo.timeLimit ?? hints.timeLimit ?? proposed.timeLimitMs ?? (options.resumed ? 1000 : undefined);
  const memory =
    snapshot.judgeInfo.memoryLimit ??
    hints.memoryLimit ??
    proposed.memoryLimitMiB ??
    (options.resumed ? 256 : undefined);
  if (!integer(time, initialLimits.time) || !integer(memory, initialLimits.memory))
    throw new AiError("INVALID_AI_RESOURCE_LIMITS");
  const plan: TestPlan = {
    subtasks: decodeSubtasks(
      proposed.subtasks,
      options.resumed,
      job.input.allocationMode === "coverage",
      job.input.scoringPlanVersion === 2
    ),
    needsSpj: proposed.needsSpj === true,
    timeLimitMs: time,
    memoryLimitMiB: memory,
    fileIo: options.fileIo,
    outputComparison: proposed.outputComparison === "lines" ? "lines" : "tokens",
    caseSensitive: proposed.caseSensitive !== false
  };
  const review = job.input.judgeReview;
  const text = snapshot.statements?.flatMap(s => s.contentSections?.map(c => c.text) || []).join("\n") || "";
  if (job.input.scoringPlanVersion === 2) {
    for (const group of plan.subtasks) {
      if (review?.confirmed && review.scoring && review.scoring !== "source") group.scoringType = review.scoring;
      else if (
        group.scoringType === "Sum" &&
        sourceScoringStyle(text) === "GroupMin" &&
        /(?:each|every|all) (?:subtask|group)|(?:每个|每一|各个|所有)子任务/i.test(text)
      )
        group.scoringType = "GroupMin";
      if (review?.confirmed && review.timeLimit) group.timeLimitMs = null;
      if (review?.confirmed && review.memoryLimit) group.memoryLimitMiB = null;
    }
  }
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
    if (options.problemType === "Communication") plan.communicationMode = options.communicationMode;
    plan.needsSpj = false;
    return plan;
  }
  const selection = review?.checker ?? "auto";
  if (check) {
    const example = readCheckerExample(
      options.resumed ? job.state.checkerExample : proposed.checkerExample,
      check,
      plan.subtasks.length
    );
    job.state.checkerExample = example;
    plan.needsSpj = true;
  }
  const constructive = multipleAnswers(text);
  const tolerance = hasFloatingOutputTolerance(snapshot.statements);
  const current = configuredChecker(job, snapshot);
  if (
    (selection === "existing" && !current) ||
    (selection === "exact" && (constructive || tolerance || check)) ||
    (selection === "tolerance" && (!tolerance || constructive)) ||
    (current &&
      selection !== "auto" &&
      selection !== "existing" &&
      (selection === "exact"
        ? ["custom", "floats"].includes(current.type)
        : selection === "tolerance"
          ? !["custom", "floats"].includes(current.type)
          : current.type !== "custom"))
  )
    throw new AiError("AI_CHECKER_CONFLICT");
  if (current) {
    if (check && current.type !== "custom" && !(check === "tolerance" && current.type === "floats"))
      throw new AiError("AI_CHECKER_CONFLICT");
    plan.needsSpj = current.type === "custom";
    if (current.type === "tokens" || current.type === "lines") {
      plan.outputComparison = current.type;
      plan.caseSensitive = current.caseSensitive;
    }
    return plan;
  }
  if (selection === "points") {
    plan.needsSpj = true;
    const instruction =
      "Score each output on the published continuous or partial scale. Return testlib points from 0 through 100. Full credit is exactly 100 and malformed or invalid output earns zero.";
    if (!plan.spjReason?.includes(instruction))
      plan.spjReason = [plan.spjReason, instruction].filter(Boolean).join(" ");
  }
  if (selection === "exact") plan.needsSpj = false;
  if (selection === "constructive" || constructive) {
    plan.needsSpj = true;
    const instruction =
      "Validate the contestant's complete construction and objective independently. Accept every valid alternative, even if different from the reference. Reject infeasible, malformed, excess or suboptimal answers.";
    if (!plan.spjReason?.includes(instruction))
      plan.spjReason = [plan.spjReason, instruction].filter(Boolean).join(" ");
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
