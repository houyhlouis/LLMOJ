import { Injectable } from "@nestjs/common";
import { InjectDataSource } from "@nestjs/typeorm";

import { DataSource } from "typeorm";

import { ConfigService } from "../config/config.service";
import { logger } from "../logger";

const REFRESH_MS = 10000;
const MAX_AGE_MS = 30000;

interface Snapshot {
  started: number;
  totals: Map<number, number>;
  average: number;
  deviation: number;
}

/** Shared by admissions in this backend process. Refreshes never run on a request's behalf. */
@Injectable()
export class SubmissionOccupancyService {
  private snapshot?: Snapshot;
  private timer?: ReturnType<typeof setInterval>;
  private reading?: Promise<void>;

  constructor(
    @InjectDataSource() private readonly db: DataSource,
    private readonly config: ConfigService
  ) {}

  onModuleInit() {
    if (!this.config.config.preference.serverSideOnly.dynamicTaskPriority) return;
    this.timer = setInterval(() => this.refresh(), REFRESH_MS);
    this.timer.unref();
    this.refresh();
  }

  async onModuleDestroy() {
    clearInterval(this.timer);
    await this.reading;
  }

  get(userId: number) {
    const latest = this.snapshot;
    if (!latest || performance.now() - latest.started >= MAX_AGE_MS) return null;
    return { total: latest.totals.get(userId) ?? 0, average: latest.average, deviation: latest.deviation };
  }

  private async load() {
    const started = performance.now();
    const rows: { submitterId: number; total: string | number | null }[] = await this.db.query(
      "SELECT submitterId, SUM(totalOccupiedTime) AS total FROM submission " +
        "WHERE submitTime >= NOW() - INTERVAL 15 MINUTE GROUP BY submitterId"
    );
    const totals = new Map<number, number>();
    // Population deviation over non-null sums, as in AVG/STD. Use one consistent result set.
    let average = 0;
    let squared = 0;
    for (const { submitterId, total } of rows) {
      if (total == null) continue;
      const value = Number(total);
      if (!Number.isFinite(value) || value < 0) throw new Error("Invalid occupancy");
      totals.set(Number(submitterId), value);
      const delta = value - average;
      average += delta / totals.size;
      squared += delta * (value - average);
    }
    if (!totals.size) {
      this.snapshot = undefined;
      return;
    }
    const deviation = Math.sqrt(Math.max(0, squared / totals.size));
    this.snapshot = { started, totals, average, deviation };
  }

  refresh() {
    this.reading ??= this.load()
      .catch(() => logger.warn("Submission occupancy refresh failed"))
      .finally(() => {
        this.reading = undefined;
      });
    return this.reading;
  }
}
