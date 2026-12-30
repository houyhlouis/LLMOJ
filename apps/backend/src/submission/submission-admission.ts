import { Injectable } from "@nestjs/common";

import type { DataSource, EntityManager } from "typeorm";

import { AfterCommit, transactionWithRetry } from "../database/transaction-retry";
import { MetricsService } from "../metrics/metrics.service";

@Injectable()
export class SubmissionAdmissionMetrics {
  constructor(private readonly metrics: MetricsService) {}

  private readonly seconds = this.metrics.histogram.exponentialBuckets(0.0001, 2, 20);

  readonly pool = this.metrics.histogram("libreoj_submission_admission_pool_wait_seconds", this.seconds);
  readonly transaction = this.metrics.histogram("libreoj_submission_admission_transaction_seconds", this.seconds);
  readonly priorities = this.metrics.counter("libreoj_submission_priority_total", ["source"]);
}

/** Check out exactly one connection. Retrying on that connection starts a
 * fresh transaction after rollback. Measure through the final commit or rollback. */
export async function admissionTransaction<T>(
  db: DataSource,
  metrics: SubmissionAdmissionMetrics,
  work: (manager: EntityManager, afterCommit: AfterCommit) => Promise<T>
) {
  if (!metrics) return await transactionWithRetry(db, "READ COMMITTED", work);
  const runner = db.createQueryRunner();
  try {
    const requested = performance.now();
    try {
      await runner.connect();
    } finally {
      metrics.pool.observe((performance.now() - requested) / 1000);
    }
    const start = performance.now();
    try {
      return await transactionWithRetry(runner.manager, "READ COMMITTED", work);
    } finally {
      metrics.transaction.observe((performance.now() - start) / 1000);
    }
  } finally {
    await runner.release();
  }
}
