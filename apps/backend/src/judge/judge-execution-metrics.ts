import {
  EXECUTION_CLASS_FIELDS,
  EXECUTION_HOST_FIELDS,
  type ExecutionClassStats,
  type ExecutionSnapshot,
  JUDGE_WORK_CLASSES,
  type JudgeClientCapabilities,
  type JudgeTaskPayload,
  judgeWorkClass
} from "@libreoj/judge-protocol";

import type { MetricsService } from "../metrics/metrics.service";

interface Worker {
  judgeClient: { id: number };
  assignedTasks: Map<string, { task: JudgeTaskPayload<unknown>; finished?: boolean }>;
  capabilities: JudgeClientCapabilities;
  execution?: { at: number; snapshot: ExecutionSnapshot };
}

const classMetrics: Record<keyof ExecutionClassStats, string> = {
  waiting: "waiting",
  running: "running",
  reservedMiB: "reserved_mib",
  oldestWaitMs: "oldest_wait_ms",
  admitted: "admitted",
  waitMs: "wait_ms",
  maxWaitMs: "max_wait_ms",
  bypassed: "bypassed",
  protectedStarts: "protected_starts",
  exclusiveStarts: "exclusive_starts"
};

const hostMetrics: Record<(typeof EXECUTION_HOST_FIELDS)[number], string> = {
  officialMemoryReserve: "official_reserve_mib",
  runningAi: "running_ai",
  aiMemoryMiB: "ai_memory_mib",
  compilerSamples: "compiler_samples",
  compilerPeakBytes: "compiler_peak_bytes",
  compilerLimitAtPeakBytes: "compiler_limit_at_peak_bytes",
  compilerMaxLimitRatio: "compiler_max_limit_ratio",
  compilerOverEstimate: "compiler_over_estimate",
  compilerMemoryFailures: "compiler_memory_failures"
};

/** Assignments consume gateway threads. Each can enqueue many independent sandbox reservations. */
export function registerExecutionMetrics(metrics: MetricsService, workers: () => Iterable<Worker>) {
  metrics.gauge("libreoj_judge_assigned_tasks", ["judge", "class"], gauge => {
    gauge.reset();
    for (const worker of workers()) {
      const judge = String(worker.judgeClient.id);
      const active = [...worker.assignedTasks.values()].filter(item => !item.finished);
      for (const work of JUDGE_WORK_CLASSES)
        gauge.set({ judge, class: work }, active.filter(item => judgeWorkClass(item.task) === work).length);
    }
  });

  // Expire a disconnected, legacy or silent worker's readings instead of claiming it has free capacity.
  function* readings() {
    const since = Date.now() - 15000;
    for (const { judgeClient, execution, capabilities } of workers())
      if (capabilities?.executionScheduling === 1 && execution && execution.at >= since)
        yield { judge: String(judgeClient.id), snapshot: execution.snapshot, capabilities };
  }

  for (const field of ["executionSlots", "aiExecutionSlots", "memoryBudget"] as const) {
    const name = { executionSlots: "slots", aiExecutionSlots: "ai_slots", memoryBudget: "budget_mib" }[field];
    metrics.gauge(`libreoj_judge_execution_${name}`, ["judge"], gauge => {
      gauge.reset();
      for (const { judge, capabilities } of readings()) gauge.set({ judge }, capabilities[field]);
    });
  }
  for (const field of EXECUTION_HOST_FIELDS)
    metrics.gauge(`libreoj_judge_execution_${hostMetrics[field]}`, ["judge"], gauge => {
      gauge.reset();
      for (const { judge, snapshot } of readings()) gauge.set({ judge }, snapshot[field]);
    });

  for (const field of EXECUTION_CLASS_FIELDS)
    metrics.gauge(`libreoj_judge_execution_${classMetrics[field]}`, ["judge", "class"], gauge => {
      gauge.reset();
      for (const { judge, snapshot } of readings())
        for (const work of JUDGE_WORK_CLASSES) gauge.set({ judge, class: work }, snapshot.classes[work][field]);
    });
}
