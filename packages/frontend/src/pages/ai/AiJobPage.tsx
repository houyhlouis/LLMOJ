import React, { useEffect, useRef, useState } from "react";
import { Button, Header, Message } from "semantic-ui-react";
import { observer } from "mobx-react";

import { appState } from "@/appState";
import { defineRoute } from "@/AppRouter";
import { Link, useSessionState } from "@/utils/hooks";
import formatDateTime from "@/utils/formatDateTime";
import { actionName, aiCall, aiError, aiText, attentionText, AiJobDetail, stageKindName, stepText } from "./api";
import { elapsedText, problemLabel } from "./AiJobs";
import AiAllocationReview from "./AiAllocationReview";
import { AiAuthoringStatus } from "./AiAuthoringStatus";
import AiBlocking from "./AiBlocking";
import { AiCandidatePanel } from "./AiCandidatePanel";
import AiCoverage from "./AiCoverage";
import AiEvidence from "./AiEvidence";
import AiFailureDetails from "./AiFailureDetails";
import JobDecision, { AiJobChoice } from "./AiJobDecision";
import { ProviderCancellations, Timeline } from "./AiJobHistory";
import { AiJobMetrics } from "./AiJobMetrics";
import { ChecksPanel, Disclosure, FilesPanel, JobBudget, ReceiptsPanel, StopFacts, useJobPart } from "./AiJobPanels";
import JobProgress, { awaitsReview } from "./AiJobProgress";
import AiJobResults from "./AiJobResults";
import AiJobTechnical from "./AiJobTechnical";
import { AiMeasurements } from "./AiMeasurements";
import AiPlanIssues from "./AiPlanIssues";
import AiRepairs from "./AiRepairs";
import { AiRetryPreview } from "./AiRetryPreview";
import AiScoringReview, { AiJudgingSummary, AiRunSummary } from "./AiScoringReview";
import { SolutionChanges, SolutionChecks, SolutionOutcome, SolutionResources } from "./AiSolution";
import AiVerification from "./AiVerification";
import AiTranslationSuggestions from "./AiTranslationSuggestions";
import AiTutorialBinding from "./AiTutorialBinding";
import AiWorkflow from "./AiWorkflow";
import { AiJobStatus, readJobVerification, readVerificationReport } from "./jobClient";
import { judgeName } from "./urlImport";
import { useJobFeed } from "./jobFeed";
import { useAiPoll } from "./useAiPoll";
import style from "./Ai.module.less";

const isActive = (state: string) => state === "queued" || state === "running";

/** Why the job stopped or waits, as its own record tells it */
function BlockingReason({ detail }: { detail: AiJobDetail }) {
  const reason = detail.blockingReason;
  if (reason?.data) return <AiBlocking reason={reason.data} />;
  if (reason)
    return (
      <Message warning>
        <Message.Header>{attentionText(reason)}</Message.Header>
        {reason.message !== attentionText(reason) && <p>{reason.message}</p>}
      </Message>
    );
  return detail.summary.state === "failed" && detail.errorCode ? (
    <p className={style.jobError}>{aiError(detail.errorCode)}</p>
  ) : null;
}

/** What the job prepared, apart from what judges submissions now: checked data isn't in use until it's activated */
function JobOutcome({ job }: { job: AiJobStatus }) {
  const { state, activated } = job.publication;
  const { qualified, generated } = job.counters;
  const over = !isActive(job.status);
  const use = {
    none: over && (qualified || generated) ? aiText("尚未启用", "Not active") : "",
    pending: aiText("等待确认，尚未启用", "Awaiting review. Not active."),
    active:
      activated == null
        ? aiText("启用状态未知", "Activation unknown")
        : aiText(`正在使用 ${activated} 个测试点`, `Cases in use ${activated}`),
    stale: aiText("题目已变更", "Problem changed"),
    superseded: aiText("已被替换", "Replaced"),
    discarded: aiText("已放弃", "Discarded"),
    expired: aiText("已过期", "Expired"),
    unknown: aiText("启用状态未知", "Activation unknown")
  }[state];
  if (!use) return null;
  return (
    <p className={style.jobOutcome} data-state={state}>
      {state !== "active" && (qualified || generated) > 0 && (
        <span>
          {qualified
            ? aiText(`已检查 ${qualified} 个测试点`, `Cases checked ${qualified}`)
            : aiText(`已生成 ${generated} 个测试点`, `Cases generated ${generated}`)}
        </span>
      )}
      <strong>{use}</strong>
    </p>
  );
}

/** How often something went wrong on the way, where it did */
function Setbacks({ counters }: { counters: AiJobDetail["counters"] }) {
  const lines = (
    [
      [counters.failedProviderRequests, aiText("次服务请求失败", "failed provider requests")],
      [counters.initialPlanRejections, aiText("次初始测试方案被拒绝", "rejected initial plans")],
      [counters.rejectedPlans, aiText("次质量方案被拒绝", "rejected quality plans")],
      [counters.invalidCandidates, aiText("个无效的错误解法", "invalid incorrect solutions")],
      [counters.failedQualifications, aiText("次检查未通过", "failed checks")]
    ] as [number, string][]
  )
    .filter(([count]) => count > 0)
    .map(([count, name]) => `${count} ${name}`);
  return lines.length > 0 && <p className={style.notes}>{lines.join(" · ")}</p>;
}

const SECTIONS = ["checks", "files", "usage", "technical"] as const;
type Section = (typeof SECTIONS)[number];

/**
 * One AI job: what it does now and what its author has to decide come first, then what it made. How it was checked,
 * what it keeps and what it used are read when they're asked for.
 */
const AiJobPage = observer(function AiJobPage({ id }: { id: string }) {
  const [detail, setDetail] = useSessionState<AiJobDetail>(),
    // An administrator without access to the problem gets only the job's usage
    [usageOnly, setUsageOnly] = useSessionState<Pick<AiJobDetail, "metrics">>(),
    [error, setError] = useState(""),
    [pollError, setPollError] = useState(""),
    [busy, setBusy] = useState(false),
    [choice, setChoice] = useState<AiJobChoice>(null),
    [retryRequest, setRetryRequest] = useState<Record<string, unknown>>(null),
    [open, setOpen] = useState<Partial<Record<Section, boolean>>>({});
  const withheld = !!detail?.testDataWithheld;
  const feed = useJobFeed(id, !!detail && !withheld);
  const job = feed.status;

  const revision = useRef(0),
    // Every recorded operation, only while its list is open
    withSpans = useRef(false),
    // The next request reads everything, whatever one that is already under way answers
    readAll = useRef(false),
    settled = useRef(0);
  const usesDetail = open.checks || open.usage || open.technical;
  // Work on a solution is told in one report, once there is a result, and earlier only to whoever opens a section of it
  const solution = job?.solution;
  const report = useJobPart(
    solution ? job : null,
    readJobVerification,
    !!solution && (!isActive(job.status) || !!open.checks || !!open.files || !!open.usage)
  );
  // Data and helper programs that sessions of their own have made and checked: also told in one report
  const verified = !!job && !solution && job.engine === "hybrid";
  const verification = useJobPart(verified ? job : null, readVerificationReport);
  // The job's progress comes from the feed. The rest of its record is read again when it matters: see below.
  const poll = useAiPoll(
    async signal => {
      const all = readAll.current;
      readAll.current = false;
      try {
        const reply = await aiCall<AiJobDetail | { unchanged: true; id: string; revision: number }>(
          "jobDetail",
          {
            id,
            ...(revision.current && !all ? { ifRevision: revision.current } : {}),
            ...(withSpans.current ? { includeSpans: true } : {})
          },
          { signal }
        );
        // An older reply never replaces a newer one
        if (signal.aborted) return;
        setPollError("");
        if (reply.unchanged === true || reply.revision < revision.current) return;
        revision.current = reply.revision;
        const content = !!(reply as AiJobDetail).summary;
        setUsageOnly(content ? null : { metrics: (reply as AiJobDetail).metrics });
        if (!content) return setDetail(null);
        // The last measurements are written just after a job ends, without a new revision: read it once more
        const ended = !isActive((reply as AiJobDetail).summary.state);
        if (ended && settled.current !== reply.revision) {
          settled.current = reply.revision;
          readAll.current = true;
        }
        // The rest is there again as soon as the access is, which doesn't make a new revision
        if ((reply as AiJobDetail).testDataWithheld) readAll.current = true;
        setDetail(reply as AiJobDetail);
      } catch (e) {
        if (signal.aborted) return;
        if (all) readAll.current = true;
        setPollError(e.message);
        // What an account may no longer see leaves the page at once, and is read in full if access returns
        if (["PERMISSION_DENIED", "NO_SUCH_JOB"].includes(e.code)) {
          revision.current = 0;
          setDetail(null);
          setUsageOnly(null);
        }
      }
    },
    [id, appState.token],
    !job ? 3000 : usesDetail && isActive(job.status) ? 10000 : null
  );
  const readDetail = () => {
    readAll.current = true;
    poll();
  };
  const refresh = () => {
    readDetail();
    feed.refresh();
  };
  // Another state, attempt or use of the data can bring something to decide, and an open section shows the newest
  const followed = useRef(false);
  useEffect(() => {
    // The feed's first state comes right after the record, and mostly tells the same
    if (feed.denied || (job && (followed.current || job.revision > revision.current))) readDetail();
    followed.current = !!job;
  }, [job?.status, job?.phase === "review", job?.attempt, job?.publication.state, usesDetail, !!feed.denied]);
  useEffect(() => {
    setChoice(null);
    setRetryRequest(null);
    // Another account reads everything for itself
    revision.current = 0;
    settled.current = 0;
  }, [id, appState.token]);

  const act = async (method: string, body: object) => {
    setBusy(true);
    setError("");
    try {
      await aiCall(method, { id, ...body });
      refresh();
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };
  const exportDiagnostic = async () => {
    setBusy(true);
    setError("");
    try {
      const data = await aiCall("exportDiagnostic", { id });
      const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
      const a = document.createElement("a");
      a.href = url;
      a.download = `ai-job-${id}-diagnostics.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  const toggle = (section: Section) => (value: boolean) => setOpen(previous => ({ ...previous, [section]: value }));
  const checks = useRef<HTMLDivElement>(null);
  const viewChecks = () => {
    toggle("checks")(true);
    checks.current?.querySelector("summary").focus();
    checks.current?.scrollIntoView({ block: "start" });
  };

  const summary = detail?.summary,
    record = detail?.job;
  const loading = !usageOnly && !error && !pollError && !feed.denied && (!detail || (!withheld && !job));
  // A stopped job may still have a provider answer running in the background
  const remoteWork =
    summary &&
    !isActive(summary.state) &&
    detail.providerCancellation.generations.some(
      g =>
        (g.lifecycle === "pending" || g.lifecycle === "dispatching") &&
        !["confirmed", "not_needed", "unsupported"].includes(g.status)
    );
  const providers = detail && (
    <>
      <ProviderCancellations detail={detail} />
      {/* For a failed job, this would also give up its retries: that's a decision of its own, see JobDecision */}
      {remoteWork && summary.state === "failed" && (
        <p className={style.notes}>
          {aiText(
            "服务商可能仍在生成回答。选择“放弃重试”时会一并请求取消。",
            "The provider may still be working on an answer. “Stop retrying” also asks it to cancel."
          )}
        </p>
      )}
      {remoteWork && summary.state !== "failed" && (
        <Button size="small" type="button" disabled={busy} onClick={() => act("cancel", {})}>
          {summary.state === "cancelled"
            ? aiText("再次请求服务商取消", "Ask the provider to cancel again")
            : aiText("取消服务商仍在进行的回答", "Cancel the provider's unfinished answer")}
        </Button>
      )}
    </>
  );
  const translation = detail?.translationReview && summary.problem && (
    <AiTranslationSuggestions jobId={id} problem={summary.problem} review={detail.translationReview} />
  );
  const tutorial = record && (
    <AiTutorialBinding job={record} busy={busy} onCorrect={() => act("correctTutorial", {})} />
  );

  return (
    <div className={style.jobPage}>
      <p>
        <Link href="/ai/import">{aiText("← 我的 AI 任务", "← My AI jobs")}</Link>
      </p>
      {summary && !feed.denied && (
        <Header as="h1" size="large">
          {actionName(summary.action)}
          {summary.problem && <Header.Subheader>{problemLabel(summary.problem)}</Header.Subheader>}
        </Header>
      )}
      {detail?.importOrigin && !feed.denied && (
        <p className={style.notes}>
          {aiText("题面读取自 ", "Statement read from ")}
          <a href={detail.importOrigin.canonicalUrl} target="_blank" rel="noopener noreferrer">
            {judgeName(detail.importOrigin.judge)} {detail.importOrigin.problemKey}
          </a>
          {aiText("，", ", ")}
          {formatDateTime(detail.importOrigin.retrievedAt)}
        </p>
      )}
      {/* A problem that the job creates is there before the rest of the work, and stays when that fails */}
      {summary?.action === "import" && summary.problem && summary.problem.displayId == null && !feed.denied && (
        <p>
          <Button as={Link} size="small" href={`/p/id/${summary.problem.id}`}>
            {aiText("打开私有草稿", "Open private draft")}
          </Button>
        </p>
      )}
      {error && <Message negative role="alert" content={error} />}
      {feed.denied && (
        <Message negative role="alert" content={aiText("无法查看此任务。", "This job is unavailable.")} />
      )}
      {pollError && !feed.denied && (
        <Message negative>
          {pollError}
          {(detail || usageOnly) && ` ${aiText("当前显示上次读取的结果。", "Showing the last results read.")}`}
        </Message>
      )}
      {loading && <p role="status">{aiText("正在读取任务…", "Loading job…")}</p>}

      {usageOnly && (
        <>
          <Header as="h1" size="large">
            {aiText("AI 任务用量", "AI job usage")}
          </Header>
          <p>
            {aiText(
              "你没有查看该任务内容的权限，此处仅显示用量。",
              "You don't have access to this job's content, so only its usage is shown."
            )}
          </p>
          {usageOnly.metrics ? (
            <AiJobMetrics metrics={usageOnly.metrics} />
          ) : (
            <p>{aiText("没有用量记录。", "No usage was recorded.")}</p>
          )}
        </>
      )}

      {detail && withheld && (
        <>
          <p role="status">
            <span className={style.jobState} data-state={summary.state}>
              {actionName(summary.state)}
            </span>
            {isActive(summary.state) &&
              ` · ${stageKindName(summary.stage.kind)} · ${stepText(summary.stage.step)}${
                summary.stage.elapsedMs != null ? ` · ${elapsedText(summary.stage.elapsedMs)}` : ""
              }`}
          </p>
          <BlockingReason detail={detail} />
          <Message
            info
            content={aiText(
              "你没有读取此题测试数据的权限，因此这里不显示任务的数据、程序、检查结果和失败详情。",
              "You may not read this problem's test data, so the job's data, programs, checks and failure details aren't shown here."
            )}
          />
          {retryRequest && (
            <AiRetryPreview
              jobId={id}
              body={retryRequest}
              onCancel={() => setRetryRequest(null)}
              onConfirm={() => {
                setRetryRequest(null);
                act("retry", retryRequest);
              }}
            />
          )}
          {translation}
          <div className={style.jobPageActions}>
            {isActive(summary.state) && (
              <Button size="small" type="button" disabled={busy} onClick={() => act("cancel", {})}>
                {aiText("取消", "Cancel")}
              </Button>
            )}
            {summary.state === "failed" && (
              <Button size="small" type="button" disabled={busy} onClick={() => setRetryRequest({})}>
                {aiText("从失败步骤重试", "Retry failed step")}
              </Button>
            )}
          </div>
          {record && <AiJobResults job={record} warnings={detail.warnings} />}
          {tutorial}
          {providers}
          <Timeline detail={detail} />
        </>
      )}

      {detail && !withheld && job && (
        <>
          {feed.behind && (
            <p className={style.notes}>
              {aiText("正在重新连接，显示上次进度。", "Reconnecting. Showing the last progress.")}
            </p>
          )}
          <JobProgress job={job} counts={feed.counts} blocked={!!detail.blockingReason || !!detail.errorCode} />
          {feed.checking && feed.behind && <p role="status">{aiText("正在确认访问权限…", "Checking your access…")}</p>}
          <div className={feed.checking ? style.jobChecking : undefined}>
            {!isActive(job.status) && !solution?.result && <BlockingReason detail={detail} />}
            {!solution && <AiAuthoringStatus job={job} detail={detail} />}
            {solution && !isActive(job.status) && (
              <SolutionOutcome job={job} report={report} onViewChecks={viewChecks} />
            )}
            {job.status === "failed" && !awaitsReview(job) && !open.checks && !solution?.result && (
              <div className={style.jobPageActions}>
                <Button type="button" size="small" basic onClick={viewChecks}>
                  {aiText("查看检查结果", "View checks")}
                </Button>
              </div>
            )}
            {!solution && <JobOutcome job={job} />}
            {verified && <AiVerification job={job} part={verification} />}
            {job.cancellation && <StopFacts stop={job.cancellation} />}
            {!solution && (
              <AiCandidatePanel
                jobId={id}
                refreshKey={[job.status, job.publication.state, job.publication.activated].join()}
                onDecided={refresh}
              />
            )}
            {detail.allocationReview && (
              <AiAllocationReview
                detail={detail}
                busy={busy}
                onApprove={() => act("approveAllocation", { digest: detail.allocationReview.digest })}
              />
            )}
            {translation}
            {record?.result.scoringReview && job.status === "failed" && (
              <AiScoringReview review={record.result.scoringReview} />
            )}
            {detail.planIssues.length > 0 && !detail.blockingReason?.data && (
              <AiPlanIssues issues={detail.planIssues} rejections={detail.counters.rejectedPlans} />
            )}
            {record && (
              <AiRepairs
                job={record}
                busy={busy}
                onRetry={(mode, role) => setChoice({ retry: role ? { mode, role } : { mode } })}
              />
            )}
            {!detail.allocationReview && (
              <JobDecision
                job={job}
                choice={choice}
                scoringSeen={
                  record?.result.scoringReview
                    ? { revision: detail.revision, proposal: record.result.scoringReview.proposedDigest }
                    : null
                }
                disabled={busy}
                onChoose={setChoice}
                onDone={refresh}
                onReadAgain={readDetail}
              />
            )}

            {record && !solution && <AiJobResults job={record} warnings={detail.warnings} />}
            {tutorial}

            <div ref={checks}>
              <Disclosure title={aiText("检查结果", "Checks")} open={!!open.checks} onToggle={toggle("checks")}>
                {solution ? (
                  <SolutionChecks report={report} />
                ) : (
                  <ChecksPanel job={job}>
                    {record && (
                      <>
                        <AiCoverage result={record.result} />
                        <AiJudgingSummary result={record.result} />
                        <AiRunSummary result={record.result} />
                        <AiEvidence job={record} />
                        <AiFailureDetails job={record} />
                      </>
                    )}
                  </ChecksPanel>
                )}
              </Disclosure>
            </div>
            <Disclosure title={aiText("保留的文件", "Saved files")} open={!!open.files} onToggle={toggle("files")}>
              {solution && <SolutionChanges report={report} />}
              <FilesPanel job={job} />
            </Disclosure>
            <Disclosure
              title={aiText("用量和记录", "Usage and history")}
              open={!!open.usage}
              onToggle={toggle("usage")}
            >
              <JobBudget budget={job.budget} />
              {solution && <SolutionResources job={job} report={report} />}
              <Setbacks counters={detail.counters} />
              {detail.metrics && <AiJobMetrics metrics={detail.metrics} />}
              {providers}
              <Timeline detail={detail} />
            </Disclosure>
            <Disclosure
              title={aiText("技术信息", "Technical details")}
              open={!!open.technical}
              onToggle={toggle("technical")}
            >
              <p className={style.notes}>
                <code>{id}</code>
                {aiText(
                  ` · 第 ${job.attempt} 次尝试 · ${solution ? "自主求解" : job.engine} · 版本 ${job.revision} · 更新于 `,
                  ` · attempt ${job.attempt} · ${solution ? "autonomous solution development" : job.engine} · revision ${job.revision} · updated `
                )}
                {formatDateTime(job.updatedAt)[1]}
              </p>
              <AiJobTechnical detail={detail} />
              <ReceiptsPanel job={job} />
              <AiWorkflow technical={detail.technical} />
              <AiMeasurements
                job={summary}
                measurements={detail.measurements}
                metrics={detail.metrics}
                onDetails={value => {
                  withSpans.current = value;
                  if (value) readDetail();
                }}
              />
              {appState.currentUser?.isAdmin && (
                <Button size="small" type="button" basic disabled={busy} onClick={exportDiagnostic}>
                  {aiText("导出诊断信息", "Export diagnostics")}
                </Button>
              )}
            </Disclosure>
          </div>
        </>
      )}
    </div>
  );
});

export default defineRoute(async request => {
  const id = String(request.params.id);
  // Nothing of one job is shown for another
  return <AiJobPage key={id} id={id} />;
});
