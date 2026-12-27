import { BadRequestException, ConflictException, ForbiddenException, Injectable } from "@nestjs/common";
import { InjectDataSource } from "@nestjs/typeorm";

import { DataSource, type EntityManager } from "typeorm";

import { readRollout, rolloutKey, validRules, type State } from "./policy";
import {
  incidents,
  targets,
  type AiRolloutDto,
  type UpdateAiRolloutDto,
  type ReportAiIncidentDto
} from "./rollout.dto";
import { signals, stop, stopForIncident } from "./signals";

import { aiSite } from "../configuration/site";
import { siteLimits } from "../configuration/budget";
import { tasks } from "../model/limits";
import { SettingsEntity } from "../../settings/settings.entity";
import {
  DEFAULT_AI_POLICY,
  parseAiPolicy,
  policyRevision,
  advancePolicy,
  type AiPolicy
} from "../../settings/ai-policy.service";
import { UserEntity } from "../../user/user.entity";
import { AuditLogEntity } from "../../audit/audit-log.entity";

const policyKey = "ai-policy";
function view(s: State, p: AiPolicy & { revision: string }): AiRolloutDto {
  const {
    engine,
    agent,
    turns,
    toolCalls,
    context,
    workspaceBytes,
    verification,
    jobSeconds,
    artifactDays,
    traceDays,
    execution,
    providerRetention
  } = aiSite();
  const { jobRequests } = p;
  return {
    revision: `${s.revision}.${p.revision}`,
    paused: p.paused,
    stopAgent: s.stops.some(t => t.target === "agent"),
    stopGraph: s.stops.some(t => t.target === "graph"),
    rules: s.rules,
    stops: s.stops,
    signals: signals(s, Date.now()),
    limits: {
      engine,
      agent,
      turns,
      toolCalls,
      context,
      workspaceBytes,
      verification,
      jobSeconds,
      artifactDays,
      traceDays,
      execution,
      providerRetention,
      jobRequests,
      tasks: tasks.map(task => {
        const value = siteLimits(task, p);
        return {
          task,
          turns: value.turns,
          toolCalls: value.toolCalls,
          wallSeconds: value.wallSeconds,
          tokens: value.tokens,
          outputTokens: value.outputTokens,
          cost: value.cost
        };
      })
    }
  };
}
async function administrator(m: EntityManager, user: UserEntity) {
  if (!user || !(await m.findOne(UserEntity, { where: { id: user.id }, lock: { mode: "pessimistic_read" } }))?.isAdmin)
    throw new ForbiddenException();
}
async function globalPolicy(m: EntityManager, write = false) {
  if (write)
    await m
      .createQueryBuilder()
      .insert()
      .into(SettingsEntity)
      .values({ key: policyKey, value: DEFAULT_AI_POLICY })
      .orUpdate(["key"], ["key"])
      .execute();
  const row = await m.findOne(SettingsEntity, {
    where: { key: policyKey },
    ...(write ? { lock: { mode: "pessimistic_write" as const } } : {})
  });
  if (!row) return { ...DEFAULT_AI_POLICY, revision: "0" };
  const p = parseAiPolicy(row.value);
  if (!p) throw new BadRequestException("Invalid AI policy");
  return { ...p, revision: policyRevision(row.value) };
}

@Injectable()
export class AiRolloutService {
  constructor(@InjectDataSource() private readonly db: DataSource) {}
  async get(user: UserEntity) {
    return await this.db.transaction("REPEATABLE READ", async m => {
      await administrator(m, user);
      return view(await readRollout(m), await globalPolicy(m));
    });
  }

  async update(user: UserEntity, change: UpdateAiRolloutDto | ReportAiIncidentDto, ip: string) {
    return await this.db.transaction("READ COMMITTED", async m => {
      await administrator(m, user);
      const p = await globalPolicy(m, true);
      const state = await readRollout(m, true);
      const old = view(state, p);
      old.stops = [...old.stops];
      if (change.revision !== old.revision) throw new ConflictException("AI_ROLLOUT_CHANGED");
      const now = Date.now();
      if ("reason" in change) {
        if (!incidents.includes(change.reason)) throw new BadRequestException();
        stopForIncident(state, change.reason, now);
      } else {
        if (
          !validRules(change.rules) ||
          [change.stopAgent, change.stopGraph, change.paused].some(v => typeof v !== "boolean")
        )
          throw new BadRequestException("Invalid rollout");
        for (const target of targets) {
          const disabled = target === "agent" ? change.stopAgent : change.stopGraph;
          if (disabled) stop(state, target, "manual", now);
          else if (state.stops.some(t => t.target === target)) {
            state.stops = state.stops.filter(t => t.target !== target);
            state.buckets = state.buckets.filter(b => b.target !== target);
            state.resumed[target] = now;
          }
        }
        state.rules = change.rules;
        if (p.paused !== change.paused) {
          p.paused = change.paused;
          p.revision = advancePolicy(p.revision);
          await m.update(SettingsEntity, policyKey, { value: p });
        }
      }
      state.revision++;
      await m.update(SettingsEntity, rolloutKey, { value: state });
      const next = view(state, p);
      const describe = (r: AiRolloutDto) => ({
        revision: r.revision,
        stops: r.stops,
        paused: r.paused,
        stopAgent: r.stopAgent,
        stopGraph: r.stopGraph,
        rules: r.rules.map(({ accountIds, ...rule }) => ({ ...rule, listedAccounts: accountIds.length }))
      });
      await m.insert(AuditLogEntity, {
        userId: user.id,
        ip: ip || "127.0.0.1",
        time: new Date(now),
        action: "site.ai_rollout.update",
        details: { old: describe(old), new: describe(next), ...("reason" in change && { reason: change.reason }) }
      });
      return next;
    });
  }
}
