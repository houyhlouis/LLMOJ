import { Injectable, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import { InjectDataSource } from "@nestjs/typeorm";

import { DataSource } from "typeorm";

import { readRollout, rolloutKey } from "./policy";
import { targets } from "./rollout.dto";
import { observe } from "./signals";

import { SettingsEntity } from "../../settings/settings.entity";
import { logger } from "../../logger";

// Count each ordinary submission once, including one still waiting for its
// first lease. Replacing the snapshot makes overlapping workers harmless.
@Injectable()
export class AiRolloutMonitor implements OnModuleInit, OnModuleDestroy {
  private timer: ReturnType<typeof setInterval>;
  private busy = false;
  constructor(@InjectDataSource() private readonly db: DataSource) {}
  onModuleInit() {
    this.timer = setInterval(() => this.sample().catch(() => logger.error("AI rollout queue check failed")), 15000);
    this.timer.unref();
  }
  onModuleDestroy() {
    clearInterval(this.timer);
  }
  async sample() {
    if (this.busy) return;
    this.busy = true;
    try {
      const active = await this.db.query(
        "SELECT DISTINCT COALESCE(JSON_VALUE(input,'$.settings.agent'),0) agent " +
          "FROM ai_job WHERE status='running' AND JSON_VALUE(input,'$.engine')='graph'"
      );
      if (!active.length) return;
      const rows = await this.db.query(
        "SELECT FLOOR(UNIX_TIMESTAMP(createdAt)/60) slot,COUNT(*) total,COALESCE(SUM(delayed),0) bad FROM (" +
          "SELECT a.taskId, a.startedAt>j.createdAt+INTERVAL 30 SECOND AS delayed, j.createdAt " +
          "FROM judge_job_attempt a JOIN judge_job j ON j.taskId=a.taskId WHERE a.startedAt>=NOW(3)-INTERVAL 15 MINUTE " +
          "AND a.fence=1 AND j.type='Submission' AND SUBSTRING(j.taskId,15,1)='4' UNION ALL " +
          "SELECT taskId,1,createdAt FROM judge_job WHERE state='Queued' AND type='Submission' AND SUBSTRING(taskId,15,1)='4' AND fence=0 " +
          "AND createdAt<NOW(3)-INTERVAL 30 SECOND AND createdAt>=NOW(3)-INTERVAL 15 MINUTE) observations GROUP BY slot"
      );
      if (!rows.length) return;
      await this.db.transaction("READ COMMITTED", async m => {
        const s = await readRollout(m, true);
        const now = Date.now();
        for (const target of targets) {
          if (!active.some((x: { agent: string }) => ["true", "1"].includes(String(x.agent)) === (target === "agent")))
            continue;
          const cutoff = Math.max(now - 900000, s.resumed[target] ?? 0);
          let bad = 0;
          let total = 0;
          for (const row of rows) {
            if (Number(row.slot) * 60000 < cutoff) continue;
            bad += Number(row.bad);
            total += Number(row.total);
          }
          observe(s, target, "submissions", now, bad, total);
        }
        await m.update(SettingsEntity, rolloutKey, { value: s });
      });
    } finally {
      this.busy = false;
    }
  }
}
