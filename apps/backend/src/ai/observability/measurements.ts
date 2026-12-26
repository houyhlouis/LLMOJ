import type { DataSource } from "typeorm";

import { AI_JUDGE_TIMINGS } from "@libreoj/judge-protocol";

import type { AiJobEventEntity } from "./ai-job-event.entity";
import { dependencyPath } from "./critical-path";
import { accountRequests } from "./accounting";
import { operationRole } from "./role";
import { readEvents, retentionDays } from "./events";
import { BATCHES } from "./writer";
import { CAUSES, KINDS, MILESTONES, REUSE, numericFields, type Span, type Milestone } from "./trace";

import { AiTestdataManifestEntity } from "../ai-testdata-manifest.entity";
import { AiUsageEntity } from "../ai-usage.entity";
import { isBillableRequest } from "../ai-runtime";

const identity = (value: unknown): value is string =>
  typeof value === "string" && /^(?:[a-f0-9]{64}|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/i.test(value);
const number = (n: unknown) => typeof n === "number" && Number.isFinite(n) && n >= 0 && n < 8.64e15;

/** Closed projection even if an old worker or a corrupt JSON row has extra fields. */
export function safeSpan(raw: Span, jobId: string): Span | null {
  if (
    !raw ||
    raw.jobId !== jobId ||
    !identity(jobId) ||
    !identity(raw.id) ||
    (raw.parent != null && !identity(raw.parent)) ||
    !identity(raw.logicalId) ||
    !identity(raw.attemptId) ||
    !KINDS.includes(raw.kind) ||
    !["local", "judge", "backend"].includes(raw.worker) ||
    ![raw.startedAt, raw.endedAt, raw.durationMs, raw.attempt].every(number)
  )
    return null;
  const span: Span = {
    id: raw.id,
    jobId,
    parent: identity(raw.parent) ? raw.parent : null,
    after: identity(raw.after) ? raw.after : null,
    logicalId: raw.logicalId,
    role: operationRole(raw.role),
    attempt: raw.attempt,
    attemptId: raw.attemptId,
    kind: raw.kind,
    worker: raw.worker,
    runtime: identity(raw.runtime) ? raw.runtime : null,
    startedAt: raw.startedAt,
    endedAt: raw.endedAt,
    startMs: number(raw.startMs) ? raw.startMs : null,
    endMs: number(raw.endMs) ? raw.endMs : null,
    durationMs: raw.durationMs,
    outcome: raw.outcome === "ok" ? "ok" : "error"
  };
  if (CAUSES.includes(raw.cause)) span.cause = raw.cause;
  if (REUSE.includes(raw.reuse)) span.reuse = raw.reuse;
  for (const field of ["leaseId", "leaseTask"] as const)
    if (identity(raw[field]) && raw[field].length === 64) span[field] = raw[field];
  for (const field of numericFields) if (number(raw[field])) span[field] = raw[field];
  return span;
}

export { dependencyPath } from "./critical-path";

interface ViewOptions {
  attempts?: number;
  includeSpans?: boolean;
}

const physicalId = (span: Span) => span.leaseId || span.attemptId;

function judgeWork(spans: Span[]) {
  const collected = spans.filter(s => s.kind === "judge");
  const winners = new Set(collected.map(physicalId));
  const operations = [...collected];
  const reports = new Map<string, Span>();
  const series = new Set<string>();
  const deliveries = new Map<string, Span>();
  const byTask = new Map<string, Set<string>>();
  let unbound = 0;
  for (const span of spans) {
    if (span.kind === "remoteQueue" || (span.kind === "delivery" && span.leaseId)) {
      if (!span.leaseId || !span.leaseTask) {
        unbound++;
        continue;
      }
      deliveries.set(span.leaseId, span);
      if (!byTask.has(span.leaseTask)) byTask.set(span.leaseTask, new Set());
      byTask.get(span.leaseTask).add(span.leaseId);
    } else if (span.kind === "judgeReport" || span.kind === "judge") {
      if (span.kind === "judgeReport" && !winners.has(physicalId(span))) operations.push(span);
      if (span.leaseId && (span.kind === "judge" || !reports.has(span.leaseId))) reports.set(span.leaseId, span);
    } else if (span.worker !== "backend") series.add(`${physicalId(span)}/${span.attemptId}`);
  }
  const measured = (s: Span) => series.has(`${physicalId(s)}/${s.attemptId}`);
  let missing = unbound;
  let lostDelivery = false;
  for (const [id, delivery] of deliveries) {
    const report = reports.get(id);
    if (
      !report ||
      !measured(report) ||
      report.leaseTask !== delivery.leaseTask ||
      report.logicalId !== delivery.logicalId
    )
      missing++;
  }
  for (const [id, report] of reports) {
    // The durable winning fence also catches a whole delivery trace lost in a backend crash.
    const prior = byTask.get(report.leaseTask)?.size || 0;
    if (!deliveries.has(id) || report.leaseCount > prior) lostDelivery = true;
    if (!deliveries.has(id)) missing++;
    if (report.leaseCount > prior) missing = Math.max(missing, report.leaseCount - prior);
  }
  return {
    operations,
    missing,
    measured: operations.every(measured),
    deliveryCount: deliveries.size + unbound,
    lostDelivery
  };
}

export function measurements(
  jobId: string,
  events: AiJobEventEntity[],
  requests: AiUsageEntity[],
  options: ViewOptions = {}
) {
  const spans: Span[] = [];
  let omitted = 0;
  let sequenceGaps = 0;
  const sequences = new Map<string, number>();
  const closed = new Set<string>();
  const seen = new Set<string>();
  const timedLeases = new Set<string>();
  const links: Span[] = [];
  const counters: Record<string, number | null> = {};
  const totals: Record<string, number | null> = {};
  const milestones = Object.fromEntries(MILESTONES.map(name => [name, null])) as Record<Milestone, string | null>;
  const sum = (key: string, n: number) => {
    counters[key] = (counters[key] || 0) + n;
  };
  for (const event of events) {
    const batch = event.payload;
    if (batch?.version !== 1 || !Array.isArray(batch.spans) || batch.spans.length > 65) {
      omitted++;
      continue;
    }
    omitted += Number.isSafeInteger(batch.omitted) && batch.omitted >= 0 ? batch.omitted : 1;
    if (batch.sequence != null) {
      const expected = sequences.get(batch.traceId) || 0;
      if (
        !identity(batch.traceId) ||
        closed.has(batch.traceId) ||
        !Number.isSafeInteger(batch.sequence) ||
        batch.sequence < expected ||
        batch.sequence >= BATCHES
      )
        sequenceGaps++;
      else {
        sequenceGaps += batch.sequence - expected;
        sequences.set(batch.traceId, batch.sequence + 1);
      }
      if (batch.final) {
        if (!batch.spans.some(s => s?.id === batch.traceId && ["job", "delivery"].includes(s.kind))) sequenceGaps++;
        closed.add(batch.traceId);
      }
    }
    for (const raw of batch.spans) {
      const span = safeSpan(raw, jobId);
      if (!span) {
        omitted++;
        continue;
      }

      links.push(span);
      if (span.kind === "remoteQueue") {
        // Older batches timed every lease from execution creation. Keep their
        // delivery evidence but never expose those intervals as queue waits.
        if (!span.leaseId || !span.leaseTask || !Number.isSafeInteger(span.leaseFence) || span.leaseFence < 1) continue;
        if (timedLeases.has(span.leaseId)) continue;
        timedLeases.add(span.leaseId);
      }
      if (span.worker !== "backend" && span.kind !== "judge" && span.kind !== "judgeReport") {
        const key = `${physicalId(span)}/${span.kind}`;
        if (seen.has(key)) continue;
        seen.add(key);
      }
      spans.push(span);
      const { kind } = span;
      if (MILESTONES.includes(kind as Milestone)) {
        milestones[kind] ??= new Date(span.startedAt).toISOString();
        continue;
      }
      sum(kind, span.count ?? 1);
      if (span.failed || span.outcome === "error") sum(`${kind}Failed`, span.failed || 1);
      totals[kind] = (totals[kind] || 0) + span.durationMs;
      if (span.bytes != null) sum(`${kind}Bytes`, span.bytes);
      if (span.retry) sum("retries", span.retry);
      if (kind === "backoff" && span.retry && span.cause === "retry" && span.role === "responses.poll")
        sum("pollRetries", span.retry);
      if (span.missingTelemetry) sum("missingTelemetry", span.missingTelemetry);
      if (span.promptBytes != null) sum("promptBytes", span.promptBytes);
      if (span.cpuMs != null) sum("cpuMs", span.cpuMs);
      if (span.memoryBytes != null)
        counters.peakMemoryBytes = Math.max(counters.peakMemoryBytes || 0, span.memoryBytes);
      if (kind === "job" || kind === "delivery") {
        for (const field of ["statements", "rows", "sqlBytes", "sqlMs", "lockingStatementMs"] as const)
          if (span[field] != null) sum(field, span[field]);
      }
      if (kind === "checkpoint") {
        if (span.stateBytes != null) sum("stateBytes", span.stateBytes);
        if (span.statements != null) sum("checkpointStatements", span.statements);
      }
    }
  }

  const billable = requests.filter(isBillableRequest);
  const posts = billable.filter(row => row.target === "llm").length;
  const searches = billable.filter(row => row.target === "search").length;
  const accounting = accountRequests(
    requests.slice(0, 1000),
    requests.length > 1000 || (counters.post || 0) > posts || (counters.searchCall || 0) > searches
  );
  if (!events.length && !requests.some(r => r.accounting)) return null;
  const { criticalPath, ...path } = dependencyPath(links, options.attempts);
  const interrupted = path.interrupted || sequences.size !== closed.size;
  const { operations, missing, measured, deliveryCount, lostDelivery } = judgeWork(links);
  const missingQueueWait = lostDelivery || deliveryCount !== timedLeases.size;
  if (deliveryCount) counters.remoteQueue = deliveryCount;
  if (missingQueueWait) totals.remoteQueue = null;
  if (missing) {
    counters.missingTelemetry = Math.max(counters.missingTelemetry || 0, missing);
    for (const kind of AI_JUDGE_TIMINGS) {
      counters[kind] = null;
      counters[`${kind}Failed`] = null;
      totals[kind] = null;
    }
    for (const field of ["uploadBytes", "downloadBytes", "cpuMs", "peakMemoryBytes"]) counters[field] = null;
  }
  const complete =
    (counters.job || 0) > 0 &&
    !omitted &&
    !sequenceGaps &&
    !interrupted &&
    !path.broken &&
    !counters.missingTelemetry &&
    !missingQueueWait &&
    measured;
  const generations = spans.filter(s => s.kind === "generation");
  if (generations.length) counters.logicalGenerations = new Set(generations.map(s => s.logicalId)).size;
  const details = options.includeSpans === true;
  // A logical operation may be keyed by the full program or prompt. Preserve grouping
  // using the first span's independent identity after validating the original links.
  const aliases = new Map<string, string>();
  if (details)
    for (const span of links)
      if (span.logicalId.length === 64 && !aliases.has(span.logicalId)) aliases.set(span.logicalId, span.id);
  const visible = <T extends { logicalId: string }>(span: T) => ({
    ...span,
    logicalId: aliases.get(span.logicalId) ?? span.logicalId
  });
  return {
    version: 1,
    complete,
    retentionDays: retentionDays(),
    omitted,
    sequenceGaps,
    ...path,
    interrupted,
    ...(details
      ? {
          criticalPath: criticalPath.slice(0, 256).map(visible),
          operations: operations.slice(-128).map(visible),
          spans: spans.slice(-256).map(visible)
        }
      : {}),
    pathOmitted: Math.max(0, criticalPath.length - (details ? 256 : 0)),
    counters,
    durationsMs: totals,
    milestones,
    accounting,
    reviewWaitMs:
      milestones.review && milestones.active
        ? Math.max(0, Date.parse(milestones.active) - Date.parse(milestones.review))
        : null,
    firstTokenMs: null as number | null,
    firstToolCallMs: null as number | null,
    decodeMs: null as number | null,
    operationsOmitted: Math.max(0, operations.length - (details ? 128 : 0)),
    spansOmitted: Math.max(0, spans.length - (details ? 256 : 0))
  };
}

export async function jobMeasurements(db: DataSource, ownerId: number, jobId: string, options: ViewOptions = {}) {
  const [events, requests, pendingInvalidations] = await Promise.all([
    readEvents(db, jobId),
    db.hasMetadata?.(AiUsageEntity)
      ? db.getRepository(AiUsageEntity).find({
          where: { ownerId, jobId },
          select: {
            id: true,
            target: true,
            operation: true,
            responseHash: true,
            generationId: true,
            accounting: true,
            requestAttempt: true,
            createdAt: true
          },
          order: { createdAt: "ASC", id: "ASC" },
          take: 1001
        })
      : [],
    db.hasMetadata?.(AiTestdataManifestEntity)
      ? db.getRepository(AiTestdataManifestEntity).countBy({ jobId, invalidate: true })
      : null
  ]);
  const view = measurements(jobId, events, requests, options);
  return view ? { ...view, pendingInvalidations } : null;
}
