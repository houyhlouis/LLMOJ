import { randomUUID } from "crypto";

import type { SubmissionTaskExtraInfo } from "./submission-judging.service";
import type { SubmissionProgress } from "./submission-progress.interface";

import type { JudgeTask } from "../judge/judge-queue.service";
import type { JudgeTaskCompletion } from "../judge/judge-task-service.interface";

/** A private result owner using the existing Submission wire protocol and durable queue. */
export interface ShadowSubmissionHandler {
  prepare(taskId: string, priority: number): Promise<JudgeTask<SubmissionTaskExtraInfo>>;
  progress(taskId: string, progress: SubmissionProgress, completion?: JudgeTaskCompletion): Promise<boolean>;
  active(): Promise<{ taskId: string; priority: number }[]>;
  failed?(taskId: string, message: string): Promise<void>;
}

// Official tasks use v4 UUIDs. A v8 UUID carries the private result owner's namespace and 90 random bits.
export function shadowTaskId(prefix: string): string {
  if (!/^[0-9a-f]{8}$/.test(prefix)) throw new Error("Invalid shadow task prefix");
  const uuid = randomUUID();
  return `${prefix}${uuid.slice(8, 14)}8${uuid.slice(15)}`;
}
