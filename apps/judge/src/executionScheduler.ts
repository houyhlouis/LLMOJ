import os from "os";

import {
  type AiExecutionReservation,
  type ExecutionClassStats,
  type ExecutionSnapshot,
  JUDGE_WORK_CLASSES,
  type JudgeWorkClass
} from "@libreoj/judge-protocol";

import type { CancelScope } from "./cancelScope";

export type ExecutionReservation = AiExecutionReservation | { memory?: number; ai?: false; workClass?: JudgeWorkClass };

// Reserved by default for work that declares no memory (the old fixed per-slot estimate).
export const DEFAULT_RESERVATION = 256;

// Compilers are capped at 2 GiB but usually need far less; reserving the cap would serialize compilation.
export const COMPILE_RESERVATION = 512;

// Kept for the judge itself, sandbox kernel memory and the other services of the host.
const HOST_RESERVE_FRACTION = 0.15;
const HOST_RESERVE = 512;

/** The memory (MiB) sandboxes may reserve together when the configuration doesn't set `memoryBudget`. */
export function defaultMemoryBudget(totalMemory = os.totalmem()): number {
  return Math.max(
    DEFAULT_RESERVATION,
    Math.floor((totalMemory / 1048576) * (1 - HOST_RESERVE_FRACTION)) - HOST_RESERVE
  );
}

/** One execution slot is kept for judging when there are several. */
export function defaultAiSlots(slots: number): number {
  return Math.max(1, slots - 1);
}

export const MAX_BYPASSES = 8;
export const AGING_MS = 5000;

interface Waiting {
  lane: Set<Waiting>;
  sequence: number;
  queuedAt: number;
  memory: number;
  exclusive: boolean;
  ai: boolean;
  workClass: JudgeWorkClass;
  start: () => void;
}

function classStats(): ExecutionClassStats {
  return {
    waiting: 0,
    running: 0,
    reservedMiB: 0,
    oldestWaitMs: 0,
    admitted: 0,
    waitMs: 0,
    maxWaitMs: 0,
    bypassed: 0,
    protectedStarts: 0,
    exclusiveStarts: 0
  };
}

/** FIFO within a class. Once the oldest request is protected we drain until it fits. */
export class ExecutionScheduler {
  readonly memoryBudget: number;
  readonly aiSlots: number;
  readonly officialMemoryReserve: number;

  private freeSlots: number;
  private freeMemory: number;
  private runningAi = 0;
  private aiMemoryMiB = 0;
  private exclusive = false;
  private sequence = 0;
  private readonly highestStarts: number[] = [];
  private readonly queues = {
    live_contest: new Set<Waiting>(),
    ordinary: new Set<Waiting>(),
    verification: new Set<Waiting>(),
    // AI verification must never block an official verification in the same FIFO.
    aiVerification: new Set<Waiting>(),
    background: new Set<Waiting>()
  };
  private readonly lanes = Object.values(this.queues);
  private readonly stats = Object.fromEntries(JUDGE_WORK_CLASSES.map(work => [work, classStats()])) as Record<
    JudgeWorkClass,
    ExecutionClassStats
  >;
  private readonly compilers = {
    compilerSamples: 0,
    compilerPeakBytes: 0,
    compilerLimitAtPeakBytes: 0,
    compilerMaxLimitRatio: 0,
    compilerOverEstimate: 0,
    compilerMemoryFailures: 0
  };

  constructor(
    readonly slots: number,
    memoryBudget?: number,
    aiSlots?: number,
    officialMemoryReserve?: number,
    private readonly now = () => performance.now()
  ) {
    this.memoryBudget = memoryBudget ?? defaultMemoryBudget();
    const limit = defaultAiSlots(slots);
    this.aiSlots = Math.min(limit, aiSlots ?? limit);
    this.officialMemoryReserve =
      slots === 1 ? 0 : (officialMemoryReserve ?? Math.min(COMPILE_RESERVATION, Math.ceil(this.memoryBudget / 2)));
    if (this.officialMemoryReserve > this.memoryBudget || (slots > 1 && this.officialMemoryReserve < 1))
      throw new Error("officialMemoryReserve must be positive and no larger than memoryBudget");
    this.freeSlots = slots;
    this.freeMemory = this.memoryBudget;
  }

  async acquire(
    { memory = DEFAULT_RESERVATION, ai = false, workClass = ai ? "background" : "ordinary" }: ExecutionReservation = {},
    scope?: CancelScope
  ): Promise<() => void> {
    // Shadow comparisons are submitted through the ordinary task handler.
    const restricted = ai || workClass === "background";
    const requested = Math.max(0, Math.ceil(Number(memory) || 0));
    const exclusive = requested > this.memoryBudget - (restricted ? this.officialMemoryReserve : 0);
    const reserved = exclusive ? this.memoryBudget : requested;
    const lane = this.queues[restricted && workClass === "verification" ? "aiVerification" : workClass];
    const stats = this.stats[workClass];
    await new Promise<void>((start, reject) => {
      let off = () => undefined;
      const entry: Waiting = {
        lane,
        sequence: ++this.sequence,
        queuedAt: this.now(),
        memory: reserved,
        exclusive,
        ai: restricted,
        workClass,
        start: () => {
          off();
          start();
        }
      };
      lane.add(entry);
      stats.waiting++;
      if (scope)
        off = scope.onCancel(() => {
          if (!lane.delete(entry)) return;
          stats.waiting--;
          reject(scope.error());
          this.admit();
        });
      this.admit();
    });
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.freeSlots++;
      this.freeMemory += reserved;
      stats.running--;
      stats.reservedMiB -= reserved;
      if (exclusive) this.exclusive = false;
      if (restricted) {
        this.runningAi--;
        this.aiMemoryMiB -= reserved;
      }
      this.admit();
    };
  }

  private admit() {
    while (this.freeSlots > 0 && !this.exclusive) {
      const heads: Waiting[] = [];
      for (const lane of this.lanes) {
        const head = lane.values().next().value;
        if (head) heads.push(head);
      }
      if (!heads.length) return;
      const now = this.now();
      const oldest = heads.reduce((a, b) => (a.sequence < b.sequence ? a : b));
      // The K largest admitted sequence numbers count overtaking exactly, including for requests
      // behind a queue head. Cancellations and older admissions never consume a bypass.
      const protect =
        now - oldest.queuedAt >= AGING_MS ||
        (this.highestStarts.length === MAX_BYPASSES && oldest.sequence < this.highestStarts[MAX_BYPASSES - 1]);
      const next = protect ? oldest : heads[0];
      if (next.memory > this.freeMemory || (next.exclusive && this.freeSlots !== this.slots)) return;
      if (next.ai) {
        if (this.runningAi >= this.aiSlots) return;
        if (!next.exclusive && this.aiMemoryMiB + next.memory > this.memoryBudget - this.officialMemoryReserve) return;
        this.runningAi++;
        this.aiMemoryMiB += next.memory;
      }
      for (const head of heads) {
        if (head.sequence < next.sequence) this.stats[head.workClass].bypassed++;
      }
      this.highestStarts.push(next.sequence);
      this.highestStarts.sort((a, b) => b - a);
      if (this.highestStarts.length > MAX_BYPASSES) this.highestStarts.pop();
      next.lane.delete(next);
      this.freeSlots--;
      this.freeMemory -= next.memory;
      this.exclusive = next.exclusive;
      const stats = this.stats[next.workClass];
      stats.waiting--;
      stats.running++;
      stats.reservedMiB += next.memory;
      stats.admitted++;
      const waitMs = now - next.queuedAt;
      stats.waitMs += waitMs;
      stats.maxWaitMs = Math.max(stats.maxWaitMs, waitMs);
      if (protect) stats.protectedStarts++;
      if (next.exclusive) stats.exclusiveStarts++;
      next.start();
    }
  }

  recordCompiler(peakBytes: number, limitBytes: number, memoryFailure: boolean) {
    const stats = this.compilers;
    stats.compilerSamples++;
    if (memoryFailure) stats.compilerMemoryFailures++;
    if (peakBytes > COMPILE_RESERVATION * 1048576) stats.compilerOverEstimate++;
    if (peakBytes > stats.compilerPeakBytes) {
      stats.compilerPeakBytes = peakBytes;
      stats.compilerLimitAtPeakBytes = limitBytes;
    }
    if (limitBytes > 0) stats.compilerMaxLimitRatio = Math.max(stats.compilerMaxLimitRatio, peakBytes / limitBytes);
  }

  snapshot(): ExecutionSnapshot {
    const classes = {} as ExecutionSnapshot["classes"];
    for (const work of JUDGE_WORK_CLASSES) classes[work] = { ...this.stats[work] };
    const now = this.now();
    for (const lane of this.lanes) {
      const head = lane.values().next().value;
      if (head) {
        const stats = classes[head.workClass];
        stats.oldestWaitMs = Math.max(stats.oldestWaitMs, now - head.queuedAt);
      }
    }
    return {
      officialMemoryReserve: this.officialMemoryReserve,
      runningAi: this.runningAi,
      aiMemoryMiB: this.aiMemoryMiB,
      ...this.compilers,
      classes
    };
  }

  get status() {
    return {
      slots: this.slots,
      freeSlots: this.freeSlots,
      memoryBudget: this.memoryBudget,
      freeMemory: this.freeMemory,
      aiSlots: this.aiSlots,
      runningAi: this.runningAi,
      waiting: this.lanes.reduce((count, lane) => count + lane.size, 0)
    };
  }
}
