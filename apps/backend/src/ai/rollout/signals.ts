import { createHash } from "crypto";

import type { EntityManager } from "typeorm";

import { readRollout, rolloutKey, type State, type Rate, type Target } from "./policy";
import { rates, targets, type AiRolloutStopDto as Stop, type AiRolloutSignalDto as Signal } from "./rollout.dto";

import { attemptSeconds } from "../configuration/budget";
import { attemptDeadline } from "../model/budget";
import type { AiJobEntity } from "../ai.entity";
import { AiModelBudgetEntity } from "../ai-model-budget.entity";
import { SettingsEntity } from "../../settings/settings.entity";

const minute = 60000;
const windowMinutes = 15;
const thresholds: Record<Rate, [number, number]> = {
  errors: [10, 30],
  cost: [10, 20],
  time: [10, 20],
  submissions: [20, 25]
};
export function signals(s: State, now: number): Signal[] {
  const end = Math.floor(now / minute);
  return targets.flatMap(target =>
    rates.map(reason => {
      const [minimum, percent] = thresholds[reason];
      const witnesses = new Set<string>();
      const signal = {
        target,
        reason,
        count: 0,
        total: 0,
        excluded: 0,
        accounts: 0,
        minimumAccounts: reason === "submissions" ? 0 : 3,
        minimum,
        percent,
        windowSeconds: windowMinutes * 60
      };
      for (const b of s.buckets) {
        if (b.target !== target || b.reason !== reason || b.minute <= end - windowMinutes || b.minute > end) continue;
        // Pre-attribution failure buckets may contain provider errors.
        if (reason !== "submissions" && !b.witnesses) continue;
        for (const id of b.witnesses ?? []) witnesses.add(id);
        signal.excluded += b.excluded ?? 0;
        signal.count += b.count;
        signal.total += b.total;
      }
      signal.accounts = Math.min(3, witnesses.size);
      return signal;
    })
  );
}
export function stop(s: State, target: Target, reason: Stop["reason"], now: number) {
  if (s.stops.some(v => v.target === target)) return;
  s.stops.push({ target, reason, at: new Date(now).toISOString() });
  s.revision++;
}

export function observe(
  s: State,
  target: Target,
  reason: Rate,
  now: number,
  count: number,
  total: number,
  ownerId?: number,
  excluded = 0
) {
  const slot = Math.floor(now / minute);
  s.buckets = s.buckets.filter(
    b => b.minute > slot - windowMinutes && !(reason === "submissions" && b.target === target && b.reason === reason)
  );
  let b = s.buckets.find(x => x.minute === slot && x.reason === reason && x.target === target);
  if (!b) {
    b = { target, reason, minute: slot, count: 0, total: 0, witnesses: [] };
    s.buckets.push(b);
  }
  if (!b.witnesses) Object.assign(b, { count: 0, total: 0, witnesses: [] });
  b.count += count;
  b.total += total;
  b.excluded = (b.excluded ?? 0) + excluded;
  if (count && Number.isSafeInteger(ownerId) && ownerId > 0 && b.witnesses.length < 3) {
    const id = createHash("sha256").update(`rollout/${target}/${ownerId}`).digest("hex").slice(0, 32);
    if (!b.witnesses.includes(id)) b.witnesses.push(id);
  }
  const sample = signals(s, now).find(r => r.target === target && r.reason === reason);
  if (
    sample.accounts >= sample.minimumAccounts &&
    sample.total >= sample.minimum &&
    100 * sample.count >= sample.total * sample.percent
  )
    stop(s, target, reason, now);
}

// Only server-controlled harness faults can corroborate a regression.
// Provider errors, rejected statements and unknown account faults stay informational.
const infrastructure =
  /^(?:INTERNAL_ERROR|DATABASE_CONFLICT(?:_UNCERTAIN)?|SANDBOX_(?:DISCONNECTED|UNAVAILABLE|TIMEOUT|PROTOCOL_ERROR|FAILED)|INVALID_SANDBOX_(?:RESPONSE|FILE)|AI_(?:INFRASTRUCTURE_ERROR|PROTOCOL_ERROR)|JUDGE_UNAVAILABLE)$/;

// The job's terminal write is fenced by runToken. Counters commit with it, so
// a failed commit or a lost lease never counts twice.
export async function recordOutcome(m: EntityManager, job: AiJobEntity, now: Date, error: string | null) {
  if (job.input?.engine !== "graph" || !m.connection?.hasMetadata?.(SettingsEntity)) return;
  const target = job.input.settings?.agent || job.action === "solve" || job.action === "verify" ? "agent" : "graph";
  const budget = job.input.task?.budget;
  const ledger = m.connection.hasMetadata(AiModelBudgetEntity)
    ? (await m.findOneBy(AiModelBudgetEntity, { jobId: job.id, ownerId: job.ownerId }))?.ledger
    : null;
  const s = await readRollout(m, true);
  const fault = infrastructure.test(error?.split(":")[0] ?? "");
  const excluded = Boolean(error && !fault);
  observe(s, target, "errors", +now, Number(fault), excluded ? 0 : 1, job.ownerId, Number(excluded));
  if (!excluded || error === `AI_BUDGET_EXCEEDED: ${attemptDeadline}`) {
    const elapsed = +now - (job.input.settings?.attemptAt ?? job.input.settings?.admittedAt ?? +job.createdAt);
    const seconds = attemptSeconds(job);
    if (seconds && Number.isFinite(elapsed))
      observe(s, target, "time", +now, Number(elapsed > 1500 * seconds), 1, job.ownerId);
  }
  if (excluded) {
    await m.update(SettingsEntity, rolloutKey, { value: s });
    return;
  }
  const ceiling = ledger?.limits.cost ?? (budget?.costMicros != null ? budget.costMicros / 1e6 : null);
  if (ceiling != null && ledger?.entries.length && ledger.entries.every(e => e.reportedCost != null)) {
    const paid = ledger.entries.reduce((sum, e) => sum + e.reportedCost, 0);
    observe(s, target, "cost", +now, Number(paid > 1.5 * ceiling), 1, job.ownerId);
  }
  await m.update(SettingsEntity, rolloutKey, { value: s });
}

export function stopForIncident(s: State, reason: "incorrectActivation" | "publicationCheck", now: number) {
  for (const target of targets) stop(s, target, reason, now);
}

export async function automaticIncident(m: EntityManager, reason: "incorrectActivation" | "publicationCheck") {
  const s = await readRollout(m, true);
  stopForIncident(s, reason, Date.now());
  await m.update(SettingsEntity, rolloutKey, { value: s });
}
