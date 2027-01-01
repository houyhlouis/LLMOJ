/* eslint-disable no-bitwise */
import fs from "fs";
import path from "path";
import net from "net";
import crypto from "crypto";
import { pipeline } from "stream/promises";
import { Transform } from "stream";

import {
  AI_RUNNER_CAPABILITIES,
  AI_FULL_PROBES,
  searchValue,
  aiCompilerDiagnostic,
  CONTROL_WALL_MS,
  validControls,
  type ControlPlan,
  type ControlRequest,
  AiFrames,
  caseStdin,
  containsCaseValue,
  type AiGeneratorDraw,
  caseCoordinate,
  drawSampler,
  type AiDataset,
  type AiPurpose,
  type AiCaseValues,
  validHoldoutExclusion,
  validVerificationPolicy,
  type AiVerificationPolicy,
  type AiCheckBasis,
  type AiHoldoutExclusion,
  type AiBuildPolicy,
  aiAbiProbe,
  taskCapabilityGaps,
  validProtocolRequest,
  type ProtocolPlan,
  type ProtocolRequest,
  type AiTaskContract,
  type AiSampleSnapshot,
  AI_EXECUTION_PROTOCOL_VERSION,
  AI_QUALITY_POLICY_VERSION,
  AI_RECEIPT_VERSION,
  AiProgressWindow,
  aiContractDigest,
  needsSelfEvalProbe,
  selfEvalProfiles,
  aiReplayRequestError,
  fullCaseCredit,
  parseAiExecutionProfiles,
  type AiCorpusCase,
  type AiExecutionMeasure,
  type AiExecutionProfiles,
  type CurrentAiExecutionRecord,
  type AiFailureKind,
  type AiOutputComparison,
  type AiReplayRequest,
  type AiReplayRun,
  AI_INPUT_BYTES,
  generatedFileLimit
} from "@libreoj/judge-protocol";

import winston from "winston";

import Queue from "promise-queue";

import { SandboxResult, SandboxStatus } from "simple-sandbox";

import { bindInvocation, invocationId, judgeTelemetry, startTiming, timed, traceInvocation } from "./aiTelemetry";
import { AiChecks, inputIdentity, recordMeasure } from "./aiChecks";
import { checkBatch, waitForPreparation } from "./aiBatch";
import { runControls } from "./aiControls";
import { runDevelopment, validateDevelopment } from "./aiDevelopment";
import { verifySelfEval } from "./aiSelfEval";
import { preparations } from "./aiPreparation";
import { AiCohorts } from "./aiCohorts";
import { AI_RECEIPTS, AiReceipts } from "./aiReceipts";
import {
  acquireSampleSnapshot,
  checkSnapshot,
  discardSampleSnapshots,
  pruneSampleSnapshots,
  sampleBytes
} from "./aiSamples";
import { runProtocol } from "./aiProtocolExecution";
import { checkProtocolSymbols, protocolCompileFailure, protocolLinkSources, protocolLinkSteps } from "./aiProtocolLink";
import { protocolDiagnostics, ProtocolTransition } from "./aiProtocolDiagnostics";

import { compareBuiltin } from "./checkers/builtinBatch";
import { runBuiltinChecker } from "./checkers/builtin";
import { Checker, parseTestlibMessage } from "./checkers";
import { isOmittableString, omittableStringToString } from "./omittableString";
import {
  runTestcase as runInteractionTestcase,
  TestcaseStatusInteraction,
  ExtraParametersInteraction
} from "./task/submission/interaction";
import { testcaseResources } from "./task/submission/testcaseResources";
import { caseInputPipe, Disposer } from "./posixUtils";
import { CompileResultSuccess } from "./compile";
import {
  AiQuality,
  type QualityCandidate,
  QualityRequest,
  QualityVerdict,
  qualitySources,
  validateQuality
} from "./aiQuality";
import { describe, detailsOf, reclassify, runnerDiagnostic, runningSubtask, within } from "./aiFailure";
import { LocalOperations, operationDirectory, pruneScratchOutputs } from "./aiLocalOperations";
import { CancelScope, runInTurn } from "./cancelScope";
import { CanceledError } from "./error";
import { keepFailure, pinEvidence, profileOf, sourceHashesOf } from "./aiEvidence";
import { legacyProfiles, programDirectory, programSandbox, PROGRAM_FILE, roleProfile } from "./aiProfile";
import { AiBuilds, type AiCompiler, validateBuildPolicy } from "./aiBuilds";
import { discardJob, holdingJob, GeneratorInputs, pruneAiCheckpoints, runtimeIdentity } from "./aiCheckpoint";
import { cArchitectureUnavailable } from "./architecture";

import config from "./config";
import getLanguage from "./languages";
import { executionScheduler, runTaskQueued } from "./taskQueue";
import { COMPILE_RESERVATION } from "./executionScheduler";
import { ensureDirectoryEmpty } from "./utils";
import { waitForAll } from "./waitForAll";
import { launcher } from "./launcherClient";
import { AI_RUNNER_DESCRIPTOR_VARIABLE } from "./launcher/protocol";
import { setCloseOnExec } from "./launcher/native";
import {
  runSandbox,
  CpuAffinityStrategy,
  SANDBOX_INSIDE_PATH_SOURCE as SOURCE,
  SANDBOX_INSIDE_PATH_BINARY as BINARY,
  SANDBOX_INSIDE_PATH_WORKING as WORKING
} from "./sandbox";

export interface Request {
  holdoutExclusion?: AiHoldoutExclusion;
  dataset?: AiDataset;
  caseValues?: AiCaseValues;
  operation?:
    | "generate"
    | "cleanup"
    | "validate-reference"
    | "replay"
    | "capabilities"
    | "qualify"
    | "development"
    | "protocol"
    | "controls";
  controls?: ControlPlan;
  protocol?: ProtocolPlan;
  development?: import("@libreoj/judge-protocol").DevelopmentPlan;
  taskContract?: AiTaskContract;
  qualification?: "candidate";
  sharedQualification?: 1;
  buildDependencies?: string;
  buildReceipts?: AiBuildPolicy;
  selfEvalProbe?: 1;
  verification?: AiVerificationPolicy;
  confirmedAttempts?: string[];
  confirmedDraws?: string[];
  boundaryCases?: { subtask: number; seed: number; family: string }[];
  requiredQualityPolicy?: number;
  requiredReceiptVersion?: number;
  // The backend's key for this logical operation lets later attempts reuse the job's saved inputs (see aiCheckpoint.ts).
  operationKey?: string;
  // Operation "replay": the kept failure to run again
  replay?: AiReplayRequest;
  problemType?: "Traditional" | "Interaction" | "Communication";
  interactorCode?: string;
  managerCode?: string;
  quality?: QualityRequest;
  graderCode?: string;
  extraSourceFiles?: Record<string, string>;
  protocolSamples?: { input: string }[];
  stdFileIo?: { inputFilename: string; outputFilename: string };
  checker?: Exclude<Checker, { type: "custom" }>;
  jobId: string;
  makeCode?: string;
  stdCode: string;
  checkerCode?: string;
  validatorCode?: string;
  cases: { subtask: number; seed: number }[];
  samples?: { input: string; output: string }[];
  sampleFiles?: { inputFile: string; outputFile: string }[];
  sampleSnapshot?: AiSampleSnapshot;
  timeLimitMs?: number;
  stdTimeLimitMs?: number;
  stdMemoryLimitMiB?: number;
  memoryLimitMiB?: number;
  // How each role's programs are compiled and run (judge protocol version 7); see aiProfile.ts without them
  profiles?: AiExecutionProfiles;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OPERATION_KEY = /^[0-9a-f]{64}$/;
const MAX_FILE = 16 * 1024 * 1024;
const MAX_SAMPLE_FILE = 256 * 1024 * 1024;
const SAMPLE_DIRECTORY = process.env.HYHOJ_AI_SAMPLE_INPUTS_DIR || "/opt/LLMOJ/data/ai-sample-inputs";
const MAX_TOTAL = 8 * 1024 * 1024 * 1024;
const DISK_RESERVE = 2 * 1024 * 1024 * 1024;
const RETENTION_MS = 24 * 60 * 60 * 1000;
const MAX_REQUEST = 16 * 1024 * 1024;
// The admitted runs, by key, and whether each one's requester is gone (canceled, or its connection closed)
const active = new Map<string, () => boolean>();
const local = new LocalOperations();
const localCapabilities = { ...AI_RUNNER_CAPABILITIES, operationWorkspace: 1 };
// A new request of a run whose requester is gone (its backend restarted) waits this long for it to stop
const STOPPING_WAIT_MS = 60 * 1000;
// The scheduler arbitrates compiler and sandbox reservations. Avoid a second, smaller cap on large workers.
const generationQueue = new Queue(Math.min(8, Math.max(3, executionScheduler?.aiSlots ?? 3)));
// Every execution produces its own buffer or file handle. Even equal bytes
// from parallel roles, retries and cache hits have distinct object identities.
const outputMeasures = new WeakMap<Buffer | { path: string }, AiExecutionMeasure>();
// Diagnostics (compiler output, stderr) kept as evidence, up to this size
const MAX_DIAGNOSTICS = 1024 * 1024;

export type Emit = (event: Record<string, unknown>) => void;

/** One physical attempt, under the complete current contract, for every execution operation. */
function executionRecord(
  details: Pick<
    CurrentAiExecutionRecord,
    "runtime" | "startedAt" | "reuse" | "receipts" | "work" | "builds" | "verification"
  > & { attemptId?: string }
): CurrentAiExecutionRecord {
  return {
    ...details,
    contract: AI_EXECUTION_PROTOCOL_VERSION,
    qualityPolicy: AI_QUALITY_POLICY_VERSION,
    receiptVersion: AI_RECEIPT_VERSION,
    attemptId: details.attemptId || invocationId() || crypto.randomUUID(),
    finishedAt: new Date().toISOString()
  };
}

/** Where a generation reads its sample files and writes its output. */
export interface GenerationLayout {
  // The directory of the request's sample files
  sampleDirectory: string;
  // Remote tasks resolve their UUIDs only on a miss, into the judge's verified download store.
  resolveSampleFiles?: () => Promise<Map<string, string>>;
  snapshotRoot?: string;
  // Opens a sample file when the judge can't read the directory itself (the backend's, for the local runner)
  openSample?: (name: string) => Promise<number>;
  // Each job's output directory is made in it
  outputRoot: string;
  // The group allowed to read the output (the local backend); none for a queued task, whose output is uploaded
  outputGroup?: number;
  // Where a failed run's evidence is kept (see aiEvidence.ts), and the run's ID in it (a new one if not given)
  evidenceDirectory: string;
  attemptId?: string;
}

// The local runner's layout: shared with the backend on this server
function localLayout(jobId: string): GenerationLayout {
  return {
    sampleDirectory: path.join(SAMPLE_DIRECTORY, jobId),
    // The backend's directory is its own; the sandbox launcher opens the files (and nothing else) for the judge
    openSample: name => launcher().openSample(jobId, name),
    outputRoot: config.aiGeneratedDirectory,
    outputGroup: config.aiRunnerGid,
    // The backend reads it from the job's directory before it asks for the job's cleanup
    evidenceDirectory: path.join(config.aiGeneratedDirectory, jobId, "failure")
  };
}

async function shareWithBackend(filename: string, layout: GenerationLayout) {
  // The output root is set-group-ID, so new files already have the backend's group
  if (layout.outputGroup == null) return;
  const stat = await fs.promises.lstat(filename);
  if (stat.gid !== layout.outputGroup) await fs.promises.chown(filename, stat.uid, layout.outputGroup);
}

/** A sample file: opened by path, or a descriptor the launcher opened. */
async function openSampleFile(
  layout: GenerationLayout,
  source: fs.promises.FileHandle,
  name: string,
  cached?: Map<string, string>
) {
  if (!layout.openSample) {
    const file = await fs.promises.open(
      cached ? cached.get(name) : `/proc/self/fd/${source.fd}/${name}`,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW
    );
    return {
      stat: () => file.stat(),
      createReadStream: () => file.createReadStream({ autoClose: false }),
      close: () => file.close()
    };
  }
  const fd = await layout.openSample(name);
  return {
    stat: () =>
      new Promise<fs.Stats>((resolve, reject) => {
        fs.fstat(fd, (error, stat) => (error ? reject(error) : resolve(stat)));
      }),
    createReadStream: () => fs.createReadStream("", { fd, autoClose: false }),
    close: () =>
      new Promise<void>(resolve => {
        fs.close(fd, () => resolve());
      })
  };
}

// Local names include a private prefix so even a legacy launcher can open the right claim's
// files. Only canonical names and their bytes participate in completed-result recovery.
function snapshotFiles(request: Request) {
  const prefix = `s-${request.sampleSnapshot.id}-`;
  const inputs = new Map<string, string>();
  const canonical = (file: string) => {
    const name = file.startsWith(prefix) ? file.slice(prefix.length) : file;
    inputs.set(name, file);
    return name;
  };
  const pairs = (request.sampleFiles || []).map(({ inputFile, outputFile }) => ({
    inputFile: canonical(inputFile),
    outputFile: canonical(outputFile)
  }));
  checkSnapshot(
    request.sampleSnapshot,
    pairs.flatMap(pair => [pair.inputFile, pair.outputFile])
  );
  return { inputs, pairs };
}

function referenceError(message: string, candidateFailure: boolean, qualityVerdict?: QualityVerdict): Error {
  return Object.assign(new Error(message), { candidateFailure, qualityVerdict });
}

function measureOf(result: SandboxResult, timeLimitMs?: number, memoryLimitMiB?: number): AiExecutionMeasure {
  return {
    status: (SandboxStatus[result.status] || "Unknown") as AiExecutionMeasure["status"],
    exitCode: result.code,
    timing: "fresh",
    ...(result.termination ? { termination: result.termination } : {}),
    timeMs: Math.round(result.time / 1e3) / 1e3,
    memoryBytes: result.memory,
    ...(timeLimitMs ? { timeLimitMs } : {}),
    ...(memoryLimitMiB ? { memoryLimitBytes: memoryLimitMiB * 1024 * 1024 } : {})
  };
}

function kindOfStatus(status: SandboxStatus): AiFailureKind {
  return (
    (
      {
        [SandboxStatus.TimeLimitExceeded]: "time_limit",
        [SandboxStatus.MemoryLimitExceeded]: "memory_limit",
        [SandboxStatus.RuntimeError]: "runtime_error",
        [SandboxStatus.OutputLimitExceeded]: "output_limit",
        [SandboxStatus.Cancelled]: "canceled"
      } as Partial<Record<SandboxStatus, AiFailureKind>>
    )[status] || "infrastructure_error"
  );
}

// The start of a file a program wrote (stderr), as evidence
async function readDiagnostics(filename: string): Promise<Buffer> {
  const file = await fs.promises.open(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW).catch(() => null);
  if (!file) return Buffer.alloc(0);
  try {
    const stat = await file.stat();
    if (!stat.isFile()) return Buffer.alloc(0);
    const buffer = Buffer.alloc(Math.min(stat.size, MAX_DIAGNOSTICS));
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await file.close();
  }
}

// A replay: the check, the programs it runs and their profiles (it's sent no cases or samples)
function validateReplay(request: Request, protocol: boolean) {
  const error = aiReplayRequestError(request.replay);
  if (error) throw new Error(error);
  const { replay } = request;
  if (!!replay.generatorDraw !== !!request.dataset) throw new Error("Invalid replay dataset");
  if (protocol && !["compile", "validate"].includes(replay.check))
    throw new Error("Only compilation and input validation are replayed for interactive and communication problems");
  for (const code of [
    ...Object.values(replay.programs),
    ...Object.values(request.extraSourceFiles || {}),
    ...(request.graderCode == null ? [] : [request.graderCode])
  ])
    if (typeof code !== "string" || !code.trim() || Buffer.byteLength(code) > 256 * 1024)
      throw new Error("Invalid source code size");
  const profiles = parseAiExecutionProfiles(request.profiles);
  if (!profiles) throw new Error("A replay requires execution profiles");
  const { std, generator } = profiles.roles;
  if (
    std?.fileIo?.inputFilename !== request.stdFileIo?.inputFilename ||
    std?.fileIo?.outputFilename !== request.stdFileIo?.outputFilename
  )
    throw new Error("The reference solution's profile and file IO differ");
  request.profiles = profiles;
  [request.stdTimeLimitMs, request.stdMemoryLimitMiB] = std ? [std.timeLimitMs, std.memoryLimitMiB] : [5000, 512];
  [request.timeLimitMs, request.memoryLimitMiB] = generator
    ? [generator.timeLimitMs, generator.memoryLimitMiB]
    : [5000, 512];
  for (const name of Object.keys(replay.programs)) roleProfile(profiles, name);
  request.cases = [];
}

export function validate(request: Request) {
  if (!request || typeof request.jobId !== "string" || !UUID.test(request.jobId)) throw new Error("Invalid job UUID");
  if (
    (request.requiredQualityPolicy !== undefined && request.requiredQualityPolicy !== AI_QUALITY_POLICY_VERSION) ||
    (request.requiredReceiptVersion !== undefined && request.requiredReceiptVersion !== AI_RECEIPT_VERSION)
  )
    throw new Error("AI_CAPABILITY_UNSUPPORTED");
  if (request.operation === "cleanup" || request.operation === "capabilities") return;
  if (request.dataset !== undefined || request.caseValues !== undefined) {
    if (
      request.dataset?.version !== 1 ||
      !/^[0-9a-f-]{36}$/i.test(request.dataset.id) ||
      !request.caseValues ||
      (!["qualify", "generate"].includes(request.operation || "generate") &&
        !(request.operation === "replay" && request.replay?.generatorDraw?.dataset?.id === request.dataset.id))
    )
      throw new Error("Invalid dataset assignment");
  }
  validateBuildPolicy(request);
  if (
    request.quality?.smallGeneratorSearch !== undefined &&
    (request.quality.smallGeneratorSearch !== 1 || !request.dataset || (request.operation || "generate") !== "generate")
  )
    throw new Error("Invalid generator search policy");
  if (request.selfEvalProbe !== (needsSelfEvalProbe(request) ? 1 : undefined))
    throw new Error("Invalid Self Eval publication check");
  if (
    request.verification !== undefined &&
    (!request.buildReceipts ||
      request.problemType !== "Traditional" ||
      !validVerificationPolicy(request.verification, request.confirmedAttempts) ||
      (request.verification.targetMeanings && !request.checkerCode && request.checker?.type !== "floats") ||
      (request.verification.official && (!request.dataset || (request.operation || "generate") !== "generate")) ||
      (request.confirmedDraws !== undefined &&
        (!Array.isArray(request.confirmedDraws) ||
          request.confirmedDraws.length > 12000 ||
          !request.confirmedDraws.every(id => typeof id === "string" && /^[a-f0-9]{64}$/.test(id)))) ||
      (request.verification.repair &&
        (request.operation !== "replay" ||
          request.replay?.repeat !== 1 ||
          !["compare", "validate", "run"].includes(request.replay.check))))
  )
    throw new Error("Invalid verification policy");
  if (request.holdoutExclusion !== undefined && !validHoldoutExclusion(request.holdoutExclusion))
    throw new Error("Invalid holdout exclusion");
  if (request.taskContract && taskCapabilityGaps(request.taskContract, AI_RUNNER_CAPABILITIES).length)
    throw new Error("Unsupported task contract");
  if (
    request.operation &&
    !["generate", "validate-reference", "replay", "qualify", "development", "protocol", "controls"].includes(
      request.operation
    )
  )
    throw new Error("Invalid operation");
  if (
    request.operationKey != null &&
    (typeof request.operationKey !== "string" || !OPERATION_KEY.test(request.operationKey))
  )
    throw new Error("Invalid operation key");
  if (request.problemType && !["Traditional", "Interaction", "Communication"].includes(request.problemType))
    throw new Error("Invalid problem type");
  if (request.controls !== undefined && request.operation !== "controls")
    throw new Error("Unexpected verification controls");
  if (request.operation === "protocol") {
    if (!validProtocolRequest(request as ProtocolRequest)) throw new Error("Invalid protocol operation");
    return;
  }
  if (request.protocol !== undefined) throw new Error("Unexpected protocol operation");
  const protocol = request.problemType === "Interaction" || request.problemType === "Communication";
  const validating = request.operation === "validate-reference";
  const replaying = request.operation === "replay";
  if (request.problemType === "Interaction" && !request.interactorCode && !replaying)
    throw new Error("Interactor source is required");
  if (request.problemType === "Communication" && !request.managerCode && !replaying)
    throw new Error("Communication manager source is required");
  if (
    request.sharedQualification !== undefined &&
    (request.sharedQualification !== 1 ||
      request.problemType !== "Traditional" ||
      (request.checkerCode && !request.verification) ||
      (request.taskContract && request.taskContract.mode !== "batch") ||
      replaying ||
      validating)
  )
    throw new Error("Unsupported shared qualification request");
  if (request.graderCode && !protocol) throw new Error("A grader requires a protocol task");
  if (
    request.problemType === "Interaction" &&
    request.graderCode &&
    (!request.taskContract?.interface?.functions?.some(f => f.owner === "contestant") ||
      request.taskContract.mode !== "interactive_stdio")
  )
    throw new Error("A linked interactor requires a contestant entry point");
  const validName = (name: string) => typeof name === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(name);
  if (
    request.extraSourceFiles != null &&
    (typeof request.extraSourceFiles !== "object" ||
      Array.isArray(request.extraSourceFiles) ||
      Object.keys(request.extraSourceFiles).length > 32)
  )
    throw new Error("Invalid extra source files");
  for (const name of Object.keys(request.extraSourceFiles || {}))
    if (
      !validName(name) ||
      [
        "main.cpp",
        "testlib.h",
        "__grader.cpp",
        "make.cpp",
        "std.cpp",
        "checker.cpp",
        "validator.cpp",
        "manager.cpp",
        "interactor.cpp",
        "grader.cpp",
        "result.json"
      ].includes(name)
    )
      throw new Error("Invalid extra source filename");
  if (
    request.stdFileIo != null &&
    (protocol ||
      !validName(request.stdFileIo.inputFilename) ||
      !validName(request.stdFileIo.outputFilename) ||
      request.stdFileIo.inputFilename === request.stdFileIo.outputFilename ||
      [request.stdFileIo.inputFilename, request.stdFileIo.outputFilename].some(name =>
        ["stdin", "stdout", "stderr"].includes(name)
      ))
  )
    throw new Error("Invalid reference file IO");
  if (
    request.checker &&
    (!["tokens", "lines", "binary", "integers", "floats"].includes(request.checker.type) ||
      ((request.checker.type === "tokens" || request.checker.type === "lines") &&
        typeof request.checker.caseSensitive !== "boolean") ||
      (request.checker.type === "floats" &&
        (!Number.isSafeInteger(request.checker.precision) || request.checker.precision <= 0)))
  )
    throw new Error("Invalid reference checker");
  if (request.operation === "controls") {
    if (!validControls(request as unknown as ControlRequest)) throw new Error("Invalid verification controls");
    request.profiles = parseAiExecutionProfiles(request.profiles);
    return;
  }
  if (request.operation === "development") {
    validateDevelopment(request);
    return;
  }
  if (request.development !== undefined) throw new Error("Unexpected development operation");
  if (replaying) {
    if (request.sampleSnapshot != null) throw new Error("Invalid replay snapshot");
    validateReplay(request, protocol);
    return;
  }
  if (
    request.protocolSamples != null &&
    (!Array.isArray(request.protocolSamples) || request.protocolSamples.length > 100)
  )
    throw new Error("Too many protocol samples");
  for (const sample of request.protocolSamples || [])
    if (!sample || typeof sample.input !== "string" || Buffer.byteLength(sample.input) > MAX_FILE)
      throw new Error("Invalid protocol sample");
  if (
    validating &&
    !(protocol ? request.protocolSamples?.length : request.samples?.length || request.sampleFiles?.length)
  )
    throw new Error("NO_REFERENCE_SAMPLES");
  for (const code of [
    ...(validating ? [] : [request.makeCode]),
    request.stdCode,
    ...Object.values(request.extraSourceFiles || {}),
    ...(request.interactorCode == null ? [] : [request.interactorCode]),
    ...(request.managerCode == null ? [] : [request.managerCode]),
    ...(request.graderCode == null ? [] : [request.graderCode]),
    ...(request.checkerCode == null ? [] : [request.checkerCode]),
    ...(request.validatorCode == null ? [] : [request.validatorCode])
  ]) {
    if (typeof code !== "string" || !code.trim() || Buffer.byteLength(code) > 256 * 1024)
      throw new Error("Invalid source code size");
  }
  if (
    !Array.isArray(request.cases) ||
    (validating
      ? request.cases.length !== 0
      : request.cases.length < (request.verification?.exhaustive?.length ? 1 : 5) || request.cases.length > 1000)
  )
    throw new Error("Expected 5–1000 test cases");
  for (const testcase of request.cases) {
    if (
      !testcase ||
      !Number.isSafeInteger(testcase.subtask) ||
      testcase.subtask < 1 ||
      testcase.subtask > 1000 ||
      (request.profiles?.subtaskLimits && testcase.subtask > request.profiles.subtaskLimits.length) ||
      !Number.isSafeInteger(testcase.seed) ||
      testcase.seed < 0 ||
      testcase.seed > 2147483647
    )
      throw new Error("Invalid subtask or seed");
  }
  if (
    request.boundaryCases != null &&
    (!Array.isArray(request.boundaryCases) ||
      request.boundaryCases.length > 16000 ||
      request.boundaryCases.some(
        c =>
          !c ||
          !request.cases.some(test => test.subtask === c.subtask) ||
          !Number.isSafeInteger(c.seed) ||
          c.seed < 1 ||
          c.seed > 2147483647 ||
          typeof c.family !== "string" ||
          c.family.length > 4000
      ))
  )
    throw new Error("Invalid boundary qualification families");
  if (!validating && !protocol) {
    if (!request.validatorCode) throw new Error("Traditional generation requires an input validator");
    validateQuality(
      request.quality,
      request.cases,
      request.stdCode,
      request.operation === "qualify",
      new Set(request.verification?.exhaustive?.map(d => d.subtask))
    );
  } else if (request.quality != null)
    throw new Error("Quality verification is only supported for Traditional generation");
  if (request.samples != null && (!Array.isArray(request.samples) || request.samples.length > 100))
    throw new Error("Too many samples");
  for (const sample of request.samples || []) {
    if (
      !sample ||
      typeof sample.input !== "string" ||
      typeof sample.output !== "string" ||
      Buffer.byteLength(sample.input) > MAX_FILE ||
      Buffer.byteLength(sample.output) > MAX_FILE
    )
      throw new Error("Invalid sample");
  }
  if (request.sampleFiles != null && (!Array.isArray(request.sampleFiles) || request.sampleFiles.length > 1000))
    throw new Error("Too many sample files");
  for (const sample of request.sampleFiles || []) {
    if (
      !sample ||
      ![sample.inputFile, sample.outputFile].every(
        name =>
          typeof name === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(name) && name !== "." && name !== ".."
      )
    )
      throw new Error("Invalid sample filename");
  }
  if (request.sampleSnapshot != null) snapshotFiles(request);
  if (request.profiles != null) {
    const profiles = parseAiExecutionProfiles(request.profiles);
    if (!profiles) throw new Error("Invalid execution profiles");
    const { std, generator } = profiles.roles;
    if (
      std?.fileIo?.inputFilename !== request.stdFileIo?.inputFilename ||
      std?.fileIo?.outputFilename !== request.stdFileIo?.outputFilename
    )
      throw new Error("The reference solution's profile and file IO differ");
    // The limits a run's budget is computed from, as the profiles give them
    if (std) [request.stdTimeLimitMs, request.stdMemoryLimitMiB] = [std.timeLimitMs, std.memoryLimitMiB];
    if (generator) [request.timeLimitMs, request.memoryLimitMiB] = [generator.timeLimitMs, generator.memoryLimitMiB];
    request.profiles = profiles;
  }
  request.timeLimitMs ??= 5000;
  request.memoryLimitMiB ??= 512;
  if (!Number.isInteger(request.timeLimitMs) || request.timeLimitMs < 100 || request.timeLimitMs > 10000)
    throw new Error("Invalid execution time limit");
  if (!Number.isInteger(request.memoryLimitMiB) || request.memoryLimitMiB < 16 || request.memoryLimitMiB > 512)
    throw new Error("Invalid execution memory limit");
  request.stdTimeLimitMs ??= request.timeLimitMs;
  request.stdMemoryLimitMiB ??= request.memoryLimitMiB;
  if (!Number.isSafeInteger(request.stdTimeLimitMs) || request.stdTimeLimitMs < 1 || request.stdTimeLimitMs > 60000)
    throw new Error("Invalid reference execution time limit");
  if (
    !Number.isSafeInteger(request.stdMemoryLimitMiB) ||
    request.stdMemoryLimitMiB < 1 ||
    request.stdMemoryLimitMiB > 4096
  )
    throw new Error("Invalid reference execution memory limit");
  request.profiles ??= legacyProfiles(request);
  for (const [name, code] of [
    ["make", validating ? null : request.makeCode],
    ["std", request.stdCode],
    ["interactor", request.interactorCode],
    ["manager", request.managerCode],
    ["checker", request.checkerCode],
    ["validator", request.validatorCode],
    ...(request.quality ? qualitySources(request.quality) : [])
  ])
    if (code != null) roleProfile(request.profiles, name);
}

async function readRegular(filename: string, limit = MAX_FILE): Promise<Buffer> {
  const file = await fs.promises.open(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > limit) throw new Error("Output is not a regular file or exceeds size limit");
    return await file.readFile();
  } finally {
    await file.close();
  }
}

// Installs a program's binary in its own directory
async function installProgram(binaryDirectory: string, name: string, binary: Buffer) {
  const directory = programDirectory(binaryDirectory, name);
  await fs.promises.mkdir(directory, { mode: 0o755 });
  await fs.promises.writeFile(path.join(directory, PROGRAM_FILE), binary, { mode: 0o555 });
}

async function compileSource(...args: Parameters<typeof buildSource>) {
  return await timed("compile", () => buildSource(...args));
}

async function buildSource(
  source: string,
  name: string,
  binaryDirectory: string | null,
  request: Request,
  builds: AiBuilds
): Promise<string> {
  const profile = roleProfile(request.profiles, name);
  const options = profile.compileAndRunOptions;
  const unavailable = cArchitectureUnavailable(options.m);
  if (unavailable)
    throw describe(new Error(`${name} can't be compiled here: ${unavailable.trim()}`), {
      kind: "infrastructure_error",
      role: name
    });
  const compile: AiCompiler = (testlib, record) =>
    runTaskQueued({ memory: COMPILE_RESERVATION, ai: true }, async taskDirectory => {
      const sourceDirectory = path.join(taskDirectory, "source");
      const buildDirectory = path.join(taskDirectory, "build");
      const temp = path.join(taskDirectory, "temp");
      await waitForAll([sourceDirectory, buildDirectory, temp].map(ensureDirectoryEmpty));
      const probe = request.operation === "protocol" && protocolLinkSources(request as ProtocolRequest, name, source);
      await fs.promises.writeFile(path.join(sourceDirectory, "main.cpp"), probe ? probe["main.cpp"] : source);
      if (probe) await fs.promises.writeFile(path.join(sourceDirectory, "__flush.cpp"), probe["__flush.cpp"]);
      if (profile.testlib) await fs.promises.writeFile(path.join(sourceDirectory, "testlib.h"), testlib);
      if (profile.extraSources)
        for (const [filename, content] of Object.entries(request.extraSourceFiles || {}))
          await fs.promises.writeFile(path.join(sourceDirectory, filename), content);
      const abi = name === "std" && request.graderCode && request.taskContract?.interface;
      if (!probe && name === "std" && request.graderCode)
        await fs.promises.writeFile(path.join(sourceDirectory, "__grader.cpp"), request.graderCode);
      if (!probe && abi) await fs.promises.writeFile(path.join(sourceDirectory, "__abi.cpp"), aiAbiProbe(abi));
      const cpp = getLanguage("cpp");
      const compilation = cpp.compile({
        sourceDirectoryInside: SOURCE,
        sourcePathInside: `${SOURCE}/main.cpp`,
        binaryDirectoryInside: BINARY,
        compileAndRunOptions: options
      });
      if (profile.wholeProgram) {
        if (!["make", "quality-small-make", "validator"].includes(name) || abi)
          throw new Error("Invalid whole-program role");
        compilation.parameters = [...compilation.parameters, "-fwhole-program"];
      } else if (profile.selfEvalLinkFlags) {
        if (!["make", "validator"].includes(name) || abi) throw new Error("Invalid Self Eval link role");
        compilation.parameters = [...compilation.parameters, ...profile.selfEvalLinkFlags];
      }
      // The same flags as one compilation, for the reference solution and the grader compiled apart (which of them
      // failed is the evidence) and linked together
      const flags = compilation.parameters.filter(
        (parameter, i, all) =>
          parameter != null && parameter !== "-o" && all[i - 1] !== "-o" && parameter !== `${SOURCE}/main.cpp`
      );
      const legacySteps =
        name === "std" && request.graderCode
          ? [
              {
                label: "grader",
                candidate: false,
                parameters: [...flags, "-c", `${SOURCE}/__grader.cpp`, "-o", `${BINARY}/grader.o`]
              },
              {
                label: "std",
                candidate: true,
                parameters: [...flags, "-c", `${SOURCE}/main.cpp`, "-o", `${BINARY}/std.o`]
              },
              ...(abi
                ? [
                    {
                      label: "public ABI",
                      candidate: true,
                      parameters: [...flags, "-c", `${SOURCE}/__abi.cpp`, "-o", `${BINARY}/abi.o`]
                    }
                  ]
                : []),
              {
                label: "std link",
                candidate: true,
                parameters: [
                  ...flags,
                  `${BINARY}/grader.o`,
                  `${BINARY}/std.o`,
                  ...(abi ? [`${BINARY}/abi.o`] : []),
                  "-o",
                  `${BINARY}/${PROGRAM_FILE}`
                ]
              }
            ]
          : [{ label: name, candidate: name === "std", parameters: compilation.parameters }];
      const steps = probe ? protocolLinkSteps(SOURCE, BINARY, flags, name, !!abi) : legacySteps;
      for (const step of steps) {
        checkBatch();
        // The solution compiler sees public headers only.
        if (probe && step.label === "grader") {
          await fs.promises.writeFile(path.join(sourceDirectory, "__grader.cpp"), probe["__grader.cpp"]);
          await fs.promises.writeFile(path.join(sourceDirectory, "__abi.cpp"), probe["__abi.cpp"]);
        }
        const symbols = probe && step.label === "symbols";
        const result = await runSandbox(null, {
          ...compilation,
          ...(symbols && { executable: "nm", stdout: `${BINARY}/symbols.txt` }),
          parameters: step.parameters,
          tempDirectoryOutside: temp,
          extraMounts: [
            { mappedPath: { outside: sourceDirectory, inside: SOURCE }, readOnly: true },
            { mappedPath: { outside: buildDirectory, inside: BINARY }, readOnly: false }
          ],
          cpuAffinity: CpuAffinityStrategy.Compiler
        });
        record(result);
        if (symbols) {
          if (result.status !== SandboxStatus.OK || result.code !== 0)
            throw new Error("Protocol symbol inspection failed");
          checkProtocolSymbols(
            abi,
            (await readRegular(path.join(buildDirectory, "symbols.txt"), MAX_DIAGNOSTICS)).toString()
          );
          continue;
        }
        if (result.status !== SandboxStatus.OK || result.code !== 0) {
          const message = await readRegular(path.join(buildDirectory, "message.txt"), MAX_FILE).catch(() =>
            Buffer.from("Compiler output unavailable")
          );
          const diagnostics = `status=${SandboxStatus[result.status]}, exit=${result.code}, termination=${
            result.termination || "unknown"
          }, timeMs=${(result.time / 1e6).toFixed(3)}, memoryBytes=${result.memory}`;
          const rejected =
            result.termination === "exited" &&
            result.code > 0 &&
            (result.status === SandboxStatus.OK || result.status === SandboxStatus.RuntimeError);
          if (probe) {
            if (result.status === SandboxStatus.Unknown) throw new Error("Protocol compiler unavailable");
            throw protocolCompileFailure(step.label, name, message.toString("utf8", 0, 12000), abi);
          }
          // The same diagnostic reaches admission, replays, kept evidence and development tools.
          const output = aiCompilerDiagnostic(message.toString("utf8"), {
            extraSourceFiles: profile.extraSources ? request.extraSourceFiles : undefined,
            graderCode: name === "std" ? request.graderCode : undefined,
            privateProgram: profile.origin === "problem" || step.label === "grader"
          });
          throw describe(
            referenceError(
              `${step.label} compilation failed (${diagnostics}): ${output || "No compiler output"}`,
              step.candidate && rejected
            ),
            {
              caseOrigin: "program_source",
              kind: rejected ? "compile_error" : "infrastructure_error",
              role: step.label === "grader" ? "grader" : name,
              execution: measureOf(result),
              data: { diagnostics: Buffer.from(output).subarray(0, MAX_DIAGNOSTICS) }
            }
          );
        }
      }
      return await readRegular(path.join(buildDirectory, PROGRAM_FILE));
    });
  return await builds.prepare(name, source, compile, async binary => {
    if (request.buildReceipts?.admission || binaryDirectory === null) return;
    await installProgram(binaryDirectory, name, binary);
    preparations.get(request)?.copy("builds", binary.length);
  });
}

async function execute(
  binaryDirectory: string,
  name: string,
  request: Request,
  input: Buffer | { path: string },
  // eslint-disable-next-line default-param-last
  parameters: string[] = [],
  // eslint-disable-next-line default-param-last
  files: Record<string, Buffer | { path: string }> = {},
  outputFile?: { path: string },
  generatorDraw?: AiGeneratorDraw,
  observed?: (score: number, measure?: AiExecutionMeasure) => void
): Promise<Buffer> {
  const profile = roleProfile(request.profiles, name, runningSubtask());
  checkBatch();
  return await runTaskQueued({ memory: profile.memoryLimitMiB, ai: true }, async (taskDirectory, disposer) => {
    const working = path.join(taskDirectory, "working");
    const temp = path.join(taskDirectory, "temp");
    // The scheduler just emptied the containing directory.
    await waitForAll([fs.promises.mkdir(working), fs.promises.mkdir(temp)]);
    const preparation = preparations.get(request);
    const staged =
      !generatorDraw && preparation && Buffer.isBuffer(input) && !profile.fileIo && !Object.keys(files).length
        ? await preparation.input(binaryDirectory, input)
        : null;
    const references = generatorDraw
      ? null
      : staged?.outside || (await fs.promises.mkdtemp(path.join(path.dirname(binaryDirectory), "references-")));
    try {
      for (const [filename, content] of Object.entries({ stdin: input, ...files })) {
        if (filename === "stdin" && generatorDraw) {
          if (!Buffer.isBuffer(content) || profile.fileIo) throw new Error("Invalid generator input");
          continue;
        }
        if (filename === "stdin" && (staged || (preparation && profile.fileIo))) continue;
        if (Buffer.isBuffer(content)) {
          await fs.promises.writeFile(path.join(working, filename), content);
          preparation?.copy(name === "checker" ? "comparisons" : "inputs", content.length);
        } else {
          await fs.promises.link(content.path, path.join(references, filename));
        }
      }
      const { timeLimitMs: timeLimit, memoryLimitMiB: memoryLimit, fileIo } = profile;
      if (fileIo) {
        if (Buffer.isBuffer(input)) await fs.promises.writeFile(path.join(working, fileIo.inputFilename), input);
        else await fs.promises.copyFile(input.path, path.join(working, fileIo.inputFilename));
        if (preparation)
          preparation.copy("inputs", Buffer.isBuffer(input) ? input.length : (await fs.promises.stat(input.path)).size);
      }
      const inputPath = !staged && Buffer.isBuffer(input) ? `${WORKING}/stdin` : `${SOURCE}/stdin`;
      const standardInput = generatorDraw && Buffer.isBuffer(input) ? caseInputPipe(disposer, input) : inputPath;
      // Its own binary only: no program sees another's (review Part III, H05)
      const sandbox = programSandbox(
        profile,
        { outside: programDirectory(binaryDirectory, name), inside: BINARY },
        { outside: working, inside: WORKING },
        references && { outside: references, inside: SOURCE }
      );
      checkBatch();
      const result = await runSandbox(null, {
        ...sandbox,
        parameters: parameters.map(parameter => {
          const filename = parameter.startsWith(`${WORKING}/`) ? parameter.slice(WORKING.length + 1) : null;
          return filename && files[filename] && !Buffer.isBuffer(files[filename]) ? `${SOURCE}/${filename}` : parameter;
        }),
        process: 1,
        stdin: fileIo ? "/dev/null" : standardInput,
        stdout: `${WORKING}/stdout`,
        stderr: generatorDraw ? "/dev/null" : `${WORKING}/stderr`,
        workingDirectory: WORKING,
        tempDirectoryOutside: temp,
        cpuAffinity: sandbox.cpuAffinity as CpuAffinityStrategy
      });
      const measure = measureOf(result, timeLimit, memoryLimit);
      recordMeasure(measure);
      if (name === "checker") {
        const stderrBytes = await readDiagnostics(path.join(working, "stderr"));
        const stderr = stderrBytes.toString("utf8");
        const completed =
          result.status === SandboxStatus.OK ||
          (result.status === SandboxStatus.RuntimeError && result.termination === "exited");
        const verdict = completed ? parseTestlibMessage(stderr) : null;
        const valid =
          verdict &&
          !isOmittableString(verdict) &&
          verdict.score != null &&
          !(result.code !== 0 && stderr.startsWith("ok"));
        if (valid && observed) {
          observed(verdict.score, measure);
          return Buffer.alloc(0);
        }
        if (!valid || !fullCaseCredit(verdict.score)) {
          const data = { input: files.input, actual: files.actual, expected: files.expected, diagnostics: stderrBytes };
          throw describe(
            referenceError(
              `checker: ${SandboxStatus[result.status]} (exit ${result.code}) ${stderr.slice(0, 2000)}`,
              !!valid && verdict.score < 100,
              valid && verdict.score === 0 ? "WA" : undefined
            ),
            // A rejection is the checked program's; the checker failed only if it gave no valid verdict
            valid
              ? {
                  kind: "solver_disagreement",
                  score: verdict.score,
                  ...(verdict.score === 0 && { verdict: "WA" as const }),
                  execution: outputMeasures.get(files.actual),
                  data
                }
              : { kind: "checker_failure", role: "checker", execution: measure, data }
          );
        }
        return Buffer.alloc(0);
      }
      if (result.status !== SandboxStatus.OK || result.code !== 0) {
        const message = generatorDraw ? Buffer.alloc(0) : await readDiagnostics(path.join(working, "stderr"));
        const verdicts = new Map<number, QualityVerdict>([
          [SandboxStatus.TimeLimitExceeded, "TLE"],
          [SandboxStatus.MemoryLimitExceeded, "MLE"],
          [SandboxStatus.RuntimeError, "RE"],
          [SandboxStatus.OutputLimitExceeded, "RE"]
        ]);
        throw describe(
          referenceError(
            `${name}: ${SandboxStatus[result.status]} (exit ${result.code}) ${message.toString("utf8").slice(0, 2000)}`,
            name === "std" && result.status !== SandboxStatus.Unknown,
            verdicts.get(result.status)
          ),
          {
            kind: result.status === SandboxStatus.OK ? "runtime_error" : kindOfStatus(result.status),
            role: name,
            ...(verdicts.has(result.status) || result.status === SandboxStatus.OK
              ? {
                  verdict:
                    result.status === SandboxStatus.OutputLimitExceeded ? "OLE" : verdicts.get(result.status) || "RE"
                }
              : {}),
            execution: measure,
            data: generatorDraw ? undefined : { input, diagnostics: message }
          }
        );
      }
      try {
        if (outputFile) {
          const output = await fs.promises.open(
            path.join(working, fileIo?.outputFilename || "stdout"),
            fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW
          );
          try {
            const stat = await output.stat();
            if (!stat.isFile() || stat.size > MAX_SAMPLE_FILE) throw new Error("Sample output exceeds 256 MiB");
            await pipeline(
              output.createReadStream({ autoClose: false }),
              fs.createWriteStream(outputFile.path, { flags: "wx", mode: 0o600 })
            );
          } finally {
            await output.close();
          }
          outputMeasures.set(outputFile, measure);
          return Buffer.alloc(0);
        }
        const bytes = await readRegular(
          path.join(working, fileIo?.outputFilename || "stdout"),
          name === "make" ? AI_INPUT_BYTES : MAX_FILE
        );
        outputMeasures.set(bytes, measure);
        return bytes;
      } catch (error) {
        if (name === "std" && fileIo && error.code === "ENOENT")
          throw describe(referenceError("Reference solution did not create its configured output file", true), {
            kind: "runtime_error",
            role: "std",
            execution: measure,
            data: { input }
          });
        if (/exceeds (?:size limit|256 MiB)/.test(error.message))
          throw describe(error, {
            kind: "output_limit",
            role: name,
            verdict: "OLE",
            execution: measure,
            data: generatorDraw ? undefined : { input }
          });
        throw error;
      }
    } finally {
      if (generatorDraw) await ensureDirectoryEmpty(taskDirectory);
      else if (staged) staged.release();
      else await fs.promises.rm(references, { recursive: true, force: true });
    }
  });
}

/** Generation and replay share a single stdin and evidence boundary. */
function generatorInvocation(
  binaryDirectory: string,
  request: Request,
  name: string,
  subtask: number,
  scenarioIndex: number,
  legacy: Buffer,
  generatorDraw?: AiGeneratorDraw
) {
  const args = [String(subtask), String(scenarioIndex)];
  if (!!request.dataset !== !!generatorDraw) throw new Error("Invalid generator assignment");
  let value: string;
  if (generatorDraw?.purpose === "search" && request.quality?.searchBatches)
    value = searchValue(
      request.caseValues[caseCoordinate("search", subtask, 0)][0],
      scenarioIndex,
      generatorDraw.ordinal
    );
  else if (generatorDraw)
    value =
      request.caseValues?.[caseCoordinate(generatorDraw.purpose, subtask, scenarioIndex)]?.[generatorDraw.ordinal];
  const data = generatorDraw ? Buffer.from(caseStdin(subtask, scenarioIndex, value, generatorDraw.ordinal)) : legacy;
  const run = () =>
    within({ role: name, subtask, scenarioIndex, generatorDraw }, async () => {
      const output = await execute(binaryDirectory, name, request, data, args, {}, undefined, generatorDraw);
      if (generatorDraw && containsCaseValue(output, value))
        throw describe(new Error("Invalid generator output"), { kind: "runtime_error" });
      return output;
    });
  return { args, data, run, value };
}

async function executeProtocol(
  binaryDirectory: string,
  request: Request,
  input: Buffer,
  caseOrigin: "public_example" | "protected_holdout"
) {
  const communication = request.problemType === "Communication";
  const program = communication ? "manager" : "interactor";
  const solution = roleProfile(request.profiles, "std", runningSubtask());
  const helper = roleProfile(request.profiles, program);
  const judgeInfo = {
    timeLimit: solution.timeLimitMs,
    memoryLimit: solution.memoryLimitMiB,
    subtasks: [],
    interactor: {
      interface: "stdio" as const,
      filename: `${program}.cpp`,
      language: "cpp",
      compileAndRunOptions: helper.compileAndRunOptions,
      timeLimit: helper.timeLimitMs,
      memoryLimit: helper.memoryLimitMiB,
      ...(helper.sharedMemorySize ? { sharedMemorySize: helper.sharedMemorySize } : {})
    }
  };
  const resources = testcaseResources(judgeInfo);
  return await runTaskQueued({ memory: resources.peakMemory, ai: true }, async directory => {
    const disposer = new Disposer();
    const task = {
      taskId: null,
      extraInfo: {
        judgeInfo,
        testData: {},
        submissionContent: {
          language: "cpp",
          compileAndRunOptions: solution.compileAndRunOptions,
          code: request.stdCode
        }
      }
    };
    // Each in its own binary directory, as everywhere
    const compiled: ExtraParametersInteraction = [
      new CompileResultSuccess("", "", programDirectory(binaryDirectory, "std"), 0, ""),
      new CompileResultSuccess("", "", programDirectory(binaryDirectory, program), 0, "")
    ];
    const transitions: ProtocolTransition[] = [];
    try {
      for (const stage of (communication ? [1, 2] : [1]) as (1 | 2)[]) {
        transitions.push({ stage, event: "started" });
        const result = await runInteractionTestcase(
          task,
          judgeInfo,
          0,
          { inputData: input.toString("utf8"), outputData: "" },
          null,
          null,
          null,
          compiled,
          path.join(directory, `run-${stage}`),
          resources,
          disposer,
          communication ? { stage, managerDirectory: path.join(directory, "manager-state") } : undefined,
          true
        );
        transitions.push({ stage, event: "finished", status: result.status });
        if (!fullCaseCredit(result.score, result.status === TestcaseStatusInteraction.Accepted)) {
          const programFailed =
            result.status === TestcaseStatusInteraction.JudgementFailed || result.failureOrigin === "interactor";
          const kinds: Partial<Record<TestcaseStatusInteraction, AiFailureKind>> = {
            [TestcaseStatusInteraction.WrongAnswer]: "solver_disagreement",
            [TestcaseStatusInteraction.PartiallyCorrect]: "solver_disagreement",
            [TestcaseStatusInteraction.RuntimeError]: "runtime_error",
            [TestcaseStatusInteraction.TimeLimitExceeded]: "time_limit",
            [TestcaseStatusInteraction.MemoryLimitExceeded]: "memory_limit",
            [TestcaseStatusInteraction.OutputLimitExceeded]: "output_limit",
            [TestcaseStatusInteraction.JudgementFailed]: "checker_failure"
          };
          const diagnostics = protocolDiagnostics(stage, program, result, transitions, caseOrigin);
          throw describe(
            referenceError(
              `Reference protocol failed at run ${stage}: ${result.status}`,
              result.status !== TestcaseStatusInteraction.JudgementFailed && result.failureOrigin !== "interactor"
            ),
            {
              kind: kinds[result.status] || "infrastructure_error",
              role: programFailed ? program : "std",
              subject: `protocol run ${stage}`,
              data: { input, diagnostics }
            }
          );
        }
      }
    } finally {
      disposer.dispose();
    }
  });
}

/**
 * Compiles and runs a request's programs in the sandbox, and (for "generate") writes the test data to its output
 * directory. Emits progress, then the result as a "complete" event; throws on failure.
 */
export async function generate(
  request: Request,
  reportEvent: Emit,
  checkCanceled: () => void,
  layout: GenerationLayout = localLayout(request.jobId)
) {
  if (
    (request.requiredQualityPolicy !== undefined && request.requiredQualityPolicy !== AI_QUALITY_POLICY_VERSION) ||
    (request.requiredReceiptVersion !== undefined && request.requiredReceiptVersion !== AI_RECEIPT_VERSION)
  )
    throw new Error("AI_CAPABILITY_UNSUPPORTED");
  // Snapshot backend-owned inputs through O_NOFOLLOW into the judge's own storage before using them.
  // The descriptor-based source path pins the UUID directory even if its owner renames it.
  const materialized = startTiming("materialize");
  const binding = request.sampleSnapshot;
  const canonical = binding ? snapshotFiles(request) : null;
  if (canonical) request = { ...request, sampleSnapshot: undefined, sampleFiles: canonical.pairs };
  let lease: Awaited<ReturnType<typeof acquireSampleSnapshot>>;
  let temporary: string;
  let discardSamples = false;
  let phase = "queued";
  const emit: Emit = event => {
    if (event.type === "progress") phase = String(event.phase);
    reportEvent(event);
  };
  // The files it reads: the sample files, or a replay's kept files
  const sampleNames =
    request.operation === "replay"
      ? Object.values(request.replay.files)
      : (request.sampleFiles || []).flatMap(sample => [sample.inputFile, sample.outputFile]);
  const create = async (snapshot: string) => {
    const sampleHashes: string[] = [];
    let totalSampleBytes = 0;
    const cached = await layout.resolveSampleFiles?.();
    const source =
      layout.openSample || cached
        ? null
        : await fs.promises.open(
            layout.sampleDirectory,
            fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW
          );
    try {
      const names = new Set(sampleNames);
      for (const name of names) {
        checkCanceled();
        const input = await openSampleFile(layout, source, canonical?.inputs.get(name) || name, cached);
        try {
          const stat = await input.stat();
          if (!stat.isFile()) throw new Error("Invalid sample file");
          totalSampleBytes = sampleBytes(totalSampleBytes, stat.size);
          const space = await (
            fs.promises as unknown as { statfs: (filename: string) => Promise<{ bavail: number; bsize: number }> }
          ).statfs(snapshot);
          if (space.bavail * space.bsize < DISK_RESERVE + stat.size)
            throw new Error("Insufficient space for sample validation");
          const hash = crypto.createHash("sha256");
          let received = 0;
          await pipeline(
            input.createReadStream(),
            new Transform({
              transform(chunk: Buffer, encoding, callback) {
                received += chunk.length;
                if (received > stat.size) return callback(new Error("Sample changed while reading"));
                hash.update(chunk);
                return callback(null, chunk);
              }
            }),
            fs.createWriteStream(path.join(snapshot, name), { flags: "wx", mode: 0o400 })
          );
          if (received !== stat.size) throw new Error("Sample changed while reading");
          sampleHashes.push(`${name}:${hash.digest("hex")}`);
        } finally {
          await input.close();
        }
      }
    } finally {
      await source?.close();
    }
    return sampleHashes;
  };
  try {
    // Reference outputs and replay material always belong to one operation. A failure can still pin
    // them as evidence before its lease ends, without writing into the shared input directory.
    if (sampleNames.length) temporary = await fs.promises.mkdtemp(path.join(layout.outputRoot, ".samples-"));
    if (binding)
      lease = await acquireSampleSnapshot(
        layout.snapshotRoot || layout.outputRoot,
        request.jobId,
        binding,
        create,
        checkCanceled
      );
    const hashes = lease?.hashes || (temporary ? await create(temporary) : []);
    materialized();
    if (request.operation === "protocol") {
      const { details, ...result } = await runProtocol(
        request as ProtocolRequest,
        layout.outputRoot,
        checkCanceled,
        compileSource
      );
      emit({ type: "complete", files: [], ...result, execution: executionRecord(details) });
      return undefined;
    }
    if (request.operation === "controls") {
      const { details, ...result } = await runControls(request, layout.outputRoot, checkCanceled, {
        compile: compileSource,
        execute,
        measured: output => outputMeasures.get(output),
        score: (dir, bin, run, input, actual, expected, observed) =>
          compareOutputs(dir, bin, run, input, actual, expected, "control", undefined, observed)
      });
      emit({ type: "complete", files: [], ...result, execution: executionRecord(details) });
      return undefined;
    }
    if (request.operation === "development") {
      const { details, ...result } = await runDevelopment(request, layout.outputRoot, checkCanceled, {
        compile: compileSource,
        execute,
        compare: compareOutputs
      });
      emit({ type: "complete", files: [], ...result, execution: executionRecord(details) });
      return undefined;
    }
    if (request.operation === "replay") return await replayFailure(request, emit, checkCanceled, temporary, layout);
    const result = await generateWithSamples(
      request,
      emit,
      checkCanceled,
      lease?.directory || temporary,
      hashes,
      layout,
      temporary,
      new Set(binding?.protectedInputs)
    );
    discardSamples = !request.operation || request.operation === "generate";
    return result;
  } catch (error) {
    materialized(true);
    discardSamples = error instanceof CanceledError;
    // Before the sample snapshot is removed: a failure's evidence may be in it. A replay's failures are its result.
    if (
      error &&
      typeof error === "object" &&
      request.operation !== "replay" &&
      request.operation !== "development" &&
      request.operation !== "controls" &&
      request.operation !== "protocol" &&
      !error.partialExecution?.verification?.discovery
    )
      error.failure = await keepRunFailure(request, error, phase, layout);
    throw error;
  } finally {
    await Promise.all([
      lease?.release(discardSamples),
      temporary && fs.promises.rm(temporary, { recursive: true, force: true })
    ]);
  }
}

// Link failures name the helper's effective flags in the evidence.
function compilerOf(profiles: AiExecutionProfiles | null, linkRole?: string) {
  const profile = profiles && linkRole ? roleProfile(profiles, linkRole) : profiles?.roles.std;
  const options = profile?.compileAndRunOptions;
  if (!options) return "g++ -std=c++17 -O2";
  return [
    options.compiler,
    `-std=${options.std}`,
    `-O${options.O}`,
    `-m${options.m}`,
    ...(profile.selfEvalLinkFlags || [])
  ].join(" ");
}

// Keeps a failed run's evidence in the layout's evidence directory (see aiEvidence.ts)
async function keepRunFailure(request: Request, error: unknown, phase: string, layout: GenerationLayout) {
  const comparison = (request.checker || { type: "lines", caseSensitive: true }) as AiOutputComparison;
  // The profiles, once the request was checked (a request refused before then has none it ran with)
  const parsed = parseAiExecutionProfiles(request.profiles);
  const failure = detailsOf(error);
  const profiles = parsed && failure?.selfEval ? selfEvalProfiles(parsed) : parsed;
  const checker = request.checkerCode
    ? "custom"
    : [
        comparison.type,
        ...("caseSensitive" in comparison && !comparison.caseSensitive ? ["case-insensitive"] : []),
        ...(comparison.type === "floats" ? [`precision ${comparison.precision}`] : [])
      ].join(", ");
  return await keepFailure(error, phase, {
    directory: layout.evidenceDirectory,
    share: filename => shareWithBackend(filename, layout),
    attemptId: layout.attemptId || crypto.randomUUID(),
    operation: request.operation === "validate-reference" ? "validate-reference" : "generate",
    sourceHashes: sourceHashesOf(
      [
        ["make", request.makeCode],
        ["std", request.stdCode],
        ["checker", request.checkerCode],
        ["validator", request.validatorCode],
        ["interactor", request.interactorCode],
        ["manager", request.managerCode],
        ["grader", request.graderCode],
        ...(request.quality ? qualitySources(request.quality) : [])
      ],
      request.extraSourceFiles
    ),
    profile: profileOf(
      {
        auxiliary: { timeLimitMs: request.timeLimitMs, memoryLimitMiB: request.memoryLimitMiB },
        solution: { timeLimitMs: request.stdTimeLimitMs, memoryLimitMiB: request.stdMemoryLimitMiB },
        oracle: profiles?.roles.oracle
          ? { timeLimitMs: profiles.roles.oracle.timeLimitMs, memoryLimitMiB: profiles.roles.oracle.memoryLimitMiB }
          : { timeLimitMs: 5000, memoryLimitMiB: 512 },
        ...(profiles ? { executionProfiles: aiContractDigest(profiles) } : {})
      },
      compilerOf(profiles, failure?.selfEval ? failure.role : undefined),
      checker
    ),
    comparison: request.checkerCode ? null : comparison
  });
}

/**
 * Compares a program's output with what it's compared with, as a run compares them: with the request's custom checker
 * if it has one, or else its builtin comparison. Temporary files go in `directory`.
 */
async function compareOutputs(
  directory: string,
  binaryDirectory: string,
  request: Request,
  input: Buffer | { path: string },
  actual: Buffer | { path: string },
  expected: Buffer | { path: string },
  label: number | string,
  inProcess?: () => void,
  observed?: (score: number, measure?: AiExecutionMeasure) => void
) {
  if (request.checkerCode) {
    try {
      await timed("checker", () =>
        execute(
          binaryDirectory,
          "checker",
          request,
          Buffer.alloc(0),
          [`${WORKING}/input`, `${WORKING}/actual`, `${WORKING}/expected`],
          { input, actual, expected },
          undefined,
          undefined,
          observed
        )
      );
    } catch (error) {
      error.message = `${typeof label === "number" ? `sample ${label}` : label}: ${error.message}`;
      throw describe(error, { subject: typeof label === "number" ? `sample ${label}` : label });
    }
  } else {
    const checker: Checker = request.checker || { type: "lines", caseSensitive: true };
    const isolated = async () => {
      const comparison = await fs.promises.mkdtemp(path.join(directory, "comparison-"));
      try {
        const paths: string[] = [];
        for (const [i, value] of [actual, expected].entries()) {
          if (Buffer.isBuffer(value)) {
            const filename = path.join(comparison, String(i));
            await fs.promises.writeFile(filename, value);
            preparations.get(request)?.copy("comparisons", value.length);
            paths.push(filename);
          } else paths.push(value.path);
        }
        checkBatch();
        return await runBuiltinChecker(paths[0], paths[1], checker);
      } finally {
        await fs.promises.rm(comparison, { recursive: true, force: true });
      }
    };
    const result = await timed("checker", () =>
      inProcess ? compareBuiltin(actual, expected, checker, isolated, inProcess) : isolated()
    );
    const subject = typeof label === "number" ? `sample ${label}` : label;
    if (!result || typeof result !== "object" || !("score" in result) || result.score == null)
      throw describe(new Error(`Builtin checker failed while checking ${label}`), {
        kind: "infrastructure_error",
        subject,
        data: { input, actual, expected }
      });
    if (observed) {
      observed(result.score);
      return;
    }
    if (!fullCaseCredit(result.score))
      throw describe(referenceError(`Output mismatch: ${label}`, true, "WA"), {
        kind: "solver_disagreement",
        verdict: "WA",
        execution: outputMeasures.get(actual),
        subject,
        data: {
          input,
          actual,
          expected,
          ...(result.checkerMessage ? { diagnostics: Buffer.from(omittableStringToString(result.checkerMessage)) } : {})
        }
      });
  }
}

async function generateWithSamples(
  request: Request,
  emit: Emit,
  checkCanceled: () => void,
  snapshot: string,
  sampleHashes: string[],
  layout: GenerationLayout,
  operationFiles: string,
  independent: ReadonlySet<string>
) {
  checkCanceled();
  const prepared = startTiming("preparation");
  const validating = request.operation === "validate-reference";
  const protocol = request.problemType === "Interaction" || request.problemType === "Communication";
  const sharedPreflight = request.sharedQualification === 1 && request.operation === "qualify";
  // Version the validation contract as well as hashing all supplied source bytes. Version 6 results record how they
  // were made (see AiExecutionRecord): a result from before isn't reused.
  const runtime = await runtimeIdentity();
  const builds = await AiBuilds.create(request, runtime);
  const hash = crypto
    .createHash("sha256")
    .update(
      JSON.stringify({
        version: 6,
        request: { ...request, confirmedAttempts: undefined, confirmedDraws: undefined, caseValues: undefined },
        sampleHashes,
        testlib: builds.report?.testlib
      })
    )
    .digest("hex");
  // Keep one completed preflight in the job's private receipt store. It survives a worker restart
  // independently of the final artifacts, which may already be awaiting publication.
  const sharedPath = path.join(config.dataStore, AI_RECEIPTS, request.jobId.toLowerCase(), "shared-preflight.json");
  if (sharedPreflight && !request.verification) {
    const saved = await readRegular(sharedPath, 256 * 1024)
      .then(bytes => JSON.parse(bytes.toString("utf8")))
      .catch(() => null);
    if (saved?.result && saved.digest === aiContractDigest({ hash, runtime, result: saved.result })) {
      checkCanceled();
      prepared();
      emit({ ...saved.result, reused: true });
      return;
    }
  }
  const directory =
    validating || request.operation === "qualify"
      ? await fs.promises.mkdtemp(path.join(layout.outputRoot, ".reference-"))
      : path.join(layout.outputRoot, request.jobId);
  const resultPath = path.join(directory, "result.json");
  // Only root can create output directories; no backend-controlled pathname or symlink is followed.
  try {
    // The result of this very request, kept until the backend cleans the job up: it was made once, and is collected
    // again (e.g. after the backend restarted before it published the test data)
    const previous =
      validating || request.operation === "qualify"
        ? null
        : JSON.parse(
            (await readRegular(resultPath, request.verification ? 48 * 1024 * 1024 : MAX_FILE)).toString("utf8")
          );
    if (
      previous?.requestHash === hash &&
      (!builds.verified ||
        (previous.execution?.runtime && aiContractDigest(previous.execution.runtime) === aiContractDigest(runtime)))
    ) {
      prepared();
      emit({ ...previous, reused: true });
      return;
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const startedAt = new Date().toISOString();
  // The job's builds, and the inputs its generators made in an earlier run, by generator (see aiCheckpoint.ts)
  const inputs = new Map<string, GeneratorInputs>();
  const buildKeys = new Map<string, string>();
  const receipts = new AiReceipts(config.dataStore, request.jobId);
  const checks = request.verification ? new AiChecks(request, builds.report, runtime, receipts, invocationId()) : null;
  const cohorts = checks || request.quality?.smallGeneratorSearch === 1 ? new AiCohorts(request) : null;
  const retired = new Set(request.holdoutExclusion?.retired);
  // Only a successful full run can attest to the exclusion. A replay never returns this proof.
  const exclusion = request.holdoutExclusion
    ? {
        holdoutProof: aiContractDigest({
          policy: request.holdoutExclusion,
          operation: request.operationKey
        })
      }
    : {};
  let freshQualification = retired.size > 0;
  const hashData = async (data: Buffer | { path: string }) => (await inputIdentity(data)).input;
  const executeKept = async (
    name: string,
    input: Buffer | { path: string },
    parameters: string[] = [],
    file?: { path: string }
  ) => {
    const run = () => execute(binaryDirectory, name, request, input, parameters, {}, file);
    if (checks) return await checks.run(name, input, parameters, run, file?.path);
    if (file) return await run();
    const key = buildKeys.get(name);
    if (!key || ["make", "quality-small-make", "manager", "interactor"].includes(name))
      return await execute(binaryDirectory, name, request, input, parameters);
    const result = await receipts.run(
      {
        kind: name === "validator" ? "legality" : "execution",
        build: key,
        input: await hashData(input),
        arguments: parameters,
        profile: roleProfile(request.profiles, name, runningSubtask()),
        runtime,
        policy: `execution-v${AI_EXECUTION_PROTOCOL_VERSION}`
      },
      freshQualification,
      async () => {
        const output = await execute(binaryDirectory, name, request, input, parameters);
        return { output, measure: outputMeasures.get(output) };
      }
    );
    return result.output;
  };
  // The cases' files, as they are when the run completes
  const corpus: AiCorpusCase[] = [];
  const fileHash = (data: Buffer) => ({
    sha256: crypto.createHash("sha256").update(data).digest("hex"),
    size: data.length
  });
  await fs.promises.rm(directory, { recursive: true, force: true });
  await fs.promises.mkdir(directory, { mode: 0o750 });
  await shareWithBackend(directory, layout);
  const binaryDirectory = path.join(directory, "bin");
  await fs.promises.mkdir(binaryDirectory, { mode: 0o755 });
  prepared();
  let totalBytes = 0;
  const files: string[] = [];
  async function publish(filename: string, contents: Buffer | string) {
    if (validating || request.operation === "qualify") return;
    totalBytes += Buffer.byteLength(contents);
    if (Buffer.byteLength(contents) > generatedFileLimit(filename) || totalBytes > MAX_TOTAL)
      throw new Error("Generated data exceeds the 32 MiB input, 16 MiB output or 8 GiB job limit");
    const space = await (
      fs.promises as unknown as { statfs: (filename: string) => Promise<{ bavail: number; bsize: number }> }
    ).statfs(layout.outputRoot);
    if (space.bavail * space.bsize < DISK_RESERVE + Buffer.byteLength(contents))
      throw new Error("Insufficient disk space: generation reserves 2 GiB for the server");
    const target = path.join(directory, filename);
    await fs.promises.writeFile(target, contents, { mode: 0o640 });
    await shareWithBackend(target, layout);
    files.push(filename);
  }
  async function replaceCase(index: number, input: Buffer, answer: Buffer) {
    const inputPath = path.join(directory, `${index + 1}.in`);
    const outputPath = path.join(directory, `${index + 1}.out`);
    const old = await Promise.all([inputPath, outputPath].map(filename => fs.promises.stat(filename)));
    const replacementBytes = input.length + answer.length;
    const replacedBytes = old[0].size + old[1].size;
    if (
      input.length > AI_INPUT_BYTES ||
      answer.length > MAX_FILE ||
      totalBytes - replacedBytes + replacementBytes > MAX_TOTAL
    )
      throw new Error("Replacement data exceeds generation size limits");
    const space = await (
      fs.promises as unknown as { statfs: (filename: string) => Promise<{ bavail: number; bsize: number }> }
    ).statfs(layout.outputRoot);
    if (space.bavail * space.bsize < DISK_RESERVE + replacementBytes)
      throw new Error("Insufficient disk space for adversarial case replacement");
    // Nothing is exported before result.json is committed; an interrupted replacement aborts the whole job.
    await fs.promises.writeFile(inputPath, input, { mode: 0o640 });
    await fs.promises.writeFile(outputPath, answer, { mode: 0o640 });
    totalBytes += replacementBytes - replacedBytes;
  }
  // A generator's input for a case: the one an interrupted attempt of this operation generated, or a new one
  const reproduce = drawSampler();
  const confirmedDraws = new Set(request.confirmedDraws);
  let freshSeeds = 0;
  const finishExecution = () =>
    executionRecord({
      runtime,
      startedAt,
      receipts: receipts.counts,
      ...(checks && { attemptId: checks.attempt, verification: checks.report }),
      ...(builds.report && { builds: builds.completedReport() }),
      work: { freshBuilds: builds.fresh, freshSeeds },
      reuse: { builds: builds.reused, inputs: [...inputs.values()].reduce((sum, kept) => sum + kept.reused, 0) }
    });
  type SearchTurn = { previous: Promise<void>; confirm?: () => Promise<void>; explore?: () => Promise<never> };
  let discoveryError: Error;
  const smallPurpose = request.operation === "qualify" ? "development" : "holdout";
  async function generated(
    name: string,
    subtask: number,
    caseIndex: number,
    purpose: AiPurpose = name === "make" ? "final" : smallPurpose,
    turn?: SearchTurn
  ) {
    const enumerated = name === "make" && cohorts?.exhaustive.get(subtask);
    if (enumerated) return Buffer.from(enumerated[caseIndex - 1]);
    // A saved input can only supply bytes. Re-check its eligibility on every use.
    // Search inputs become official only if a placement succeeds. Keep a
    // deferred repetition for that candidate, never a checkpointed proposal.
    const cache = request.dataset && purpose === "search" ? undefined : inputs.get(name);
    const phase = checks?.phase ?? (purpose === "qualification" ? "boundary" : "holdout");
    // Sealed bytes alone cannot prove that a draw was confirmed. Bind the
    // validator input to a prior observation of this exact executable.
    const confirmed = (bytes: Buffer) =>
      !checks ||
      confirmedDraws.has(
        aiContractDigest([
          buildKeys.get(name),
          request.dataset?.id || "",
          checks.phase,
          String(subtask),
          String(caseIndex),
          fileHash(bytes).sha256
        ])
      );
    const saved =
      !request.dataset && !retired.size && (await cache?.take(name, subtask, caseIndex, undefined, confirmed));
    if (saved) cohorts?.draw(subtask, saved);
    if (saved && (!cohorts || cohorts.accept(saved, phase))) return saved;
    for (let attempt = 0; attempt < (checks ? 8 : 3); attempt++) {
      checkCanceled();
      const drawKey = request.dataset ? `${purpose}-${attempt}` : undefined;
      // eslint-disable-next-line no-await-in-loop -- Each redraw has its own cache slot.
      const kept = drawKey && !retired.size && (await cache?.take(name, subtask, caseIndex, drawKey, confirmed));
      if (kept) {
        cohorts?.draw(subtask, kept);
        if (!cohorts || cohorts.accept(kept, phase)) return kept;
        continue;
      }
      freshSeeds++;
      const generatorDraw = request.dataset ? { dataset: request.dataset, purpose, ordinal: attempt } : undefined;
      const stdin = Buffer.from(checks ? `${subtask} ${caseIndex}\n` : `${subtask} ${caseIndex}\\n`);
      const { args, data, value, run } = generatorInvocation(
        binaryDirectory,
        request,
        name,
        subtask,
        caseIndex,
        stdin,
        generatorDraw
      );
      const draw = (repeat: 0 | 1) =>
        checks
          ? checks.run(
              name,
              data,
              args,
              run,
              undefined,
              request.dataset ? { purpose, ordinal: attempt, repeat } : undefined
            )
          : run();
      // eslint-disable-next-line no-await-in-loop -- Retry only an excluded draw.
      const input = await draw(0);
      // Only the raw draws race. Exclusion, sampling and redraws commit in order.
      if (turn && !attempt) await turn.previous;
      const verify = async () => {
        checkCanceled();
        if (input.equals(await draw(1))) return;
        const reason = "The same case value run twice produced different bytes";
        throw describe(new Error(reason), {
          kind: "generator_not_reproducible",
          role: name,
          subject: reason,
          generatorDraw,
          subtask,
          scenarioIndex: caseIndex
        });
      };
      if (request.dataset) {
        // Never confirm an earlier, excluded draw when a redraw was already sampled.
        if (turn) turn.confirm = undefined;
        // eslint-disable-next-line no-await-in-loop -- Fresh process on the same coordinate.
        if (reproduce(name, subtask, purpose, value)) await verify();
        else if (turn) turn.confirm = verify;
      }
      cohorts?.draw(subtask, input);
      if (retired.has(fileHash(input).sha256) || (cohorts && !cohorts.accept(input, phase))) continue;
      // eslint-disable-next-line no-await-in-loop -- Only an eligible draw can be retained.
      if (!retired.size) await cache?.keep(name, subtask, caseIndex, input, drawKey);
      return input;
    }
    // Exhausting an optional small family says nothing about the full domain.
    if (purpose === "search" && name === "quality-small-make") return null;
    if (checks) {
      const explore = async (): Promise<never> => {
        checks.phase = "domain";
        checks.report.discovery = await cohorts
          .discover(name, subtask, async input => {
            checkCanceled();
            try {
              await executeKept("validator", input, [String(subtask), String(caseIndex)]);
              return true;
            } catch (error) {
              const result = detailsOf(error)?.execution;
              if (result?.termination === "exited" && result.exitCode && ["OK", "RuntimeError"].includes(result.status))
                return false;
              throw error;
            }
          })
          .finally(() => {
            checks.phase = phase;
          });
        discoveryError = new Error("Reallocate the closed validator domain");
        throw discoveryError;
      };
      if (!turn) return await explore();
      // Domain probes use the validator and a different receipt phase.
      // Wait until the whole generator wave has been ordered.
      turn.explore = explore;
      return null;
    }
    throw new Error("Independent replacement unavailable");
  }
  // A generator's build: the inputs it made are kept by it, for an operation the backend keeps track of
  const generator = (name: string, key: string | null) => {
    if (key) buildKeys.set(name, key);
    if (key && request.operationKey && !validating && ["make", "quality-small-make"].includes(name)) {
      let cohort: "job" | "shared-preflight" | "shared-final" = "job";
      if (request.sharedQualification === 1 || checks)
        cohort = request.operation === "qualify" ? "shared-preflight" : "shared-final";
      inputs.set(
        name,
        new GeneratorInputs(
          request.jobId,
          request.dataset ? aiContractDigest({ key, dataset: request.dataset }) : key,
          runtime,
          undefined,
          builds.verified || request.dataset ? cohort : undefined
        )
      );
    }
  };
  try {
    for (const [name, source] of [
      ...(validating ? [] : [["make", request.makeCode]]),
      ["std", request.stdCode],
      ...(request.interactorCode ? [["interactor", request.interactorCode]] : []),
      ...(request.managerCode ? [["manager", request.managerCode]] : []),
      ...(request.checkerCode ? [["checker", request.checkerCode]] : []),
      ...(request.validatorCode ? [["validator", request.validatorCode]] : [])
    ]) {
      emit({ type: "progress", phase: `compile-${name}`, completed: 0, total: request.cases.length });
      checkCanceled();
      generator(name, await compileSource(source, name, binaryDirectory, request, builds));
      checkCanceled();
      await publish(`${name}.cpp`, source);
    }
    // Auxiliary and challenge sources are private; only official problem artifacts are published.
    for (const [name, source] of request.quality ? qualitySources(request.quality) : []) {
      checkCanceled();
      emit({ type: "progress", phase: `compile-${name}`, completed: 0, total: request.cases.length });
      generator(name, await compileSource(source, name, binaryDirectory, request, builds));
      checkCanceled();
    }
    if (request.graderCode) await publish("grader.cpp", request.graderCode);
    for (const [filename, source] of Object.entries(request.extraSourceFiles || {})) await publish(filename, source);
    // Keep validation in the same isolated execution queue as generation and judging.
    // The source has no access to host files or a network; stderr is bounded and sanitized.
    const validateInput = async (
      input: Buffer | { path: string },
      subtask: number,
      caseIndex: number,
      label: string
    ) => {
      try {
        await timed("validation", () => executeKept("validator", input, [String(subtask), String(caseIndex)]));
      } catch (error) {
        const reason = String(error.message || error)
          // eslint-disable-next-line no-control-regex
          .replace(/[\u0000-\u001f\u007f]/g, " ")
          .slice(0, 2000);
        const kind = detailsOf(error)?.kind;
        throw reclassify(new Error(`Input validator rejected ${label}: ${reason}`), error, {
          // A validator that couldn't run rejected nothing
          kind: kind === "infrastructure_error" || kind === "canceled" ? kind : "validator_rejection",
          role: "validator",
          subject: label,
          // Subtask 0 is a sample, by its number
          ...(subtask > 0 ? { subtask, scenarioIndex: caseIndex } : {}),
          data: { input }
        });
      }
    };
    let samplesPassed = 0;
    let sampleInputsPassed = 0;
    let inputsPassed = 0;
    let protocolSamplesPassed = 0;
    let protocolCasesPassed = 0;
    const compareSample = async (
      input: Buffer | { path: string },
      actual: Buffer | { path: string },
      expected: Buffer | { path: string },
      label: number | string,
      role = "std",
      basis: AiCheckBasis = "official_sample"
    ) => {
      if (checks) {
        await checks.compare(role, input, actual, expected, basis, inProcess =>
          compareOutputs(directory, binaryDirectory, request, input, actual, expected, label, inProcess)
        );
        return;
      }
      await receipts.run(
        {
          kind: "comparison",
          build: buildKeys.get("checker") || aiContractDigest(request.checker || {}),
          input: await hashData(input),
          actual: await hashData(actual),
          expected: await hashData(expected),
          arguments: [],
          profile: request.profiles.roles.checker,
          runtime,
          policy: `comparison-v${AI_EXECUTION_PROTOCOL_VERSION}`
        },
        freshQualification,
        async () => {
          await compareOutputs(directory, binaryDirectory, request, input, actual, expected, label);
          return { output: Buffer.alloc(0) };
        }
      );
    };
    const quality = request.quality
      ? new AiQuality(request.quality, {
          execute: async (name, input, parameters) => {
            checkCanceled();
            // The small-case generator's inputs are kept and replayed like the generator's
            const output =
              name === "quality-small-make" && parameters?.length === 2
                ? await generated(name, Number(parameters[0]), Number(parameters[1]))
                : await executeKept(name, input, parameters);
            checkCanceled();
            return output;
          },
          validate: validateInput,
          compare: compareSample,
          verifySample: async (name, input, expected, label) => {
            checkCanceled();
            const temporary = await fs.promises.mkdtemp(path.join(directory, "quality-sample-"));
            try {
              const actual = { path: path.join(temporary, "output") };
              // Uploaded sample outputs retain the existing streamed 256 MiB limit.
              await executeKept(name, input, [], actual);
              checkCanceled();
              await compareSample(input, actual, expected, label, name);
              checkCanceled();
            } catch (error) {
              // The output is removed with the directory
              await pinEvidence(error, temporary);
              throw error;
            } finally {
              await fs.promises.rm(temporary, { recursive: true, force: true });
            }
          },
          checkCanceled,
          progress: (phase, completed, total) => emit({ type: "progress", phase, completed, total }),
          confirmResource: true,
          resourceTrials: request.verification?.official ? 3 : 2,
          separateCandidates: !!checks && sharedPreflight,
          disjoint: !!checks || !!request.dataset,
          seeded: !!request.dataset,
          smallFailures: request.verification?.smallFailures,
          developmentCases: request.operation === "qualify" ? request.verification?.developmentCases : undefined,
          independent: request.operation !== "qualify" && !!request.verification?.developmentCases,
          developmentSlots: checks && !request.checkerCode ? Math.min(4, executionScheduler?.aiSlots ?? 1) : 1,
          exhaustive: new Set(cohorts?.exhaustive.keys()),
          singletons: new Set(request.verification?.exhaustive?.filter(d => d.inputs.length === 1).map(d => d.subtask)),
          confirmation: checks
            ? async (work, trial) => {
                await waitForPreparation();
                const previous = checks.phase;
                checks.phase = "confirmation";
                if (request.verification.official) checks.trial = trial;
                try {
                  await work();
                } finally {
                  checks.phase = previous;
                  checks.trial = undefined;
                }
              }
            : async work => {
                const previous = freshQualification;
                freshQualification = true;
                try {
                  await work();
                } finally {
                  freshQualification = previous;
                }
              },
          customChecker: !!request.checkerCode
        })
      : null;
    const sampleCount = (request.samples?.length || 0) + (request.sampleFiles?.length || 0);
    for (const [sampleIndex, sample] of (protocol ? [] : request.samples || []).entries()) {
      checkCanceled();
      const input = Buffer.from(sample.input);
      const expected = Buffer.from(sample.output);
      cohorts?.sample(fileHash(input).sha256);
      await within(
        {
          phase: "validate-samples",
          subject: `sample ${samplesPassed + 1}`,
          caseOrigin: "public_example",
          classification: "public",
          role: "std",
          expectedBasis: "official_sample",
          data: { input, expected }
        },
        // eslint-disable-next-line no-loop-func -- Awaited before the loop goes on
        async () => {
          if (request.validatorCode) {
            await validateInput(input, 0, sampleIndex + 1, `sample ${sampleIndex + 1} (subtask 0)`);
            checkCanceled();
            sampleInputsPassed++;
            emit({
              type: "progress",
              phase: "validate-sample-inputs",
              completed: sampleInputsPassed,
              total: sampleCount
            });
          }
          const actual = await executeKept("std", input);
          checkCanceled();
          await compareSample(input, actual, expected, samplesPassed + 1);
          if (quality)
            await quality.checkSample(
              input,
              expected,
              samplesPassed + 1,
              "public_example",
              request.operation === "qualify"
            );
        }
      );
      samplesPassed++;
      emit({ type: "progress", phase: "validate-samples", completed: samplesPassed, total: sampleCount });
    }
    for (const sample of protocol ? [] : request.sampleFiles || []) {
      checkCanceled();
      const sampleNumber = samplesPassed + 1;
      const input = { path: path.join(snapshot, sample.inputFile) };
      const expected = { path: path.join(snapshot, sample.outputFile) };
      if (checks) checks.phase = independent.has(sample.inputFile) ? "independent" : "sample";
      cohorts?.sample(await hashData(input));
      const actual = { path: path.join(operationFiles, `.actual-${sampleNumber}`) };
      // The sample files stay in the snapshot until the failure is kept
      await within(
        {
          phase: "validate-samples",
          subject: `sample ${sampleNumber}`,
          caseOrigin: independent.has(sample.inputFile) ? "protected_holdout" : "author_validation",
          classification: independent.has(sample.inputFile) ? "hidden-test" : "author-private",
          role: "std",
          expectedBasis: "official_sample",
          data: { input, expected }
        },
        // eslint-disable-next-line no-loop-func -- Awaited before the loop goes on
        async () => {
          if (request.validatorCode) {
            await validateInput(input, 0, sampleNumber, `sample ${sampleNumber} (subtask 0)`);
            checkCanceled();
            sampleInputsPassed++;
            emit({
              type: "progress",
              phase: "validate-sample-inputs",
              completed: sampleInputsPassed,
              total: sampleCount
            });
          }
          await executeKept("std", input, [], actual);
          checkCanceled();
          await compareSample(input, actual, expected, sampleNumber);
          if (quality)
            await quality.checkSample(
              input,
              expected,
              sampleNumber,
              independent.has(sample.inputFile) ? "protected_holdout" : "author_validation",
              request.operation === "qualify"
            );
        }
      );
      await fs.promises.unlink(actual.path);
      samplesPassed++;
      emit({ type: "progress", phase: "validate-samples", completed: samplesPassed, total: sampleCount });
    }
    for (const sample of protocol ? request.protocolSamples || [] : []) {
      checkCanceled();
      const input = Buffer.from(sample.input);
      await within(
        {
          phase: "validate-protocol-samples",
          subject: `protocol sample ${protocolSamplesPassed + 1}`,
          caseOrigin: "public_example",
          classification: "public",
          data: { input }
        },
        // eslint-disable-next-line no-loop-func -- Awaited before the loop goes on
        async () => {
          if (request.validatorCode) {
            await validateInput(input, 0, protocolSamplesPassed + 1, "protocol sample");
            sampleInputsPassed++;
          }
          await executeProtocol(binaryDirectory, request, input, "public_example");
        }
      );
      protocolSamplesPassed++;
      emit({
        type: "progress",
        phase: "validate-protocol-samples",
        completed: protocolSamplesPassed,
        total: request.protocolSamples.length
      });
    }
    if (checks) checks.phase = request.operation === "qualify" ? "differential" : "independent";
    const baselines = sharedPreflight ? new Set(quality.baselines.map(item => item.id)) : new Set<string>();
    const hasRemaining = !sharedPreflight || baselines.size < request.quality.challenges.length;
    const differential = async () => {
      if (quality && hasRemaining) await quality.runDifferential(baselines);
    };
    if (request.selfEvalProbe)
      await verifySelfEval(request, builds, checkCanceled, differential, (source, role, link, companion) =>
        compileSource(source, role, null, link, companion)
      );
    else await differential();
    if (request.operation === "qualify") {
      if (checks) checks.report.development = cohorts.development(checks.report.checks);
      const execution = finishExecution();
      const result = {
        type: "complete",
        files: [],
        execution,
        validation: { profiles: aiContractDigest(request.profiles), samplesPassed, sampleInputsPassed },
        ...exclusion,
        qualification: {
          baselines: quality.baselines,
          ...(checks && { rejected: [...quality.rejected] }),
          ...(sharedPreflight ? { sharedQualification: 1, cohort: aiContractDigest(request.quality.fuzzCases) } : {}),
          ...(quality.reserveWidth && { reserveWidth: quality.reserveWidth }),
          fuzzPassed: quality.fuzzPassed,
          candidates: request.quality.challenges.map(candidate => candidate.id)
        }
      };
      checkCanceled();
      if (sharedPreflight && !request.verification) {
        await fs.promises.mkdir(path.dirname(sharedPath), { recursive: true, mode: 0o700 });
        const temporary = `${sharedPath}.${crypto.randomUUID()}`;
        try {
          const digest = aiContractDigest({ hash, runtime, result });
          await fs.promises.writeFile(temporary, JSON.stringify({ digest, result }), { mode: 0o400, flag: "wx" });
          checkCanceled();
          await fs.promises.rename(temporary, sharedPath);
        } finally {
          await fs.promises.rm(temporary, { force: true });
        }
      }
      await fs.promises.rm(directory, { recursive: true, force: true });
      emit(result);
      return;
    }
    freshQualification = true;
    let boundariesPassed = 0;
    const combined = new Set<string>();
    if (checks) checks.phase = "boundary";
    if (request.boundaryCases) {
      emit({
        type: "progress",
        phase: "qualify-boundaries",
        completed: 0,
        total: request.boundaryCases.length,
        receipts: receipts.counts
      });
      for (const boundary of request.boundaryCases) {
        checkCanceled();
        if (
          (checks || request.dataset) &&
          request.cases.some(c => c.seed === boundary.seed && c.subtask === boundary.subtask)
        ) {
          // One protected evaluation, credited once, also exercises the requested family.
          combined.add(`${boundary.subtask}:${boundary.seed}`);
          continue;
        }
        await within(
          {
            phase: "qualify-boundaries",
            subject: boundary.family,
            subtask: boundary.subtask,
            scenarioIndex: boundary.seed,
            caseOrigin: "protected_holdout",
            classification: "hidden-test"
          },
          async () => {
            const input = await generated("make", boundary.subtask, boundary.seed, "qualification");
            await within({ data: { input } }, async () => {
              await validateInput(input, boundary.subtask, boundary.seed, boundary.family);
              const output = protocol ? Buffer.alloc(0) : await executeKept("std", input);
              if (protocol) await executeProtocol(binaryDirectory, request, input, "protected_holdout");
              if (quality) await quality.checkCorrect(input, output, boundary.subtask, boundary.family);
            });
          }
        );
        boundariesPassed++;
        emit({
          type: "progress",
          phase: "qualify-boundaries",
          completed: boundariesPassed,
          total: request.boundaryCases.length,
          receipts: receipts.counts
        });
      }
    }
    freshQualification = retired.size > 0;
    const finalCases = request.cases.map(testcase => ({ ...testcase }));
    for (let index = 0; index < request.cases.length; index++) {
      checkCanceled();
      const { subtask, seed } = request.cases[index];
      if (checks) checks.phase = cohorts.exhaustive.has(subtask) ? "exhaustive" : "holdout";
      const subject = `case ${index + 1} (subtask ${subtask}, case index ${seed})`;
      const details = {
        phase: "generate",
        subject,
        subtask,
        scenarioIndex: seed,
        caseOrigin: "protected_holdout" as const,
        classification: "hidden-test" as const
      };
      const input = await within(details, async () => await generated("make", subtask, seed));
      checkCanceled();
      // eslint-disable-next-line no-loop-func -- Awaited before the loop goes on
      const answer = await within({ ...details, data: { input } }, async () => {
        if (request.validatorCode) {
          await validateInput(input, subtask, seed, subject);
          checkCanceled();
          inputsPassed++;
          emit({ type: "progress", phase: "validate-inputs", completed: inputsPassed, total: request.cases.length });
        }
        const output = protocol ? Buffer.alloc(0) : await executeKept("std", input);
        if (protocol) {
          await executeProtocol(binaryDirectory, request, input, "protected_holdout");
          protocolCasesPassed++;
        }
        checkCanceled();
        if (quality) {
          const oracle =
            checks?.phase === "exhaustive" ? await quality.checkEnumeration(input, output, subtask, seed) : undefined;
          await quality.checkCorrect(input, output, subtask, `case ${index + 1}`, oracle);
        }
        if (!quality && !protocol && request.checkerCode)
          await within({ role: "std", expectedBasis: "reference_output" }, async () => {
            await execute(
              binaryDirectory,
              "checker",
              request,
              Buffer.alloc(0),
              [`${WORKING}/input`, `${WORKING}/actual`, `${WORKING}/expected`],
              { input, actual: output, expected: output }
            );
          });
        return output;
      });
      const row = quality
        ? await within({ ...details, data: { input, expected: answer } }, () =>
            quality.findKills(input, answer, subtask)
          )
        : null;
      checkCanceled();
      await publish(`${index + 1}.in`, input);
      await publish(`${index + 1}.out`, answer);
      corpus[index] = {
        index: index + 1,
        subtask,
        scenarioIndex: seed,
        caseOrigin: "protected_holdout",
        origin: "generated",
        input: fileHash(input),
        output: fileHash(answer)
      };
      if (quality) quality.recordCase(index, row);
      if (combined.delete(`${subtask}:${seed}`)) {
        boundariesPassed++;
        emit({
          type: "progress",
          phase: "qualify-boundaries",
          completed: boundariesPassed,
          total: request.boundaryCases.length,
          receipts: receipts.counts
        });
      }
      emit({
        type: "progress",
        phase: "generate",
        completed: index + 1,
        total: request.cases.length,
        receipts: receipts.counts
      });
    }
    if (quality) {
      if (checks) checks.phase = "search";
      const slots = Math.max(1, Math.min(4, executionScheduler?.aiSlots ?? 1));
      const draw = async (candidate: QualityCandidate, turn: SearchTurn) => {
        const { subtask, seed, promoted } = candidate;
        const details = {
          phase: "quality-search",
          generator: candidate.generator,
          subject:
            promoted != null
              ? `small counterexample of ${request.quality.challenges[promoted].id} (subtask ${subtask}, differential case index ${seed})`
              : `adversarial search (subtask ${subtask}, case index ${seed})`,
          subtask,
          scenarioIndex: seed,
          caseOrigin: "protected_holdout" as const,
          classification: "hidden-test" as const
        };
        const input =
          candidate.input ??
          (await within(details, () => generated(candidate.generator || "make", subtask, seed, "search", turn)));
        return { candidate, turn, input, details: { ...details, data: { input } } };
      };
      for (;;) {
        checkCanceled();
        const batch = quality.nextBatch(finalCases, slots);
        if (!batch.length) break;
        const generateBatch = async () => {
          let previous = Promise.resolve();
          const draws = batch.map(candidate => {
            const pending = draw(candidate, { previous });
            previous = Promise.allSettled([previous, pending]).then(() => undefined);
            return pending;
          });
          return await Promise.allSettled(draws);
        };
        const drawn =
          checks && batch.length > 1
            ? await checks.searchDraws(
                batch.map(c => c.seed),
                generateBatch
              )
            : await generateBatch();
        const eligible: Awaited<ReturnType<typeof draw>>[] = [];
        let stop: () => Promise<never>;
        for (const result of drawn) {
          if (result.status === "rejected") {
            stop = async () => {
              throw result.reason;
            };
            break;
          }
          const { turn, details, input } = result.value;
          if (turn.explore) {
            stop = () => within(details, turn.explore);
            break;
          }
          if (input) eligible.push(result.value);
        }
        await quality.searchRows(eligible, slots, async (i, row, answer) => {
          const { candidate, input, details, turn } = eligible[i];
          const { subtask, seed } = candidate;
          if (!quality.newWitness(row)) return;
          await within(details, async () => {
            // Only a possible replacement needs the complete applicable row.
            if (candidate.target !== undefined) await quality.findKills(input, answer, subtask, true, undefined, row);
            const index = quality.placement(finalCases, candidate, row);
            if (index < 0) return;
            await turn.confirm?.();
            checkCanceled();
            await replaceCase(index, input, answer);
            finalCases[index] = { subtask, seed };
            corpus[index] = {
              index: index + 1,
              subtask,
              scenarioIndex: seed,
              caseOrigin: "protected_holdout",
              origin: "adversarial",
              ...(candidate.generator && { generator: candidate.generator }),
              input: fileHash(input),
              output: fileHash(answer)
            };
            quality.recordReplacement(index, candidate, row);
          });
        });
        if (stop) await stop();
      }
    }
    const qualityResult = quality?.result();
    const execution = finishExecution();
    const result = {
      type: "complete",
      directory,
      files,
      ...(quality ? { finalCases } : {}),
      ...exclusion,
      // The exact bytes of every case, and how the run was made
      corpus,
      execution,
      validation: {
        samplesPassed,
        inputsPassed,
        sampleInputsPassed,
        protocolCasesPassed,
        protocolSamplesPassed,
        boundariesPassed,
        boundaryDigest: aiContractDigest(request.boundaryCases || []),
        ...(cohorts?.exhaustive.size && {
          exhaustive: request.verification.exhaustive.map(({ subtask, inputs: domain, proof }) => ({
            subtask,
            count: domain.length,
            digest: aiContractDigest(domain),
            ...(proof && { proof })
          }))
        }),
        // What the programs ran with, for the backend to compare with what it sent
        profiles: aiContractDigest(request.profiles),
        ...(request.selfEvalProbe && { selfEvalProfiles: aiContractDigest(selfEvalProfiles(request.profiles)) }),
        ...(qualityResult ? { quality: qualityResult } : {})
      },
      requestHash: hash
    };
    checkCanceled();
    await fs.promises.rm(binaryDirectory, { recursive: true, force: true });
    if (validating) {
      await fs.promises.rm(directory, { recursive: true, force: true });
      emit({ type: "complete", files: [], validation: result.validation, execution });
      return;
    }
    await fs.promises.writeFile(resultPath, JSON.stringify(result), { mode: 0o640 });
    await shareWithBackend(resultPath, layout);
    // The result has the cases now
    for (const kept of inputs.values()) await kept.discard();
    emit(result);
  } catch (error) {
    const failed = detailsOf(error);
    // Domain discovery on a later row cannot override an earlier disagreement.
    if (discoveryError && error !== discoveryError) delete checks.report.discovery;
    if (
      sharedPreflight &&
      checks &&
      failed?.role &&
      /^(std|quality-oracle|quality-alt-\d+)$/.test(failed.role) &&
      !["canceled", "infrastructure_error"].includes(failed.kind)
    ) {
      error.message = `Qualification baseline failed (${failed.role}): ${error.message}`;
      error.candidateFailure = false;
    }
    if (builds.report?.items.length && error && typeof error === "object") error.partialExecution = finishExecution();
    await fs.promises.rm(directory, { recursive: true, force: true });
    throw error;
  }
}

/**
 * Runs a kept failure's check again (operation "replay", review Part III, W03): compiles the programs it needs (from
 * the job's builds, except a compilation that is itself replayed), then runs the check `repeat` times and records
 * whether each run failed, and how. Only a failure of the replay itself (the sandbox, storage, cancellation, its
 * budget) fails it.
 */
async function replayFailure(
  request: Request,
  emit: Emit,
  checkCanceled: () => void,
  snapshot: string,
  layout: GenerationLayout
) {
  const { replay } = request;
  const startedAt = new Date().toISOString();
  const runtime = await runtimeIdentity();
  const builds = await AiBuilds.create(request, runtime);
  // Compared and validated with the checker and validator it sends
  const run: Request = { ...request, checkerCode: replay.programs.checker, validatorCode: replay.programs.validator };
  const file = (name?: string) => (name ? { path: path.join(snapshot, name) } : undefined);
  const [input, expected, actual] = [file(replay.files.input), file(replay.files.expected), file(replay.files.actual)];
  const directory = await fs.promises.mkdtemp(path.join(layout.outputRoot, ".replay-"));
  const binaryDirectory = path.join(directory, "bin");
  const receipts = new AiReceipts(config.dataStore, request.jobId);
  const checks = request.verification ? new AiChecks(run, builds.report, runtime, receipts, invocationId()) : null;
  if (checks) checks.phase = request.verification.repair ? "repair" : "diagnostic";
  const executeReplay = (name: string, data: Buffer | { path: string }, args: string[] = []) => {
    const work = () => execute(binaryDirectory, name, run, data, args);
    return checks ? checks.run(name, data, args, work) : work();
  };
  const compare = (output: Buffer | { path: string }, against: Buffer | { path: string }) => {
    const work = (inProcess?: () => void) =>
      compareOutputs(directory, binaryDirectory, run, input, output, against, "replay", inProcess);
    let basis: AiCheckBasis = "reference_output";
    if (replay.check === "checker") basis = "checker_probe";
    else if (replay.against === "expected") basis = "official_sample";
    else if (replay.against === "quality-oracle" || (replay.against === "self" && replay.role === "quality-oracle"))
      basis = "candidate_oracle";
    return checks ? checks.compare(replay.role, input, output, against, basis, work) : work();
  };
  let freshSeeds = 0;
  const finishExecution = () =>
    executionRecord({
      runtime,
      startedAt,
      ...(builds.report && { builds: builds.report }),
      ...(checks && { attemptId: checks.attempt, verification: checks.report, receipts: receipts.counts }),
      work: { freshBuilds: builds.fresh, freshSeeds },
      reuse: { builds: builds.reused, inputs: 0 }
    });
  const once = async (attempt: number) => {
    switch (replay.check) {
      case "compile": {
        // Diagnostic repetitions always compile into separate directories.
        const fresh = path.join(directory, `bin-${attempt}`);
        await fs.promises.mkdir(fresh, { mode: 0o755 });
        await compileSource(replay.programs[replay.role], replay.role, fresh, run, builds);
        return;
      }
      case "validate":
        try {
          await executeReplay("validator", input, [String(replay.subtask), String(replay.caseIndex)]);
        } catch (error) {
          const kind = detailsOf(error)?.kind;
          throw reclassify(
            new Error(`Input validator rejected the input: ${String(error?.message || error).slice(0, 2000)}`),
            error,
            {
              kind: kind === "infrastructure_error" || kind === "canceled" ? kind : "validator_rejection",
              role: "validator"
            }
          );
        }
        return;
      case "generate": {
        freshSeeds++;
        const invocation = generatorInvocation(
          binaryDirectory,
          run,
          replay.role,
          replay.subtask,
          replay.caseIndex,
          Buffer.from(`${replay.subtask} ${replay.caseIndex}\n`),
          replay.generatorDraw
        );
        if (checks) await checks.run(replay.role, invocation.data, invocation.args, invocation.run);
        else await invocation.run();
        return;
      }
      case "run":
        await executeReplay(replay.role, input);
        return;
      case "compare": {
        const output = await executeReplay(replay.role, input);
        let reference: Buffer | { path: string } = output;
        if (replay.against === "expected") reference = expected;
        else if (replay.against !== "self") reference = await executeReplay(replay.against, input);
        await compare(output, reference);
        return;
      }
      case "checker":
        try {
          await compare(actual, expected);
        } catch (error) {
          // A rejection is a valid verdict, and what the checker must give the malformed output
          const details = detailsOf(error);
          if (details?.kind === "solver_disagreement" && details.verdict === "WA") return;
          throw error;
        }
        if (replay.expect === "reject")
          throw describe(new Error("The checker accepted the malformed output"), {
            kind: "checker_failure",
            role: "checker"
          });
        return;
      default:
        throw new Error("Invalid replay check");
    }
  };
  try {
    await fs.promises.mkdir(binaryDirectory, { mode: 0o755 });
    if (replay.check !== "compile")
      for (const [name, source] of Object.entries(replay.programs)) {
        checkCanceled();
        emit({ type: "progress", phase: `compile-${name}`, completed: 0, total: replay.repeat });
        await compileSource(source, name, binaryDirectory, run, builds);
      }
    const runs: AiReplayRun[] = [];
    for (let attempt = 0; attempt < replay.repeat; attempt++) {
      checkCanceled();
      try {
        await once(attempt);
        runs.push({ outcome: "passed", summary: "" });
      } catch (error) {
        // Canceled, or out of its budget: the replay stops
        checkCanceled();
        const details = detailsOf(error);
        if (!details?.kind || details.kind === "infrastructure_error" || details.kind === "canceled") throw error;
        runs.push({
          outcome: "failed",
          kind: details.kind,
          ...(details.verdict ? { verdict: details.verdict } : {}),
          summary: replay.check === "compile" ? String(error?.message || error).slice(0, 2000) : "Replay failed",
          ...(details.execution ? { execution: details.execution } : {})
        });
      }
      emit({ type: "progress", phase: "replay", completed: attempt + 1, total: replay.repeat });
    }
    const execution = finishExecution();
    emit({
      type: "complete",
      files: [],
      replay: { runs },
      validation: { profiles: aiContractDigest(request.profiles) },
      execution
    });
  } catch (error) {
    if (builds.report?.items.length && error && typeof error === "object") error.partialExecution = finishExecution();
    throw error;
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
}

/**
 * How an AI run's requester cancels it: whether it has, and a notification when it does (the local runner's socket
 * closes, or the queued task is canceled). With a notification, the program running at that moment stops at once
 * (review Part III, H09); a bare predicate is only checked between steps.
 */
export type AiRunCancel = (() => boolean) | Pick<CancelScope, "isCanceled" | "onCancel">;

// A canceled run's error: its failure is "canceled", never a program's verdict
const canceledRun = () => describe(new CanceledError("Generation canceled"), { kind: "canceled" });

function runScope(cancel: AiRunCancel): CancelScope {
  const { isCanceled, onCancel } =
    typeof cancel === "function" ? { isCanceled: cancel, onCancel: (): (() => void) => () => undefined } : cancel;
  return { isCanceled, onCancel, error: canceledRun };
}

/**
 * At most eight generations are admitted at once. The local key names a job and optional operation,
 * the remote key a task. Each pipeline has its own execution budget and cancellation scope.
 */
export async function runGeneration(
  request: Request,
  emit: Emit,
  cancel: AiRunCancel,
  layout?: GenerationLayout,
  key = request.jobId
) {
  return await traceInvocation(async () => {
    try {
      await runTraced(
        request,
        event => emit(event.type === "complete" ? { ...event, telemetry: judgeTelemetry() } : event),
        cancel,
        layout,
        key
      );
    } catch (error) {
      if (error && typeof error === "object") error.telemetry = judgeTelemetry();
      throw error;
    }
  });
}

async function runTraced(
  request: Request,
  emit: Emit,
  cancel: AiRunCancel,
  layout: GenerationLayout | undefined,
  key: string
) {
  const scope = runScope(cancel);
  const { isCanceled } = scope;
  for (const since = Date.now(); active.get(key)?.() && Date.now() - since < STOPPING_WAIT_MS;)
    // eslint-disable-next-line no-await-in-loop -- Polled until it has stopped
    await new Promise(resolve => {
      setTimeout(resolve, 200);
    });
  if (active.has(key) || active.size >= 8) {
    const error = new Error(active.has(key) ? "Job already running" : "AI generation queue is full");
    throw Object.assign(error, {
      failure: await keepRunFailure(request, error, "queued", layout || localLayout(request.jobId))
    });
  }
  active.set(key, isCanceled);
  try {
    const baseExecutions =
      request.cases.length +
      (request.samples?.length || 0) +
      (request.sampleFiles?.length || 0) +
      (request.protocolSamples?.length || 0);
    const boundaryExecutions = (request.boundaryCases?.length || 0) * (3 + (request.quality?.alternatives.length || 0));
    const qualityExecutions = request.quality
      ? (request.quality.fuzzCases.length +
          request.cases.length +
          (request.quality.searchBatches ? AI_FULL_PROBES : request.quality.extraAttempts)) *
        (3 + request.quality.alternatives.length + request.quality.challenges.length)
      : 0;
    // A replay's runs: its program, the one it's compared with, and the checker
    const replayExecutions = request.replay ? request.replay.repeat * 3 : 0;
    const executionBudgetMs = Math.min(
      request.operation === "protocol" ? request.protocol.wallMs : Infinity,
      request.operation === "development" ? request.development.limits.wallMs : Infinity,
      4 * 60 * 60 * 1000,
      request.operation === "controls"
        ? CONTROL_WALL_MS
        : 180000 +
            (baseExecutions + qualityExecutions + replayExecutions + boundaryExecutions) *
              Math.max(
                20000,
                (request.stdTimeLimitMs || 5000) * (request.problemType === "Communication" ? 2 : 1) + 15000
              )
    );
    const deadline = Date.now() + executionBudgetMs;
    emit({ type: "progress", phase: "queued", completed: 0, total: request.cases.length });
    // A run canceled while it waits for its turn leaves the queue at once (review Part III, H09)
    const leaveQueue = startTiming("judgeQueue");
    const work = () => {
      leaveQueue();
      return holdingJob(request.jobId, () =>
        generate(
          request,
          emit,
          () => {
            if (isCanceled()) throw canceledRun();
            if (Date.now() > deadline)
              throw new Error(
                `Generation exceeded its ${Math.ceil(executionBudgetMs / 60000)}-minute execution budget`
              );
          },
          layout
        )
      );
    };
    // Restore the submitting context before runInTurn enters the cancellation scope.
    // Binding work itself would restore a context with no stop listener.
    await runInTurn(run => generationQueue.add(bindInvocation(run)), scope, work).catch(error => {
      leaveQueue(true);
      throw error;
    });
  } finally {
    active.delete(key);
  }
}

const pruneAbandonedOutputs = () => pruneScratchOutputs(config.aiGeneratedDirectory, RETENTION_MS);

// Deletes old builds, inputs and workspaces of AI runs, also on a judge without the local runner
function pruneCheckpoints() {
  Promise.all([
    pruneAiCheckpoints(active),
    pruneSampleSnapshots(config.dataStore),
    config.aiRunnerSocket && config.aiGeneratedDirectory && pruneSampleSnapshots(config.aiGeneratedDirectory)
  ]).catch(() => winston.warn("Could not clean up what AI runs kept"));
}

/** Buffer only interim frames. Socket writes preserve ordering even when their callbacks lag behind. */
export function localRunnerEmitter(socket: net.Socket): Emit {
  const counters = new AiProgressWindow(
    counter =>
      new Promise<boolean>(resolve => {
        if (socket.destroyed) resolve(false);
        else socket.write(`${JSON.stringify({ type: "progress", ...counter })}\n`, error => resolve(!error));
      })
  );
  socket.once("close", () => counters.cancel());
  return event => {
    if (socket.destroyed) return;
    if (event.type === "progress") counters.push(event);
    else {
      if (event.type === "complete" || event.type === "error") counters.finishSending();
      let frame = JSON.stringify(event);
      if (event.telemetry && Buffer.byteLength(frame) >= 1024 * 1024)
        frame = JSON.stringify({ ...event, telemetry: undefined });
      socket.write(`${frame}\n`);
    }
  };
}

type LocalRequest = Request & { localOperationId?: string; replayInputId?: string };
export function validateLocal(incoming: LocalRequest): Request {
  const { localOperationId, replayInputId, sampleSnapshot, ...request } = incoming;
  if (localOperationId !== undefined) {
    if (typeof localOperationId !== "string" || !UUID.test(localOperationId)) throw new Error("Invalid AI operation");
    if (request.operation !== "capabilities" && !request.operationKey) throw new Error("Missing AI operation key");
  }
  if (
    replayInputId !== undefined &&
    (!localOperationId ||
      request.operation !== "replay" ||
      typeof replayInputId !== "string" ||
      !UUID.test(replayInputId))
  )
    throw new Error("Invalid replay input");
  validate(request);
  if (sampleSnapshot !== undefined) {
    if (!sampleSnapshot || !["generate", "qualify", "validate-reference"].includes(request.operation || "generate"))
      throw new Error("Invalid sample snapshot");
    const bound = { ...request, sampleSnapshot };
    snapshotFiles(bound);
    return bound;
  }
  return request;
}

export async function startAiRunner() {
  pruneCheckpoints();
  setInterval(pruneCheckpoints, 60 * 60 * 1000).unref();
  if (!config.aiRunnerSocket || !config.aiGeneratedDirectory) return;
  if (!Number.isInteger(config.aiRunnerGid) || config.aiRunnerGid <= 0) throw new Error("AI runner group is required");
  // The sandbox launcher prepared the output root (the judge's, in the backend's group) and listens on the socket
  const outputStat = await fs.promises.lstat(config.aiGeneratedDirectory);
  if (!outputStat.isDirectory() || outputStat.uid !== process.getuid())
    throw new Error("AI output root must be a real directory of the judge's");
  const listener = Number(process.env[AI_RUNNER_DESCRIPTOR_VARIABLE]);
  if (!Number.isInteger(listener) || listener < 3) throw new Error("The sandbox launcher didn't pass the AI socket");
  setCloseOnExec(listener, true);
  const server = net.createServer(socket => {
    const frames = new AiFrames();
    let received = false;
    socket.setTimeout(30000, () => {
      if (!received) socket.destroy();
    });
    socket.on("error", () => {
      /* The destroyed socket cancels the active pipeline. */
    });
    const emit = localRunnerEmitter(socket);
    emit({
      type: "capabilities",
      protocolVersion: AI_EXECUTION_PROTOCOL_VERSION,
      aiCapabilities: localCapabilities,
      aiQualityPolicyVersions: [AI_QUALITY_POLICY_VERSION],
      aiReceiptVersions: [AI_RECEIPT_VERSION]
    });
    socket.on("data", chunk => {
      if (received) return;
      let line: string;
      try {
        const frame = frames.read(chunk, () => 2 * MAX_REQUEST).next();
        if (frame.done === true) return;
        line = frame.value;
      } catch {
        emit({ type: "error", message: "Request exceeds the frame limit" });
        socket.end();
        received = true;
        return;
      }
      received = true;
      socket.setTimeout(0);
      (async () => {
        let request: Request;
        try {
          const incoming: LocalRequest | { operation: "cleanup-operation"; jobId: string; localOperationId: string } =
            JSON.parse(line);
          if (
            Buffer.byteLength(line) > MAX_REQUEST &&
            (incoming.operation === "cleanup-operation" || !incoming.dataset)
          )
            throw new Error("Request exceeds the 16 MiB limit");
          if (incoming.operation === "cleanup-operation") {
            await local.discardOutput(
              config.aiGeneratedDirectory,
              incoming.jobId,
              incoming.localOperationId,
              config.aiRunnerGid
            );
            emit({ type: "complete", cleaned: true });
            return;
          }
          request = validateLocal(incoming);
          if (request.operation === "capabilities") {
            emit({
              type: "complete",
              protocolVersion: AI_EXECUTION_PROTOCOL_VERSION,
              capabilities: localCapabilities
            });
            return;
          }
          const { jobId, localOperationId, replayInputId } = incoming;
          if (request.operation === "cleanup") {
            await local.hold(jobId, undefined, async () => {
              await fs.promises.rm(path.join(config.aiGeneratedDirectory, jobId), {
                recursive: true,
                force: true
              });
              await discardJob(jobId);
              await discardSampleSnapshots(jobId);
            });
            emit({ type: "complete", cleaned: true });
            return;
          }
          await local.hold(
            jobId,
            localOperationId,
            async () => {
              const layout = localLayout(jobId);
              if (localOperationId) {
                layout.snapshotRoot = layout.outputRoot;
                layout.outputRoot = await operationDirectory(
                  layout.outputRoot,
                  jobId,
                  localOperationId,
                  layout.outputGroup
                );
                layout.evidenceDirectory = path.join(layout.outputRoot, "failure");
                if (replayInputId !== undefined) layout.openSample = name => launcher().openSample(replayInputId, name);
              }
              await runGeneration(
                request,
                emit,
                {
                  isCanceled: () => socket.destroyed,
                  onCancel: callback => {
                    if (socket.destroyed) {
                      callback();
                      return () => undefined;
                    }
                    socket.once("close", callback);
                    return () => socket.off("close", callback);
                  }
                },
                layout,
                localOperationId ? `${jobId}/${localOperationId}` : jobId
              );
              if (localOperationId && request.operation && request.operation !== "generate")
                await fs.promises.rm(layout.outputRoot, { recursive: true, force: true });
            },
            () => socket.destroyed
          );
        } catch (error) {
          if (
            !error?.failure ||
            error.failure.observations?.some(o => o.kind === "infrastructure_error" || o.kind === "unclassified")
          )
            winston.error(`Local AI execution failed: ${runnerDiagnostic(error)}`);
          emit({
            type: "error",
            message: "AI execution failed",
            telemetry: error.telemetry,
            ...(error.partialExecution && { partialExecution: error.partialExecution }),
            candidateFailure: request?.operation === "validate-reference" && error.candidateFailure === true,
            // What failed, with its evidence in the job's failure directory
            ...(error.failure ? { failure: error.failure } : {})
          });
        } finally {
          socket.end();
        }
      })().catch(() => winston.error("AI socket completion failed"));
    });
  });
  server.maxConnections = 32;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen({ fd: listener }, () => resolve());
  });
  await pruneAbandonedOutputs();
  const cleanupTimer = setInterval(
    () => {
      pruneAbandonedOutputs().catch(() => winston.warn("Could not clean an abandoned AI output directory"));
    },
    60 * 60 * 1000
  );
  cleanupTimer.unref();
  winston.info("Local AI generator ready; execution shares judge slots");
}
