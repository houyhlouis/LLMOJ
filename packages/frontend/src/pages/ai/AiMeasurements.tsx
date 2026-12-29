import React, { useEffect, useRef } from "react";
import { Header } from "semantic-ui-react";

import { appState } from "@/appState";
import { announce } from "@/utils/announce";
import formatDateTime from "@/utils/formatDateTime";
import formatFileSize from "@/utils/formatFileSize";

import { AiJobSummary, aiText, stepText } from "./api";
import { AiJobMetrics, AiJobMetricsData } from "./AiJobMetrics";
import { elapsedText } from "./AiJobs";
import style from "./Ai.module.less";

export type AiMeasurementsData = ApiTypes.AiMeasurementsDto;
type Span = ApiTypes.AiSpanDto;

const number = (value: number) => value.toLocaleString(appState.locale === "zh_CN" ? "zh-CN" : "en-US");
const unknown = () => aiText("未知", "Unknown");

/** Milliseconds below 1 s, seconds below 1 min, then minutes. `null` was not measured, which differs from 0. */
export function durationText(ms: number | null | undefined) {
  if (ms == null) return unknown();
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60000) return aiText(`${(ms / 1000).toFixed(1)} 秒`, `${(ms / 1000).toFixed(1)} s`);
  return elapsedText(ms);
}

const Duration: React.FC<{ ms: number | null | undefined }> = ({ ms }) =>
  ms == null ? <>{unknown()}</> : <span title={`${number(Math.round(ms))} ms`}>{durationText(ms)}</span>;

export function costText(cost: number | null | undefined, currency: string | null) {
  if (cost == null) return unknown();
  const unit = currency ? ` ${currency}` : "";
  if (cost > 0 && cost < 0.000001) return `<0.000001${unit}`;
  return cost.toLocaleString("en-US", { maximumFractionDigits: 6 }) + unit;
}

const MILESTONES: [key: string, zh: string, en: string][] = [
  ["privateDraft", "已创建私有草稿", "Private draft created"],
  ["compiledSolution", "首份解答编译通过", "First solution compiled"],
  ["sampleTested", "已通过样例", "Samples passed"],
  ["independentlyVerified", "已通过独立验证", "Independent verification passed"],
  ["sealed", "数据已封存", "Dataset sealed"],
  ["review", "等待审核", "Awaiting review"],
  ["active", "数据已启用", "Dataset activated"],
  ["cancelRequested", "已请求取消", "Cancellation requested"],
  ["cancelled", "本地工作已停止", "Local work stopped"],
  ["recovered", "已恢复运行", "Run resumed"],
  ["retryCompleted", "重试已完成", "Retry completed"]
];
// Shown as pending while test data is generated; the others appear once they happen
const EXPECTED = ["compiledSolution", "sampleTested", "independentlyVerified", "sealed", "active"];

const KINDS: Record<string, [string, string]> = {
  jobQueue: ["任务排队", "Job queue"],
  delivery: ["评测机领取与回传", "Judge delivery"],
  generation: ["模型生成", "Generations"],
  post: ["发送模型请求", "Model calls sent"],
  poll: ["结果轮询", "Result polls"],
  cancel: ["取消模型请求", "Model cancellations"],
  search: ["检索步骤", "Search steps"],
  searchSetup: ["搜索准备", "Search setup"],
  searchCall: ["搜索请求", "Search calls"],
  providerAdmission: ["模型请求排队", "Provider admission wait"],
  backoff: ["重试等待", "Retry wait"],
  judge: ["评测操作", "Judge operations"],
  remoteQueue: ["远程评测排队", "Remote judge queue"],
  judgeQueue: ["评测机内排队", "Queue on the judge"],
  judgeSlot: ["等待执行资源", "Waiting for execution capacity"],
  preparation: ["准备工作区", "Workspace preparation"],
  materialize: ["写入输入文件", "Writing input files"],
  compile: ["编译请求", "Compile requests"],
  freshBuild: ["新编译", "Fresh builds"],
  reusedBuild: ["复用编译结果", "Reused builds"],
  sandboxStart: ["沙箱启动次数", "Sandbox starts"],
  sandbox: ["沙箱运行", "Sandbox runs"],
  checker: ["比较器启动次数", "Checker launches"],
  validation: ["输入验证次数", "Input validations"],
  differential: ["对拍用例", "Differential cases"],
  distinctInput: ["各次运行的不同输入数之和", "Distinct inputs summed across runs"],
  receiptHit: ["复用验证记录", "Reused verification results"],
  confirmation: ["超限复核", "Limit confirmations"],
  collect: ["收集结果", "Result collection"],
  upload: ["上传", "Uploads"],
  download: ["下载", "Downloads"],
  copy: ["复制", "Copies"],
  readback: ["回读校验", "Verification reads"],
  listing: ["文件列表读取", "File listings"],
  checkpoint: ["检查点", "Checkpoints"],
  progress: ["进度更新", "Progress updates"],
  transaction: ["数据库事务", "Database transactions"],
  publication: ["发布", "Publication"],
  tool: ["工具调用", "Tool calls"]
};
const kindName = (kind: string) => (KINDS[kind] ? aiText(...KINDS[kind]) : kind);
/** One operation: what it was for, then who did it when that isn't clear from the purpose */
const operationName = ({ kind, role }: { kind: string; role?: string }) => {
  if (!role) return kindName(kind);
  const by = { judge: aiText("评测机", "judge"), generation: aiText("模型", "model") }[kind] || kindName(kind);
  return `${stepText(role)} · ${by}`;
};

const reuseName = (reuse: string) =>
  ({
    build: aiText("复用编译结果", "build reused"),
    receipt: aiText("复用验证记录", "verification reused"),
    resumed: aiText("继续已有的回答", "resumed an earlier answer"),
    "collected-again": aiText("重新收集结果", "result collected again"),
    recovered: aiText("恢复运行", "recovered")
  })[reuse] || reuse;

/** Counts and times by kind of work; what wasn't recorded is left out rather than shown as 0. */
function Work({
  measurements: { counters, durationsMs },
  title,
  kinds,
  extra = []
}: {
  measurements: AiMeasurementsData;
  title: string;
  kinds: string[];
  extra?: [label: string, value: string | null][];
}) {
  const rows: [string, string][] = kinds
    .filter(kind => counters[kind] != null || durationsMs[kind] != null)
    .map(kind => {
      const failed = counters[`${kind}Failed`];
      return [
        kindName(kind),
        [
          counters[kind] != null && number(counters[kind]),
          durationsMs[kind] >= 1 && durationText(durationsMs[kind]),
          counters[`${kind}Bytes`] != null && formatFileSize(counters[`${kind}Bytes`], 1),
          failed > 0 && aiText(`失败 ${number(failed)}`, `${number(failed)} failed`)
        ]
          .filter(Boolean)
          .join(" · ")
      ];
    });
  const facts = [...rows, ...extra.filter(([, value]) => value != null)];
  if (!facts.length) return null;
  return (
    <>
      <Header as="h4">{title}</Header>
      <dl className={`${style.facts} ${style.shortFacts}`}>
        {facts.map(([label, value]) => (
          <React.Fragment key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </React.Fragment>
        ))}
      </dl>
    </>
  );
}

const Omitted: React.FC<{ count: number }> = ({ count }) =>
  count > 0 ? (
    <p className={style.notes}>
      {aiText(`此处省略了 ${number(count)} 条记录。`, `${number(count)} records are left out here.`)}
    </p>
  ) : null;

function SpanItem({ span, ids }: { span: Span; ids?: boolean }) {
  return (
    <li>
      {operationName(span)} · <Duration ms={span.durationMs} />
      {span.outcome === "error" && ` · ${aiText("失败", "failed")}`}
      {span.reuse && ` · ${reuseName(span.reuse)}`}
      {ids && (
        <span className={style.notes}>
          {` · ${formatDateTime(span.startedAt)[1]} · ${aiText("运行次数", "attempt")} ${span.attempt} · `}
          <code>{span.attemptId}</code>
        </span>
      )}
    </li>
  );
}

function Milestones({ measurements, job }: { measurements: AiMeasurementsData; job: AiJobSummary }) {
  const running = job.state === "queued" || job.state === "running";
  // Older servers don't tell when the job was created
  const start = Date.parse(job.createdAt);
  const expected = (key: string) => running && job.action === "testdata" && EXPECTED.includes(key);
  const shown = MILESTONES.filter(([key]) => measurements.milestones[key] || expected(key));
  // Announced once each: a poll that brings nothing new stays silent
  const reached = MILESTONES.filter(([key]) => measurements.milestones[key]);
  const known = useRef<string>(null);
  const signature = reached.map(([key]) => key).join();
  useEffect(() => {
    if (known.current != null) {
      const before = known.current.split(",");
      const fresh = reached.filter(([key]) => !before.includes(key)).pop();
      if (fresh) announce(aiText(`新进展：${fresh[1]}`, `Milestone reached: ${fresh[2]}`));
    }
    known.current = signature;
  }, [signature]);
  if (!shown.length) return null;
  return (
    <div>
      <Header as="h4">{aiText("里程碑", "Milestones")}</Header>
      <ol className={style.milestones}>
        {shown.map(([key, zh, en]) => {
          const at = measurements.milestones[key];
          return (
            <li key={key} data-reached={at ? "true" : "false"}>
              {aiText(zh, en)}
              <span className={style.notes}>
                {" · "}
                {at ? (
                  <>
                    <time dateTime={at}>{formatDateTime(at)[1]}</time>
                    {Number.isFinite(start) && ` · +${durationText(Math.max(0, Date.parse(at) - start))}`}
                  </>
                ) : (
                  aiText("尚未完成", "Pending")
                )}
              </span>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

/** Model and search use: a call whose provider reported nothing leaves a total unknown, never lower. */
function Accounting({ accounting }: { accounting: AiMeasurementsData["accounting"] }) {
  const { requests, covered, input, output } = accounting;
  if (!requests) return null;
  const count = (value: number | null) => (value == null ? unknown() : number(value));
  const parts = [accounting.uncached, accounting.read, accounting.write];
  return (
    <>
      <dt>{aiText("Token", "Tokens")}</dt>
      <dd>
        {aiText(`输入 ${count(input)}，输出 ${count(output)}`, `${count(input)} input, ${count(output)} output`)}
        {parts.some(part => part != null) &&
          aiText(
            `；输入中未缓存 ${count(parts[0])}、读取缓存 ${count(parts[1])}、写入缓存 ${count(parts[2])}`,
            `; of the input ${count(parts[0])} uncached, ${count(parts[1])} cache reads, ${count(parts[2])} cache writes`
          )}
        {accounting.reasoning != null &&
          aiText(
            `；输出中推理 ${count(accounting.reasoning)}`,
            `; of the output ${count(accounting.reasoning)} for reasoning`
          )}
      </dd>
      <dt>{aiText("费用", "Cost")}</dt>
      <dd>
        {accounting.cost == null
          ? aiText("用量或价格缺失，无法计算。", "Missing usage or prices prevent a total.")
          : costText(accounting.cost, accounting.currency)}
        {accounting.priceTableVersion &&
          aiText(`（价格表 ${accounting.priceTableVersion}）`, ` (price table of ${accounting.priceTableVersion})`)}
      </dd>
      <dt>{aiText("用量报告", "Usage reports")}</dt>
      <dd>
        {aiText(
          `${number(requests)} 个请求中有 ${number(covered)} 个报告了完整用量`,
          `${number(covered)} of ${number(requests)} calls reported their full usage`
        )}
        {accounting.truncated && aiText("（较早的记录已省略）", " (older records left out)")}
      </dd>
    </>
  );
}

/**
 * Where a job's time and cost went: the operations that decided how long it ran, milestones, model use and, on demand,
 * every recorded operation. Jobs without these records keep the older usage table.
 */
export const AiMeasurements: React.FC<{
  job: AiJobSummary;
  measurements?: AiMeasurementsData | null;
  metrics?: AiJobMetricsData | null;
  onDetails: (open: boolean) => void;
}> = ({ job, measurements, metrics, onDetails }) => {
  if (!measurements) return metrics ? <AiJobMetrics metrics={metrics} /> : null;
  const m = measurements;
  const running = job.state === "queued" || job.state === "running";
  return (
    <section className={style.detailSection}>
      <Header as="h3">{aiText("耗时与用量", "Timing and usage")}</Header>
      {!m.complete && (
        <p className={style.notes}>
          {running
            ? aiText("运行中，部分记录尚未写入。", "Work is in progress. Some measurements have yet to arrive.")
            : aiText("部分记录缺失，以下数据可能不完整。", "Some records are missing. The figures may be incomplete.")}
        </p>
      )}
      <div className={style.measurements}>
        <dl className={style.facts}>
          <dt>{aiText("运行时间", "Running time")}</dt>
          <dd>
            <Duration ms={m.wallMs} />
            {m.criticalPathMs != null && m.unattributedMs != null && (
              <>
                {aiText("，其中计时的操作 ", ", ")}
                <Duration ms={m.criticalPathMs} />
                {aiText("、其他时间 ", " in measured operations and ")}
                <Duration ms={m.unattributedMs} />
                {aiText("", " elsewhere")}
              </>
            )}
          </dd>
          {m.slowest && (
            <>
              <dt>{aiText("最耗时的操作", "Slowest operation")}</dt>
              <dd>
                {operationName(m.slowest)} · <Duration ms={m.slowest.durationMs} />
              </dd>
            </>
          )}
          <dt>{aiText("服务时间总和", "Total service time")}</dt>
          <dd>
            <Duration ms={m.serviceMs} />
            <span className={style.notes}>
              {aiText(
                "（并行操作分别计时，总和可能超过运行时间）",
                " (operations that overlap are each counted, so this can exceed the running time)"
              )}
            </span>
          </dd>
          {m.reviewWaitMs != null && (
            <>
              <dt>{aiText("审核等待时间", "Time awaiting review")}</dt>
              <dd>
                <Duration ms={m.reviewWaitMs} />
              </dd>
            </>
          )}
          <Accounting accounting={m.accounting} />
          {m.pendingInvalidations > 0 && (
            <>
              <dt>{aiText("等待刷新缓存", "Pending cache invalidations")}</dt>
              <dd>{number(m.pendingInvalidations)}</dd>
            </>
          )}
        </dl>
        <Milestones key={job.id} measurements={m} job={job} />
      </div>
      <details
        className={style.measurementDetails}
        onToggle={e => e.target === e.currentTarget && onDetails(e.currentTarget.open)}
      >
        <summary>{aiText("查看操作明细", "View operation details")}</summary>
        <Work
          measurements={m}
          title={aiText("模型与搜索", "Model and search")}
          kinds={["generation", "poll", "searchCall", "searchSetup", "providerAdmission", "backoff"]}
          extra={[[aiText("重试", "Retries"), m.counters.retries == null ? null : number(m.counters.retries)]]}
        />
        <Work
          measurements={m}
          title={aiText("评测", "Judging")}
          kinds={[
            "compile",
            "jobQueue",
            "remoteQueue",
            "judgeQueue",
            "judgeSlot",
            "preparation",
            "materialize",
            "freshBuild",
            "reusedBuild",
            "sandboxStart",
            "checker",
            "validation",
            "differential",
            "distinctInput",
            "receiptHit",
            "confirmation"
          ]}
          extra={[
            [aiText("CPU 时间", "CPU time"), m.counters.cpuMs == null ? null : durationText(m.counters.cpuMs)],
            [
              aiText("峰值内存", "Peak memory"),
              m.counters.peakMemoryBytes == null ? null : formatFileSize(m.counters.peakMemoryBytes, 1)
            ]
          ]}
        />
        <Work
          measurements={m}
          title={aiText("存储与数据库", "Storage and database")}
          kinds={["checkpoint", "upload", "download", "copy", "readback", "listing"]}
          extra={[
            [
              aiText("检查点累计大小", "Checkpoints, total size"),
              m.counters.stateBytes == null ? null : formatFileSize(m.counters.stateBytes, 1)
            ],
            [
              aiText("SQL 语句数", "SQL statements"),
              m.counters.statements == null ? null : number(m.counters.statements)
            ]
          ]}
        />
        {m.criticalPath ? (
          <>
            {m.criticalPath.length > 0 && (
              <>
                <Header as="h4">
                  {aiText("决定运行时间的操作（关键路径）", "Operations that decided the running time (critical path)")}
                </Header>
                <ol className={style.runList}>
                  {m.criticalPath.map(item => (
                    <li key={item.id}>
                      {operationName(item)} · <Duration ms={item.durationMs} />
                    </li>
                  ))}
                </ol>
              </>
            )}
            <Omitted count={m.pathOmitted} />
            {m.operations?.length > 0 && (
              <>
                <Header as="h4">{kindName("judge")}</Header>
                <ul className={style.runList}>
                  {m.operations.map(span => (
                    <SpanItem key={span.id} span={span} />
                  ))}
                </ul>
              </>
            )}
            <Omitted count={m.operationsOmitted} />
            {m.spans?.length > 0 && (
              <details className={style.measurementDetails}>
                <summary>{aiText("查看运行标识和计时记录", "View attempt IDs and timings")}</summary>
                <ul className={style.runList}>
                  {m.spans.map(span => (
                    <SpanItem key={span.id} span={span} ids />
                  ))}
                </ul>
                <Omitted count={m.spansOmitted} />
              </details>
            )}
          </>
        ) : (
          <p className={style.notes}>{aiText("正在读取操作记录…", "Loading the recorded operations…")}</p>
        )}
        {metrics && <AiJobMetrics metrics={metrics} />}
        <p className={style.notes}>
          {aiText(
            `记录保留 ${m.retentionDays} 天。仅统计保留的记录，实际账单以服务商为准。`,
            `Records are kept for ${m.retentionDays} days. Totals cover retained records; the provider's bill is what counts.`
          )}
        </p>
      </details>
    </section>
  );
};
