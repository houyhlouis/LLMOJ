import { AsyncLocalStorage } from "async_hooks";
import { createHash, randomUUID } from "crypto";

import { AI_JUDGE_TIMINGS, parseAiJudgeTelemetry } from "@libreoj/judge-protocol";

import { operationRole } from "./role";

import { transferStarted } from "../ai-storage-meter";

export const MILESTONES = [
  "privateDraft",
  "compiledSolution",
  "sampleTested",
  "independentlyVerified",
  "sealed",
  "review",
  "active",
  "cancelRequested",
  "cancelled",
  "recovered",
  "retryCompleted"
] as const;
export type Milestone = (typeof MILESTONES)[number];
export const KINDS = [
  "job",
  "delivery",
  "jobQueue",
  "generation",
  "post",
  "poll",
  "cancel",
  "search",
  "searchSetup",
  "searchCall",
  "providerAdmission",
  "backoff",
  "judge",
  "judgeReport",
  "remoteQueue",
  "collect",
  "checkpoint",
  "progress",
  "transaction",
  "listing",
  "copy",
  "readback",
  "tool",
  "publication",
  "reviewWait",
  ...MILESTONES,
  ...AI_JUDGE_TIMINGS
] as const;
export type SpanKind = (typeof KINDS)[number];
export const CAUSES = ["provider", "scheduler", "capacity", "poll", "retry", "owner", "database", "storage"] as const;
export const REUSE = ["build", "receipt", "resumed", "collected-again", "recovered"] as const;
export const numericFields = [
  "bytes",
  "stateBytes",
  "statements",
  "sqlBytes",
  "sqlMs",
  "lockingStatementMs",
  "rows",
  "cpuMs",
  "memoryBytes",
  "failed",
  "count",
  "retry",
  "missingTelemetry",
  "leaseCount",
  "leaseFence",
  "promptBytes",
  "responseBytes"
] as const;
type Counters = Partial<Record<(typeof numericFields)[number], number>>;
export interface SpanData extends Counters {
  leaseId?: string;
  leaseTask?: string;
  role?: string;
  cause?: (typeof CAUSES)[number];
  reuse?: (typeof REUSE)[number];
  attempt?: number;
  attemptId?: string;
  logicalId?: string;
  runtime?: string;
  worker?: "local" | "judge" | "backend";
}
export interface Span extends SpanData {
  jobId: string;
  id: string;
  parent: string | null;
  after: string | null;
  logicalId: string;
  attempt: number;
  attemptId: string;
  worker: "local" | "judge" | "backend";
  runtime: string | null;
  kind: SpanKind;
  startedAt: number;
  endedAt: number;
  startMs: number | null;
  endMs: number | null;
  durationMs: number;
  outcome: "ok" | "error";
}

interface Context {
  span: Span;
  parent?: Context;
  record(span: Span): void;
}
const trace = new AsyncLocalStorage<Context>();
const processIdentity = createHash("sha256")
  .update([process.version, process.arch, process.platform, process.pid].join("/"))
  .digest("hex");
export const logicalId = (key: string) => createHash("sha256").update(key).digest("hex");
export const currentSpan = () => trace.getStore()?.span;

function start(kind: SpanKind, data: SpanData, parent?: Context): Span {
  const id = randomUUID();
  const at = Date.now();
  const mono = performance.now();
  return {
    jobId: parent?.span.jobId,
    kind,
    id,
    parent: parent?.span.id ?? null,
    after: null,
    logicalId: data.logicalId || parent?.span.logicalId || id,
    attemptId: id,
    attempt: parent?.span.attempt || 1,
    worker: "backend",
    runtime: processIdentity,
    startedAt: at,
    endedAt: at,
    startMs: mono,
    endMs: mono,
    durationMs: 0,
    outcome: "ok",
    ...data,
    role: operationRole(data.role || parent?.span.role)
  };
}

async function run<T>(context: Context, work: (span: Span) => Promise<T>): Promise<T> {
  const { span } = context;
  try {
    return await trace.run(context, work, span);
  } catch (error) {
    span.outcome = "error";
    throw error;
  } finally {
    span.endMs = performance.now();
    span.durationMs = span.endMs - span.startMs;
    span.endedAt = Date.now();
    if (span.kind === "judge" && span.worker === "backend") span.missingTelemetry = 1;
    context.record(span);
  }
}

export function traceJob<T>(
  jobId: string,
  attempt: number,
  record: (span: Span) => void,
  work: () => Promise<T>,
  kind: "job" | "delivery" = "job"
) {
  const span = start(kind, { logicalId: jobId, attempt });
  span.jobId = jobId;
  return run({ span, record }, work);
}

export function measure<T>(kind: SpanKind, data: SpanData, work: (span?: Span) => Promise<T>): Promise<T> {
  const parent = trace.getStore();
  if (!parent) return work();
  return run({ span: start(kind, data, parent), parent, record: parent.record }, work);
}

export function milestone(kind: Milestone) {
  const context = trace.getStore();
  if (context) context.record(start(kind, {}, context));
}

/** A durable remote timestamp has no local monotonic counterpart. */
export function wallWait(kind: "jobQueue" | "remoteQueue" | "reviewWait", from: Date, to = new Date()) {
  const context = trace.getStore();
  if (!context || !Number.isFinite(+from) || !(+to >= +from)) return;
  const { leaseId, leaseTask, leaseFence } = context.span;
  const span = start(
    kind,
    { cause: kind === "reviewWait" ? "owner" : "scheduler", leaseId, leaseTask, leaseFence },
    context
  );
  context.record({
    ...span,
    startedAt: +from,
    endedAt: +to,
    durationMs: +to - +from,
    startMs: null,
    endMs: null
  });
}

/** Preserve the caller across pooled driver callbacks. No parameters or SQL text leave this function. */
export function startStatement(sql: string) {
  const context = trace.getStore();
  if (!context) return null;
  const sqlBytes = Buffer.byteLength(sql);
  const locking = /\b(?:FOR UPDATE|LOCK IN SHARE MODE|START TRANSACTION)\b/i.test(sql);
  const startMs = performance.now();
  return (rows: number) => {
    const elapsed = performance.now() - startMs;
    for (let node = context; node; node = node.parent) {
      const { span } = node;
      span.statements = (span.statements || 0) + 1;
      span.sqlBytes = (span.sqlBytes || 0) + sqlBytes;
      span.rows = (span.rows || 0) + rows;
      span.sqlMs = (span.sqlMs || 0) + elapsed;
      if (locking) span.lockingStatementMs = (span.lockingStatementMs || 0) + elapsed;
    }
  };
}

export function judgeSeries(
  value: unknown,
  worker: "local" | "judge",
  runtime?: string,
  lease?: Pick<SpanData, "leaseId" | "leaseTask" | "leaseCount" | "leaseFence">
) {
  const parent = trace.getStore();
  if (parent?.span.kind !== "judge" && parent?.span.kind !== "judgeReport") return;
  if (lease) Object.assign(parent.span, lease);
  const telemetry = parseAiJudgeTelemetry(value);
  if (!telemetry?.series.length) {
    parent.span.missingTelemetry = 1;
    return;
  }
  parent.span.attemptId = telemetry.attemptId;
  parent.span.worker = worker;
  parent.span.runtime = runtime || null;
  const { leaseId, leaseTask, leaseFence } = parent.span;
  for (const row of telemetry.series) {
    const { kind, count, failed, startMs, endMs, elapsedMs, bytes, cpuMs, memoryBytes } = row;
    parent.record({
      ...start(kind, { leaseId, leaseTask, leaseFence }, parent),
      after: null,
      worker,
      runtime: runtime || null,
      attemptId: telemetry.attemptId,
      count,
      failed,
      startMs,
      endMs,
      durationMs: elapsedMs,
      startedAt: telemetry.startedAt + Math.round(startMs),
      endedAt: telemetry.startedAt + Math.round(endMs),
      outcome: failed ? "error" : "ok",
      ...(kind === "sandbox" ? { cpuMs, memoryBytes } : {}),
      ...(["upload", "download"].includes(kind) ? { bytes } : {}),
      ...(["judgeSlot", "judgeQueue"].includes(kind) ? { cause: "capacity" as const } : {}),
      ...(kind === "reusedBuild" ? { reuse: "build" as const } : {}),
      ...(kind === "receiptHit" ? { reuse: "receipt" as const } : {})
    });
  }
}

export async function storageLeg<T>(
  kind: "copy" | "listing" | "upload" | "download" | "readback",
  key: string,
  work: () => Promise<T>,
  bytes?: number | ((result: T) => number),
  attempt = 1
): Promise<T> {
  const received = transferStarted(kind);
  const meter = async () => {
    const result = await work();
    const size = typeof bytes === "function" ? bytes(result) : bytes;
    received(size);
    return { result, size };
  };
  if (!currentSpan()) return (await meter()).result;
  return await measure(kind, { logicalId: logicalId(key), attempt, retry: Number(attempt > 1) }, async span => {
    const { result, size } = await meter();
    if (Number.isSafeInteger(size) && size >= 0) span.bytes = size;
    return result;
  });
}
