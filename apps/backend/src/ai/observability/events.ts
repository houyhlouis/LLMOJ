import { DataSource, LessThan, MoreThan, In, type EntitySubscriberInterface, EventSubscriber } from "typeorm";

import { AiJobEventEntity } from "./ai-job-event.entity";
import { currentSpan, logicalId, startStatement, type Span, traceJob } from "./trace";
import { BATCHES, traceWriter } from "./writer";

export { retentionDays } from "./writer";

const PER_BATCH = 64;

interface PendingQuery {
  statement: string;
  parameters?: number;
  finish: ReturnType<typeof startStatement>;
}

@EventSubscriber()
export class AiQuerySubscriber implements EntitySubscriberInterface {
  private pending = new WeakMap<object, PendingQuery[]>();
  private parameters = new WeakMap<object, number>();
  private next = 0;

  beforeQuery(event: Parameters<EntitySubscriberInterface["beforeQuery"]>[0]) {
    // TypeORM has serialized JsonColumn at this point. Concurrent workflow branches
    // can still change job.state both before binding and while the driver waits.
    const span = currentSpan();
    if (span?.kind === "checkpoint" && /^UPDATE `?ai_job`? SET /i.test(event.query)) {
      const assignment = /(?:SET|,)\s*`?state`?\s*=\s*\?/i.exec(event.query);
      if (assignment) {
        const index = event.query.slice(0, assignment.index).split("?").length - 1;
        const state = event.parameters?.[index];
        if (typeof state === "string") span.stateBytes = (span.stateBytes || 0) + Buffer.byteLength(state);
      }
    }
    // TypeORM passes the same parameter array to both notifications. Keep only an identity.
    if (event.parameters && !this.parameters.has(event.parameters)) this.parameters.set(event.parameters, ++this.next);
    const queue = this.pending.get(event.queryRunner) || [];
    queue.push({
      statement: logicalId(event.query),
      parameters: this.parameters.get(event.parameters),
      finish: startStatement(event.query)
    });
    this.pending.set(event.queryRunner, queue);
  }

  afterQuery(event: Parameters<EntitySubscriberInterface["afterQuery"]>[0]) {
    const queue = this.pending.get(event.queryRunner);
    if (!queue?.length) return;
    const statement = logicalId(event.query);
    const parameters = this.parameters.get(event.parameters);
    const matches = (q: PendingQuery) => q.statement === statement && q.parameters === parameters;
    // The callback can run on the connection's async resource. Equal statements without
    // a more specific identity complete in driver order on the same MariaDB connection.
    const index = queue.findIndex(matches);
    if (index < 0) return;
    const [{ finish }] = queue.splice(index, 1);
    if (!queue.length) this.pending.delete(event.queryRunner);
    if (!finish) return;
    const result = event.rawResults;
    finish(Array.isArray(result) ? result.length : Number(result?.affectedRows) || 0);
  }
}

export async function sweepEvents(db: DataSource) {
  const repository = db.getRepository(AiJobEventEntity);
  const expired = await repository.find({
    where: { kind: In(["trace", "external"]), expiresAt: LessThan(new Date()) },
    select: { id: true },
    take: 1000
  });
  if (expired.length) await repository.delete(expired.map(row => row.id));
}

export async function withJobEvents<T>(
  db: DataSource,
  job: { id: string; attempt?: number; input?: { settings?: { traceDays?: number } } },
  work: () => Promise<T>,
  kind: "trace" | "external" = "trace"
): Promise<T> {
  if (!db?.hasMetadata?.(AiJobEventEntity) || currentSpan()?.jobId === job.id) return await work();
  const jobId = job.id;
  let spans: Span[] = [];
  let sequence = 0;
  let traceId: string;
  let omitted = 0;
  const send = (final: boolean) => {
    if (!final && sequence >= BATCHES - 1) return;
    traceWriter.enqueue({
      db,
      jobId,
      days: job.input?.settings?.traceDays,
      kind,
      payload: { version: 1, traceId, sequence: sequence++, spans, omitted, final }
    });
    spans = [];
  };
  const record = (span: Span) => {
    if (spans.length >= PER_BATCH && span.kind !== "job" && span.kind !== "delivery") {
      omitted++;
      return;
    }
    spans.push(span);
    if (spans.length === PER_BATCH && span.id !== traceId) send(false);
  };
  try {
    return await traceJob(
      jobId,
      job.attempt || 1,
      record,
      () => {
        traceId = currentSpan().id;
        return work();
      },
      kind === "external" ? "delivery" : "job"
    );
  } finally {
    send(true);
  }
}

export async function readEvents(db: DataSource, jobId: string) {
  if (!db?.hasMetadata?.(AiJobEventEntity)) return [];
  return await db.getRepository<AiJobEventEntity>(AiJobEventEntity).find({
    where: { jobId, kind: In(["trace", "external"]), expiresAt: MoreThan(new Date()) },
    order: { id: "ASC" },
    take: BATCHES
  });
}
