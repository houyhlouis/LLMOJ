import { AsyncResource } from "async_hooks";
import { createHash } from "crypto";
import type { Duplex } from "stream";

import { createConnection, type RowDataPacket } from "mysql2";
import type { DataSource } from "typeorm";

import { AiJobEventEntity, type TraceBatch } from "./ai-job-event.entity";

import { aiSite } from "../configuration/site";

export const BATCHES = 128;
const CAPACITY = 128;
const STATEMENT_MS = 250;

export function retentionDays() {
  return aiSite().traceDays;
}

interface Batch {
  db: DataSource;
  jobId: string;
  kind: "trace" | "external";
  days?: number;
  payload: TraceBatch;
}

/** A dedicated, short-lived connection cannot occupy a worker's database pool slot.
 * The connection-scoped lock serializes the cap check across backend processes. */
export async function persistBatch({ db, jobId, kind, payload, days = retentionDays() }: Batch, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const config = db.options;
  if (config.type !== "mariadb" && config.type !== "mysql") throw new Error("Unsupported trace database");
  const table = db.getMetadata(AiJobEventEntity).tableName;
  const lock = createHash("sha256")
    .update(JSON.stringify([config.database, table, jobId.toLowerCase()]))
    .digest("hex");
  const connection = createConnection({
    host: config.host,
    port: config.port,
    user: config.username,
    password: config.password,
    database: config.database,
    socketPath: config.socketPath || config.extra?.socketPath,
    ssl: config.ssl,
    connectTimeout: STATEMENT_MS,
    charset: "UTF8MB4_UNICODE_CI"
  });
  let timer: ReturnType<typeof setTimeout>;
  let cancel: () => void;
  const stopped = new Promise<never>((_, reject) => {
    cancel = () => reject(new Error("Trace write stopped"));
    connection.on("error", cancel);
    signal?.addEventListener("abort", cancel, { once: true });
    timer = setTimeout(cancel, STATEMENT_MS * 3);
  });
  const sql = connection.promise();
  const query = async (statement: string, values: unknown[] = []) => {
    const [rows] = await sql.query<RowDataPacket[]>({ sql: statement, timeout: STATEMENT_MS }, values);
    return rows;
  };
  const write = async () => {
    if (config.type === "mariadb") await query("SET SESSION max_statement_time = 0.25");
    const [gate] = await query("SELECT GET_LOCK(?, 0.1) AS acquired", [lock]);
    if (Number(gate.acquired) !== 1) throw new Error("Trace write busy");
    const [row] = await query("SELECT COUNT(*) AS batches FROM ?? WHERE jobId=? AND kind IN ('trace','external')", [
      table,
      jobId
    ]);
    if (Number(row.batches) >= BATCHES) {
      await query(
        "UPDATE ?? SET payload=JSON_SET(payload, '$.omitted', COALESCE(JSON_VALUE(payload,'$.omitted'),0) + ?) " +
          "WHERE jobId=? AND kind IN ('trace','external') ORDER BY id DESC LIMIT 1",
        [table, payload.omitted + payload.spans.length, jobId]
      );
      return;
    }
    const createdAt = new Date();
    await query("INSERT INTO ?? (jobId,kind,payload,createdAt,expiresAt) VALUES (?,?,?,?,?)", [
      table,
      jobId,
      kind,
      JSON.stringify(payload),
      createdAt,
      new Date(+createdAt + days * 86400000)
    ]);
  };
  try {
    await Promise.race([write(), stopped]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
    // mysql2's destroy() clears the driver's timers but only ends its writable
    // side. A peer that never sends FIN must not keep this socket (or lock) alive.
    try {
      connection.destroy();
    } finally {
      (connection as typeof connection & { stream: Duplex }).stream.destroy();
    }
  }
}

/** Only this process-wide pump touches the writer connection. No per-job promise chains. */
export class TraceWriter {
  private readonly pending: Batch[] = [];
  private readonly lost = new Map<string, Batch>();
  private readonly schedule = new AsyncResource("AiTraceWriter");
  private wake: ReturnType<typeof setImmediate>;
  private active = false;
  private readonly waiters = new Set<() => void>();

  private readonly controller = new AbortController();

  constructor(private readonly write: (batch: Batch, signal: AbortSignal) => Promise<void> = persistBatch) {}

  private drop(item: Batch) {
    const { jobId, db, kind, payload } = item;
    const lost = payload.spans.length + payload.omitted;
    // Keep a count, never the rejected payload. Merge into a queued sibling when possible.
    const next = this.pending.find(batch => batch.jobId === jobId && batch.db === db) || this.lost.get(jobId);
    if (next) next.payload.omitted += lost;
    else if (this.lost.size < CAPACITY)
      this.lost.set(jobId, {
        jobId,
        db,
        kind,
        days: item.days,
        payload: { version: 1, omitted: lost, spans: [], final: false }
      });
  }

  enqueue(item: Batch) {
    item.days ??= retentionDays();
    if (this.controller.signal.aborted) return;
    if (this.pending.length >= CAPACITY) {
      this.drop(item);
      return;
    }
    const prior = this.lost.get(item.jobId);
    if (prior) {
      item.payload.omitted += prior.payload.omitted;
      this.lost.delete(item.jobId);
    }
    this.pending.push(item);
    if (!this.active && !this.wake)
      this.wake = this.schedule.runInAsyncScope(() =>
        setImmediate(() => {
          this.drain().catch(() => undefined);
        }).unref()
      );
  }

  private async drain() {
    this.wake = null;
    this.active = true;
    try {
      while (this.pending.length || this.lost.size) {
        const item = this.pending.shift() || this.lost.values().next().value;
        this.lost.delete(item.jobId);
        try {
          // eslint-disable-next-line no-await-in-loop -- Never fan out a backlog of database writes.
          await this.write(item, this.controller.signal);
        } catch {
          // At most one attempt to persist a loss-only marker on a failed connection.
          if (item.payload.spans.length && !this.controller.signal.aborted) this.drop(item);
        }
      }
    } finally {
      this.active = false;
      for (const done of this.waiters) done();
    }
  }

  async shutdown(timeoutMs = 400) {
    await this.flush(timeoutMs);
    this.controller.abort();
    this.pending.length = 0;
    this.lost.clear();
    clearImmediate(this.wake);
  }

  /** Only lifecycle shutdown and tests wait for the pump. */
  async flush(timeoutMs = 400) {
    if (!this.active && !this.wake) return true;
    return await new Promise<boolean>(resolve => {
      let timer: ReturnType<typeof setTimeout>;
      const done = () => {
        clearTimeout(timer);
        this.waiters.delete(done);
        resolve(!this.active && !this.wake);
      };
      timer = setTimeout(done, timeoutMs);
      this.waiters.add(done);
    });
  }
}

export const traceWriter = new TraceWriter();
