import { randomUUID } from "crypto";
import { constants, promises as fs } from "fs";
import { createConnection } from "net";
import os from "os";
import path from "path";

import { forwardRef, Inject, Injectable, OnModuleDestroy, OnModuleInit, Optional } from "@nestjs/common";
import { InjectDataSource } from "@nestjs/typeorm";

import {
  AI_BUNDLE,
  aiContractDigest,
  needsSelfEvalProbe,
  selfEvalProfiles,
  AiFrames,
  storageCounts,
  validStorage,
  aiProgressCounter,
  AiProgressWindow,
  AI_FULL_PROBES,
  AI_PROGRESS_PHASE_LIMIT,
  AI_EVIDENCE_FILE,
  AI_EVIDENCE_LIMITS,
  AI_EXECUTION_PROTOCOL_VERSION,
  AI_QUALITY_POLICY_VERSION,
  AI_RECEIPT_VERSION,
  AiExecutionProgress,
  AiFailureKind,
  AiRunFailure,
  JudgeTaskType,
  JudgeUploadTarget,
  parseAiJudgeTelemetry,
  parseAiRunFailure
} from "@libreoj/judge-protocol";

import {
  AI_RUNNER_CAPABILITIES,
  currentRunnerCapabilities,
  validDevelopment,
  validControls,
  CONTROL_WALL_MS,
  validProtocolRequest,
  taskCapabilityGaps,
  generatedFileLimit,
  type AiRunnerCapabilities,
  type AiTaskContract
} from "@libreoj/judge-protocol";

import { DataSource, EntityManager, In, IsNull, LessThan, Not, Raw } from "typeorm";

import { aiSite } from "./configuration/site";

import { measure, currentSpan, judgeSeries } from "./observability/trace";
import { observeAssignment, collectedSeries } from "./observability/remote";
import { withJobEvents } from "./observability/events";
import { recordExecutionWork, recordJudgeCoverage, recordObjectBytes } from "./ai-job-metrics";
import { AiJobCoordinator } from "./ai-job-coordinator.service";
import { protectedInputs, workerSnapshot } from "./ai-sample-provenance";
import { localSampleName, pruneSampleInputs } from "./ai-sample-snapshot";
import { promotionEnabled, PROMOTIONS, VERIFIED_FILES, type PromotedCase } from "./ai-promotion";
import { AiExecutionMode, defaultAiExecutionMode, localRunnerSocket } from "./ai-execution-mode";
import { generatorFeedback, verificationContext } from "./ai-check-receipts";
import { loadResult, splitResult } from "./ai-result-storage";
import { executionCapabilityGaps, executionReceipts, storeExecutionReceipts } from "./ai-execution-receipts";
import { controlAuthorized } from "./verification/controls";
import { authorizeProtocol } from "./ai-protocol-execution";
import { appendTransfers, difference, withTransfers } from "./ai-storage";
import { takeReads } from "./ai-storage-meter";
import { unpackResults } from "./ai-bundle";
import { AiCompletion } from "./ai-completion";
import { currentNode } from "./graph/context";
import { lockLease } from "./operation/lease";
import { AiOperationEntity } from "./operation/operation.entity";
import { drawValues, sweepDatasets, verifyDrawInputs } from "./ai-dataset";
import { AiExecutionEntity, AiExecutionState } from "./ai-execution.entity";
import { AiJobEntity } from "./ai.entity";
import { confirmExclusion, exclusionRequest } from "./ai-holdout";
import { routingFailure, runnerStatus } from "./ai-evidence-policy";
import { requestSources } from "./ai-repair";
import { AiError } from "./ai.types";
import { aiCancellationError, awaitAiActive, currentAiRuntime, waitForAiDelay } from "./ai-runtime";
import { AiEvidenceService, EvidenceSource, RecordOptions } from "./ai-evidence.service";
import { AI_RESULT_RETENTION, aiOperationKey, AiExecutionProvenance, currentExecution } from "./ai-operation";

import { afterPrimary } from "../database/primary-key";

import { retryTransaction, transactionWithRetry } from "../database/transaction-retry";

import { logger } from "../logger";
import {
  FileService,
  hashLocalFile,
  JUDGE_FILE_DOWNLOAD_EXPIRE_TIME,
  MinioSignFor,
  TEMPORARY_OBJECT_PREFIX
} from "../file/file.service";
import { JudgeQueueService, JudgeTask, JudgeTaskPriorityType } from "../judge/judge-queue.service";
import { JudgeTaskCompletion, JudgeTaskService, JudgeTaskObservation } from "../judge/judge-task-service.interface";
import {
  aiRequirements,
  requiredAiFeatures,
  skippedAiRequirements,
  type AiRequiredFeature
} from "../judge/ai-requirements";
import { JudgeGateway } from "../judge/judge.gateway";
import { RedisService } from "../redis/redis.service";

/** Where an AI job's programs run: the local AI runner of this server's judge, or any judge machine. */
export type { AiExecutionMode } from "./ai-execution-mode";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- The versioned runner wire payload is checked by the AI service's consumers.
type RunnerRequest = any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- As above
type RunnerMessage = any;

interface AiExecutionExtraInfo {
  request: RunnerRequest;
  resultBundle?: 1;
  sampleFiles: { name: string; uuid: string }[];
  // A replay's kept files: links signed when the task is sent
  transfers?: { name: string; url: string; size: number; sha256: string }[];
}

/** A kept file a replay sends: the stored object, and its content. */
export interface AiReplayTransfer {
  name: string;
  object: string;
  size: number;
  sha256: string;
}

// How a job's result was come by: the operation, and where the result came from (see AiExecutionProvenance)
type RunnerOperation = Pick<AiExecutionProvenance, "origin" | "result" | "task" | "judgeRuntimeId"> & { key: string };

const OBJECT_PREFIX = `${TEMPORARY_OBJECT_PREFIX}ai-execution/`;
const MAX_REQUEST = 16 * 1024 * 1024;
const MAX_TOTAL = 8 * 1024 * 1024 * 1024;
const MAX_FILES = 20000;
// What a generation writes, as the AI runner names its files: the test data (1.in, 1.out, …) and the sources it
// checked (make.cpp, std.cpp, …)
const isGeneratedFile = (name: unknown) =>
  typeof name === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(name) && name !== "result.json";
const SHA256 = /^[0-9a-f]{64}$/;
const JOB_CHECK_INTERVAL = 2000;
// A run no judge machine has taken by then fails: none may be online that runs AI programs
const QUEUE_WAIT_LIMIT = 15 * 60 * 1000;
const SWEEP_INTERVAL = 10 * 60 * 1000;
// Failed and canceled runs and their objects are deleted this much later; their AI job has collected them by then.
// A failed data job can recollect its current unsealed final. Qualifications and
// other predecessors already have durable reports and need no physical files.
const graphOutputPin = `JSON_VALUE(j.input, '$.engine') = 'graph'
  AND (j.status IN ('queued','running') OR (j.status = 'failed' AND j.action = 'testdata'))
  AND JSON_VALUE(j.state,'$.graphRetired') IS NULL
  AND JSON_VALUE(j.state,'$.testdataManifestId') IS NULL AND JSON_VALUE(j.state,'$.solutionResult.ref.id') IS NULL`;
const FINISHED_RETENTION = 60 * 60 * 1000;
// Longer than any run's execution budget (4 hours) and wait
const ACTIVE_LIMIT = 5 * 60 * 60 * 1000;
const REDIS_KEY_SWEEP_TURN = "ai-execution:sweep-turn";
const ACTIVE_STATES = [AiExecutionState.Queued, AiExecutionState.Running];

const proofPrefix = (taskId: string) => `${OBJECT_PREFIX}${taskId}/proof-`;
const requestObject = (taskId: string) => `${OBJECT_PREFIX}${taskId}/request.json`;
// A replay's kept files, as objects and their content (the judge gets links to them when it takes the task)
const transfersObject = (taskId: string) => `${OBJECT_PREFIX}${taskId}/transfers.json`;
// Runs of a job's own steps; a replay runs beside them
const WORKFLOW_OPERATIONS = ["generate", "validate-reference", "qualify", "development", "protocol", "controls"];
const REPLAY_DIRECTORY = () => process.env.HYHOJ_AI_SAMPLE_INPUTS_DIR || "/opt/LLMOJ/data/ai-sample-inputs";
const fileObject = (taskId: string, name: string) => `${OBJECT_PREFIX}${taskId}/files/${name}`;
// A failed run's evidence, uploaded by the judge before it reports the failure
const evidenceUploadObject = (taskId: string, name: string) => `${OBJECT_PREFIX}${taskId}/evidence/${name}`;
const EVIDENCE_UPLOAD = "evidence/";
// Failures of the transport and time limits the backend observes itself, as typed failures
const OBSERVED_FAILURES: Record<string, AiFailureKind> = {
  SANDBOX_TIMEOUT: "budget_exhausted",
  SANDBOX_UNAVAILABLE: "infrastructure_error",
  SANDBOX_DISCONNECTED: "infrastructure_error",
  INVALID_SANDBOX_RESPONSE: "infrastructure_error",
  INVALID_SANDBOX_FILE: "infrastructure_error",
  TESTDATA_TOO_LARGE: "output_limit"
};
const MAX_FAILURE_FILE = 1024 * 1024;

/** How long a run may take: from its number of program runs, as the AI runner computes its own budget. */
export function aiExecutionBudget(request: RunnerRequest): number {
  if (request.operation === "controls") return CONTROL_WALL_MS;
  if (request.operation === "protocol") return request.protocol.wallMs;
  if (request.operation === "development") return request.development.limits.wallMs;
  if (request.operation === "capabilities") return 10000;
  return Math.min(
    4 * 60 * 60 * 1000,
    180000 +
      (request.cases.length +
        (request.boundaryCases?.length || 0) * (3 + (request.quality?.alternatives.length || 0)) +
        (request.samples?.length || 0) +
        (request.sampleFiles?.length || 0) +
        (request.protocolSamples?.length || 0) +
        (request.quality
          ? (request.quality.fuzzCases.length +
              request.cases.length +
              (request.quality.searchBatches ? AI_FULL_PROBES : request.quality.extraAttempts)) *
            (3 + request.quality.alternatives.length + request.quality.challenges.length)
          : 0) +
        // A replay's runs: its program, the one it's compared with, and the checker
        (request.replay ? request.replay.repeat * 3 : 0)) *
        Math.max(20000, (request.stdTimeLimitMs || 5000) * (request.problemType === "Communication" ? 2 : 1) + 15000)
  );
}

/**
 * Runs the programs of AI jobs (generators, reference solutions, validators, checkers) to make or check test data.
 * By default a job uses the local runner if its socket exists. Otherwise it queues an AiExecution task for a judge
 * advertising the required protocol, capabilities, quality policy and receipt version. Remote runs transfer files
 * through storage. LLMOJ_AI_EXECUTION=local|judges selects the mode explicitly.
 */
@Injectable()
export class AiExecutionService
  implements JudgeTaskService<AiExecutionProgress, AiExecutionExtraInfo>, OnModuleInit, OnModuleDestroy
{
  // Each job keeps the mode its run started with, until it's cleaned up
  private readonly modes = new Map<string, AiExecutionMode>();

  // Failures whose runner reported them with evidence (recorded or not): not recorded again as unclassified
  private reportedFailures: WeakSet<object>;

  private get reported() {
    // Tests build this service without its constructor
    this.reportedFailures ||= new WeakSet();
    return this.reportedFailures;
  }

  private sweepTimer: ReturnType<typeof setInterval>;

  @Inject(AiJobCoordinator) private readonly coordinator: AiJobCoordinator;

  constructor(
    @InjectDataSource()
    private readonly connection: DataSource,
    private readonly fileService: FileService,
    private readonly judgeQueueService: JudgeQueueService,
    @Inject(forwardRef(() => JudgeGateway))
    private readonly judgeGateway: JudgeGateway,
    private readonly redisService: RedisService,
    @Optional()
    private readonly evidence?: AiEvidenceService
  ) {}

  private completionHints: AiCompletion;
  private get notifications() {
    this.completionHints ||= new AiCompletion(this.redisService);
    return this.completionHints;
  }

  onModuleInit(): void {
    // Nest can copy constructor fields onto a forward reference. Register
    // the resolved service, with its injected coordinator and completion map.
    this.completionHints ||= new AiCompletion(this.redisService);
    this.judgeQueueService.registerTaskType(JudgeTaskType.AiExecution, this);
    this.sweepTimer = setInterval(() => {
      this.sweepTurn().catch(() => logger.error(`Failed to clean up AI runs on judge machines`));
      if (defaultAiExecutionMode() === "local")
        this.sweepLocalOutputs().catch(() => logger.error("Failed to clean local AI outputs"));
      // This host's input directory isn't shared with the backend that wins the distributed sweep.
      pruneSampleInputs(id => this.connection.manager.existsBy(AiJobEntity, { id, status: "running" })).catch(() =>
        logger.error(`Failed to clean up local AI samples`)
      );
    }, SWEEP_INTERVAL);
    this.sweepTimer.unref();
  }

  onModuleDestroy(): void {
    this.completionHints?.close();
    clearInterval(this.sweepTimer);
  }

  private get repository() {
    return this.connection.getRepository(AiExecutionEntity);
  }

  /** Where the job's programs run; the same for the whole job until `cleanup`. */
  mode(jobId: string): AiExecutionMode {
    let mode = this.modes.get(jobId);
    if (!mode) {
      mode = defaultAiExecutionMode();
      this.modes.set(jobId, mode);
    }
    return mode;
  }

  private readonly deferredChecks = new WeakMap<AiJobEntity, () => Promise<void>>();

  // Only runQueued knows the full operation key. A completed row lets this claim reach that check,
  // but a compile or any fresh dispatch must still pass the original capability check first.
  async deferForCompletedRun(job: AiJobEntity, check: () => Promise<void>): Promise<boolean> {
    if (this.mode(job.id) !== "judges") return false;
    const completed = await this.repository.existsBy({
      jobId: job.id,
      operation: In(WORKFLOW_OPERATIONS),
      operationKey: Not(IsNull()),
      state: AiExecutionState.Complete
    });
    if (completed) {
      let pending: Promise<void>;
      this.deferredChecks.set(job, () => {
        pending ||= check().then(async () => {
          await this.coordinator.assertJob(job);
          this.deferredChecks.delete(job);
        });
        return pending;
      });
    }
    return completed;
  }

  async beforeFreshDispatch(job: AiJobEntity) {
    await this.deferredChecks?.get(job)?.();
  }

  private async judgeCapabilities(
    job: AiJobEntity,
    contract?: AiTaskContract,
    requestFeatures?: readonly AiRequiredFeature[]
  ): Promise<AiRunnerCapabilities[]> {
    const probe = () => awaitAiActive(this.judgeGateway.availableAiCapabilities());
    const compatible = (workers: AiRunnerCapabilities[]) => {
      if (!contract && !requestFeatures) return workers.length > 0;
      return workers.some(worker => !executionCapabilityGaps(job, contract, worker, requestFeatures).length);
    };
    let available = await probe();
    let ready = compatible(available);
    if (ready) return available;

    // The first machine to reconnect may lack a feature already admitted for this job.
    const { step } = job;
    const deadline = Date.now() + QUEUE_WAIT_LIMIT;
    await this.coordinator.progress(job, "judge.queued", job.progress);
    /* eslint-disable no-await-in-loop -- One cancellable poll at a time while the job is still ours. */
    while (!ready && Date.now() < deadline) {
      await waitForAiDelay(Math.min(JOB_CHECK_INTERVAL, deadline - Date.now()));
      await this.coordinator.assertJob(job);
      available = await probe();
      ready = compatible(available);
    }
    /* eslint-enable no-await-in-loop */
    if (!available.length)
      throw new AiError("SANDBOX_UNAVAILABLE", "No AI judge machine became available within 15 minutes");
    await this.coordinator.progress(job, step, job.progress);
    if (requestFeatures && !ready) {
      const needsUpgrade =
        requestFeatures.some(f => f === "smallGeneratorSearch" || f === "searchBatches" || f === "targetMeanings") &&
        !available.some(worker => requestFeatures.every(f => worker[f] === 1));
      throw new AiError("AI_CAPABILITY_UNSUPPORTED", needsUpgrade ? "This task needs a newer judge" : "");
    }
    return available;
  }

  /** Admission probes have no execution lease or persisted mode. They answer for this moment and wait for no judge. */
  async admissionCapabilities() {
    const id = randomUUID();
    try {
      if (this.mode(id) === "judges") return await this.judgeGateway.availableAiCapabilities();
      return await this.availableCapabilities({ id } as AiJobEntity);
    } finally {
      this.modes.delete(id);
    }
  }

  async availableCapabilities(
    job: AiJobEntity,
    verified?: AiTaskContract,
    required?: readonly AiRequiredFeature[]
  ): Promise<AiRunnerCapabilities[]> {
    if (this.mode(job.id) === "judges") return await this.judgeCapabilities(job, verified, required);
    try {
      const result = await this.runLocal(
        job,
        { jobId: job.id, operation: "capabilities", cases: [] },
        async () => undefined,
        async () => undefined
      );
      return result.protocolVersion >= AI_EXECUTION_PROTOCOL_VERSION && currentRunnerCapabilities(result.capabilities)
        ? [result.capabilities]
        : [];
    } catch {
      return [];
    }
  }

  private async requireDevelopmentWorker(job: AiJobEntity) {
    if (
      !(await this.availableCapabilities(job)).some(
        worker =>
          worker.compoundExecution === 1 &&
          worker.buildReceipts === 1 &&
          (!job.state?.wholeProgram || worker.wholeProgram === 1)
      )
    )
      throw new AiError("AI_CAPABILITY_UNSUPPORTED");
  }

  /** The directory a generation's files are in on this server. */
  outputDirectory(jobId: string): string {
    return this.mode(jobId) === "local"
      ? path.join(process.env.HYHOJ_AI_GENERATED_DIR || "/opt/LLMOJ/data/ai-generated", jobId)
      : path.join(os.tmpdir(), "ai-execution", jobId);
  }

  /**
   * Runs a request as the local AI runner takes it. Sample files carry the stored files they are (`inputUuid`,
   * `outputUuid`). Resolves with the runner's "complete" message, and `operation`: the logical operation it is (see
   * ai-operation.ts) and where its result came from. A result of the same operation is collected again rather than
   * made again, until the job acknowledges it.
   */
  async run(
    job: AiJobEntity,
    request: RunnerRequest,
    progress: (value: RunnerMessage) => Promise<void>,
    checkJob: () => Promise<unknown>
  ): Promise<RunnerMessage> {
    if (
      request.verification?.official &&
      (request.verification.official !== 1 ||
        (request.operation || "generate") !== "generate" ||
        !job.state?.dataset ||
        request.jobId !== job.id)
    )
      throw new AiError("AI_CAPABILITY_UNSUPPORTED");
    if (request.operation === "controls") {
      await checkJob();
      if (!validControls(request) || !controlAuthorized(request) || request.jobId !== job.id)
        throw new AiError("AI_CAPABILITY_UNSUPPORTED");
    } else if (request.controls !== undefined) throw new AiError("AI_CAPABILITY_UNSUPPORTED");
    if (request.operation === "protocol") {
      await checkJob();
      await authorizeProtocol(this.connection.manager, job, request);
    } else if (request.protocol !== undefined) throw new AiError("AI_CAPABILITY_UNSUPPORTED");
    if (
      request.operation === "development" &&
      (!validDevelopment(request.development) || request.dataset || request.verification || !request.buildReceipts)
    )
      throw new AiError("AI_CAPABILITY_UNSUPPORTED");
    if (
      request.caseValues !== undefined ||
      (request.dataset && (request.dataset.id !== job.state?.dataset?.id || request.dataset.version !== 1)) ||
      (request.buildReceipts !== undefined && (request.buildReceipts?.version !== 1 || request.jobId !== job.id)) ||
      (request.taskContract && taskCapabilityGaps(request.taskContract, AI_RUNNER_CAPABILITIES).length) ||
      (request.requiredQualityPolicy !== undefined && request.requiredQualityPolicy !== AI_QUALITY_POLICY_VERSION) ||
      (request.requiredReceiptVersion !== undefined && request.requiredReceiptVersion !== AI_RECEIPT_VERSION)
    )
      throw new AiError("AI_CAPABILITY_UNSUPPORTED");
    const exclusions = ["qualify", "generate"].includes(request.operation || "generate")
      ? exclusionRequest(job)
      : undefined;
    if (job.state?.dataset && ["qualify", "generate"].includes(request.operation || "generate"))
      request = { ...request, dataset: job.state.dataset };
    request = {
      ...request,
      ...(needsSelfEvalProbe(request) && { selfEvalProbe: 1 }),
      ...(request.verification && (await verificationContext(this.connection.manager, request))),
      ...(exclusions && { holdoutExclusion: exclusions }),
      requiredQualityPolicy: AI_QUALITY_POLICY_VERSION,
      requiredReceiptVersion: AI_RECEIPT_VERSION
    };
    // Its key covers the stored files the sample files are; the runner gets their names
    const key = aiOperationKey(job.id, request);
    return await measure("judge", { logicalId: key, role: request.operation || "generate" }, async span => {
      const result = await withTransfers(
        this.connection?.manager,
        { jobId: job.id, operationKey: key, operation: request.operation || "generate" },
        this.mode(job.id) === "local" ? "local" : "backend",
        () => this.runOperation(job, request, progress, checkJob, key),
        takeReads(job)
      );
      confirmExclusion(exclusions, key, result.holdoutProof);
      await this.confirmExecution(job, request, key, result);
      if (span && result.operation?.result !== "new") span.reuse = result.operation?.result;
      return result;
    });
  }

  private async confirmExecution(
    job: AiJobEntity,
    request: RunnerRequest,
    key: string,
    message: RunnerMessage,
    incomplete = false
  ) {
    if (
      !incomplete &&
      request.selfEvalProbe &&
      message.validation?.selfEvalProfiles !== aiContractDigest(selfEvalProfiles(request.profiles))
    )
      throw new AiError("INVALID_SANDBOX_RESPONSE");
    let rejection: AiError;
    if (request.buildReceipts) {
      if (request.jobId !== job.id) throw new AiError("INVALID_SANDBOX_RESPONSE");
      const report = request.dataset && request.verification && currentExecution(message)?.verification;
      const cached =
        report &&
        (await verifyDrawInputs(this.connection.manager, request, report.checks, incomplete, !!report.discovery));
      const rows = executionReceipts(
        request,
        key,
        message,
        incomplete,
        error => {
          rejection = error;
        },
        cached
      );
      await storeExecutionReceipts(this.connection.manager, rows);
      if (request.operation === "protocol" && !incomplete) message.protocolReceiptId = rows[rows.length - 1].id;
      if (request.buildReceipts.admission && !incomplete) message.buildReceiptId = rows[0].id;
    }
    recordExecutionWork(job, currentExecution(message));
    if (rejection) throw rejection;
  }

  private async confirmPartial(job: AiJobEntity, request: RunnerRequest, partialExecution: unknown) {
    if (request.buildReceipts && partialExecution) {
      await this.confirmExecution(job, request, request.operationKey, { execution: partialExecution }, true);
      return currentExecution({ execution: partialExecution })?.verification?.discovery;
    }
    return undefined;
  }

  private async runOperation(
    job: AiJobEntity,
    request: RunnerRequest,
    progress: (value: RunnerMessage) => Promise<void>,
    checkJob: () => Promise<unknown>,
    key: string
  ) {
    let phase = "queued";
    const report = async (value: RunnerMessage) => {
      if (value?.phase) phase = String(value.phase);
      await progress(value);
    };
    const keyed = { ...request, operationKey: key };
    try {
      if (this.mode(job.id) === "local") {
        await this.harvestLocal(job);
        if (request.verification?.official || request.operation === "controls" || request.operation === "protocol") {
          const required = requiredAiFeatures(request);
          if (
            !(await this.availableCapabilities(job)).some(
              worker => !executionCapabilityGaps(job, request.taskContract, worker, required).length
            )
          )
            throw new AiError("AI_CAPABILITY_UNSUPPORTED");
        }
        if (request.operation === "development") {
          await this.requireDevelopmentWorker(job);
          await checkJob();
        }
        const { reused, ...message } = await this.runLocal(
          job,
          {
            ...keyed,
            ...(keyed.dataset && (await drawValues(this.connection.manager, keyed))),
            ...(request.sampleFiles
              ? {
                  sampleFiles: request.sampleFiles.map(({ inputFile, outputFile }) => ({
                    inputFile: localSampleName(request.sampleSnapshot, inputFile),
                    outputFile: localSampleName(request.sampleSnapshot, outputFile)
                  }))
                }
              : {})
          },
          report,
          checkJob
        );
        const operation: RunnerOperation = { key, origin: "local", result: reused ? "collected-again" : "new" };
        return { ...message, operation };
      }
      return await this.runQueued(job, keyed, report, checkJob);
    } catch (error) {
      await this.observe(job, request, error, phase);
      throw error;
    }
  }

  // Failed runs' observations (review Part III, W01)

  // How a failure of this run is recorded: a tutorial's solution that fails its check doesn't end the job
  private recordOptions(job: AiJobEntity, operation: string, candidateFailure: boolean): RecordOptions {
    return {
      runToken: job.runToken,
      ...(operation === "validate-reference" && candidateFailure ? { context: "tutorial-reference" as const } : {})
    };
  }

  // Records a run's failure with its evidence; returns its observation, or nothing if it couldn't be recorded
  private async recordFailure(
    job: AiJobEntity,
    failure: AiRunFailure,
    source: EvidenceSource,
    options: RecordOptions
  ): Promise<string> {
    if (!this.evidence) return undefined;
    try {
      return await this.evidence.record(job, failure, source, options);
    } catch {
      logger.error(`Failed to record the failure of an AI run of job ${job.id}`);
      return undefined;
    }
  }

  // Records a failure without evidence of the runner's (the backend's own observation), unless one is recorded
  private async observe(job: AiJobEntity, request: RunnerRequest, error: unknown, phase: string) {
    if (
      !this.evidence ||
      !(error instanceof AiError) ||
      error.discoveredDomain ||
      error.observationId ||
      this.reported.has(error)
    )
      return;
    const kind =
      error.code === "SANDBOX_GENERATION_FAILED" ? "unclassified" : (OBSERVED_FAILURES[error.code] as AiFailureKind);
    if (!kind) return;
    const operation = request.operation === "validate-reference" ? "validate-reference" : "generate";
    try {
      error.observationId = await this.evidence.recordObserved(
        job,
        randomUUID(),
        {
          kind,
          phase,
          summary: error.code,
          ...(kind === "unclassified"
            ? {
                evidenceError:
                  this.mode(job.id) === "local"
                    ? "The AI runner kept no evidence"
                    : "The judge machine kept no evidence: update it (judge protocol version 6)"
              }
            : {})
        },
        operation,
        this.recordOptions(job, operation, error.candidateFailure === true)
      );
    } catch {
      logger.error(`Failed to record the failure of an AI run of job ${job.id}`);
    }
  }

  // The local runner's evidence, in the job's directory until its cleanup
  private localEvidence(jobId: string): EvidenceSource {
    const directory = path.join(this.outputDirectory(jobId), "failure");
    return {
      origin: "local",
      fetch: async name => (AI_EVIDENCE_FILE.test(name) ? { path: path.join(directory, name) } : null)
    };
  }

  // A judge machine's evidence, uploaded with its run; copied here to be checked and stored
  private judgeEvidence(taskId: string): EvidenceSource {
    return {
      origin: "judge",
      fetch: async (name, size) => {
        if (!AI_EVIDENCE_FILE.test(name)) return null;
        const directory = await fs.mkdtemp(path.join(os.tmpdir(), "ai-evidence-"));
        const done = () => fs.rm(directory, { recursive: true, force: true });
        try {
          await this.fileService.downloadFileToPath(
            evidenceUploadObject(taskId, name),
            path.join(directory, name),
            size
          );
        } catch {
          await done();
          return null;
        }
        return { path: path.join(directory, name), done };
      }
    };
  }

  // A failure the local runner kept but wasn't recorded (e.g. the backend restarted): recorded before the next run
  private async harvestLocal(job: AiJobEntity) {
    if (!this.evidence) return;
    let file: fs.FileHandle;
    try {
      file = await fs.open(
        path.join(this.outputDirectory(job.id), "failure", "failure.json"),
        // eslint-disable-next-line no-bitwise
        constants.O_RDONLY | constants.O_NOFOLLOW
      );
    } catch {
      return;
    }
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > MAX_FAILURE_FILE) return;
      const failure = parseAiRunFailure(JSON.parse(await file.readFile("utf8")));
      if (failure)
        await this.evidence.record(job, failure, this.localEvidence(job.id), {
          ...(failure.operation === "validate-reference" ? { context: "tutorial-reference" as const } : {})
        });
    } catch {
      logger.error(`Failed to record an earlier failure of an AI run of job ${job.id}`);
    } finally {
      await file.close();
    }
  }

  /**
   * Failed runs of a judge machine whose failure wasn't recorded (e.g. the backend restarted): recorded, then removed.
   * Returns those that couldn't be recorded.
   */
  private async harvestFailed(where: { jobId?: string; taskId?: string }): Promise<string[]> {
    const unrecorded: string[] = [];
    if (!this.evidence) return unrecorded;
    const failed = await this.repository.find({ where: { ...where, state: AiExecutionState.Failed } });
    for (const execution of failed) {
      const failure = parseAiRunFailure(execution.result?.failure);
      // eslint-disable-next-line no-await-in-loop -- Few
      const job = failure ? await this.connection.getRepository(AiJobEntity).findOneBy({ id: execution.jobId }) : null;
      if (job) {
        try {
          // eslint-disable-next-line no-await-in-loop -- One at a time
          await withTransfers(this.connection.manager, execution, "backend", () =>
            this.evidence.record(job, failure, this.judgeEvidence(execution.taskId), {
              ...(failure.operation === "validate-reference" && execution.result?.candidateFailure
                ? { context: "tutorial-reference" as const }
                : {})
            })
          );
        } catch {
          logger.error(`Failed to record the failure of AI run ${execution.taskId}`);
          unrecorded.push(execution.taskId);
          continue;
        }
      }
      // eslint-disable-next-line no-await-in-loop -- One at a time
      await this.removeExecution(execution.taskId);
    }
    return unrecorded;
  }

  /**
   * The job published its result, and its checkpoint says so: everything its runs left is deleted (the local runner's
   * output, builds and inputs; or the runs on judge machines, their objects and the downloaded files).
   */
  async acknowledge(jobId: string): Promise<void> {
    await this.finish(jobId, true);
  }

  /** The job was canceled: as when it acknowledges its result, nothing of its runs is kept. */
  async discard(jobId: string): Promise<void> {
    await this.finish(jobId, true);
  }

  /**
   * The job stopped without publishing (it failed, or its run ended): its unfinished runs stop, and a completed one
   * stays for a retry of the same operation to collect, for AI_RESULT_RETENTION.
   */
  async release(jobId: string): Promise<void> {
    await this.finish(jobId, false);
  }

  /** As `discard` (before review Part III, W03, a job's runs left nothing to collect again). */
  async cleanup(jobId: string): Promise<void> {
    await this.discard(jobId);
  }

  private async finish(jobId: string, removeResults: boolean) {
    const mode = this.mode(jobId);
    this.modes.delete(jobId);
    if (mode === "local") {
      // The local runner keeps a completed result (and the job's builds and inputs) until it's asked to clean up
      if (removeResults) await this.cleanupLocal(jobId);
      return;
    }
    await this.cancelJobExecutions(jobId);
    if (removeResults)
      for (const execution of await this.workflowRuns(jobId))
        // eslint-disable-next-line no-await-in-loop -- Few
        await this.retire(execution);
    await fs.rm(path.join(os.tmpdir(), "ai-execution", jobId), { recursive: true, force: true });
  }

  // The runs of a job's steps (not its replays), latest first
  private async workflowRuns(jobId: string): Promise<AiExecutionEntity[]> {
    const rows = await this.repository.find({ where: { jobId }, order: { createdAt: "DESC" } });
    return rows.filter(row => WORKFLOW_OPERATIONS.includes(row.operation || "generate"));
  }

  // A run the job no longer collects: stopped if unfinished, its failure recorded if it can be, and removed
  private async retire(execution: AiExecutionEntity) {
    if (ACTIVE_STATES.includes(execution.state)) await this.cancelExecution(execution.taskId);
    else if (execution.state === AiExecutionState.Failed) await this.harvestFailed({ taskId: execution.taskId });
    else await this.removeExecution(execution.taskId);
  }

  // The local AI runner

  private cleanupLocal(jobId: string, localOperationId?: string): Promise<void> {
    return new Promise(resolve => {
      // A separate verb keeps older judges from interpreting this as whole-job cleanup.
      const request =
        localOperationId === undefined
          ? { operation: "cleanup", jobId }
          : { operation: "cleanup-operation", jobId, localOperationId };
      const socket = createConnection(localRunnerSocket());
      const timer = setTimeout(() => {
        socket.destroy();
        resolve();
      }, 10000);
      socket.on("connect", () => socket.write(`${JSON.stringify(request)}\n`));
      const frames = new AiFrames();
      socket.on("data", chunk => {
        try {
          for (const frame of frames.read(chunk, () => 1024 * 1024)) {
            if (["complete", "error"].includes(JSON.parse(frame).type)) {
              socket.end();
              break;
            }
          }
        } catch {
          socket.destroy();
        }
      });
      socket.on("error", () => {
        clearTimeout(timer);
        resolve();
      });
      socket.on("close", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  // Only present on an operation-scoped view. Transport paths never enter the logical request key.
  private readonly localOperationId?: string;

  private runLocal(
    job: AiJobEntity,
    request: RunnerRequest,
    progress: (value: RunnerMessage) => Promise<void>,
    checkJob: () => Promise<unknown>
  ): Promise<RunnerMessage> {
    const signal = currentAiRuntime()?.signal;
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(aiCancellationError(signal));
        return;
      }
      if (this.localOperationId) request = { ...request, localOperationId: this.localOperationId };
      const serialized = `${JSON.stringify(request)}\n`;
      const maximum = request.dataset ? MAX_REQUEST * 2 : MAX_REQUEST;
      if (Buffer.byteLength(serialized) > maximum) {
        reject(new AiError("SAMPLES_TOO_LARGE"));
        return;
      }
      const socket = createConnection(localRunnerSocket());
      const frames = new AiFrames();
      let settled = false;
      let finishing = false;
      let cleanup: () => void;
      const fail = (error: Error) => {
        if (settled) return;
        cleanup();
        socket.destroy();
        reject(error);
      };
      const counters = new AiProgressWindow(async value => {
        try {
          await progress({ type: "progress", ...value });
          return true;
        } catch (error) {
          fail(error);
          return false;
        }
      });
      const timer = setTimeout(() => fail(new AiError("SANDBOX_TIMEOUT")), aiExecutionBudget(request));
      const cancelTimer = setInterval(() => {
        checkJob().catch(fail);
      }, JOB_CHECK_INTERVAL);
      const abort = () => fail(aiCancellationError(signal));
      signal?.addEventListener("abort", abort, { once: true });
      // A legacy local runner receives no source-bearing request before proving policy compatibility.
      let admitted = false;
      const handshakeTimer = setTimeout(() => fail(new AiError("AI_CAPABILITY_UNSUPPORTED")), 5000);
      cleanup = () => {
        settled = true;
        counters.cancel();
        clearTimeout(handshakeTimer);
        clearTimeout(timer);
        clearInterval(cancelTimer);
        signal?.removeEventListener("abort", abort);
      };
      const finish = async (message: RunnerMessage) => {
        finishing = true;
        if (!(await counters.finish()) || settled) return;
        // A short run or a burst could otherwise finish between lease checks.
        await checkJob();
        if (settled) return;
        judgeSeries(message.telemetry, "local", currentExecution(message)?.runtime.judgeProgram);
        delete message.telemetry;
        if (message.type === "error") {
          const error = new AiError("SANDBOX_GENERATION_FAILED");
          error.discoveredDomain = await this.confirmPartial(job, request, message.partialExecution);
          error.candidateFailure = message.candidateFailure === true;
          // Keep the evidence before the job's output directory is cleaned up.
          const failure = parseAiRunFailure(message.failure);
          if (failure) {
            this.reported.add(error);
            error.failure = routingFailure(failure.observations[0]);
            error.generatorFeedback = generatorFeedback(
              request,
              currentExecution({ execution: message.partialExecution }),
              failure.observations[0]
            );
            error.observationId = await this.recordFailure(job, failure, this.localEvidence(job.id), {
              ...this.recordOptions(job, request.operation, error.candidateFailure),
              request: { ...request, caseValues: undefined, sources: requestSources(request) }
            });
          }
          throw error;
        }
        cleanup();
        socket.end();
        resolve(message);
      };
      socket.on("data", chunk => {
        if (settled || finishing) return;
        const maximumBytes = () => (admitted && request.verification ? 48 : 1) * 1024 * 1024;
        // Decode on arrival, so an older runner's entire burst can share pending
        // counters even when the first SQL update is still in flight.
        try {
          for (const line of frames.read(chunk, maximumBytes)) {
            const message = JSON.parse(line);
            if (!admitted) {
              if (
                message.type !== "capabilities" ||
                (this.localOperationId && message.aiCapabilities?.operationWorkspace !== 1) ||
                !(message.protocolVersion >= AI_EXECUTION_PROTOCOL_VERSION) ||
                !currentRunnerCapabilities(message.aiCapabilities) ||
                aiRequirements(request).some(name => skippedAiRequirements(message.aiCapabilities).includes(name)) ||
                (request.taskContract && taskCapabilityGaps(request.taskContract, message.aiCapabilities).length) ||
                !message.aiQualityPolicyVersions?.includes(AI_QUALITY_POLICY_VERSION) ||
                !message.aiReceiptVersions?.includes(AI_RECEIPT_VERSION)
              )
                throw new AiError("AI_CAPABILITY_UNSUPPORTED");
              admitted = true;
              clearTimeout(handshakeTimer);
              const snapshot = workerSnapshot(request.sampleSnapshot, [message.aiCapabilities]);
              const wire =
                snapshot === request.sampleSnapshot
                  ? serialized
                  : `${JSON.stringify({ ...request, sampleSnapshot: snapshot })}\n`;
              if (Buffer.byteLength(wire) > maximum) throw new AiError("SAMPLES_TOO_LARGE");
              socket.write(wire);
            } else if (message.type === "progress") counters.push(message);
            else if (message.type === "complete" || message.type === "error") finish(message).catch(fail);
            if (settled || finishing) break;
          }
        } catch (error) {
          fail(error instanceof AiError ? error : new AiError("INVALID_SANDBOX_RESPONSE"));
        }
      });
      socket.on("error", () => fail(new AiError("SANDBOX_UNAVAILABLE")));
      socket.on("close", () => {
        // The runner ends its socket immediately after writing the terminal
        // message. Keep cancellation and lease checks alive until it settles.
        if (!finishing) fail(new AiError("SANDBOX_DISCONNECTED"));
      });
    });
  }

  // Judge machines

  private async dispatchWorkflow(job: AiJobEntity, request: RunnerRequest) {
    await this.beforeFreshDispatch(job);
    const protect = protectedInputs(request.sampleSnapshot).length > 0;
    const required = requiredAiFeatures(request);
    const contract = request.taskContract ?? job.state?.workflow?.contract?.value ?? job.input?.task?.contract;
    const available =
      contract || required.length || protect ? await this.judgeCapabilities(job, contract, required) : [];
    const sampleFiles: AiExecutionEntity["sampleFiles"] = [];
    for (const sample of request.sampleFiles || []) {
      if (!sample.inputUuid || !sample.outputUuid) throw new AiError("HIDDEN_SAMPLE_FILE_MISSING");
      sampleFiles.push(
        { name: sample.inputFile, uuid: sample.inputUuid },
        { name: sample.outputFile, uuid: sample.outputUuid }
      );
    }
    const runnerRequest = {
      ...request,
      ...(protect && {
        sampleSnapshot: workerSnapshot(
          request.sampleSnapshot,
          request.verification ? [AI_RUNNER_CAPABILITIES] : available
        )
      }),
      ...(request.sampleFiles
        ? { sampleFiles: request.sampleFiles.map(({ inputFile, outputFile }) => ({ inputFile, outputFile })) }
        : {})
    };
    const serialized = Buffer.from(JSON.stringify(runnerRequest));
    if (serialized.length > MAX_REQUEST) throw new AiError("SAMPLES_TOO_LARGE");
    return await this.dispatch(job.id, request.operationKey, request.operation || "generate", serialized, sampleFiles);
  }

  private async runQueued(
    job: AiJobEntity,
    request: RunnerRequest,
    progress: (value: RunnerMessage) => Promise<void>,
    checkJob: () => Promise<unknown>
  ): Promise<RunnerMessage> {
    const signal = currentAiRuntime()?.signal;
    if (signal?.aborted) throw aiCancellationError(signal);
    const key: string = request.operationKey;
    const runs = await this.workflowRuns(job.id);
    for (const execution of runs.filter(row => row.operationKey !== key)) {
      // Qualification can repeat after a restart. Only the later generation step knows its own operation key.
      if (
        request.operation === "qualify" &&
        execution.operation === "generate" &&
        execution.operationKey &&
        (execution.state === AiExecutionState.Complete || ACTIVE_STATES.includes(execution.state))
      )
        continue;
      // eslint-disable-next-line no-await-in-loop -- Few
      await this.retire(execution);
    }
    const same = runs.filter(row => row.operationKey === key);
    // A completed run of this operation, made under the current contract: collected again
    for (const execution of same.filter(row => row.state === AiExecutionState.Complete)) {
      // eslint-disable-next-line no-await-in-loop -- Only the matching completed attempt.
      await loadResult(this.fileService, proofPrefix(execution.taskId), execution);
      if (currentExecution(execution.result?.result)) {
        // eslint-disable-next-line no-await-in-loop -- Recheck ownership after reading the retained result.
        await checkJob();
        if (signal?.aborted) throw aiCancellationError(signal);
        // eslint-disable-next-line no-await-in-loop -- Once
        return await this.collect(job, request, execution, "collected-again");
      }
      // eslint-disable-next-line no-await-in-loop -- At most a few
      await this.removeExecution(execution.taskId);
    }
    // An unfinished one: waited for again (the judge queue runs it again if its judge machine restarted meanwhile)
    const active = same.find(row => ACTIVE_STATES.includes(row.state));
    let taskId = active?.taskId;
    let result: RunnerOperation["result"] = "resumed";
    if (taskId) {
      if (active.state === AiExecutionState.Queued) await this.coordinator.progress(job, "judge.queued", job.progress);
      logger.log(`AI job ${job.id} waits again for its run on a judge machine (task ${taskId})`);
    } else {
      // A failure of this operation that the job never took (its backend restarted after the run failed) is the
      // operation's outcome, taken once. One it took is recorded already (or now), and a new attempt runs.
      const failed = same.find(row => row.state === AiExecutionState.Failed && !row.collectedAt);
      if (failed) {
        await loadResult(this.fileService, proofPrefix(failed.taskId), failed);
        await this.takeFailure(job, request, failed);
      }
      for (const execution of same.filter(row => row.state === AiExecutionState.Failed))
        // eslint-disable-next-line no-await-in-loop -- Few
        await this.harvestFailed({ taskId: execution.taskId });
      if (request.operation === "development") await checkJob();
      taskId = await this.dispatchWorkflow(job, request);
      result = "new";
    }
    for (const execution of same.filter(row => ACTIVE_STATES.includes(row.state) && row.taskId !== taskId))
      // eslint-disable-next-line no-await-in-loop -- Few
      await this.cancelExecution(execution.taskId);
    return await this.waitFor(taskId, request, signal, checkJob, progress, async execution => {
      if (execution.state === AiExecutionState.Complete) return await this.collect(job, request, execution, result);
      return await this.takeFailure(job, request, execution);
    });
  }

  // Queues a new attempt of an operation; returns its task ID
  private async dispatch(
    jobId: string,
    operationKey: string,
    operation: string,
    serialized: Buffer,
    sampleFiles: AiExecutionEntity["sampleFiles"],
    transfers?: AiReplayTransfer[]
  ): Promise<string> {
    const taskId = randomUUID();
    const request = JSON.parse(serialized.toString());
    const requirements = aiRequirements(request);
    // This private field belongs to the stored execution, never to the
    // operation identity or the request sent to a runner.
    if (request.buildReceipts)
      serialized = Buffer.from(JSON.stringify({ ...request, deliveryBundle: aiSite().resultBundle }));
    await withTransfers(this.connection.manager, { jobId, operationKey, operation, taskId }, "backend", async () => {
      await this.fileService.putTemporaryObject(requestObject(taskId), serialized);
      if (transfers)
        await this.fileService.putTemporaryObject(transfersObject(taskId), Buffer.from(JSON.stringify(transfers)));
    });
    await transactionWithRetry(this.connection, "READ COMMITTED", async manager => {
      const graph = currentNode();
      if (graph) {
        if (jobId !== graph.lease.jobId || graph.operation.kind !== "judge") throw new AiError("OPERATION_LEASE_LOST");
        const { row } = await lockLease(manager, graph.lease);
        // A crash can separate delivery from the report commit. Pin only this attempt.
        if (row.budget.node === "final" && operation === "generate")
          await manager.update(AiOperationEntity, row.id, { executionId: taskId });
      }
      // The fresh UUID is private to this transaction. Submit to the queue and notify
      // only once the task exists, with no second upload or external dispatch on retry.
      await manager.insert(AiExecutionEntity, {
        taskId,
        jobId,
        state: AiExecutionState.Queued,
        sampleFiles,
        progress: null,
        result: null,
        uploads: null,
        createdAt: new Date(),
        finishedAt: null,
        operationKey,
        operation,
        collectedAt: null
      });
      await this.judgeQueueService.enqueue(
        taskId,
        JudgeTaskType.AiExecution,
        JudgeTaskPriorityType.Lowest,
        manager,
        requirements
      );
    });
    this.judgeQueueService.notifyJobsAvailable();
    logger.log(`AI job ${jobId} runs its programs on a judge machine (task ${taskId}, ${operation})`);
    return taskId;
  }

  // Waits for a run to finish, reporting its progress; `finished` takes its result or failure
  private async waitFor(
    taskId: string,
    request: RunnerRequest,
    signal: AbortSignal,
    checkJob: () => Promise<unknown>,
    progress: (value: RunnerMessage) => Promise<void>,
    finished: (execution: AiExecutionEntity) => Promise<RunnerMessage>
  ): Promise<RunnerMessage> {
    const started = Date.now();
    const deadline = started + QUEUE_WAIT_LIMIT + aiExecutionBudget(request);
    let checked = Date.now();
    let reported = "";
    try {
      for (;;) {
        if (signal?.aborted) throw aiCancellationError(signal);
        const hint = this.notifications.register(taskId, signal);
        try {
          if (Date.now() - checked >= JOB_CHECK_INTERVAL) {
            // eslint-disable-next-line no-await-in-loop -- Polled in turn
            await checkJob();
            checked = Date.now();
          }
          // eslint-disable-next-line no-await-in-loop -- Polled in turn
          const execution = await this.repository.findOneBy({ taskId });
          if (!execution) throw new AiError("SANDBOX_DISCONNECTED");
          if (signal?.aborted) throw aiCancellationError(signal);
          if (execution.state === AiExecutionState.Canceled) throw new AiError("SANDBOX_DISCONNECTED");
          const counter = execution.progress?.phase && aiProgressCounter(execution.progress);
          if (counter && JSON.stringify(counter) !== reported) {
            reported = JSON.stringify(counter);
            // eslint-disable-next-line no-await-in-loop -- Reported in order
            await progress({ type: "progress", ...counter });
          }
          if (signal?.aborted) throw aiCancellationError(signal);
          if (execution.state === AiExecutionState.Complete || execution.state === AiExecutionState.Failed) {
            // eslint-disable-next-line no-await-in-loop -- A new owner must collect this result instead.
            await checkJob();
            if (signal?.aborted) throw aiCancellationError(signal);
            // eslint-disable-next-line no-await-in-loop -- Only for the winning receipt.
            await loadResult(this.fileService, proofPrefix(taskId), execution);
            if (signal?.aborted) throw aiCancellationError(signal);
            // eslint-disable-next-line no-await-in-loop -- Once
            return await finished(execution);
          }
          if (execution.state === AiExecutionState.Queued && Date.now() - started > QUEUE_WAIT_LIMIT)
            throw new AiError(
              "SANDBOX_UNAVAILABLE",
              `No judge machine took the AI run within 15 minutes; one of protocol version ${AI_EXECUTION_PROTOCOL_VERSION} must be online`
            );
          if (Date.now() > deadline) throw new AiError("SANDBOX_TIMEOUT");
          // eslint-disable-next-line no-await-in-loop -- Polled in turn
          await hint.wait();
        } finally {
          hint.dispose();
        }
      }
    } catch (error) {
      // A job that lost its lease (another backend runs it now) attaches to the run again; otherwise nobody waits for
      // it any more. A no-op once it has finished.
      if (!(error instanceof AiError && ["JOB_LEASE_LOST", "OPERATION_LEASE_LOST"].includes(error.code)))
        await this.cancelExecution(taskId).catch(() => logger.error(`Failed to cancel AI run ${taskId}`));
      throw error;
    }
  }

  // Takes a failed run's outcome: its failure is recorded with its evidence and the run removed, or else the run is
  // marked taken (it's never taken again; the sweep records what it can and removes it)
  private async takeFailure(job: AiJobEntity, request: RunnerRequest, execution: AiExecutionEntity): Promise<never> {
    recordJudgeCoverage(job, execution.result);
    collectedSeries(execution);
    const error = new AiError("SANDBOX_GENERATION_FAILED", runnerStatus(execution.result?.message));
    error.discoveredDomain = await this.confirmPartial(job, request, execution.result?.partialExecution);
    error.candidateFailure = execution.result?.candidateFailure === true;
    const failure = parseAiRunFailure(execution.result?.failure);
    if (failure) {
      this.reported.add(error);
      error.generatorFeedback = generatorFeedback(
        request,
        currentExecution({ execution: execution.result?.partialExecution }),
        failure.observations[0]
      );
      error.failure = routingFailure(failure.observations[0]);
      error.observationId = await this.recordFailure(job, failure, this.judgeEvidence(execution.taskId), {
        ...this.recordOptions(job, request.operation, error.candidateFailure),
        request: { ...request, sources: requestSources(request) }
      });
    }
    if (error.observationId) await this.removeExecution(execution.taskId);
    else
      await retryTransaction(() => this.repository.update({ taskId: execution.taskId }, { collectedAt: new Date() }));
    throw error;
  }

  // The default transport downloads and checks all generated files. The pilot defers case bytes to the
  // manifest's immutable copy and digest check. Either run stays until its job acknowledges publication.
  private async collect(
    job: AiJobEntity,
    request: RunnerRequest,
    execution: AiExecutionEntity,
    result: RunnerOperation["result"]
  ): Promise<RunnerMessage> {
    recordJudgeCoverage(job, execution.result);
    collectedSeries(execution);
    return await measure("collect", { logicalId: execution.operationKey }, () =>
      this.collectFiles(job, request, execution, result)
    );
  }

  /** Re-materialize an already verified final on a different coordinator. Never dispatch from this path. */
  async recollectFinal(job: AiJobEntity, saved: RunnerMessage): Promise<RunnerMessage> {
    const { key: operationKey, task: taskId } = saved.operation;
    if (!job.runToken || !operationKey || !taskId) throw new AiError("INVALID_SANDBOX_RESPONSE");
    const execution = await this.repository.findOneBy({
      taskId,
      jobId: job.id,
      operation: "generate",
      operationKey,
      state: AiExecutionState.Complete
    });
    if (!execution) throw new AiError("ARTIFACT_UNAVAILABLE");
    await loadResult(this.fileService, proofPrefix(taskId), execution);
    const attempt = currentExecution(saved);
    if (!attempt || currentExecution(execution.result.result)?.attemptId !== attempt.attemptId)
      throw new AiError("INVALID_SANDBOX_RESPONSE");
    const request = { operation: "generate", operationKey, jobId: job.id };
    const restored = await withTransfers(this.connection.manager, execution, "backend", () =>
      this.collectFiles(job, request, execution, "collected-again")
    );
    // Use the attested logical report, not a replacement of its corpus or counters.
    return {
      ...saved,
      directory: restored.directory,
      [PROMOTIONS]: restored[PROMOTIONS],
      [VERIFIED_FILES]: restored[VERIFIED_FILES]
    };
  }

  private async collectFiles(
    job: AiJobEntity,
    request: RunnerRequest,
    execution: AiExecutionEntity,
    result: RunnerOperation["result"]
  ): Promise<RunnerMessage> {
    const files = execution.result.files || [];
    const allowed = new Map((execution.uploads || []).map(file => [file.name, file.size]));
    const names = new Set<string>();
    let total = 0;
    for (const file of files) {
      if (
        !file ||
        !isGeneratedFile(file.name) ||
        names.has(file.name) ||
        !Number.isSafeInteger(file.size) ||
        file.size < 0 ||
        file.size > generatedFileLimit(file.name) ||
        (!execution.result.bundle && allowed.get(file.name) !== file.size) ||
        typeof file.sha256 !== "string" ||
        !SHA256.test(file.sha256)
      )
        throw new AiError("INVALID_SANDBOX_RESPONSE");
      names.add(file.name);
      total += file.size;
    }
    if (total > MAX_TOTAL) throw new AiError("TESTDATA_TOO_LARGE");
    const bundled = execution.result.bundle;
    if (!bundled && allowed.has(AI_BUNDLE)) throw new AiError("INVALID_SANDBOX_RESPONSE");
    if (
      bundled &&
      (execution.jobId !== job.id ||
        execution.result.telemetry?.attemptId !== bundled.attemptId ||
        execution.operationKey !== request.operationKey ||
        execution.operation !== (request.operation || "generate") ||
        execution.state !== AiExecutionState.Complete)
    )
      throw new AiError("INVALID_SANDBOX_RESPONSE");
    const packed = bundled
      ? await unpackResults(
          {
            jobId: job.id,
            operationKey: request.operationKey,
            taskId: execution.taskId,
            attemptId: currentExecution(execution.result.result)?.attemptId
          },
          bundled,
          files,
          allowed,
          async bytes => {
            const buffer = await this.fileService.readObject(fileObject(execution.taskId, AI_BUNDLE), bytes);
            recordObjectBytes(job, buffer.length);
            return buffer;
          }
        )
      : new Map<string, Buffer>();
    const directory = this.outputDirectory(job.id);
    const promotions =
      promotionEnabled() &&
      (job.runToken || aiSite().forcePromotion) &&
      (request.operation || "generate") === "generate"
        ? new Map<string, PromotedCase>()
        : null;
    if (promotions) {
      if (
        execution.jobId !== job.id ||
        execution.operation !== "generate" ||
        execution.operationKey !== request.operationKey ||
        execution.state !== AiExecutionState.Complete ||
        !job.runToken
      )
        throw new AiError("INVALID_SANDBOX_RESPONSE");
    }
    if (!promotions || packed.size) {
      await fs.rm(directory, { recursive: true, force: true });
      await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    }
    const verified = new Map<string, { size: number; sha256: string }>();
    for (const file of files) {
      if (packed.has(file.name)) {
        verified.set(file.name, { size: file.size, sha256: file.sha256 });
        // eslint-disable-next-line no-await-in-loop -- Only verified members reach private scratch.
        await fs.writeFile(path.join(directory, file.name), packed.get(file.name), { mode: 0o600, flag: "wx" });
        continue;
      }
      if (promotions) {
        if (/^[1-9]\d{0,3}\.(in|out)$/.test(file.name)) {
          promotions.set(file.name, {
            taskId: execution.taskId,
            operationKey: execution.operationKey,
            name: file.name,
            size: file.size,
            sha256: file.sha256
          });
        } else {
          // Source files come from the workflow's own admitted source. Still verify the judge's copy.
          // eslint-disable-next-line no-await-in-loop -- One streaming digest at a time.
          const stored = await this.fileService.hashStoredObject(fileObject(execution.taskId, file.name), file.size);
          recordObjectBytes(job, stored.size);
          if (stored.size !== file.size || stored.sha256 !== file.sha256) throw new AiError("INVALID_SANDBOX_FILE");
        }
        continue;
      }
      const target = path.join(directory, file.name);
      // eslint-disable-next-line no-await-in-loop -- One at a time
      const size = await this.fileService.downloadFileToPath(
        fileObject(execution.taskId, file.name),
        target,
        file.size
      );
      recordObjectBytes(job, size);
      // eslint-disable-next-line no-await-in-loop -- One at a time
      if ((await fs.stat(target)).size !== file.size || (await hashLocalFile(target)) !== file.sha256)
        throw new AiError("INVALID_SANDBOX_FILE");
    }
    if (!execution.collectedAt)
      await retryTransaction(() =>
        this.repository.update({ taskId: execution.taskId, collectedAt: IsNull() }, { collectedAt: new Date() })
      );
    const operation: RunnerOperation = {
      key: execution.operationKey,
      origin: "judge",
      result,
      task: execution.taskId,
      ...(Number.isSafeInteger(execution.result.judgeRuntimeId)
        ? { judgeRuntimeId: execution.result.judgeRuntimeId }
        : {})
    };
    return {
      ...execution.result.result,
      type: "complete",
      ...(request.operation === "validate-reference" ? {} : { directory }),
      ...(promotions ? { [PROMOTIONS]: promotions } : {}),
      ...(verified.size && { [VERIFIED_FILES]: verified }),
      files: files.map(file => file.name),
      operation
    };
  }

  private async cancelJobExecutions(jobId: string): Promise<void> {
    for (const { taskId, state } of await this.workflowRuns(jobId))
      // eslint-disable-next-line no-await-in-loop -- Few
      if (ACTIVE_STATES.includes(state)) await this.cancelExecution(taskId);
  }

  /**
   * Runs a replay of a kept failure (operation "replay") where the job's programs run: the kept files go to the local
   * runner as sample files, or to a judge machine as links it downloads. Resolves with the runner's "complete"
   * message, and `operation` (where it ran). A replay runs beside the job's own runs and never replaces them.
   */
  async replay(job: AiJobEntity, request: RunnerRequest, transfers: AiReplayTransfer[]): Promise<RunnerMessage> {
    if (
      request.caseValues !== undefined ||
      (request.dataset && request.jobId !== job.id) ||
      !!request.dataset !== !!request.replay?.generatorDraw ||
      (request.replay?.check === "generate" &&
        (job.state?.dataset || job.state?.datasetRevision) &&
        !request.dataset) ||
      (request.buildReceipts !== undefined && (request.buildReceipts?.version !== 1 || request.jobId !== job.id))
    )
      throw new AiError("AI_CAPABILITY_UNSUPPORTED");
    if (request.verification) {
      const files = Object.fromEntries(
        Object.entries(request.replay.files).map(([role, name]) => {
          const file = transfers.find(transfer => transfer.name === name);
          if (!file) throw new AiError("EVIDENCE_UNAVAILABLE");
          return [role, file.sha256];
        })
      );
      request = { ...request, verification: { ...request.verification, files } };
      request = { ...request, ...(await verificationContext(this.connection.manager, request)) };
    }
    const key = aiOperationKey(job.id, {
      ...request,
      transfers: transfers.map(({ name, sha256 }) => ({ name, sha256 }))
    });
    const role = request.replay?.check === "compile" ? `compile.${request.replay.role}` : "replay";
    return await measure("judge", { logicalId: key, role }, () =>
      withTransfers(
        this.connection?.manager,
        { jobId: job.id, operationKey: key, operation: "replay" },
        this.mode(job.id) === "local" ? "local" : "backend",
        () => this.runReplay(job, request, transfers, key)
      )
    );
  }

  private async runReplay(
    job: AiJobEntity,
    request: RunnerRequest,
    transfers: AiReplayTransfer[],
    key: string
  ): Promise<RunnerMessage> {
    const keyed = { ...request, operationKey: key, cases: [] };
    if (this.mode(job.id) === "local") {
      if (transfers.length) await this.coordinator.assertReplayAccess(job.id);
      // Replays use fixed evidence names. A separate input UUID also isolates a reclaimed lease.
      const isolated = this.localOperationId && transfers.length;
      const bucket = isolated ? randomUUID() : job.id;
      if (isolated) Object.assign(keyed, { replayInputId: bucket });
      const directory = path.join(REPLAY_DIRECTORY(), bucket);
      await fs.mkdir(directory, { recursive: true, mode: 0o700 });
      try {
        for (const transfer of transfers) {
          const target = path.join(directory, transfer.name);
          // eslint-disable-next-line no-await-in-loop -- At most three
          await fs.rm(target, { force: true });
          // eslint-disable-next-line no-await-in-loop -- At most three
          recordObjectBytes(job, await this.fileService.downloadFileToPath(transfer.object, target, transfer.size));
          // eslint-disable-next-line no-await-in-loop -- At most three
          if ((await hashLocalFile(target)) !== transfer.sha256) throw new AiError("EVIDENCE_UNAVAILABLE");
        }
        const message = await this.runLocal(
          job,
          keyed.dataset ? { ...keyed, ...(await drawValues(this.connection.manager, keyed)) } : keyed,
          async () => undefined,
          async () => undefined
        );
        const operation: RunnerOperation = { key, origin: "local", result: "new" };
        await this.confirmExecution(job, request, key, message);
        return { ...message, operation };
      } finally {
        if (isolated) await fs.rm(directory, { recursive: true, force: true });
        else
          for (const transfer of transfers)
            // eslint-disable-next-line no-await-in-loop -- At most three
            await fs.rm(path.join(directory, transfer.name), { force: true });
      }
    }
    const serialized = Buffer.from(JSON.stringify(keyed));
    if (serialized.length > MAX_REQUEST) throw new AiError("SAMPLES_TOO_LARGE");
    // A job's own replay (testing a repair, confirming a time limit) ends with the job: its cancellation cancels the
    // replay on the judge machine at once (review Part III, H09)
    const signal = currentAiRuntime()?.signal;
    if (signal?.aborted) throw aiCancellationError(signal);
    await this.beforeFreshDispatch(job);
    const required = requiredAiFeatures(keyed);
    if (required.includes("smallGeneratorSearch")) await this.judgeCapabilities(job, keyed.taskContract, required);
    const taskId = await this.dispatch(job.id, key, "replay", serialized, [], transfers);
    try {
      return await this.waitFor(
        taskId,
        keyed,
        signal,
        async () => undefined,
        async () => undefined,
        async execution => {
          recordJudgeCoverage(job, execution.result);
          collectedSeries(execution);
          if (execution.state === AiExecutionState.Failed) {
            await this.confirmPartial(job, keyed, execution.result?.partialExecution);
            throw new AiError("SANDBOX_GENERATION_FAILED", runnerStatus(execution.result?.message));
          }
          const operation: RunnerOperation = {
            key,
            origin: "judge",
            result: "new",
            task: taskId,
            ...(Number.isSafeInteger(execution.result.judgeRuntimeId)
              ? { judgeRuntimeId: execution.result.judgeRuntimeId }
              : {})
          };
          await this.confirmExecution(job, request, key, execution.result.result);
          return { ...execution.result.result, type: "complete", operation };
        }
      );
    } finally {
      await this.removeExecution(taskId).catch(() => logger.error(`Failed to remove AI replay ${taskId}`));
    }
  }

  // Stops an unfinished run, also on the judge machine running it
  private async cancelExecution(taskId: string): Promise<void> {
    const { affected } = await transactionWithRetry(this.connection, "READ COMMITTED", async manager => {
      const node = currentNode();
      if (node) {
        await lockLease(manager, node.lease);
        if (!(await manager.existsBy(AiExecutionEntity, { taskId, jobId: node.lease.jobId })))
          throw new AiError("OPERATION_LEASE_LOST");
      }
      const runtime = currentAiRuntime();
      if (!node && runtime?.runToken) {
        const job = await manager.findOne(AiJobEntity, {
          where: { id: runtime.jobId },
          select: ["runToken", "ownerId", "status"],
          lock: { mode: "pessimistic_write" }
        });
        if (!job || job.ownerId !== runtime.ownerId || job.runToken !== runtime.runToken || job.status !== "running")
          throw new AiError("JOB_LEASE_LOST");
      }
      await this.judgeQueueService.cancel(taskId, manager, JudgeTaskType.AiExecution);
      return await manager.update(
        AiExecutionEntity,
        { taskId, ...afterPrimary(manager, { state: In(ACTIVE_STATES) }) },
        { state: AiExecutionState.Canceled, finishedAt: new Date() }
      );
    });
    if (affected) {
      this.notifications.complete(taskId);
      await this.judgeGateway.notifyCancellation(taskId);
    }
  }

  private async removeExecution(taskId: string): Promise<void> {
    await transactionWithRetry(this.connection, "READ COMMITTED", async manager => {
      await this.judgeQueueService.cancel(taskId, manager);
      await manager.delete(AiExecutionEntity, { taskId });
    });
    const objects = await this.fileService.listTemporaryObjects(`${OBJECT_PREFIX}${taskId}/`);
    if (objects.length) await this.fileService.removeTemporaryObjects(objects.map(object => object.name));
  }

  // The judge queue

  async getTaskToBeSentToJudgeByTaskId(
    taskId: string,
    priority: number,
    observation?: JudgeTaskObservation
  ): Promise<JudgeTask<AiExecutionExtraInfo>> {
    const execution = await this.repository.findOneBy({ taskId, state: In(ACTIVE_STATES) });
    if (!execution) return null;
    if (observation) observeAssignment(this.connection, observation, execution);
    return await withJobEvents(
      this.connection,
      { id: execution.jobId },
      async () => {
        const span = currentSpan();
        if (span) span.logicalId = execution.operationKey || taskId;
        return await withTransfers(this.connection.manager, execution, "delivery", () =>
          this.prepareTask(taskId, priority, execution)
        );
      },
      "external"
    );
  }

  private async prepareTask(taskId: string, priority: number, execution: AiExecutionEntity) {
    const request = JSON.parse((await this.fileService.readObject(requestObject(taskId), MAX_REQUEST + 64)).toString());
    const bundle = request.deliveryBundle ?? aiSite().resultBundle;
    delete request.deliveryBundle;
    // A queued payload may have been written by another backend version, including before a rollback.
    // Check it again before handing source or artifact URLs to a worker selected under this backend's policy.
    if (
      request.caseValues !== undefined ||
      ((request.operation === "controls" || execution.operation === "controls" || request.controls !== undefined) &&
        (execution.operation !== "controls" ||
          !validControls(request) ||
          aiOperationKey(execution.jobId, request) !== execution.operationKey)) ||
      ((request.operation === "protocol" || execution.operation === "protocol") &&
        (execution.operation !== "protocol" ||
          !validProtocolRequest(request) ||
          aiOperationKey(execution.jobId, request) !== execution.operationKey)) ||
      (request.dataset &&
        (request.jobId !== execution.jobId ||
          request.operationKey !== execution.operationKey ||
          (request.operation || "generate") !== execution.operation)) ||
      (request.verification !== undefined && (!request.buildReceipts || request.verification?.version !== 1)) ||
      (request.buildReceipts !== undefined &&
        (request.buildReceipts?.version !== 1 ||
          request.jobId !== execution.jobId ||
          request.operationKey !== execution.operationKey)) ||
      (request.taskContract && taskCapabilityGaps(request.taskContract, AI_RUNNER_CAPABILITIES).length) ||
      (request.requiredQualityPolicy !== undefined && request.requiredQualityPolicy !== AI_QUALITY_POLICY_VERSION) ||
      (request.requiredReceiptVersion !== undefined && request.requiredReceiptVersion !== AI_RECEIPT_VERSION)
    )
      throw new AiError("AI_CAPABILITY_UNSUPPORTED");
    // A private compile also uses replay, with no kept evidence.
    let pending: AiReplayTransfer[] = [];
    if (execution.operation === "replay") {
      pending = JSON.parse((await this.fileService.readObject(transfersObject(taskId), 64 * 1024)).toString());
      if (!Array.isArray(pending)) throw new AiError("AI_CAPABILITY_UNSUPPORTED");
    }
    // Permissions may have changed while this assignment waited in the queue.
    if (execution.operation === "development" || pending.length)
      await this.coordinator.assertReplayAccess(execution.jobId);
    else await this.coordinator.assertJob({ id: execution.jobId });
    if (request.dataset) Object.assign(request, await drawValues(this.connection.manager, request));
    const transfers: AiExecutionExtraInfo["transfers"] = [];
    for (const transfer of pending)
      transfers.push({
        name: transfer.name,
        size: transfer.size,
        sha256: transfer.sha256,
        // eslint-disable-next-line no-await-in-loop -- At most three
        url: await this.fileService.signDownloadLink({
          uuid: transfer.object,
          downloadFilename: null,
          expiresSeconds: JUDGE_FILE_DOWNLOAD_EXPIRE_TIME,
          signFor: MinioSignFor.Judge
        })
      });
    await retryTransaction(() =>
      this.repository.update(
        { taskId, ...afterPrimary(this.connection, { state: AiExecutionState.Queued }) },
        { state: AiExecutionState.Running }
      )
    );
    return new JudgeTask<AiExecutionExtraInfo>(
      taskId,
      JudgeTaskType.AiExecution,
      JudgeTaskPriorityType.Lowest,
      priority,
      {
        request,
        ...(request.buildReceipts && bundle === true && { resultBundle: 1 as const }),
        sampleFiles: execution.sampleFiles,
        ...(transfers.length ? { transfers } : {})
      }
    );
  }

  async onTaskProgress(
    taskId: string,
    progress: AiExecutionProgress,
    completion?: JudgeTaskCompletion,
    progressManager?: EntityManager
  ): Promise<boolean> {
    if (!progress || typeof progress !== "object") return false;
    if (progress.finished !== true) {
      if (completion) return false;
      const repository = progressManager?.getRepository(AiExecutionEntity) || this.repository;
      const where = { taskId, ...afterPrimary(this.connection, { state: In(ACTIVE_STATES) }) };
      const current = await repository.findOne({
        where,
        select: { taskId: true, progress: true, jobId: true, operationKey: true, operation: true }
      });
      if (!current) return false;
      if (progress.storage && progressManager) {
        const transfer = await this.workerTransfers(progressManager, current, progress);
        if (!transfer) return false;
        await repository.update(where, { progress: { ...current.progress, transfer } });
        return true;
      }
      const counter = aiProgressCounter(progress);
      const highWater = new Map(current.progress?.highWater);
      if (current.progress?.phase) highWater.set(current.progress.phase, current.progress.completed);
      if ((highWater.get(counter.phase) ?? -1) >= counter.completed) return true;
      if (!highWater.has(counter.phase) && highWater.size >= AI_PROGRESS_PHASE_LIMIT) return true;
      highWater.set(counter.phase, counter.completed);
      const { affected } = await repository.update(where, {
        state: AiExecutionState.Running,
        progress: {
          ...counter,
          highWater: [...highWater],
          ...(current.progress?.transfer && { transfer: current.progress.transfer })
        }
      });
      return affected === 1;
    }
    const valid =
      (progress.status === "Complete" &&
        progress.result &&
        typeof progress.result === "object" &&
        Array.isArray(progress.files) &&
        progress.files.length <= MAX_FILES) ||
      progress.status === "Failed";
    const telemetry = parseAiJudgeTelemetry(progress.telemetry);
    // Older task handlers report completed file transfers in the timing series.
    // Prefer actual request counters, which include retries, when present.
    let { storage } = progress;
    if (storage === undefined && telemetry) {
      const legacy = storageCounts();
      for (const { kind, count, bytes } of telemetry.series)
        if (kind === "upload" || kind === "download") legacy[kind] = { requests: count, bytes };
      if (legacy.upload.requests || legacy.download.requests) storage = legacy;
    }
    const partialExecution = currentExecution({ execution: progress.partialExecution });
    const result: AiExecutionProgress = valid
      ? {
          finished: true,
          status: progress.status,
          ...(telemetry ? { telemetry } : {}),
          ...(validStorage(storage) && { storage }),
          ...(progress.status === "Complete"
            ? {
                result: progress.result,
                files: progress.files,
                ...(progress.bundle !== undefined ? { bundle: progress.bundle } : {})
              }
            : {
                message: "AI execution failed",
                ...(partialExecution?.builds && { partialExecution }),
                candidateFailure: progress.candidateFailure === true,
                ...(parseAiRunFailure(progress.failure) ? { failure: parseAiRunFailure(progress.failure) } : {})
              })
        }
      : { finished: true, status: "Failed", message: "The judge machine sent an invalid result" };
    const large = splitResult(result);
    if (large) {
      const binding = await this.repository.findOneBy({ taskId, state: In(ACTIVE_STATES) });
      if (!binding) return false;
      await withTransfers(this.connection.manager, binding, "delivery", () =>
        this.fileService.putTemporaryObject(proofPrefix(taskId) + large.metadata.payload.sha256, large.data)
      );
    }
    const committed = await transactionWithRetry(this.connection, "READ COMMITTED", async (manager, afterCommit) => {
      if (completion && !(await completion.confirm(manager, afterCommit))) return false;
      if (telemetry && (result.storage?.upload.requests || result.storage?.download.requests)) {
        const active = await manager.findOne(AiExecutionEntity, {
          where: { taskId, ...afterPrimary(manager, { state: In(ACTIVE_STATES) }) },
          lock: { mode: "pessimistic_write" }
        });
        if (!active) return false;
        await this.workerTransfers(manager, active, result);
      }
      const { affected } = await manager.update(
        AiExecutionEntity,
        { taskId, ...afterPrimary(manager, { state: In(ACTIVE_STATES) }) },
        {
          state: result.status === "Complete" ? AiExecutionState.Complete : AiExecutionState.Failed,
          // With the runtime the backend recorded for the judge machine
          result: {
            ...(large?.metadata ?? result),
            ...(Number.isSafeInteger(completion?.fence)
              ? { fence: completion.fence, leaseCount: (completion.unfinishedLeases || 0) + 1 }
              : {}),
            ...(Number.isSafeInteger(completion?.judgeRuntimeId) ? { judgeRuntimeId: completion.judgeRuntimeId } : {})
          },
          finishedAt: new Date()
        }
      );
      return affected === 1;
    });
    if (committed) this.notifications.complete(taskId);
    return committed;
  }

  private async workerTransfers(manager: EntityManager, execution: AiExecutionEntity, progress: AiExecutionProgress) {
    const attempt = parseAiJudgeTelemetry(progress.telemetry)?.attemptId;
    if (
      !attempt ||
      !validStorage(progress.storage) ||
      progress.storage.copy.requests ||
      progress.storage.readback.requests
    )
      return null;
    const previous = execution.progress?.transfer;
    const counts = difference(progress.storage, previous?.attempt === attempt ? previous.counts : undefined);
    if (!validStorage(counts)) return null;
    await appendTransfers(
      manager,
      execution,
      "worker",
      counts,
      progress.finished && progress.status === "Complete",
      attempt
    );
    return { attempt, counts: progress.storage };
  }

  async listActiveTasks(): Promise<{ taskId: string; priority: number }[]> {
    const active = await this.repository.find({ select: ["taskId"], where: { state: In(ACTIVE_STATES) } });
    return active.map(({ taskId }) => ({ taskId, priority: JudgeTaskPriorityType.Lowest }));
  }

  async onTaskFailed(taskId: string, message: string): Promise<void> {
    const result = await transactionWithRetry(this.connection, "READ COMMITTED", manager =>
      manager.update(
        AiExecutionEntity,
        { taskId, ...afterPrimary(manager, { state: In(ACTIVE_STATES) }) },
        {
          state: AiExecutionState.Failed,
          result: { finished: true, status: "Failed", message: runnerStatus(message) || "AI execution failed" },
          finishedAt: new Date()
        }
      )
    );
    if (result.affected) this.notifications.complete(taskId);
  }

  /**
   * Upload forms for the files a run generated, each for exactly its size; or for a failed run's evidence, named and
   * bounded as AiRunFailure allows, before the run reports its failure.
   */
  async signUploads(
    taskId: string,
    files: { name: string; size: number }[],
    evidence = false
  ): Promise<JudgeUploadTarget[]> {
    const execution = await this.repository.findOneBy({ taskId, state: AiExecutionState.Running });
    if (evidence) return execution ? await this.signEvidenceUploads(execution, files) : [];
    if (!execution || !Array.isArray(files) || files.length === 0 || files.length > MAX_FILES) return [];
    const names = new Set<string>();
    let total = 0;
    for (const file of files) {
      if (
        !file ||
        !isGeneratedFile(file.name) ||
        names.has(file.name) ||
        !Number.isSafeInteger(file.size) ||
        file.size < 0 ||
        file.size > generatedFileLimit(file.name)
      )
        return [];
      names.add(file.name);
      total += file.size;
    }
    if (total > MAX_TOTAL) return [];
    const requested = files.map(({ name, size }) => ({ name, size }));
    const uploads = [
      ...(execution.uploads || []).filter(upload => upload.name.startsWith(EVIDENCE_UPLOAD)),
      ...requested
    ];
    await retryTransaction(() =>
      this.repository.update(
        { taskId, ...afterPrimary(this.connection, { state: AiExecutionState.Running }) },
        { uploads }
      )
    );
    return await Promise.all(
      requested.map(async ({ name, size }) => {
        const signed = await this.fileService.signJudgeUpload(fileObject(taskId, name), size);
        return {
          name,
          url: signed.url,
          extraFormData: signed.extraFormData as Record<string, string>,
          fileFieldName: signed.fileFieldName
        };
      })
    );
  }

  private async signEvidenceUploads(
    execution: AiExecutionEntity,
    files: { name: string; size: number }[]
  ): Promise<JudgeUploadTarget[]> {
    if (!Array.isArray(files) || !files.length || files.length > AI_EVIDENCE_LIMITS.observations * 4) return [];
    const names = new Set<string>();
    let total = 0;
    for (const file of files) {
      if (
        !file ||
        typeof file.name !== "string" ||
        !AI_EVIDENCE_FILE.test(file.name) ||
        names.has(file.name) ||
        !Number.isSafeInteger(file.size) ||
        file.size < 0 ||
        file.size > (file.name.endsWith(".input") ? AI_EVIDENCE_LIMITS.inputBytes : AI_EVIDENCE_LIMITS.artifactBytes)
      )
        return [];
      names.add(file.name);
      total += file.size;
    }
    if (total > AI_EVIDENCE_LIMITS.runBytes) return [];
    const uploads = [
      ...(execution.uploads || []).filter(upload => !upload.name.startsWith(EVIDENCE_UPLOAD)),
      ...files.map(({ name, size }) => ({ name: `${EVIDENCE_UPLOAD}${name}`, size }))
    ];
    await retryTransaction(() =>
      this.repository.update(
        { taskId: execution.taskId, ...afterPrimary(this.connection, { state: AiExecutionState.Running }) },
        { uploads }
      )
    );
    return await Promise.all(
      files.map(async ({ name, size }) => {
        const signed = await this.fileService.signJudgeUpload(evidenceUploadObject(execution.taskId, name), size);
        return {
          name,
          url: signed.url,
          extraFormData: signed.extraFormData as Record<string, string>,
          fileFieldName: signed.fileFieldName
        };
      })
    );
  }

  // Cleanup

  private async sweepTurn(): Promise<void> {
    let turn = true;
    try {
      turn = await this.redisService.takeTurn(REDIS_KEY_SWEEP_TURN, SWEEP_INTERVAL - 1000);
    } catch {
      /* clean up anyway */
    }
    if (turn) {
      await this.sweep();
      await sweepDatasets(this.connection);
    }
  }

  // The local judge cannot infer job retention from directory age. It owns deletion, and
  // only the backend can release a graph pin. Repeat failed cleanup on the next sweep.
  private async sweepLocalOutputs(now = Date.now()) {
    const root = process.env.HYHOJ_AI_GENERATED_DIR || "/opt/LLMOJ/data/ai-generated";
    const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
    const cutoff = now - AI_RESULT_RETENTION;
    const entries = await fs.readdir(root, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || !uuid.test(entry.name)) continue;
      const directory = path.join(root, entry.name);
      // eslint-disable-next-line no-await-in-loop -- Bound the sweep to one cleanup request at a time.
      const stat = await fs.lstat(directory).catch(() => null);
      if (!stat?.isDirectory()) continue;
      // eslint-disable-next-line no-await-in-loop -- A failed database read must leave the output intact.
      const pinned = await this.connection.manager
        .createQueryBuilder(AiJobEntity, "j")
        .select("j.status", "status")
        .addSelect("JSON_VALUE(j.state,'$.graphLocal')", "isolated")
        .addSelect("JSON_VALUE(j.state,'$.graphLinks.final.operationId')", "finalId")
        .where("j.id = :id", { id: entry.name })
        .andWhere(
          `(j.status IN ('running','queued') OR (${graphOutputPin} AND JSON_VALUE(j.state,'$.graphLinks.final.operationId') IS NOT NULL))`
        )
        .getRawOne<{ status: string; isolated: number | string; finalId: string }>();
      if (!pinned) {
        // eslint-disable-next-line no-await-in-loop -- The local runner excludes active work.
        if (stat.mtimeMs < cutoff) await this.cleanupLocal(entry.name);
        continue;
      }
      if (pinned.status !== "failed" || Number(pinned.isolated) !== 1 || !uuid.test(pinned.finalId)) continue;
      // Adding a later attempt changes the parent's mtime. Age each older workspace independently.
      // eslint-disable-next-line no-await-in-loop -- One job at a time.
      for (const operation of await fs.readdir(directory, { withFileTypes: true })) {
        if (!operation.isDirectory() || !uuid.test(operation.name) || operation.name === pinned.finalId) continue;
        // eslint-disable-next-line no-await-in-loop -- Bound filesystem and runner work.
        const output = await fs.lstat(path.join(directory, operation.name)).catch(() => null);
        // eslint-disable-next-line no-await-in-loop -- The runner locks each workspace separately.
        if (output?.isDirectory() && output.mtimeMs < cutoff) await this.cleanupLocal(entry.name, operation.name);
      }
    }
  }

  /** Stops runs that nobody waits for any more, and deletes old finished runs and the objects nothing refers to. */
  async sweep(now = Date.now()): Promise<void> {
    const stale = await this.repository.find({
      select: ["taskId"],
      where: { state: In(ACTIVE_STATES), createdAt: LessThan(new Date(now - ACTIVE_LIMIT)) }
    });
    // eslint-disable-next-line no-await-in-loop -- Few
    for (const { taskId } of stale) await this.cancelExecution(taskId);
    // A failed run nobody recorded (its job no longer waited) keeps its evidence: recorded first. One that can't be
    // recorded now is tried again, until it's as old as an active run may be.
    const failed = await this.repository.find({
      select: ["taskId"],
      where: { state: AiExecutionState.Failed, finishedAt: LessThan(new Date(now - FINISHED_RETENTION)) }
    });
    const retried: string[] = [];
    for (const { taskId } of failed)
      retried.push(
        // eslint-disable-next-line no-await-in-loop -- Few
        ...(await this.harvestFailed({ taskId }).catch(() => {
          logger.error(`Failed to record AI run ${taskId}`);
          return [taskId];
        }))
      );
    // A completed run stays for its job to collect again (it's deleted when the job acknowledges it), for a while
    await this.repository.delete({
      state: In([AiExecutionState.Failed, AiExecutionState.Canceled]),
      finishedAt: LessThan(new Date(now - FINISHED_RETENTION)),
      ...(retried.length ? { taskId: Not(In(retried)) } : {})
    });
    const jobs = this.connection.driver.escape(this.connection.getMetadata(AiJobEntity).tableName);
    const operations = this.connection.driver.escape(this.connection.getMetadata(AiOperationEntity).tableName);
    await this.repository.delete({
      jobId: Raw(
        column => `NOT EXISTS (SELECT 1 FROM ${jobs} j WHERE j.id = ${column} AND ${graphOutputPin}
          AND (j.status <> 'failed' OR (operation = 'generate' AND taskId = (
            SELECT o.executionId FROM ${operations} o WHERE o.jobId = j.id AND o.kind = 'judge'
              AND JSON_VALUE(o.budget,'$.node') = 'final'
            ORDER BY o.createdAt DESC, o.id DESC LIMIT 1))))`
      ),
      state: AiExecutionState.Complete,
      finishedAt: LessThan(new Date(now - AI_RESULT_RETENTION))
    });
    if (retried.length)
      await this.repository.delete({
        taskId: In(retried),
        finishedAt: LessThan(new Date(now - FINISHED_RETENTION - ACTIVE_LIMIT))
      });
    await this.evidence?.sweep(now);
    // Objects of runs that are gone. A run stores its request just before its row, so only old ones are deleted.
    const taskIdOf = (name: string) => name.slice(OBJECT_PREFIX.length).split("/")[0];
    const objects = (await this.fileService.listTemporaryObjects(OBJECT_PREFIX)).filter(
      object => +object.lastModified < now - FINISHED_RETENTION
    );
    const taskIds = [...new Set(objects.map(object => taskIdOf(object.name)))];
    const kept = new Set(
      taskIds.length
        ? (await this.repository.find({ select: ["taskId"], where: { taskId: In(taskIds) } })).map(row => row.taskId)
        : []
    );
    const unused = objects.filter(object => !kept.has(taskIdOf(object.name))).map(object => object.name);
    if (unused.length) await this.fileService.removeTemporaryObjects(unused);
  }
}
