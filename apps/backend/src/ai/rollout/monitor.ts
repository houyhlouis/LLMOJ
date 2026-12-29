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
      // There is no status-first index. Walk distinct owners, then probe
      // (ownerId, status) before reading any of the potentially large inputs.
      const active = await this.db.query(
        "SELECT DISTINCT COALESCE(JSON_VALUE(j.input,'$.settings.agent'),0) agent " +
          "FROM (SELECT DISTINCT ownerId FROM ai_job) owners STRAIGHT_JOIN ai_job j " +
          "ON j.ownerId=owners.ownerId AND j.status='running' WHERE JSON_VALUE(j.input,'$.engine')='graph'"
      );
      if (!active.length) return;
      // Split the snapshot at each exact cutoff before aggregating. Keep the
      // queue scan outside the settings lock and discard it on a concurrent resume.
      const { resumed } = await readRollout(this.db.manager);
      const now = Date.now();
      const rows = await this.db.query(
        "SELECT UNIX_TIMESTAMP(createdAt)*1000 >= ? AS `agent`, UNIX_TIMESTAMP(createdAt)*1000 >= ? AS `graph`, " +
          "COUNT(*) total,COALESCE(SUM(isLate),0) bad FROM (" +
          "SELECT a.startedAt>j.createdAt+INTERVAL 30 SECOND AS isLate, j.createdAt " +
          "FROM judge_job_attempt a STRAIGHT_JOIN judge_job j ON j.taskId=a.taskId WHERE a.startedAt>=NOW(3)-INTERVAL 15 MINUTE " +
          "AND a.fence=1 AND j.type='Submission' AND SUBSTRING(j.taskId,15,1)='4' UNION ALL " +
          "SELECT 1,createdAt FROM judge_job WHERE state='Queued' AND type='Submission' AND SUBSTRING(taskId,15,1)='4' AND fence=0 " +
          "AND createdAt<NOW(3)-INTERVAL 30 SECOND AND createdAt>=NOW(3)-INTERVAL 15 MINUTE) observations GROUP BY `agent`,`graph`",
        [Math.max(now - 900000, resumed.agent ?? 0), Math.max(now - 900000, resumed.graph ?? 0)]
      );
      if (!rows.length) return;
      await this.db.transaction("READ COMMITTED", async m => {
        const s = await readRollout(m, true);
        for (const target of targets) {
          if (!active.some((x: { agent: string }) => ["true", "1"].includes(String(x.agent)) === (target === "agent")))
            continue;
          if (s.resumed[target] !== resumed[target]) continue;
          let bad = 0;
          let total = 0;
          for (const row of rows) {
            if (!Number(row[target])) continue;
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
