interface Weighted {
  points?: number | null;
}

/** The shares the judge assigns, distributing the remainder equally among omitted weights. */
export function allocatedPoints(items: readonly Weighted[]): number[] {
  const sum = items.reduce((total, item) => total + (item.points ?? 0), 0);
  const omitted = items.filter(item => item.points == null).length;
  const share = omitted ? Math.max(0, 100 - sum) / omitted : 0;
  return items.map(item => item.points ?? share);
}

export type AllocationError = { kind: "under" | "over"; sum: number } | { kind: "invalid"; index: number; sum: number };

/** Compare the exact decimal percentages supplied by the editor, including numbers written in scientific notation. */
export function allocationError(items: readonly Weighted[]): AllocationError | null {
  let total = BigInt(0);
  let scale = 0;
  let omitted = false;
  for (const [index, { points }] of items.entries()) {
    if (points == null) {
      omitted = true;
      continue;
    }
    if (!Number.isFinite(points) || points < 0 || points > 100) return { kind: "invalid", index, sum: points };
    const [mantissa, exponent = "0"] = String(points).split("e");
    const [integer, fraction = ""] = mantissa.split(".");
    const places = fraction.length - Number(exponent);
    if (places > scale) {
      total *= BigInt(10) ** BigInt(places - scale);
      scale = places;
    }
    total += BigInt(integer + fraction) * BigInt(10) ** BigInt(scale - places);
  }
  const full = BigInt(100) * BigInt(10) ** BigInt(scale);
  const sum = Number(`${total}e-${scale}`);
  if (total > full) return { kind: "over", sum };
  if (items.length && !omitted && total < full) return { kind: "under", sum };
  return null;
}

/** The editor/API error tuple for an explicit allocation, with one-based subtask and testcase numbers. */
export function judgeInfoAllocationError(
  subtasks: readonly (Weighted & { testcases: readonly Weighted[] })[]
): (string | number)[] | null {
  for (const [index, subtask] of subtasks.entries()) {
    const error = allocationError(subtask.testcases || []);
    if (error?.kind === "invalid") return ["INVALID_POINTS_TESTCASE", index + 1, error.index + 1, error.sum];
    if (error?.kind === "under") return ["POINTS_SUM_UP_TO_LESS_THAN_100_TESTCASES", index + 1, error.sum];
    if (error?.kind === "over") return ["POINTS_SUM_UP_TO_LARGER_THAN_100_TESTCASES", index + 1, error.sum];
  }
  const error = allocationError(subtasks);
  if (error?.kind === "invalid") return ["INVALID_POINTS_SUBTASK", error.index + 1, error.sum];
  if (error?.kind === "under") return ["POINTS_SUM_UP_TO_LESS_THAN_100_SUBTASKS", error.sum];
  if (error?.kind === "over") return ["POINTS_SUM_UP_TO_LARGER_THAN_100_SUBTASKS", error.sum];
  return null;
}
