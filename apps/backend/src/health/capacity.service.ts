import { Injectable, OnModuleInit, OnModuleDestroy } from "@nestjs/common";
import { InjectDataSource } from "@nestjs/typeorm";

import { AI_EXECUTION_PROTOCOL_VERSION, JudgeTaskType } from "@libreoj/judge-protocol";
import { DataSource } from "typeorm";

import { JUDGE_PRESENCE_MS, JudgeClientService } from "../judge/judge-client.service";
import { C_ARCHITECTURES, judgeClientArchitectures } from "../judge/judge-architecture";
import { aiExecutionLimit } from "../judge/judge.gateway";

const PERIOD = 15000;
const roles = Object.values(JudgeTaskType);
const protocol = (role: JudgeTaskType) =>
  role === JudgeTaskType.AiExecution ? AI_EXECUTION_PROTOCOL_VERSION : role === JudgeTaskType.Submission ? 1 : 2;

interface Waiting {
  role: JudgeTaskType;
  architecture: string;
  queued: number;
  oldestEligibleAt: Date;
  ageSeconds: number;
}

type State = Awaited<ReturnType<JudgeClientService["diagnosticStates"]>>[number];

function slots(state: State, role: JudgeTaskType) {
  const caps = state.capabilities;
  if (!caps) return role === JudgeTaskType.Submission ? 1 : 0;
  if (
    !caps.taskTypes.includes(role) ||
    caps.protocolVersion < protocol(role) ||
    !caps.executionSlots ||
    !caps.consumerThreads
  )
    return 0;
  return role === JudgeTaskType.AiExecution
    ? aiExecutionLimit(caps)
    : Math.min(caps.consumerThreads, caps.executionSlots);
}

export function capacitySnapshot(states: State[], waiting: Waiting[]) {
  const fleet = states.filter(s => s.online && s.revoked === false);
  const rows = roles.flatMap(role =>
    C_ARCHITECTURES.map(architecture => {
      const compatible = fleet.filter(
        s => judgeClientArchitectures(s.capabilities).includes(architecture) && slots(s, role) > 0
      );
      const row = waiting.find(w => w.role === role && w.architecture === architecture);
      return {
        role,
        architecture,
        requiredProtocol: protocol(role),
        compatibleJudges: compatible.length,
        slots: compatible.reduce((sum, s) => sum + slots(s, role), 0),
        protocols: [...new Set(compatible.map(s => s.capabilities?.protocolVersion ?? 1))].sort((a, b) => a - b),
        hosts: [
          ...new Set(
            compatible.map(s =>
              ["x64", "arm64"].includes(s.capabilities?.runtime?.arch) ? s.capabilities.runtime.arch : "unknown"
            )
          )
        ],
        queued: Number(row?.queued ?? 0),
        oldestEligibleAt: row?.oldestEligibleAt ?? null,
        ageSeconds: row ? Number(row.ageSeconds) : null
      };
    })
  );
  return { checkedAt: new Date(Date.now()), onlineJudges: fleet.length, rows };
}

// No request path starts a poll. A stalled poll cannot multiply or keep a stale "available" indication alive.
@Injectable()
export class CapacityService implements OnModuleInit, OnModuleDestroy {
  private timer: ReturnType<typeof setInterval>;
  private sample: ReturnType<typeof capacitySnapshot>;
  private presenceExpiresAt: number;
  private polling = false;

  constructor(
    @InjectDataSource() private readonly db: DataSource,
    private readonly clients: JudgeClientService
  ) {}

  onModuleInit() {
    this.refresh();
    this.timer = setInterval(() => this.refresh(), PERIOD);
    this.timer.unref();
  }

  onModuleDestroy() {
    clearInterval(this.timer);
  }

  read() {
    if (
      !this.sample ||
      Date.now() >= this.presenceExpiresAt ||
      Date.now() - this.sample.checkedAt.getTime() > PERIOD * 2
    )
      return null;
    return this.sample;
  }

  private async refresh() {
    if (this.polling) return;
    this.polling = true;
    const started = Date.now();
    try {
      const states = await this.clients.fleetStates();
      if (states.some(s => s.online == null || (s.online && s.revoked == null))) throw new Error();
      // The queue stores only non-default architecture requirements. Age starts at creation,
      // but a retry in backoff is not eligible until the same cutoff used by select().
      const waiting: Waiting[] = await this.db.query(
        "SELECT type AS role, IF(FIND_IN_SET('32',requirements),'32','64') AS architecture, COUNT(*) AS queued, " +
          "MIN(createdAt) AS oldestEligibleAt, GREATEST(0,TIMESTAMPDIFF(SECOND,MIN(createdAt),NOW(3))) AS ageSeconds " +
          "FROM judge_job WHERE state='Queued' AND availableAt<=NOW(3) AND type IN (?) GROUP BY type, architecture",
        [roles]
      );
      this.presenceExpiresAt = states.reduce(
        (end, state) => (state.online ? Math.min(end, state.seenAt + JUDGE_PRESENCE_MS) : end),
        Infinity
      );
      this.sample = Date.now() - started < PERIOD ? capacitySnapshot(states, waiting) : null;
    } catch {
      this.sample = null;
    } finally {
      this.polling = false;
    }
  }
}
