import {
  aiBuildSubject,
  selfEvalProfiles,
  needsSelfEvalProbe,
  aiContractDigest,
  parseAiReplayRuns,
  taskCapabilityGaps,
  validDevelopmentReport,
  type DevelopmentPlan,
  type DevelopmentReport,
  type AiRunnerCapabilities,
  type AiTaskContract,
  type AiCheckRequest,
  type AiBuildInputs,
  type AiBuildPolicy,
  type AiReplayRequest
} from "@libreoj/judge-protocol";
import { EntityManager, In } from "typeorm";

import { compilerExit, interrupted, type CompilerExit } from "./tools/development-evidence";
import { checkEvidence, verifyOrigins, type VerificationResult } from "./ai-check-receipts";
import { currentExecution } from "./ai-operation";

import { AiVerificationReceiptEntity } from "./ai-verification-receipt.entity";
import type { AiWorkflowState } from "./ai-workflow-state";
import type { AiJobEntity } from "./ai.entity";
import { AiError } from "./ai.types";

import { retryTransaction, transactionWithRetry } from "../database/transaction-retry";
import type { AiRequiredFeature } from "../judge/ai-requirements";

export function executionCapabilityGaps(
  job: AiJobEntity,
  contract: AiTaskContract | undefined,
  worker?: AiRunnerCapabilities,
  requestFeatures?: readonly AiRequiredFeature[]
) {
  const gaps = contract ? taskCapabilityGaps(contract, worker) : [];
  // One worker must support both the job's pinned features and the exact request sent to the queue.
  const required = new Set(requestFeatures);
  const { state } = job;
  if (state?.buildReceiptVersion === 1) required.add("buildReceipts");
  if (state?.verificationVersion === 1) {
    required.add("verificationReceipts");
    required.add("protectedSamples");
  }
  if (state?.developmentCases) required.add("filteredQualification");
  if (state?.wholeProgram) {
    required.add("wholeProgram");
    if (contract?.mode === "batch") required.add("selfEvalProbe");
  }
  if (state?.dataset) required.add("datasetSeeds");
  if (state?.sharedQualificationEnabled) required.add("sharedQualification");
  if (state?.holdoutExclusion) required.add("holdoutExclusion");
  for (const feature of required) if (worker?.[feature] !== 1) gaps.push(`${feature}:1`);
  return gaps;
}

export function buildPolicy(
  job: AiJobEntity,
  options: Omit<AiBuildPolicy, "version"> = {}
): Pick<AiBuildInputs, "buildReceipts" | "taskContract"> {
  if (job.input?.features?.buildReceipts !== 1 && job.input?.features?.wholeProgram !== 1) return {};
  // Keep the first negotiated version across retries, even if the fleet changes.
  const contract = (job.state.workflow as AiWorkflowState)?.contract;
  const available = contract?.available?.filter(
    worker =>
      (!job.state.dataset || worker.datasetSeeds === 1) &&
      (!contract.value || !taskCapabilityGaps(contract.value, worker).length)
  );
  const optimized = (worker: AiRunnerCapabilities) =>
    worker.wholeProgram === 1 && ((contract?.value && contract.value.mode !== "batch") || worker.selfEvalProbe === 1);
  if (job.input?.features?.wholeProgram === 1 && job.state.wholeProgram === undefined && available?.length) {
    // The compiler optimization cannot be traded against an admitted guarantee.
    job.state.wholeProgram = available.some(
      worker =>
        optimized(worker) &&
        (job.input.features.buildReceipts !== 1 || worker.buildReceipts === 1) &&
        (job.input.features.verificationReceipts !== 1 ||
          (worker.verificationReceipts === 1 &&
            worker.protectedSamples === 1 &&
            (!job.input.features.developmentCases || worker.filteredQualification === 1) &&
            (!job.input.features.sharedQualification || worker.sharedQualification === 1)))
    )
      ? 1
      : 0;
  }
  if (job.input?.features?.buildReceipts !== 1) return {};
  const workers = available?.filter(worker => !job.state.wholeProgram || optimized(worker));
  if (job.state.buildReceiptVersion === undefined && workers?.length)
    job.state.buildReceiptVersion = workers.some(
      worker => worker.buildReceipts === 1 && (!contract.value || !taskCapabilityGaps(contract.value, worker).length)
    )
      ? 1
      : 0;
  if (job.input.features.verificationReceipts === 1 && job.state.verificationVersion === undefined && workers?.length)
    job.state.verificationVersion =
      job.state.buildReceiptVersion === 1 &&
      workers.some(
        worker =>
          worker.buildReceipts === 1 &&
          worker.verificationReceipts === 1 &&
          worker.protectedSamples === 1 &&
          (!contract.value || (contract.value.mode === "batch" && !taskCapabilityGaps(contract.value, worker).length))
      )
        ? 1
        : 0;
  return job.state.buildReceiptVersion === 1
    ? { buildReceipts: { version: 1 as const, ...options }, taskContract: contract?.value }
    : {};
}

interface Request extends AiCheckRequest {
  development?: DevelopmentPlan;
  jobId: string;
  operation?: string;
  replay?: AiReplayRequest;
  makeCode?: string;
  stdCode?: string;
  validatorCode?: string;
  checkerCode?: string;
  interactorCode?: string;
  managerCode?: string;
  quality?: {
    smallMakeCode: string;
    oracleCode: string;
    alternatives: { code: string }[];
    challenges: { code: string }[];
  };
}

function programs(request: Request): [string, string][] {
  if (request.operation === "development") return Object.entries(request.development.programs);
  if (request.operation === "replay") {
    const { replay } = request;
    if (replay.check === "compile")
      return Array.from({ length: replay.repeat }, () => [replay.role, replay.programs[replay.role]]);
    return Object.entries(replay.programs);
  }
  const sources: [string, string][] = [];
  if (request.operation !== "validate-reference") sources.push(["make", request.makeCode]);
  sources.push(["std", request.stdCode]);
  for (const role of ["interactor", "manager", "checker", "validator"] as const) {
    const code = request[`${role}Code`];
    if (code) sources.push([role, code]);
  }
  const { quality } = request;
  if (quality) {
    sources.push(["quality-small-make", quality.smallMakeCode], ["quality-oracle", quality.oracleCode]);
    quality.alternatives.forEach(({ code }, i) => sources.push([`quality-alt-${i}`, code]));
    quality.challenges.forEach(({ code }, i) => sources.push([`quality-challenge-${i}`, code]));
  }
  return sources;
}

// Stable UUIDv8 references. Equality and verification use the complete SHA-256 values.
export function reference(value: unknown) {
  const hash = aiContractDigest(value);
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-8${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

const invalid = () => new AiError("INVALID_SANDBOX_RESPONSE");

export function executionReceipts(
  request: Request,
  operationKey: string,
  result: VerificationResult & {
    execution?: unknown;
    validation?: { profiles?: string; selfEvalProfiles?: string; compiler?: CompilerExit };
    replay?: { runs?: unknown };
    development?: DevelopmentReport;
  },
  incomplete = false
): AiVerificationReceiptEntity[] {
  const execution = currentExecution(result);
  const builds = execution?.builds;
  const policy = request.buildReceipts;
  if (
    policy?.version !== 1 ||
    !builds ||
    builds.operationKey !== operationKey ||
    !execution.runtime.environment ||
    !execution.work ||
    (!incomplete && result.validation?.profiles !== aiContractDigest(request.profiles)) ||
    !Number.isFinite(Date.parse(execution.finishedAt)) ||
    Date.parse(execution.finishedAt) < Date.parse(execution.startedAt)
  )
    throw invalid();
  const { contract, qualityPolicy, receiptVersion, attemptId, runtime, startedAt, finishedAt } = execution;
  const compile = request.operation === "replay" && request.replay.check === "compile";
  const dev = request.operation === "development" ? result.development : undefined;
  if (
    request.operation === "development" &&
    (request.verification || !validDevelopmentReport(request.development, dev))
  )
    throw invalid();
  const short = dev && (dev.status === "limit" || dev.failure?.verdict === "compile");
  const compiler = dev && compilerExit(result.validation?.compiler);
  const inconclusive =
    incomplete || interrupted(dev, compiler) || (dev && ["limit", "unstable", "unreproduced"].includes(dev.status));
  const runs = compile ? parseAiReplayRuns(result.replay?.runs, request.replay.repeat) : null;
  const expected = programs(request);
  const ordinary = needsSelfEvalProbe(request) ? selfEvalProfiles(request.profiles) : null;
  if (
    !!ordinary !== !!request.selfEvalProbe ||
    (!incomplete && ordinary && result.validation?.selfEvalProfiles !== aiContractDigest(ordinary))
  )
    throw invalid();
  const mainCount = expected.length;
  if (ordinary) {
    // A failed compile may leave only one of the two independent builds.
    const reported = builds.items.slice(mainCount);
    if (!incomplete || reported.some(item => item.role === "make")) expected.push(["make", request.makeCode]);
    if (!incomplete || reported.some(item => item.role === "validator"))
      expected.push(["validator", request.validatorCode]);
  }
  const freshBuilds = builds.items.filter(item => !item.reused).length;
  if (
    (compile && !incomplete && !runs) ||
    (policy.admission && (!compile || (!incomplete && runs.length !== 1))) ||
    (incomplete || short ? expected.length < builds.items.length : expected.length !== builds.items.length) ||
    freshBuilds !== execution.work.freshBuilds ||
    builds.items.length - freshBuilds !== execution.reuse.builds
  )
    throw invalid();

  const capability = {
    ...(dev && { compoundExecution: 1 as const }),
    buildReceipts: policy.version,
    ...(request.verification && { verificationReceipts: 1 as const })
  };
  const common = {
    jobId: request.jobId,
    attemptId,
    operationId: reference({ jobId: request.jobId, operationKey }),
    policyHash: aiContractDigest({ contract, qualityPolicy, receiptVersion, capability }),
    runtimeHash: aiContractDigest(runtime),
    evidenceArtifactId: null,
    createdAt: new Date(finishedAt),
    expiresAt: null
  };
  const summary = {
    ...(dev && { phase: dev.phase }),
    version: 1 as const,
    operationKey,
    operation: request.operation || "generate",
    capability,
    startedAt,
    finishedAt
  };
  const id = (ordinal: number) => reference({ jobId: request.jobId, attemptId, ordinal });
  const rows = expected.slice(0, builds.items.length).map(([name, source], ordinal): AiVerificationReceiptEntity => {
    const item = builds.items[ordinal];
    const selfEval = ordinal >= mainCount;
    if (!!item.selfEval !== selfEval) throw invalid();
    const subject = aiBuildSubject(
      selfEval ? { ...request, profiles: ordinary } : request,
      name,
      source,
      runtime,
      contract,
      builds.testlib
    );
    const passed = incomplete || short ? !!item.binary : !compile || runs[ordinal].outcome === "passed";
    const steps = subject.dependencies.grader ? (subject.dependencies.abi ? 4 : 3) : 1;
    if (
      item.role !== subject.role ||
      item.key !== aiContractDigest(subject) ||
      (subject.profile.testlib && !builds.testlib) ||
      (compile && !policy.admission && item.reused) ||
      !!item.binary !== passed ||
      (!passed && !incomplete && !short && runs[ordinal].kind !== "compile_error") ||
      (!item.reused && (item.steps > steps || (passed && item.steps !== steps)))
    )
      throw invalid();
    return {
      ...common,
      id: id(ordinal),
      kind: "build",
      subjectDigest: item.key,
      basisDigest: aiContractDigest({ operationKey, ordinal }),
      profileHash: aiContractDigest(subject.profile),
      fresh: Number(!item.reused),
      outcome: passed ? "pass" : inconclusive ? "inconclusive" : "fail",
      summary: { ...summary, kind: "build", ordinal, subject, item }
    };
  });
  const buildIds = rows.map(row => row.id);
  if (!!request.verification !== !!execution.verification) throw invalid();
  const evidence = request.verification ? checkEvidence(request, execution, result, incomplete) : null;
  for (const { item, id: checkId, observation, credit, subjectDigest, profileHash } of evidence?.rows || []) {
    const kind = item.basis ? "comparison" : "run";
    rows.push({
      ...common,
      id: checkId,
      kind,
      subjectDigest,
      profileHash,
      basisDigest: aiContractDigest({ checkId, basis: item.basis, expected: item.expected }),
      fresh: Number(!item.origin),
      outcome: item.outcome === "pass" ? "pass" : item.outcome === "unknown" ? "inconclusive" : "fail",
      summary: { ...summary, kind, subjectDigest, observation, credit, item }
    });
  }
  const failed =
    (dev && dev.status !== "ok") ||
    rows.some(row => row.kind === "build" && row.outcome !== "pass") ||
    !!result.qualification?.baselines?.length ||
    !!result.qualification?.rejected?.length ||
    (Array.isArray(result.replay?.runs) && result.replay.runs.some(run => run.outcome === "failed"));
  rows.push({
    ...common,
    id: id(-1),
    kind: "operation",
    subjectDigest: operationKey,
    basisDigest: aiContractDigest(builds),
    profileHash: aiContractDigest(request.profiles),
    fresh: Number(
      freshBuilds > 0 || !!dev?.counts.cases || !!evidence?.counters.programLaunches || !!evidence?.counters.comparisons
    ),
    outcome: inconclusive ? "inconclusive" : failed ? "fail" : "pass",
    summary: {
      ...summary,
      kind: "operation",
      ...(dev && {
        experiment: {
          status: dev.status,
          counts: dev.counts,
          report: aiContractDigest(dev),
          ...(compiler && { compiler })
        }
      }),
      ...(request.dataset && { dataset: request.dataset }),
      ...(request.replay?.generatorDraw && { generatorDraw: request.replay.generatorDraw }),
      runtime,
      builds: buildIds,
      ...(evidence?.draws && { draws: evidence.draws }),
      ...(evidence?.inputs && { inputs: evidence.inputs }),
      ...(evidence?.development && { development: evidence.development }),
      ...(execution.verification?.preparation && { preparation: execution.verification.preparation }),
      ...(execution.verification?.discovery && {
        discovery: {
          subtask: execution.verification.discovery.subtask,
          digest: aiContractDigest(execution.verification.discovery.inputs),
          proof: execution.verification.discovery.proof
        }
      }),
      ...(evidence && {
        verification: {
          task: request.verification.task,
          interface: aiContractDigest({ type: request.problemType, contract: request.taskContract }),
          comparator: builds.items.find(item => item.role === "checker")?.key ||
            request.checker || { type: "lines", caseSensitive: true }
        }
      }),
      counters: {
        ...evidence?.counters,
        freshBuilds,
        reusedBuilds: execution.reuse.builds,
        compilerSteps: builds.items.reduce((sum, item) => sum + item.steps, 0)
      }
    }
  });
  return rows;
}

/** One atomic insert per attempt, including all its builds. Recollection can
 * confirm an exact prior insert but cannot update any immutable observation. */
export async function storeExecutionReceipts(manager: EntityManager, rows: AiVerificationReceiptEntity[]) {
  await verifyOrigins(manager, rows);
  const chunks = Array.from({ length: Math.ceil(rows.length / 250) }, (_, i) => rows.slice(i * 250, (i + 1) * 250));
  try {
    if (chunks.length === 1) await retryTransaction(() => manager.insert(AiVerificationReceiptEntity, rows));
    else
      await transactionWithRetry(manager, "READ COMMITTED", async tx => {
        for (const batch of chunks) {
          // eslint-disable-next-line no-await-in-loop -- Same transaction and bounded parameter count.
          await tx.insert(AiVerificationReceiptEntity, batch);
        }
      });
  } catch (error) {
    if (error.code !== "ER_DUP_ENTRY" && error.driverError?.code !== "ER_DUP_ENTRY") throw error;
    for (const batch of chunks) {
      // eslint-disable-next-line no-await-in-loop -- Bound replay validation memory.
      const previous = await manager.findBy(AiVerificationReceiptEntity, {
        jobId: rows[0].jobId,
        id: In(batch.map(row => row.id))
      });
      const digest = (row: AiVerificationReceiptEntity) => aiContractDigest({ ...row, createdAt: +row.createdAt });
      const saved = new Map(previous.map(row => [row.id, digest(row)]));
      if (batch.some(row => digest(row) !== saved.get(row.id))) throw invalid();
    }
  }
}
