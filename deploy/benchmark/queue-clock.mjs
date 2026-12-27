// Installed only in a paired run's disposable backend. Both builds insert the
// job and the fenced attempt through TypeORM, in one process per arm.
export function queueClock(record, now = () => process.hrtime.bigint()) {
  const starts = new Map();
  const pending = new WeakMap();
  return {
    beforeInsert({ metadata, entity, queryRunner }) {
      if (!entity || !queryRunner.isTransactionActive) return;
      const { taskId, fence } = entity;
      const enqueue = metadata.tableName === "judge_job" && entity.type === "Submission";
      if (!enqueue && metadata.tableName !== "judge_job_attempt") return;
      const events = pending.get(queryRunner) ?? [];
      events.push({ enqueue, taskId, fence, at: now() });
      pending.set(queryRunner, events);
    },
    afterTransactionRollback({ queryRunner }) {
      pending.delete(queryRunner);
    },
    afterTransactionCommit({ queryRunner }) {
      if (queryRunner.isTransactionActive) return;
      const events = pending.get(queryRunner);
      pending.delete(queryRunner);
      if (!events) return;
      for (const { enqueue, taskId, fence, at } of events) {
        if (enqueue) {
          // An ignored duplicate insert cannot identify a new queue start.
          starts.set(taskId, starts.has(taskId) ? null : at);
        } else {
          const start = starts.get(taskId);
          starts.delete(taskId);
          if (start != null && at >= start) record({ taskId, fence, queueUs: Number((at - start) / 1000n) });
        }
      }
    }
  };
}

// Match against committed attempts, never against event order. A missing,
// ambiguous or mismatched observation must not fall back to millisecond SQL.
export function applyQueueClock(leases, events) {
  const readings = new Map();
  for (const event of events) {
    if (!Object.hasOwn(event, "queueUs")) continue;
    readings.set(event.taskId, readings.has(event.taskId) ? null : event);
  }
  for (const row of leases) {
    const event = readings.get(row.taskId);
    row.queueMs =
      event && event.fence === Number(row.fence) && Number.isSafeInteger(event.queueUs) && event.queueUs >= 0
        ? event.queueUs / 1000
        : null;
  }
}
