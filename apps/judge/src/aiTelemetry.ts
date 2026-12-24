import { AsyncLocalStorage } from "async_hooks";
import { randomUUID } from "crypto";

import type { AiJudgeTelemetry, AiJudgeTiming, AiJudgeSeries } from "@libreoj/judge-protocol";

interface Invocation {
  startedAt: number;
  origin: number;
  attemptId: string;
  rows: Map<AiJudgeTiming, AiJudgeSeries>;
}

const invocation = new AsyncLocalStorage<Invocation>();

export function traceInvocation<T>(work: () => Promise<T>) {
  if (invocation.getStore()) return work();
  return invocation.run(
    { startedAt: Date.now(), origin: performance.now(), attemptId: randomUUID(), rows: new Map() },
    work
  );
}

/** Promise queues can start an item inside the previous item's async context. */
export function bindInvocation<T>(work: () => Promise<T>) {
  const current = invocation.getStore();
  return () => invocation.run(current, work);
}

export function judgeTelemetry(): AiJudgeTelemetry | undefined {
  const current = invocation.getStore();
  if (!current) return undefined;
  return {
    version: 1,
    attemptId: current.attemptId,
    startedAt: current.startedAt,
    series: [...current.rows.values()].map(row => ({ ...row }))
  };
}

export const invocationId = () => invocation.getStore()?.attemptId;

/** Aggregate high-frequency operations at source. Concurrent times are service sums. */
export function startTiming(kind: AiJudgeTiming) {
  const current = invocation.getStore();
  if (!current) return () => undefined;
  const startMs = performance.now() - current.origin;
  let ended = false;
  return (failed = false, bytes = 0, cpuMs = 0, memoryBytes = 0) => {
    if (ended) return;
    ended = true;
    const endMs = performance.now() - current.origin;
    const row = current.rows.get(kind) || {
      kind,
      count: 0,
      failed: 0,
      startMs,
      endMs,
      elapsedMs: 0,
      bytes: 0,
      cpuMs: 0,
      memoryBytes: 0
    };
    row.count++;
    row.failed += Number(failed);
    row.startMs = Math.min(row.startMs, startMs);
    row.endMs = endMs;
    row.elapsedMs += endMs - startMs;
    row.bytes += bytes;
    row.cpuMs += cpuMs;
    row.memoryBytes = Math.max(memoryBytes, row.memoryBytes);
    current.rows.set(kind, row);
  };
}

export async function timed<T>(kind: AiJudgeTiming, work: () => Promise<T>, bytes = 0): Promise<T> {
  const end = startTiming(kind);
  try {
    const result = await work();
    end(false, bytes);
    return result;
  } catch (error) {
    end(true);
    throw error;
  }
}
