import { createConnection } from "net";

import { DataSource, EntityManager, In, LessThanOrEqual, MoreThan } from "typeorm";

import { openExpiry, day } from "./event-log";

import { afterPrimary } from "../../database/primary-key";

import { transactionWithRetry } from "../../database/transaction-retry";

import { AiJobEventEntity } from "../observability/ai-job-event.entity";
import { recordCancellation } from "../operation/cancellation";
import { clock, lockJob } from "../operation/job-lock";
import { AiExecutionEntity, AiExecutionState } from "../ai-execution.entity";
import type { AiExecutionService } from "../ai-execution.service";
import { defaultAiExecutionMode, localRunnerSocket } from "../ai-execution-mode";
import { AiJobEntity, AiJobStatus } from "../ai.entity";
import { AiJobActionEntity } from "../ai-job-action.entity";
import { AiResponseCheckpointEntity } from "../ai-usage.entity";
import type { AiUsageService } from "../ai-usage.service";
import { AiReservationEntity } from "../ai-reservation.entity";
import {
  JudgeJobAttemptEntity,
  JudgeJobAttemptOutcome,
  JudgeJobEntity,
  JudgeJobState
} from "../../judge/judge-job.entity";
import type { JobView } from "../v2/views";
import { logger } from "../../logger";

type Stop = NonNullable<JobView["cancellation"]>;
type StopWork = {
  version: 1;
  ownerId: number;
  attempt: number;
  local: boolean;
  tasks: string[];
  leaseEnd: string | null;
  leases?: { taskId: string; fence: number; end: string }[];
  result: Stop;
};
export const StopRow = AiJobEventEntity<StopWork>;

export async function scheduleStop(
  manager: EntityManager,
  job: AiJobEntity,
  prior: AiJobStatus,
  status: Pick<AiJobEntity, "revision" | "attempt">,
  now: Date
) {
  const { id: jobId, ownerId } = job;
  const scope = { jobId, ownerId };
  const active = await manager.find(AiExecutionEntity, {
    where: { jobId, state: In([AiExecutionState.Running, AiExecutionState.Queued]) },
    select: ["taskId"]
  });
  const tasks = active.map(t => t.taskId);
  const leases = tasks.length
    ? await manager.find(JudgeJobEntity, {
        where: { taskId: In(tasks), state: JudgeJobState.Leased },
        select: ["taskId", "fence", "leaseUntil"]
      })
    : [];
  const local =
    (prior !== "queued" || status.attempt > 0) &&
    ["testdata", "all", "import"].includes(job.action) &&
    (job.input?.policy?.execution || defaultAiExecutionMode()) === "local";
  const pending = await manager.existsBy(AiResponseCheckpointEntity, scope);
  await manager.update(AiJobEventEntity, { jobId, kind: "cancellation" }, { expiresAt: openExpiry });
  await manager.insert(StopRow, {
    jobId,
    kind: "stop",
    createdAt: now,
    expiresAt: now,
    payload: {
      version: 1,
      ownerId,
      attempt: status.attempt,
      local,
      tasks,
      leases: leases.map(l => ({ taskId: l.taskId, fence: l.fence, end: l.leaseUntil.toISOString() })),
      leaseEnd: leases.length ? new Date(Math.max(...leases.map(row => +row.leaseUntil))).toISOString() : null,
      result: {
        state: "requested",
        fence: status.revision,
        facts: ["requested"],
        provider: pending ? "pending" : "none",
        remote: tasks.length ? "pending" : "none",
        cleanup: false,
        settled: false
      }
    }
  });
}

/** A socket close, busy worker or error is not a cleanup acknowledgement. */
export function cleanLocal(jobId: string): Promise<boolean> {
  return new Promise(resolve => {
    const socket = createConnection(localRunnerSocket());
    let timer: ReturnType<typeof setTimeout>;
    const finish = (ok = false) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(ok);
    };
    timer = setTimeout(() => finish(), 5000);
    let text = "";
    socket.on("error", () => finish()).on("close", () => finish());
    socket.on("connect", () => socket.write(`${JSON.stringify({ operation: "cleanup", jobId })}\n`));
    socket.on("data", chunk => {
      text += chunk;
      if (text.length > 4096) {
        finish();
        return;
      }
      if (!text.includes("\n")) return;
      try {
        while (text.includes("\n")) {
          const end = text.indexOf("\n");
          const reply = JSON.parse(text.slice(0, end));
          text = text.slice(end + 1);
          if (reply.type === "capabilities") continue;
          finish(reply.type === "complete" && reply.cleaned === true);
          return;
        }
      } catch {
        finish();
      }
    });
  });
}

export function providerState(
  rows: Pick<AiResponseCheckpointEntity, "lifecycle" | "cancellation">[],
  held: number
): Stop["provider"] {
  if (!rows.length) return held ? "unknown" : "none";
  if (
    rows.some(
      c => !["prepared", "terminal"].includes(c.lifecycle) && !["confirmed", "not_needed"].includes(c.cancellation)
    )
  )
    return "unknown";
  return "confirmed";
}

export class AiStopWorker {
  private busy = false;
  constructor(
    private readonly db: DataSource,
    private readonly execution: AiExecutionService,
    private readonly usage: AiUsageService
  ) {}
  /** Only the coordinator with the database worker lock knows which cancelled jobs are still unwinding. */
  drain(active: ReadonlyMap<string, unknown>, cancelProvider: (job: AiJobEntity) => Promise<void>) {
    if (this.busy) return;
    this.busy = true;
    this.run(active, cancelProvider)
      .catch(() => logger.warn("AI cancellation cleanup deferred"))
      .finally(() => {
        this.busy = false;
      });
  }
  private async run(active: ReadonlyMap<string, unknown>, cancelProvider: (job: AiJobEntity) => Promise<void>) {
    const now = await clock(this.db.manager);
    const due = await this.db.manager.find(StopRow, {
      where: { kind: "stop", expiresAt: LessThanOrEqual(now) },
      order: { expiresAt: "ASC" },
      take: 12
    });
    for (const row of due) {
      if (active.has(row.jobId) && row.payload.result.state !== "requested") continue;
      // eslint-disable-next-line no-await-in-loop -- One bounded claim at a time.
      await this.finish(row, now, cancelProvider, active.has(row.jobId));
    }
  }
  private async finish(
    row: InstanceType<typeof StopRow>,
    now: Date,
    cancelProvider: (job: AiJobEntity) => Promise<void>,
    active: boolean
  ) {
    const { jobId, payload } = row;
    const { ownerId, attempt, tasks } = payload;
    const scope = { jobId, ownerId };
    const lease = new Date(+now + 120000);
    const claimed = await this.db.manager.update(
      StopRow,
      { id: row.id, ...afterPrimary(this.db, { expiresAt: LessThanOrEqual(now) }) },
      { expiresAt: lease }
    );
    if (!claimed.affected) return;
    const save = async (next: Date) => {
      await this.db.manager.update(
        StopRow,
        { id: row.id, ...afterPrimary(this.db, { expiresAt: lease }) },
        { payload, expiresAt: next }
      );
    };
    const job = await this.db.manager.findOne(AiJobEntity, {
      where: { id: jobId, ownerId, status: "cancelled", attempt },
      select: ["id", "ownerId", "status", "attempt"]
    });
    if (!job) return;
    if (await this.db.manager.existsBy(AiJobActionEntity, { jobId, expiresAt: MoreThan(now) })) {
      await save(new Date(+now + 5000));
      return;
    }
    const { result } = payload;
    const fact = async (value: Exclude<Stop["facts"][number], "requested">) => {
      if (result.facts.includes(value)) return;
      await transactionWithRetry(this.db, "READ COMMITTED", async (manager, afterCommit) => {
        await recordCancellation(manager, scope, attempt, value);
        const next = { ...payload, result: { ...result, facts: [...result.facts, value] } };
        afterCommit(() => result.facts.push(value));
        await manager.update(AiJobEventEntity, { jobId, kind: "cancellation" }, { expiresAt: openExpiry });
        await manager.update(
          StopRow,
          { id: row.id, ...afterPrimary(manager, { expiresAt: lease }) },
          { payload: next }
        );
      });
    };
    result.state = result.cleanup ? "stopped" : "stopping";
    await fact("stopping");
    if (active) {
      await save(new Date(+now + 500));
      return;
    }
    if (!result.cleanup) {
      if (payload.local && !(await cleanLocal(jobId))) {
        await save(new Date(+now + 5000));
        return;
      }
      await fact("local-stopped");
      // Resolve the recorded queue even after a configuration change or coordinator restart.
      if (tasks.length || (await this.db.manager.existsBy(AiExecutionEntity, { jobId }))) {
        const remote: AiExecutionService = Object.create(this.execution, {
          mode: { value: () => "judges" },
          // Cancel abandoned compiler and diagnostic replays too. No owner replay holds this job.
          workflowRuns: { value: () => this.db.manager.findBy(AiExecutionEntity, { jobId }) }
        });
        await remote.discard(jobId);
      }
      if (
        await this.db.manager.existsBy(AiExecutionEntity, {
          jobId,
          state: In([AiExecutionState.Running, AiExecutionState.Queued])
        })
      ) {
        await save(new Date(+now + 2000));
        return;
      }
      if (tasks.length) {
        const leases = await this.db.manager.find(JudgeJobEntity, {
          where: { taskId: In(tasks) },
          select: ["taskId", "state", "fence"]
        });
        if (leases.some(l => [JudgeJobState.Leased, JudgeJobState.Queued].includes(l.state))) {
          await save(new Date(+now + 2000));
          return;
        }
        const stopped = await this.db.manager.find(JudgeJobAttemptEntity, {
          where: { taskId: In(tasks), outcome: JudgeJobAttemptOutcome.Stopped },
          select: ["taskId", "fence", "endedAt"]
        });
        const confirmed = leases.every(l => {
          if (l.state === JudgeJobState.Finished) return true;
          const original = payload.leases?.find(r => r.taskId === l.taskId);
          return (
            l.state === JudgeJobState.Canceled &&
            stopped.some(
              a =>
                a.taskId === l.taskId &&
                a.fence === l.fence &&
                a.endedAt &&
                (!original || (original.fence === a.fence && +a.endedAt <= Date.parse(original.end)))
            )
          );
        });
        if (leases.length === tasks.length && confirmed) {
          result.remote = "acknowledged";
          await fact("remote-acknowledged");
        } else if (payload.leaseEnd) {
          const end = new Date(payload.leaseEnd);
          if (end > now) {
            await save(new Date(Math.min(+end, +now + 2000)));
            return;
          }
          result.remote = "expired";
        } else result.remote = "unknown";
      }
      result.cleanup = true;
      result.state = "stopped";
      await fact("cleanup-complete");
    }
    if (result.provider === "pending" || result.provider === "unknown") await cancelProvider(job);
    const checkpoints = await this.db.manager.find(AiResponseCheckpointEntity, {
      where: scope,
      select: ["lifecycle", "cancellation"]
    });
    const held = await this.db.manager.countBy(AiReservationEntity, scope);
    result.provider = providerState(checkpoints, held);
    if (result.provider !== "none")
      await fact(result.provider === "unknown" ? "provider-unknown" : "provider-confirmed");
    const totals = (await this.usage.jobTotals(ownerId, [jobId])).get(jobId);
    if (!held && result.provider !== "unknown" && !totals?.unreported) {
      await fact("accounting-complete");
      result.settled = true;
    }
    await transactionWithRetry(this.db, "READ COMMITTED", async manager => {
      const locked = await lockJob(manager, scope, false);
      if (locked.status !== "cancelled" || locked.attempt !== attempt) return;
      const updated = await manager.update(
        StopRow,
        { id: row.id, ...afterPrimary(manager, { expiresAt: lease }) },
        { payload, expiresAt: result.settled ? openExpiry : new Date(+now + 600000) }
      );
      if (updated.affected && result.settled) {
        const settledAt = await clock(manager);
        const expiresAt = new Date(+settledAt + 30 * day);
        await manager.update(AiJobEventEntity, { jobId, kind: "cancellation" }, { expiresAt });
        const schedule = await manager.findOneBy(AiJobEventEntity<import("./lifecycle").Collection>, {
          jobId,
          kind: "collection"
        });
        if (schedule)
          await manager.update(AiJobEventEntity<import("./lifecycle").Collection>, schedule.id, {
            expiresAt,
            payload: { ...schedule.payload, settledAt: settledAt.toISOString() }
          });
      }
      if (updated.affected) await manager.update(AiJobEntity, jobId, { revision: () => "revision+1" });
    });
  }
}
