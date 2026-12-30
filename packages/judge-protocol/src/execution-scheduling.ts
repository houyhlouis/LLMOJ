// The order here is also the order of unaged work on a judge.
export const JUDGE_WORK_CLASSES = ["live_contest", "ordinary", "verification", "background"] as const;
export type JudgeWorkClass = (typeof JUDGE_WORK_CLASSES)[number];

/** The peak simultaneous sandbox reservation, in MiB. Unclassified AI work is background work. */
export interface AiExecutionReservation {
  ai: true;
  memory: number;
  workClass?: "verification" | "background";
}

export const EXECUTION_CLASS_FIELDS = [
  "waiting",
  "running",
  "reservedMiB",
  "oldestWaitMs",
  "admitted",
  "waitMs",
  "maxWaitMs",
  "bypassed",
  "protectedStarts",
  "exclusiveStarts"
] as const;

export const EXECUTION_HOST_FIELDS = [
  "officialMemoryReserve",
  "runningAi",
  "aiMemoryMiB",
  "compilerSamples",
  "compilerPeakBytes",
  "compilerLimitAtPeakBytes",
  "compilerMaxLimitRatio",
  "compilerOverEstimate",
  "compilerMemoryFailures"
] as const;

export type ExecutionClassStats = Record<(typeof EXECUTION_CLASS_FIELDS)[number], number>;
export type ExecutionSnapshot = Record<(typeof EXECUTION_HOST_FIELDS)[number], number> & {
  classes: Record<JudgeWorkClass, ExecutionClassStats>;
};

/** Keep only fixed fields. Worker diagnostics never affect dispatch or results. */
export function parseExecutionSnapshot(message: unknown): ExecutionSnapshot | undefined {
  if (!message || typeof message !== "object") return undefined;
  const input = message as ExecutionSnapshot;
  const snapshot = { classes: {} } as ExecutionSnapshot;
  const valid = (value: number) => Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER;
  for (const field of EXECUTION_HOST_FIELDS) {
    if (!valid(input[field])) return undefined;
    snapshot[field] = input[field];
  }
  for (const work of JUDGE_WORK_CLASSES) {
    const stats = input.classes?.[work];
    if (!stats) return undefined;
    snapshot.classes[work] = {} as ExecutionClassStats;
    for (const field of EXECUTION_CLASS_FIELDS) {
      if (!valid(stats[field])) return undefined;
      snapshot.classes[work][field] = stats[field];
    }
  }
  return snapshot;
}
