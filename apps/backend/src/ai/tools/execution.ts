import {
  aiContractDigest,
  developmentMax,
  validDevelopment,
  type DevelopmentPlan,
  type DevelopmentReport,
  type DevelopmentProgram
} from "@libreoj/judge-protocol";

import { deny, detail, excerpt, type Outcome, type ToolWorkspace } from "./workspace";
import { dispatchDevelopment, visibleReport } from "./development";
import { interrupted } from "./development-evidence";
import type { ExecutionAction, Action } from "./registry";

import { AiError } from "../ai.types";
import { workerRequirements } from "../ai-job-options";
import type { AiProblemSnapshot } from "../ai-artifact-publisher.service";
import { aiRunProfiles } from "../ai-run-profiles";
import { configuredChecker } from "../ai-test-plan";
import type { ToolCall } from "../model/contracts";
import { scopeOf, type ModelSession } from "../model/session";
import type { Artifact, Ref } from "../v2/contracts";

const programRoles: Partial<Record<Artifact["role"], DevelopmentProgram>> = {
  solution: "std",
  generator: "make",
  "small-generator": "quality-small-make",
  oracle: "quality-oracle",
  validator: "validator",
  checker: "checker",
  alternative: "quality-alt-0",
  challenge: "quality-challenge-0"
};
const solvers: Artifact["role"][] = ["solution", "oracle", "alternative", "challenge"];
const generators: Artifact["role"][] = ["generator", "small-generator"];

export async function problemSnapshot(s: ModelSession) {
  const { task } = s.job.input;
  const { bytes, info } = await s.artifacts.read(scopeOf(s), task.source, "verifier");
  const snapshot: AiProblemSnapshot = JSON.parse(bytes.toString());
  if (info.role !== "statement" || info.origin !== "snapshot" || aiContractDigest(snapshot) !== task.snapshot) deny();
  return snapshot;
}

export async function compoundAvailable(s: Pick<ModelSession, "job" | "execution">) {
  const { contract } = s.job.input.task;
  if (contract.mode !== "batch") return false;
  const required = workerRequirements(!!s.job.state.wholeProgram);
  const workers = await s.execution.availableCapabilities(s.job, contract, required);
  return workers.some(worker => required.every(key => worker[key] === 1));
}

interface RecordOfExperiment {
  version: 1;
  requested: number;
  report: DevelopmentReport;
  subtask: number;
  comparator: "lines" | "tokens" | "binary";
  family?: string;
  oracle?: Ref;
  validator?: Ref;
}

async function reportOf(w: ToolWorkspace, ref: Ref): Promise<RecordOfExperiment> {
  const { bytes } = await w.resolve(ref, ["report"], 1024 * 1024);
  const data: RecordOfExperiment = JSON.parse(bytes.toString());
  if (data.version !== 1 || data.report?.phase !== "development") deny();
  return { ...data, report: visibleReport(data.report) };
}

export async function inspect(
  w: ToolWorkspace,
  action: Action<"inspect_failure" | "inspect_coverage">
): Promise<Outcome> {
  if (action.name === "inspect_coverage") {
    const { report, family, requested, subtask } = await reportOf(w, action.args.cohort);
    const { counts, status } = report;
    return {
      measurements: counts,
      diagnostics: [
        detail("DEVELOPMENT_COVERAGE", {
          family,
          status,
          subtask,
          remaining: Math.max(0, requested - counts.cases),
          duplicates: Math.max(0, counts.cases - counts.distinct),
          unresolved: report.failure?.verdict
        })
      ],
      truncated: report.truncated
    };
  }
  const { report } = await reportOf(w, action.args.evidence);
  if (!report.failure) deny();
  const { text, truncated } = excerpt(Buffer.from(JSON.stringify(report.failure, null, 2)), action.args.range);
  return { diagnostics: [detail("WITNESS", text)], truncated: truncated || report.truncated };
}

export async function experiment(
  w: ToolWorkspace,
  action: ExecutionAction,
  call: ToolCall,
  signal: AbortSignal
): Promise<Outcome> {
  const { s } = w;
  const { task } = s.job.input;
  const snapshot = await problemSnapshot(s);
  const inputs: Ref[] = [];
  const programs: DevelopmentPlan["programs"] = {};
  const sources: Ref[] = [];
  const add = async (handle: Ref, roles: Artifact["role"][]) => {
    const { info, bytes } = await w.resolve(handle, roles);
    const role = programRoles[info.role];
    if (!role || programs[role]) deny();
    programs[role] = bytes.toString();
    sources.push(handle);
    return role;
  };
  const cases: DevelopmentPlan["cases"] = [];
  let comparator: RecordOfExperiment["comparator"] = "lines";
  let first = 1;
  let subtask = 1;
  let count = 1;
  let args: string[] = [];
  let predicate: DevelopmentPlan["predicate"];
  let subject: DevelopmentProgram;
  let validator: Ref;
  let oracle: Ref;
  switch (action.name) {
    case "compile":
      for (const ref of action.args.artifacts) {
        // eslint-disable-next-line no-await-in-loop -- Build receipts and handles are ordered.
        const role = await add(ref, Object.keys(programRoles) as Artifact["role"][]);
        subject ??= role;
      }
      break;
    case "run_program": {
      const { info, bytes } = await w.resolve(action.args.build, ["build"]);
      const saved = JSON.parse(bytes.toString());
      if (info.parents.length !== 1 || saved.version !== 1 || !saved.binary) deny();
      subject = await add(info.parents[0], [...solvers, ...generators, "validator"]);
      inputs.push(action.args.build, ...action.args.inputs);
      args = action.args.args;
      break;
    }
    case "run_samples": {
      subject = await add(action.args.solution, solvers);
      comparator = action.args.comparator;
      for (const sample of snapshot.samples || []) {
        if (typeof sample.inputData !== "string" || typeof sample.outputData !== "string") deny();
        cases.push({ input: sample.inputData, expected: sample.outputData });
      }
      count = cases.length;
      break;
    }
    case "validate_cases":
      subject = await add(action.args.validator, ["validator"]);
      subtask = action.args.subtask;
      inputs.push(...action.args.inputs);
      break;
    case "generate_cases":
    case "differential_test":
    case "stress_test": {
      ({ first, count, subtask, validator } = action.args);
      subject = await add(action.args.generator, generators);
      if (action.name !== "generate_cases") subject = await add(action.args.solution, ["solution"]);
      if (action.name === "differential_test") ({ oracle, comparator } = action.args);
      if (action.name === "stress_test") args = [action.args.family];
      break;
    }
    case "minimize_failure":
    case "replay_failure": {
      const original = await reportOf(w, action.args.evidence);
      const { failure } = original.report;
      if (!failure || failure.verdict !== action.args.predicate || original.report.truncated) deny();
      ({ predicate, validator, oracle } = action.args);
      if (
        (original.validator && aiContractDigest(original.validator) !== aiContractDigest(validator)) ||
        (original.oracle && (!oracle || aiContractDigest(original.oracle) !== aiContractDigest(oracle)))
      )
        deny();
      comparator = original.comparator;
      subtask = original.subtask;
      count = action.name === "minimize_failure" ? action.args.attempts : action.args.repeat;
      cases.push({ input: failure.input, ...(failure.expected !== undefined && { expected: failure.expected }) });
      inputs.push(action.args.evidence);
      subject = await add(action.args.solution, ["solution"]);
      break;
    }
    default:
      deny();
  }
  if (validator) await add(validator, ["validator"]);
  if (oracle) await add(oracle, ["oracle"]);
  if (action.name === "validate_cases" || action.name === "run_program") {
    for (const input of action.args.inputs) {
      // eslint-disable-next-line no-await-in-loop -- Bound the number of materialized bytes and object reads.
      const { bytes } = await w.resolve(input, ["input"]);
      cases.push({ input: bytes.toString() });
      if (Buffer.byteLength(JSON.stringify(cases)) > 262144) deny();
    }
    count = cases.length;
  }
  const limits = { ...developmentMax };
  limits.cases = Math.min(limits.cases, task.budget.cases, call.limits.cases);
  limits.cpuMs = Math.min(limits.cpuMs, task.budget.cpuMs, call.limits.cpuMs);
  limits.bytes = Math.min(limits.bytes, task.budget.networkBytes, call.limits.bytes);
  limits.launches = Math.min(limits.launches, call.limits.launches);
  limits.wallMs = Math.min(limits.wallMs, task.budget.wallMs, call.limits.wallMs);
  if (limits.cases < count || limits.cpuMs < 1 || limits.bytes < 1 || limits.wallMs < 1)
    throw new AiError("AI_BUDGET_EXCEEDED");
  const development: DevelopmentPlan = {
    version: 1,
    operationId: call.operationId,
    kind: action.name,
    programs,
    subject,
    cases,
    args,
    subtask,
    first,
    count,
    ...(predicate && { predicate }),
    limits
  };
  if (!validDevelopment(development)) deny();
  const { timeLimit, memoryLimit, fileIo } = snapshot.judgeInfo;
  const stdFileIo = fileIo ? { inputFilename: fileIo.inputFilename, outputFilename: fileIo.outputFilename } : undefined;
  const profiles = aiRunProfiles(
    snapshot.type,
    snapshot.judgeInfo,
    { timeLimitMs: timeLimit, memoryLimitMiB: memoryLimit, needsSpj: !!programs.checker },
    stdFileIo,
    !!s.job.state.wholeProgram
  );
  const request = {
    jobId: s.job.id,
    operation: "development",
    problemType: "Traditional",
    cases: [],
    buildReceipts: { version: 1 },
    checker:
      s.job.input.policy?.engine === "hybrid"
        ? configuredChecker(s.job, snapshot)
        : comparator === "binary"
          ? { type: comparator }
          : { type: comparator, caseSensitive: true },
    ...profiles,
    ...(stdFileIo && { stdFileIo }),
    development
  };
  if (s.job.input.policy?.engine !== "hybrid" && !(await compoundAvailable(s)))
    throw new AiError("AI_CAPABILITY_UNSUPPORTED");
  const { execution, report, executionId, compiler } = await dispatchDevelopment(s, request, signal);
  if (interrupted(report, compiler))
    return {
      executionId,
      status: "failed",
      measurements: report.counts,
      diagnostics: [{ code: "SANDBOX_UNAVAILABLE" }]
    };
  const changed: Ref[] = [];
  if (action.name === "compile") {
    for (const [i, item] of execution.builds.items.entries()) {
      if (!item.binary) continue;
      changed.push(
        // eslint-disable-next-line no-await-in-loop -- Keep the original source order.
        await w.put(
          "build",
          Buffer.from(JSON.stringify({ version: 1, key: item.key, binary: item.binary })),
          [sources[i]],
          `${call.operationId}.${i}`
        )
      );
    }
  }
  for (const [i, data] of [...report.generated, ...report.outputs].entries()) {
    signal.throwIfAborted();
    changed.push(
      // eslint-disable-next-line no-await-in-loop -- Store each authorized case under quota.
      await w.put(
        report.generated.length ? "input" : "answer",
        Buffer.from(data),
        [...sources, ...inputs],
        `${call.operationId}.${i}`
      )
    );
  }
  const record: RecordOfExperiment = {
    version: 1,
    requested: count,
    report,
    subtask,
    comparator,
    oracle,
    validator,
    ...(action.name === "stress_test" && { family: action.args.family })
  };
  const evidence = await w.put(
    "report",
    Buffer.from(JSON.stringify(record)),
    [...sources, ...inputs],
    call.operationId
  );
  const diagnostics = [{ code: `DEVELOPMENT_${report.status.toUpperCase()}` }] as ToolResultDiagnostics;
  if (report.failure)
    diagnostics.push(
      detail("FAILURE", {
        verdict: report.failure.verdict,
        index: report.failure.index,
        inputBytes: Buffer.byteLength(report.failure.input),
        ...(action.name === "minimize_failure" && { originalBytes: Buffer.byteLength(cases[0].input) }),
        diagnostic: report.failure.diagnostic?.slice(0, 512)
      })
    );
  if (report.outputs.length) diagnostics.push(detail("STDOUT", report.outputs[0].slice(0, 512)));
  return {
    executionId,
    changed,
    evidence: [evidence],
    measurements: report.counts,
    status: report.status === "ok" ? "ok" : "failed",
    diagnostics,
    truncated:
      report.truncated ||
      report.outputs.length > 1 ||
      report.outputs.some(o => o.length > 512) ||
      (report.failure?.diagnostic?.length ?? 0) > 512
  };
}
type ToolResultDiagnostics = NonNullable<Outcome["diagnostics"]>;
