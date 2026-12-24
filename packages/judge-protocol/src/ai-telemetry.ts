/** Bounded summaries per physical invocation. Never used for qualification or cache identity. */
export const AI_JUDGE_TIMINGS = [
  "judgeQueue",
  "judgeSlot",
  "preparation",
  "materialize",
  "compile",
  "freshBuild",
  "reusedBuild",
  "sandboxStart",
  "sandbox",
  "checker",
  "validation",
  "differential",
  "distinctInput",
  "receiptHit",
  "confirmation",
  "upload",
  "download"
] as const;
export type AiJudgeTiming = (typeof AI_JUDGE_TIMINGS)[number];

export interface AiJudgeSeries {
  kind: AiJudgeTiming;
  count: number;
  failed: number;
  startMs: number;
  endMs: number;
  elapsedMs: number;
  bytes: number;
  cpuMs: number;
  memoryBytes: number;
}

export interface AiJudgeTelemetry {
  version: 1;
  attemptId: string;
  startedAt: number;
  series: AiJudgeSeries[];
}

export function parseAiJudgeTelemetry(value: unknown): AiJudgeTelemetry | null {
  const data = value as AiJudgeTelemetry;
  if (
    data?.version !== 1 ||
    typeof data.attemptId !== "string" ||
    !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(data.attemptId) ||
    !Number.isSafeInteger(data.startedAt) ||
    data.startedAt < 0 ||
    data.startedAt > 8e15 ||
    !Array.isArray(data.series) ||
    data.series.length > AI_JUDGE_TIMINGS.length
  )
    return null;
  const series: AiJudgeSeries[] = [];
  for (const row of data.series) {
    if (!AI_JUDGE_TIMINGS.includes(row?.kind) || series.some(previous => previous.kind === row.kind)) return null;
    const { kind, count, failed, startMs, endMs, elapsedMs, bytes, cpuMs, memoryBytes } = row;
    if (
      ![count, failed, bytes, memoryBytes].every(n => Number.isSafeInteger(n) && n >= 0) ||
      ![startMs, endMs, elapsedMs, cpuMs].every(n => Number.isFinite(n) && n >= 0 && n < 1e10) ||
      count < 1 ||
      failed > count ||
      startMs > endMs
    )
      return null;
    series.push({ kind, count, failed, startMs, endMs, elapsedMs, bytes, cpuMs, memoryBytes });
  }
  return { version: 1, attemptId: data.attemptId, startedAt: data.startedAt, series };
}
