import React, { useEffect, useRef, useState } from "react";
import { Button } from "semantic-ui-react";

import { appState } from "@/appState";
import formatDateTime from "@/utils/formatDateTime";
import formatFileSize from "@/utils/formatFileSize";
import { aiText } from "./api";
import { workName } from "./AiJobProgress";
import {
  AiJobArtifacts,
  AiJobStatus,
  AiJobStop,
  AiJobVerification,
  readJobArtifacts,
  readJobVerification
} from "./jobClient";
import style from "./Ai.module.less";

const known = (value: number | null) => (value == null ? "—" : value.toLocaleString());

/** A closed section. What it needs is read when it's opened, and again when the job has changed. */
export function Disclosure({
  title,
  open,
  onToggle,
  children
}: {
  title: string;
  open: boolean;
  onToggle: (open: boolean) => void;
  children: React.ReactNode;
}) {
  return (
    <details className={style.detailSection} open={open} onToggle={event => onToggle(event.currentTarget.open)}>
      <summary>{title}</summary>
      {open && children}
    </details>
  );
}

/** Reads something about the job for what is open or, `wanted`, shown otherwise */
export function useJobPart<T extends { revision: number }>(
  job: AiJobStatus | null,
  read: (id: string, signal: AbortSignal) => Promise<T>,
  wanted = true
) {
  const [part, setPart] = useState<T>(null),
    [failed, setFailed] = useState(false),
    [attempt, setAttempt] = useState(0);
  const shown = useRef({ id: job?.id, token: appState.token });
  useEffect(() => {
    // Nothing of another job, or that another account may see
    if (shown.current.id !== job?.id || shown.current.token !== appState.token) setPart(null);
    shown.current = { id: job?.id, token: appState.token };
    if (!job || !wanted) return undefined;
    const controller = new AbortController();
    // A running job changes all the time: at most one request every few seconds
    const timer = setTimeout(
      () =>
        read(job.id, controller.signal)
          .then(value => {
            setPart(value);
            setFailed(false);
          })
          .catch(() => {
            if (!controller.signal.aborted) setFailed(true);
          }),
      part ? 3000 : 0
    );
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [job?.id, job?.revision, attempt, appState.token, wanted]);
  return { part, failed, again: () => setAttempt(value => value + 1) };
}
export type JobPart<T> = { part: T | null; failed: boolean; again: () => void };

export function Reading({ failed, again }: { failed: boolean; again: () => void }) {
  return failed ? (
    <p role="alert">
      {aiText("读取失败", "Could not load")}{" "}
      <Button type="button" size="mini" onClick={again}>
        {aiText("重试读取", "Try again")}
      </Button>
    </p>
  ) : (
    <p role="status">{aiText("正在读取…", "Loading…")}</p>
  );
}

/** What was checked, as counts. The checks themselves and their evidence follow as children. */
export function ChecksPanel({ job, children }: { job: AiJobStatus; children?: React.ReactNode }) {
  const { part, failed, again } = useJobPart(job, readJobVerification);
  if (!part) return <Reading failed={failed} again={again} />;
  const { coverage, agreement } = part;
  const lines = [
    coverage.qualified != null &&
      aiText(
        `已检查 ${coverage.qualified.toLocaleString()} 个测试点`,
        `Cases checked ${coverage.qualified.toLocaleString()}`
      ),
    coverage.differential != null &&
      aiText(
        `小数据对拍 ${coverage.differential.toLocaleString()} 次`,
        `Small-case comparisons ${coverage.differential.toLocaleString()}`
      ),
    coverage.targets != null &&
      aiText(
        `识别错误解法 ${known(coverage.detected)} / ${coverage.targets}`,
        `Incorrect solutions detected ${known(coverage.detected)} / ${coverage.targets}`
      )
  ].filter(Boolean);
  const nothing = !lines.length && agreement === "unknown" && !part.receipts.length;
  return (
    <>
      {nothing ? (
        <p>{aiText("还没有检查结果。", "No checks recorded yet.")}</p>
      ) : (
        <ul className={style.runList}>
          {lines.map(line => (
            <li key={line as string}>{line}</li>
          ))}
          <li>
            {workName("agreement")}
            {aiText("：", ": ")}
            {
              {
                passed: aiText("一致", "Agreed"),
                failed: aiText("不一致", "Disagreed"),
                unknown: aiText("未知", "Unknown")
              }[agreement]
            }
          </li>
        </ul>
      )}
      {children}
    </>
  );
}

const receiptName = (kind: string) =>
  ({
    run: aiText("运行", "Run"),
    operation: aiText("操作", "Operation"),
    storage: aiText("存储", "Storage")
  })[kind] || workName(kind);

/** How the checks ended, by kind: they overlap, so they aren't added up */
export function ReceiptsPanel({ job }: { job: AiJobStatus }) {
  const { part, failed, again } = useJobPart(job, readJobVerification);
  if (!part) return <Reading failed={failed} again={again} />;
  const rows = part.receipts.filter(row => row.passed || row.failed || row.inconclusive || row.fresh);
  if (!rows.length) return null;
  return (
    <ul className={style.runList}>
      {rows.map(({ kind, passed, failed: broken, inconclusive, fresh }) => (
        <li key={kind}>
          <strong>{receiptName(kind)}</strong>
          {(
            [
              [passed, aiText("通过", "Passed")],
              [broken, aiText("失败", "Failed")],
              [inconclusive, aiText("无法确定", "Inconclusive")],
              [fresh, aiText("新执行", "Fresh")]
            ] as [number, string][]
          )
            .filter(([count]) => count > 0)
            .map(([count, name]) => ` · ${name} ${count.toLocaleString()}`)}
        </li>
      ))}
    </ul>
  );
}

const availabilityName = (availability: AiJobArtifacts["artifacts"][number]["availability"]) =>
  ({
    retained: aiText("已保留", "Saved"),
    legacy: aiText("旧任务记录", "Legacy record"),
    expired: aiText("已过期", "Expired"),
    missing: aiText("不可用", "Unavailable")
  })[availability];

export function FilesPanel({ job }: { job: AiJobStatus }) {
  const { part, failed, again } = useJobPart(job, readJobArtifacts);
  if (!part) return <Reading failed={failed} again={again} />;
  if (part.expired) return <p>{aiText("工作文件已过期。", "Working files expired.")}</p>;
  if (!part.artifacts.length) return <p>{aiText("还没有保留的文件。", "No files saved yet.")}</p>;
  return (
    <>
      <ul className={style.jobFiles}>
        {part.artifacts.map(({ role, ref, bytes, availability, expiresAt }, index) => (
          <li key={ref?.id ?? `${role} ${index}`}>
            <strong>{workName(role)}</strong>
            <span>
              {[
                ref && aiText(`第 ${ref.revision} 版`, `Revision ${ref.revision}`),
                bytes != null && formatFileSize(bytes, 1),
                availabilityName(availability),
                expiresAt &&
                  aiText(`保留至 ${formatDateTime(expiresAt)[1]}`, `Kept until ${formatDateTime(expiresAt)[1]}`)
              ]
                .filter(Boolean)
                .join(" · ")}
            </span>
          </li>
        ))}
      </ul>
      {part.truncated && <p className={style.notes}>{aiText("仅显示前 128 项。", "Showing the first 128 entries.")}</p>}
    </>
  );
}

/** What the job has used so far, as far as the providers reported it */
export function JobBudget({ budget }: { budget: AiJobStatus["budget"] }) {
  const facts: [string, number | null, number?][] = [
    [aiText("生成请求", "Generation requests"), budget.generations, budget.maxTurns],
    [aiText("查询结果", "Result polls"), budget.polls],
    [aiText("输入词元", "Input tokens"), budget.inputTokens],
    [aiText("输出词元", "Output tokens"), budget.outputTokens],
    [aiText("未报告用量", "Usage unreported"), budget.unreported],
    [aiText("预留词元", "Reserved tokens"), budget.heldTokens]
  ];
  return (
    <>
      <dl className={`${style.facts} ${style.shortFacts}`}>
        {facts.map(([name, value, limit]) => (
          <React.Fragment key={name}>
            <dt>{name}</dt>
            <dd>
              {known(value)}
              {limit != null && ` / ${limit.toLocaleString()}`}
            </dd>
          </React.Fragment>
        ))}
      </dl>
      <p className={style.notes}>{aiText("仅统计已报告的用量。", "Only reported usage is counted.")}</p>
    </>
  );
}

/** How far a cancelled job has stopped. Nothing is claimed that nobody has confirmed. */
export function StopFacts({ stop }: { stop: AiJobStop }) {
  const lines = [
    stop.facts.includes("local-stopped") && aiText("已停止本地任务", "Local work stopped"),
    {
      acknowledged: aiText("评测机已确认", "Judge confirmed"),
      pending: aiText("等待评测机确认", "Waiting for the judge"),
      expired: aiText("评测租约已到期，未收到确认", "Judge lease expired without confirmation"),
      unknown: aiText("评测机状态未知", "Judge status unknown"),
      none: ""
    }[stop.remote],
    {
      pending: aiText("等待服务商确认", "Waiting for the provider"),
      confirmed: aiText("服务商已处理", "Provider work resolved"),
      unknown: aiText("服务商状态未知，可能仍会计费", "Provider status unknown. Charges may apply."),
      none: ""
    }[stop.provider],
    stop.cleanup && aiText("清理完成", "Cleanup complete"),
    stop.settled ? aiText("用量已结算", "Usage settled") : aiText("用量待确认", "Usage pending")
  ].filter(Boolean);
  return (
    <ul className={style.runList}>
      {lines.map(line => (
        <li key={line as string}>{line}</li>
      ))}
    </ul>
  );
}
