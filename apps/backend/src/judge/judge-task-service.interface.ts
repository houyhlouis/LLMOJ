import { EntityManager } from "typeorm";

import type { JudgeTaskType, JudgeUploadTarget } from "@libreoj/judge-protocol";

import { JudgeTaskProgress } from "./judge-task-progress.interface";
import { JudgeTaskExtraInfo, JudgeTask } from "./judge-queue.service";

import type { AfterCommit } from "../database/transaction-retry";
import type { GradeEvidence } from "../submission/submission-grade";

/** An immutable judging input is missing. Retrying preparation cannot supply a substitute. */
export class MissingJudgeDataError extends Error {}

/**
 * Passed with a task's final progress. The service calls `confirm` inside the transaction that stores the result,
 * so the result and the job's completion commit together.
 */
export interface JudgeTaskCompletion {
  /** Recomputed by the backend from the assigned submission's testcase results. */
  scoring?: GradeEvidence;
  /** Server-side lease identity and number of prior interruptions of this task. */
  fence?: number;
  unfinishedLeases?: number;
  /** Mark the lease finished. A false return means the owner lost it and must store nothing.
   * Retryable transactions defer the in-memory confirmation until commit. */
  confirm(manager: EntityManager, afterCommit?: AfterCommit): Promise<boolean>;

  /** The runtime the result was judged with, if the judge client announced one. */
  judgeRuntimeId?: number;

  /** The machine holding the confirmed lease, including clients which don't announce a runtime. */
  judgeClientId?: number;
}

/** Lives only on the server's assignment, never in the payload sent to a worker. */
export interface JudgeTaskObservation {
  readonly fence: number;
  /** Start of this turn in the queue, captured before the next requeue can change it. */
  readonly queuedAt: Date | null;
  delivered?(): void;
  report?(progress: JudgeTaskProgress): void;
}

export interface JudgeTaskService<TaskProgress extends JudgeTaskProgress, ExtraInfo extends JudgeTaskExtraInfo> {
  /**
   * @param completion Present only with the task's final progress.
   * @param progressManager For interim AI progress, holds the reporting assignment's lease row through the write.
   * @return `false` if the task isn't active any more (e.g. canceled or rejudged).
   */
  onTaskProgress(
    taskId: string,
    progress: TaskProgress,
    completion?: JudgeTaskCompletion,
    progressManager?: EntityManager,
    attempt?: { fence: number; sequence: number }
  ): Promise<boolean>;

  /**
   * Returns `null` if the task is no longer active. Other errors are retried later.
   *
   * @param priority We need to store the `priority` in judge task as we may repush the task back to queue
   */
  getTaskToBeSentToJudgeByTaskId(
    taskId: string,
    priority: number,
    observation?: JudgeTaskObservation
  ): Promise<JudgeTask<ExtraInfo>>;

  /** Active task IDs and priorities for this registration. A service can handle more than one task type. */
  listActiveTasks(type: JudgeTaskType): Promise<{ taskId: string; priority: number }[]>;

  /** The queue gave up on the task: if the resource still references it, give the resource a terminal error. */
  onTaskFailed(taskId: string, message: string): Promise<void>;

  /**
   * For a task that generates files: forms to upload them with, or none if they aren't accepted. `evidence`: the files
   * are a failed run's evidence instead.
   */
  signUploads?(
    taskId: string,
    files: { name: string; size: number }[],
    evidence?: boolean
  ): Promise<JudgeUploadTarget[]>;
}
