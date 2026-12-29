import React from "react";
import { Header } from "semantic-ui-react";

import formatDateTime from "@/utils/formatDateTime";
import { actionName, aiText, AiJobDetail, AiTimelineEntry, stageKindName, stepText } from "./api";
import { elapsedText } from "./AiJobs";
import style from "./Ai.module.less";

const cancellationName = (status: string) =>
  ({
    not_requested: aiText("未请求取消", "not requested"),
    requested: aiText("已向服务商请求取消", "cancel requested from the provider"),
    confirmed: aiText("服务商已确认取消", "cancelled by the provider"),
    failed: aiText("取消请求失败", "cancel request failed"),
    unsupported: aiText("服务商不支持取消", "provider can't cancel it"),
    not_needed: aiText("无需取消（已结束或未发出）", "not needed (finished or never sent)")
  })[status] || status;

const dependency = (name: string) => name.replace(/[_-]/g, " ");

/** What each provider said to a cancelled generation: stopping here doesn't stop it there */
export function ProviderCancellations({ detail }: { detail: AiJobDetail }) {
  const { localCancelled, generations, truncated } = detail.providerCancellation;
  if (!localCancelled && !generations.some(g => g.status !== "not_requested")) return null;
  return (
    <section>
      <Header as="h3">{aiText("模型服务的取消", "Cancellation at the provider")}</Header>
      <ul className={style.runList}>
        {generations.map((generation, i) => (
          <li key={generation.id || i}>
            {generation.purpose ? actionName(generation.purpose) : aiText("生成", "Generation")} ·{" "}
            {cancellationName(generation.status)}
            {generation.error && ` · ${generation.error}`}
            {generation.identityStatus === "legacy_unlinked" && aiText("（旧记录）", " (older record)")}
          </li>
        ))}
      </ul>
      {truncated && (
        <p className={style.notes}>{aiText("只显示最近的生成。", "Only the latest generations are shown.")}</p>
      )}
    </section>
  );
}

const outcomeName = (outcome: string) =>
  ({
    advanced: aiText("继续", "advanced"),
    completed: aiText("完成", "completed"),
    failed: aiText("失败", "failed"),
    cancelled: aiText("已取消", "cancelled"),
    interrupted: aiText("被中断（之后恢复）", "interrupted (recovered later)"),
    running: aiText("进行中", "running")
  })[outcome] || outcome;

function TimelineEntry({ entry, children }: { entry: AiTimelineEntry; children?: React.ReactNode }) {
  const duration =
    entry.durationMs ?? (entry.endedAt ? Date.parse(entry.endedAt) - Date.parse(entry.startedAt) : undefined);
  const outcome = entry.outcome || entry.status;
  const dispatch = entry.scope === "dispatch";
  return (
    <li data-outcome={outcome || "running"}>
      {dispatch ? (
        <>
          {entry.policy === "search" ? aiText("检索", "Search") : aiText("模型生成", "Model generation")}
          {entry.model && ` · ${entry.model}`}
          {entry.policy && entry.policy !== "search" && ` · ${entry.policy.replace(/_/g, " ")}`}
        </>
      ) : (
        <>
          <strong>{stageKindName(entry.stage)}</strong>
          {entry.step && entry.step !== entry.stage && ` · ${stepText(entry.step)}`}
        </>
      )}
      {(entry.workflowAttempt ?? entry.attempt) > 1 &&
        aiText(
          ` · 第 ${entry.workflowAttempt ?? entry.attempt} 次`,
          ` · attempt ${entry.workflowAttempt ?? entry.attempt}`
        )}
      <span className={style.notes}>
        {" · "}
        {formatDateTime(entry.startedAt)[1]}
        {duration != null && ` · ${elapsedText(duration)}`}
        {outcome && ` · ${outcomeName(outcome)}`}
        {entry.requests != null &&
          aiText(
            ` · ${entry.requests} 次请求${entry.responsePolls ? `、${entry.responsePolls} 次轮询` : ""}${
              entry.failedRequests ? `、${entry.failedRequests} 次失败` : ""
            }`,
            ` · ${entry.requests} ${entry.requests === 1 ? "request" : "requests"}${
              entry.responsePolls ? `, ${entry.responsePolls} polls` : ""
            }${entry.failedRequests ? `, ${entry.failedRequests} failed` : ""}`
          )}
        {entry.resumptions?.length > 0 &&
          aiText(
            ` · 恢复 ${entry.resumptions.length} 次（不是新的生成）`,
            ` · recovered ${entry.resumptions.length} ${entry.resumptions.length === 1 ? "time" : "times"} (not a new generation)`
          )}
      </span>
      {(entry.reuses?.length > 0 || entry.invalidates?.length > 0) && (
        <div className={style.notes}>
          {entry.reuses?.length > 0 &&
            aiText(
              `复用：${entry.reuses.map(dependency).join("、")}。`,
              `Reused ${entry.reuses.map(dependency).join(", ")}. `
            )}
          {entry.invalidates?.length > 0 &&
            aiText(
              `重新检查：${entry.invalidates.map(dependency).join("、")}。`,
              `Rechecked ${entry.invalidates.map(dependency).join(", ")}.`
            )}
        </div>
      )}
      {children}
    </li>
  );
}

const requestCount = (count: number) => `${count} ${count === 1 ? "request" : "requests"}`;

/** One timeline: each step's attempts, with the model and search dispatches made in it (review Part V, §10.2). */
export function Timeline({ detail }: { detail: AiJobDetail }) {
  const { entries, omitted, legacyHistoryUnavailable } = detail.timeline;
  // Jobs whose steps are recorded elsewhere have nothing here but their waiting
  const steady = entries.every(entry => entry.scope !== "dispatch" && entry.stage === "queued");
  if (steady && !legacyHistoryUnavailable) return null;
  const steps = new Set(entries.filter(entry => entry.scope !== "dispatch").map(entry => entry.id));
  const children = new Map<string, AiTimelineEntry[]>();
  for (const entry of entries)
    if (entry.scope === "dispatch" && entry.parentId && steps.has(entry.parentId))
      children.set(entry.parentId, [...(children.get(entry.parentId) || []), entry]);
  const nested = new Set([...children.values()].flat().map(entry => entry.id));
  return (
    <section>
      <Header as="h3">{aiText("执行记录", "Timeline")}</Header>
      {legacyHistoryUnavailable && (
        <p className={style.notes}>
          {aiText("这个任务较早的记录没有保留。", "This job's earlier history wasn't retained.")}
        </p>
      )}
      <ol className={style.timeline}>
        {entries
          .filter(entry => !nested.has(entry.id))
          .map(entry => (
            <TimelineEntry key={entry.id} entry={entry}>
              {children.has(entry.id) && (
                <details>
                  <summary>
                    {aiText(`${children.get(entry.id).length} 次请求`, requestCount(children.get(entry.id).length))}
                  </summary>
                  <ul className={style.timelineDispatches}>
                    {children.get(entry.id).map(dispatch => (
                      <TimelineEntry key={dispatch.id} entry={dispatch} />
                    ))}
                  </ul>
                </details>
              )}
            </TimelineEntry>
          ))}
      </ol>
      {omitted > 0 && (
        <p className={style.notes}>
          {aiText(`省略了 ${omitted} 条较早的记录。`, `${omitted} earlier entries omitted.`)}
        </p>
      )}
      <p className={style.notes}>
        {aiText(
          "用时是墙钟时间（含等待模型回答），不是 CPU 时间或计费。",
          "Times are wall-clock (including waiting for the model), not CPU time or billing."
        )}
      </p>
    </section>
  );
}
