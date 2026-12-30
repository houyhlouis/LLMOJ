// How a problem's 100 points are divided, as the backend checks it when the settings are saved: members without a weight
// share what the others leave, and members that all have one must add up to exactly 100.

import { allocatedPoints, allocationError, roundPoints } from "@judge-protocol/point-allocation";

interface Weighted {
  points?: number;
}

interface Allocated {
  subtasks?: (Weighted & { testcases?: Weighted[] })[];
}

export type AllocationError =
  | [code: "POINTS_SUM_UP_TO_LARGER_THAN_100_SUBTASKS" | "POINTS_SUM_UP_TO_LESS_THAN_100_SUBTASKS", sum: number]
  | [
      code: "POINTS_SUM_UP_TO_LARGER_THAN_100_TESTCASES" | "POINTS_SUM_UP_TO_LESS_THAN_100_TESTCASES",
      subtaskId: number,
      sum: number
    ];

// The total of a group that can't be saved and whether it is too large, or null if the group is valid. A group's only
// member takes the full score (see dropLoneWeight).
export function allocationProblem(members: Weighted[]): { sum: number; over: boolean } | null {
  const error = members.length < 2 ? null : allocationError(members);
  // A single weight above 100 is too much as well
  return error && { sum: error.sum, over: error.kind === "over" || error.sum > 100 };
}

// What a member without a weight gets, as the editor shows it
export function defaultWeight(members: Weighted[]) {
  const index = members.findIndex(member => member.points == null);
  return index < 0 ? 0 : roundPoints(allocatedPoints(members)[index], 2);
}

// A weight as it was stored or written by hand. Decimals count: without them, saving the settings would quietly change
// how the problem is scored.
export function parseWeight(points: unknown, members: unknown[]) {
  return members.length > 1 && typeof points === "number" && Number.isFinite(points) && points >= 0 ? points : null;
}

// The editor has no weight field for a group's only member, so a weight left over from deleted members, or stored by an
// earlier version, isn't kept
export function dropLoneWeight(members: Weighted[]) {
  if (members.length === 1) delete members[0].points;
}

// The first group that can't be saved, in the form of the backend's error
export function findAllocationError(judgeInfo: unknown): AllocationError | null {
  const subtasks = (judgeInfo as Allocated)?.subtasks || [];
  for (const [index, subtask] of subtasks.entries()) {
    const problem = allocationProblem(subtask.testcases || []);
    if (problem)
      return [
        problem.over ? "POINTS_SUM_UP_TO_LARGER_THAN_100_TESTCASES" : "POINTS_SUM_UP_TO_LESS_THAN_100_TESTCASES",
        index + 1,
        problem.sum
      ];
  }

  const problem = allocationProblem(subtasks);
  return (
    problem && [
      problem.over ? "POINTS_SUM_UP_TO_LARGER_THAN_100_SUBTASKS" : "POINTS_SUM_UP_TO_LESS_THAN_100_SUBTASKS",
      problem.sum
    ]
  );
}
