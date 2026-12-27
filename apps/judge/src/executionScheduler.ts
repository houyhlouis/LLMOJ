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
  waitedForAi?: boolean;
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
  private readonly queues = {
    live_contest: new Set<Waiting>(),
    ordinary: new Set<Waiting>(),
    verification: new Set<Waiting>(),
    // AI verification must never block an official verification in the same FIFO.
    aiVerification: new Set<Waiting>(),
    background: new Set<Waiting>()
  };
  private readonly lanes = Object.values(this.queues);
  // Only starts that bypassed a competing lane count against that lane.
  private readonly highestStarts = new Map(this.lanes.map(lane => [lane, [] as number[]]));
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
      // All slots might be occupied, in which case admit() cannot inspect
      // the new head until the very capacity it needs is released.
      if (this.slots > 1 && this.atAiLimit(entry)) entry.waitedForAi = true;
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

  private atAiLimit(head: Waiting) {
    return (
      head.ai &&
      !head.exclusive &&
      (this.runningAi >= this.aiSlots ||
        this.aiMemoryMiB + head.memory > this.memoryBudget - this.officialMemoryReserve)
    );
  }

  private protectedHead(head: Waiting, now: number) {
    const starts = this.highestStarts.get(head.lane);
    return (
      now - head.queuedAt >= AGING_MS || (starts.length === MAX_BYPASSES && head.sequence < starts[MAX_BYPASSES - 1])
    );
  }

  private admit() {
    while (this.freeSlots > 0 && !this.exclusive) {
      const now = this.now();
      const heads: Waiting[] = [];
      let drainAiBefore = Infinity;
      for (const lane of this.lanes) {
        const head = lane.values().next().value;
        if (!head) continue;
        // Releasing an official slot or its memory cannot free AI capacity.
        // An aged AI head may need to drain newer AI work only. Exclusive
        // requests really do need every slot, even the official one.
        if (this.atAiLimit(head)) {
          head.waitedForAi = true;
          if (this.protectedHead(head, now)) drainAiBefore = Math.min(drainAiBefore, head.sequence);
          continue;
        }
        heads.push(head);
      }
      const eligible = heads.filter(head => !head.ai || head.sequence < drainAiBefore);
      if (!eligible.length) return;
      // Lanes can have different bypass histories after an AI-only wait.
      const protectedHeads = eligible.filter(head => this.protectedHead(head, now));
      const protect = protectedHeads.length > 0;
      // A returned AI share orders AI waiters only. Official work keeps
      // its priority if they now compete for shared memory.
      let next = protect ? protectedHeads.reduce((a, b) => (a.sequence < b.sequence ? a : b)) : eligible[0];
      if (!protect && next.ai)
        for (const head of eligible)
          if (head.waitedForAi && head.memory <= this.freeMemory && head.sequence < next.sequence) next = head;
      if (next.memory > this.freeMemory || (next.exclusive && this.freeSlots !== this.slots)) return;
      if (next.ai) {
        this.runningAi++;
        this.aiMemoryMiB += next.memory;
      }
      for (const head of eligible) {
        if (head.sequence >= next.sequence) continue;
        this.stats[head.workClass].bypassed++;
        // Retain the eight newest actual overtakes, including those of
        // older requests behind the head in this FIFO.
        const starts = this.highestStarts.get(head.lane);
        starts.push(next.sequence);
        starts.sort((a, b) => b - a);
        if (starts.length > MAX_BYPASSES) starts.pop();
      }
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
