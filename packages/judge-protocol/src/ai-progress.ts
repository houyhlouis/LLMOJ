import { parseAiJudgeTelemetry, type AiJudgeTelemetry } from "./ai-telemetry";
import { validStorage, type AiStorage } from "./ai-transfer";
import { parseAiReceiptCounts, type AiReceiptCounts } from "./ai-operation";

// One operation can compile up to 15 programs and report another 12 phases. Keep
// an explicit limit even with an older runner or an unrecognized phase name.
export const AI_PROGRESS_PHASE_LIMIT = 32;
export const AI_PROGRESS_INTERVAL_MS = 250;

export interface AiProgressCounter {
  phase: string;
  completed: number;
  total: number;
  receipts?: AiReceiptCounts;
  storage?: AiStorage;
  telemetry?: AiJudgeTelemetry;
}

/** Copy only the replaceable fields. In particular, never buffer a result or a reference to mutable receipts. */
export function aiProgressCounter(value: unknown): AiProgressCounter {
  const input = value as Partial<AiProgressCounter> | null;
  const count = (n?: number) => (typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : 0);
  const receipts = parseAiReceiptCounts(input?.receipts);
  if (input?.storage && validStorage(input.storage)) {
    const telemetry = parseAiJudgeTelemetry(input.telemetry);
    if (telemetry)
      return {
        phase: "storage",
        completed: input.storage.upload.requests + input.storage.download.requests,
        total: 0,
        storage: structuredClone(input.storage),
        telemetry: { version: 1, attemptId: telemetry.attemptId, startedAt: telemetry.startedAt, series: [] }
      };
  }
  return {
    phase: typeof input?.phase === "string" ? input.phase.slice(0, 64) : "",
    completed: count(input?.completed),
    total: count(input?.total),
    ...(receipts ? { receipts } : {})
  };
}

class PendingCounter {
  readonly delivered: Promise<boolean>;

  resolve!: (result: boolean | Promise<boolean>) => void;

  constructor(public value: AiProgressCounter) {
    this.delivered = new Promise<boolean>(resolve => {
      this.resolve = resolve;
    });
  }
}

/**
 * One per operation or socket assignment. The runner interleaves per-case input
 * validation, challenge and generation counters. A phase's first appearance
 * flushes immediately. Revisiting it replaces its pending value, even when
 * another counter intervened. Deliver in order of the most recent update.
 */
export class AiProgressWindow {
  private readonly seen = new Map<string, number>();

  private readonly pending = new Map<string, PendingCounter>();

  private active?: PendingCounter;

  private timer?: ReturnType<typeof setTimeout>;

  private ready = 0;

  private closed = false;

  private canceled = false;

  constructor(private readonly write: (counter: AiProgressCounter) => Promise<boolean>) {}

  /** Interim acknowledgements for replaced counters follow their replacement. */
  push(value: unknown): Promise<boolean> {
    if (this.closed) return Promise.resolve(false);
    const counter = aiProgressCounter(value);
    const { phase, completed } = counter;
    const before = this.seen.get(phase);
    const pending = this.pending.get(phase);
    if (before !== undefined && completed <= before)
      return pending?.delivered ?? this.active?.delivered ?? Promise.resolve(true);
    if (before === undefined && this.seen.size >= AI_PROGRESS_PHASE_LIMIT) return Promise.resolve(true);
    this.seen.set(phase, completed);
    const entry = pending ?? new PendingCounter(counter);
    entry.value = counter;
    this.pending.delete(phase);
    this.pending.set(phase, entry);
    if (before === undefined) this.flush();
    else if (!this.timer) this.timer = setTimeout(() => this.flush(), AI_PROGRESS_INTERVAL_MS);
    return entry.delivered;
  }

  private flush(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.ready = this.pending.size;
    this.pump();
  }

  private pump(): void {
    if (this.active || !this.ready || !this.pending.size) return;
    const [next] = this.pending.values();
    this.ready--;
    this.pending.delete(next.value.phase);
    this.active = next;
    const written = this.write(next.value);
    next.resolve(written);
    const resume = (accepted: boolean) => {
      this.active = undefined;
      if (!accepted) this.cancel();
      else this.pump();
    };
    // A rejected interim write is reported to its caller. Only the terminal
    // transaction decides whether the task itself was durably acknowledged.
    written.then(resume, () => resume(true));
  }

  /** Receivers serialize writes through the last counter before processing a terminal event. */
  async finish(): Promise<boolean> {
    this.closed = true;
    const waiting = [...this.pending.values()];
    if (this.active) waiting.push(this.active);
    this.flush();
    await Promise.allSettled(waiting.map(entry => entry.delivered));
    return !this.canceled;
  }

  /** Ordered transports can enqueue the final frames now, even if an interim ACK was lost. */
  finishSending(): void {
    this.closed = true;
    clearTimeout(this.timer);
    for (const entry of this.pending.values()) entry.resolve(this.write(entry.value));
    this.pending.clear();
  }

  cancel(): void {
    this.closed = true;
    this.canceled = true;
    clearTimeout(this.timer);
    for (const entry of this.pending.values()) entry.resolve(false);
    this.pending.clear();
  }
}
