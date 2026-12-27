import { SubmissionProgress } from "./submission-progress.interface";

import { ProblemAccessService, ProblemPermissionType } from "../problem/problem-access.service";
import type { ProblemEntity } from "../problem/problem.entity";
import type { UserEntity } from "../user/user.entity";

/** A submitter can still see their code after losing access to the problem.
 * HTTP and detailed subscriptions must withhold the same judge evidence. */
export async function canViewSubmissionEvidence(
  access: ProblemAccessService,
  user: UserEntity,
  problem: ProblemEntity
): Promise<boolean> {
  return (
    (await access.userHasPermission(user, problem, ProblemPermissionType.View)) &&
    (await access.canReadTestData(user, problem))
  );
}

/** Retain verdict/progress structure without testcase contents, checker output or private filenames. */
export function withoutTestData(progress: SubmissionProgress): SubmissionProgress {
  if (!progress) return progress;
  const safe: Record<string, unknown> = {};
  for (const key of ["progressType", "status", "score", "totalOccupiedTime"])
    if (key in progress) safe[key] = progress[key];
  // Keep references usable without advertising the judge's content-addressed cache keys.
  const ids = new Map<string, string>();
  const id = (value: string) => {
    if (!ids.has(value)) ids.set(value, `case-${ids.size + 1}`);
    return ids.get(value);
  };
  const reference = (item: { waiting?: boolean; running?: boolean; testcaseHash?: string }) => ({
    waiting: item.waiting,
    running: item.running,
    ...(item.testcaseHash && { testcaseHash: id(item.testcaseHash) })
  });
  if (progress.compile) safe.compile = { success: progress.compile.success, message: "" };
  if (progress.samples) safe.samples = progress.samples.map(reference);
  if (progress.subtasks)
    safe.subtasks = progress.subtasks.map(group => ({
      score: group.score,
      fullScore: group.fullScore,
      testcases: group.testcases?.map(reference)
    }));
  if (progress.testcaseResult)
    safe.testcaseResult = Object.fromEntries(
      Object.entries(progress.testcaseResult).map(([hash, testcase]) => [
        id(hash),
        {
          status: testcase.status,
          score: testcase.score,
          time: testcase.time,
          memory: testcase.memory,
          testcaseInfo: { timeLimit: testcase.testcaseInfo?.timeLimit, memoryLimit: testcase.testcaseInfo?.memoryLimit }
        }
      ])
    );
  return safe as unknown as SubmissionProgress;
}
