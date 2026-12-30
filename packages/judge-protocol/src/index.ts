import type { AiRunFailure } from "./ai-observation";

// Failed AI runs and their evidence, as judges report them and the backend checks them
export * from "./ai-observation";
export * from "./ai-compiler";
// How an AI run's programs are compiled and run, by role
export * from "./ai-profile";
// How a completed AI run was made (its contract, runtime and reuse) and its cases; replays of kept failures
export * from "./ai-operation";
export * from "./ai-build";
export * from "./ai-verification";
export * from "./ai-domain";
export * from "./ai-transfer";
export * from "./ai-dataset";
export * from "./ai-frames";
export * from "./ai-progress";
export * from "./ai-telemetry";
export * from "./ai-task-contract";
export * from "./ai-development";
export * from "./ai-controls";
export * from "./ai-protocol";
export * from "./ai-abi";
export * from "./testcase-pairing";
export * from "./point-allocation";
export * from "./submission-samples";
export * from "./execution-scheduling";
export * from "./statement-template";

export enum JudgeTaskType {
  Submission = "Submission",
  Hack = "Hack",
  SelfEvalPrepare = "SelfEvalPrepare",
  SelfEval = "SelfEval",
  // Programs an AI job generated (generator, reference solution, validator, checker), run to make or check test data
  AiExecution = "AiExecution"
}

// Raised when judge clients announce something new to the server. Judge clients that announce nothing are version 1.
// Version 3 announces the judge's runtime and checks the files of a task against their SHA-256.
// Version 4 runs AiExecution tasks and uploads the files they generate ("requestUploads").
// Version 5 announces the architectures it builds C and C++ programs for ("architectures"): arm64 judges build no
// 32-bit programs.
// Version 6 reports a failed AiExecution task as a typed failure ("failure") and uploads its evidence first
// ("requestUploads" with "evidence").
// Version 7 runs each program of an AiExecution task with its role's execution profile ("profiles": compile options,
// limits, CPU class), seeing only its own binary, and reports the profiles' digest with the result.
// Version 8 reports how a completed AiExecution task was made ("execution": contract, runtime, builds and inputs
// reused from earlier attempts) and its cases' hashes ("corpus"), and runs replays of kept failures (operation
// "replay", with the kept files sent as "transfers").
// Version 9 requires task-contract/compile-link/qualification capabilities AND quality-policy/receipt versions.
// Missing announcements are incompatible; version alone never admits an AI execution.
export const JUDGE_PROTOCOL_VERSION = 9;
export const AI_EXECUTION_PROTOCOL_VERSION = 9;
export const AI_QUALITY_POLICY_VERSION = 2;
export const AI_RECEIPT_VERSION = 1;

/** What a judge judges with, as recorded with each result. */
export interface JudgeRuntimeInfo {
  // SHA-256 of the judge program's source files
  judgeProgram: string;
  // The sandbox image (rootfs) ID, which identifies its compilers and interpreters
  sandboxImage: string;
  node: string;
  os: string;
  kernel: string;
  arch: string;
  cpu: string;
}

/** Sent by a judge client after "ready", as the "capabilities" event. */
export interface JudgeClientCapabilities {
  protocolVersion: number;
  /** Uses exact unrounded scores for early exits and dependency checks. */
  exactSubmissionScoring?: true;
  /** Per-class execution reservations and optional executionStatus reports. */
  executionScheduling?: 1;
  /** Acknowledges an AI assignment after its temporary files are removed. */
  aiCleanupAck?: 1;
  aiCapabilities?: import("./ai-task-contract").AiRunnerCapabilities;
  aiQualityPolicyVersions?: number[];
  aiReceiptVersions?: number[];
  // The task types it can judge; it's sent no others
  taskTypes: JudgeTaskType[];
  consumerThreads: number;
  executionSlots: number;
  // MiB the sandboxes of concurrent work may reserve together
  memoryBudget: number;
  aiExecutionSlots: number;
  // Since protocol version 3
  runtime?: JudgeRuntimeInfo;
  // Since protocol version 5: the values of the C and C++ option `m` it builds programs for. "64" is the machine's
  // own 64-bit architecture, "32" 32-bit x86, which only x86-64 judges build. Older judges run on x86-64 only.
  architectures?: string[];
}

export interface JudgeTaskMeta {
  taskId: string;
  type: JudgeTaskType;
}

export interface JudgeTaskPayload<ExtraInfo> extends JudgeTaskMeta {
  priorityType: number;
  priority: number;
  extraInfo: ExtraInfo;
  // The SHA-256 of the stored files the task uses, by UUID, for those whose content hash is recorded. A judge checks
  // each file against it before using it, also a file it has kept from an earlier task.
  fileHashes?: Record<string, string>;
}

/** Wire priority classes are stable across protocol 9. Shadow comparisons are lowest-priority submissions. */
export function judgeWorkClass(
  task: Pick<JudgeTaskPayload<unknown>, "type" | "priorityType">
): import("./execution-scheduling").JudgeWorkClass {
  if (task.type === JudgeTaskType.AiExecution || task.priorityType === 4) return "background";
  if (task.type !== JudgeTaskType.Submission || task.priorityType >= 2) return "verification";
  return task.priorityType === 0 ? "live_contest" : "ordinary";
}

/** The progress of an AiExecution task; the final one has `finished`. */
export interface AiExecutionProgress {
  storage?: import("./ai-transfer").AiStorage;
  bundle?: import("./ai-transfer").AiBundle;
  telemetry?: import("./ai-telemetry").AiJudgeTelemetry;
  receipts?: import("./ai-operation").AiReceiptCounts;
  finished: boolean;
  // While running: the AI runner's phase (e.g. "compile-make", "generate") and its count
  phase?: string;
  completed?: number;
  total?: number;
  // Once finished
  status?: "Complete" | "Failed";
  // Complete: the AI runner's result, without its local directory
  result?: Record<string, unknown>;
  // Complete: the files it generated, each uploaded to the target the server gave for its name
  files?: { name: string; size: number; sha256: string }[];
  // Failed. Partial observations may count work but never establish success.
  partialExecution?: import("./ai-operation").AiExecutionRecord;
  message?: string;
  // Failed: the program under test (e.g. a reference solution) failed, not the run itself
  candidateFailure?: boolean;
  // Failed, since protocol version 6: what failed, with the evidence uploaded for it
  failure?: AiRunFailure;
}

/** Sent by a judge client as "requestUploads", to upload the files a task generated. */
export interface JudgeUploadRequest {
  taskId: string;
  files: { name: string; size: number }[];
  // The evidence of a failed run (see AiRunFailure), named as AI_EVIDENCE_FILE allows, instead of generated files
  evidence?: boolean;
}

/** Where to upload one file: an HTML form POST, like a browser upload. */
export interface JudgeUploadTarget {
  name: string;
  url: string;
  extraFormData: Record<string, string>;
  fileFieldName: string;
}

export type OmittableString =
  | string
  | {
      data: string;
      omittedLength: number;
    };

export enum SubmissionStatus {
  Pending = "Pending",
  ConfigurationError = "ConfigurationError",
  SystemError = "SystemError",
  Canceled = "Canceled",
  CompilationError = "CompilationError",
  FileError = "FileError",
  RuntimeError = "RuntimeError",
  TimeLimitExceeded = "TimeLimitExceeded",
  MemoryLimitExceeded = "MemoryLimitExceeded",
  OutputLimitExceeded = "OutputLimitExceeded",
  PartiallyCorrect = "PartiallyCorrect",
  WrongAnswer = "WrongAnswer",
  Accepted = "Accepted",
  JudgementFailed = "JudgementFailed",
  Fake = "Fake",
  Hacked = "Hacked"
}

export enum HackStatus {
  Pending = "Pending",
  Running = "Running",
  Success = "Success",
  Failed = "Failed",
  InvalidInput = "InvalidInput",
  ConfigurationError = "ConfigurationError",
  SystemError = "SystemError",
  Canceled = "Canceled"
}

export interface HackProgress {
  status: HackStatus;
  finished: boolean;
  message?: string;
  timeUsed?: number;
  memoryUsed?: number;
  // Safe target-testcase feedback. Compiler/checker diagnostics and program output stay private.
  targetExecuted?: boolean;
  targetStatus?: SubmissionStatus;
  targetScore?: number;
}

export interface SelfEvalCase {
  subtask: number;
  input: string;
  output: string;
}

export interface SelfEvalProgress {
  status: string;
  finished: boolean;
  score?: number;
  timeUsed?: number;
  memoryUsed?: number;
  subtasks?: { score: number; fullScore: number }[];
  cases?: SelfEvalCase[];
  message?: string;
}

export enum SubmissionProgressType {
  Preparing = "Preparing",
  Compiling = "Compiling",
  Running = "Running",
  Finished = "Finished"
}

export interface SubmissionTestcaseProgressReference {
  waiting?: boolean;
  running?: boolean;
  testcaseHash?: string;
}

export interface SubmissionProgressDetails<TestcaseResult> {
  compile?: {
    success: boolean;
    message: OmittableString;
  };
  systemMessage?: OmittableString;
  testcaseResult?: Record<string, TestcaseResult>;
  samples?: SubmissionTestcaseProgressReference[];
  subtasks?: {
    score: number;
    fullScore: number;
    testcases: SubmissionTestcaseProgressReference[];
  }[];
}

export type SubmissionActiveProgress<TestcaseResult> = SubmissionProgressDetails<TestcaseResult> & {
  progressType: SubmissionProgressType.Preparing | SubmissionProgressType.Compiling | SubmissionProgressType.Running;
};

export type SubmissionFinishedProgress<TestcaseResult> = SubmissionProgressDetails<TestcaseResult> & {
  progressType: SubmissionProgressType.Finished;
  status: SubmissionStatus;
  score: number;
  totalOccupiedTime: number;
};

export type SubmissionProgress<TestcaseResult = unknown> =
  SubmissionActiveProgress<TestcaseResult> | SubmissionFinishedProgress<TestcaseResult>;

export interface JudgeClientSystemInfo {
  os: string;
  kernel: string;
  arch: string;
  cpu: {
    model: string;
    flags: string;
    cache: Record<string, number>;
  };
  memory: {
    size: number;
    description: string;
  };
  languages: Record<
    string,
    {
      name: string;
      version: string;
    }[]
  >;
  extraInfo: string;
}
