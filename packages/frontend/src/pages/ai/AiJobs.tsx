import React, { useEffect, useRef, useState } from "react";
import { Button, Header, Message } from "semantic-ui-react";
import { observer } from "mobx-react";
import { Link } from "@/utils/hooks";
import {
  aiCall,
  aiText,
  actionName,
  attentionText,
  AiJobSection,
  AiJobSummary,
  AiJobSummaryResponse,
  stageKindName,
  stepText
} from "./api";
import { announce } from "@/utils/announce";
import { appState } from "@/appState";
import { newestRevisions, useAiPoll } from "./useAiPoll";
import { JobPages, readAgain, withLoadedMeanwhile, withPage } from "./jobPages";
import style from "./Ai.module.less";
import { AiRetryPreview } from "./AiRetryPreview";
import { publicationText } from "./AiPublication";

const SECTIONS: AiJobSection[] = ["attention", "active", "history"];

export const elapsedText = (ms: number | null) => {
  if (ms == null || ms < 0) return "";
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return aiText(`${seconds} 秒`, `${seconds}s`);
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return aiText(`${minutes} 分 ${seconds % 60} 秒`, `${minutes}m ${seconds % 60}s`);
  return aiText(`${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`, `${Math.floor(minutes / 60)}h ${minutes % 60}m`);
};

export function problemLabel(problem: AiJobSummary["problem"]) {
  if (!problem) return null;
  const href = problem.displayId != null ? `/p/${problem.displayId}` : `/p/id/${problem.id}`;
  const label =
    problem.displayId != null
      ? `#${problem.displayId}${problem.title ? ` ${problem.title}` : ""}`
      : `${aiText("题目", "Problem")} P${problem.id}${problem.title ? ` ${problem.title}` : ""}`;
  return <Link href={href}>{label}</Link>;
}

interface Section extends JobPages {
  total: number;
  receivedAt: number;
}

const emptySection = (): Section => ({ jobs: [], nextCursor: null, total: 0, receivedAt: 0 });

interface AiJobsProps {
  problemId?: number;
  refreshKey?: number;
  /** A job that was seen running has completed */
  onCompleted?: (job: AiJobSummary) => void;
  heading?: string;
}

/**
 * Compact AI job rows (review Part V, R7): jobs that need their owner and running jobs are asked for separately from
 * the job history, so a long history can't hide them. Each row links to its details page. The first page of each
 * section is polled; older jobs are loaded below it, as far as the owner asks.
 */
export const AiJobList = observer(function AiJobList({ problemId, refreshKey = 0, onCompleted, heading }: AiJobsProps) {
  const [sections, setSections] = useState<Record<AiJobSection, Section>>(() => ({
      attention: emptySection(),
      active: emptySection(),
      history: emptySection()
    })),
    [paused, setPaused] = useState(false),
    [error, setError] = useState(""),
    [onlyAttention, setOnlyAttention] = useState(false),
    [loadingOlder, setLoadingOlder] = useState<AiJobSection>(null),
    [changing, setChanging] = useState<string>(null),
    [now, setNow] = useState(Date.now());
  const sectionsRef = useRef(sections);
  sectionsRef.current = sections;
  const versions = useRef<Partial<Record<AiJobSection, string>>>({});
  const known = useRef(new Map<string, AiJobSummary>());
  const running = useRef(new Set<string>());
  const onCompletedRef = useRef(onCompleted);
  onCompletedRef.current = onCompleted;

  const request = (section: AiJobSection, fields: Record<string, unknown>, signal?: AbortSignal) =>
    aiCall<AiJobSummaryResponse>(
      "jobsSummary",
      { section, ...(problemId ? { problemId } : {}), ...fields },
      signal ? { signal } : {}
    );
  const requestPage = async (section: AiJobSection, cursor: string, limit: number, signal?: AbortSignal) => {
    const page = await request(section, { cursor, limit }, signal);
    // Only a request that names a version can be answered with "unchanged"
    if (page.unchanged !== false) throw new Error(aiText("请求失败。", "The request failed."));
    return page;
  };

  const poll = useAiPoll(
    async signal => {
      try {
        const replies = await Promise.all(
          SECTIONS.map(section =>
            request(
              section,
              {
                limit: section === "history" ? (problemId ? 3 : 10) : 100,
                ...(versions.current[section] ? { ifVersion: versions.current[section] } : {})
              },
              signal
            )
          )
        );
        if (signal.aborted) return;
        const changes = await Promise.all(
          replies.flatMap((reply, i) =>
            reply.unchanged === true
              ? []
              : [
                  (async () => {
                    const section = SECTIONS[i];
                    const read = await readAgain(
                      reply,
                      () => sectionsRef.current[section].jobs,
                      (cursor, limit) => requestPage(section, cursor, limit, signal)
                    );
                    return { section, reply, read };
                  })()
                ]
          )
        );
        if (signal.aborted) return;
        const receivedAt = Date.now();
        for (const { section, reply, read } of changes) {
          versions.current[section] = reply.version;
          read.jobs = newestRevisions(known.current, read.jobs);
          setPaused(reply.paused === true);
          for (const job of read.jobs) {
            if (job.state === "queued" || job.state === "running") running.current.add(job.id);
            else if (job.state === "completed" && running.current.delete(job.id)) onCompletedRef.current?.(job);
          }
        }
        // All sections at once: a job that moved between them is in one of them at any time
        if (changes.length)
          setSections(previous => {
            const next = { ...previous };
            for (const { section, reply, read } of changes)
              next[section] = { ...withLoadedMeanwhile(read, previous[section]), total: reply.total, receivedAt };
            return next;
          });
        setError("");
      } catch (e) {
        if (!signal.aborted) setError(e.message);
      }
    },
    [problemId, refreshKey]
  );

  const active = sections.active.jobs,
    attention = sections.attention.jobs;
  const attentionTotal = Math.max(sections.attention.total, attention.length);
  // Elapsed stage time advances between unchanged replies
  useEffect(() => {
    if (!active.length) return undefined;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active.length > 0]);

  // The last job that needed its owner is done: nothing is left to filter, so the rest of the jobs show again
  const filtered = onlyAttention && attention.length > 0;
  useEffect(() => {
    if (!onlyAttention || filtered) return;
    setOnlyAttention(false);
    announce(
      aiText(
        "没有需要你处理的任务了，已显示全部任务。",
        "No jobs need your attention any more. All jobs are shown again."
      )
    );
  }, [onlyAttention, filtered]);

  // Older jobs appear below the button, which goes away after the last of them: the focus moves to the first new one
  const container = useRef<HTMLDivElement>(null);
  const focusJob = useRef<string>(null);
  useEffect(() => {
    const id = focusJob.current;
    if (!id) return;
    focusJob.current = null;
    const rows = container.current?.querySelectorAll<HTMLElement>("[data-job]") || [];
    [...rows]
      .find(row => row.dataset.job === id)
      ?.querySelector("a")
      ?.focus();
  }, [sections]);

  const showOlder = async (section: AiJobSection) => {
    if (loadingOlder) return;
    setLoadingOlder(section);
    setError("");
    try {
      for (;;) {
        const cursor = sectionsRef.current[section].nextCursor;
        if (!cursor) break;
        const page = await requestPage(section, cursor, problemId ? 10 : 20);
        // A poll moved the end of the list meanwhile: what comes after it has another cursor
        if (sectionsRef.current[section].nextCursor !== cursor) continue;
        const jobs = newestRevisions(known.current, page.jobs);
        focusJob.current = jobs[0]?.id || null;
        setSections(previous => ({
          ...previous,
          [section]: { ...previous[section], ...withPage(previous[section], { ...page, jobs }) }
        }));
        break;
      }
    } catch (e) {
      setError(e.message);
    } finally {
      setLoadingOlder(null);
    }
  };

  const [retrying, setRetrying] = useState<string>(null);
  const change = async (method: "cancel" | "retry", id: string) => {
    setChanging(id);
    setError("");
    try {
      await aiCall(method, { id });
      poll();
    } catch (e) {
      setError(e.message);
    } finally {
      setChanging(null);
    }
  };

  // Each job is listed once, with its newest state: a running job that also needs attention, with its reason, and a job
  // that moved to another section between the replies
  const listed = new Set<string>();
  const rowsOf = (section: AiJobSection) =>
    sections[section].jobs
      .filter(job => !listed.has(job.id) && listed.add(job.id))
      .map(job => ({ job: known.current.get(job.id) || job, receivedAt: sections[section].receivedAt }));
  const attentionRows = rowsOf("attention"),
    otherRows = [...rowsOf("active"), ...rowsOf("history")];
  // Running jobs come before the history, so theirs are loaded first
  const olderSection = SECTIONS.find(section => section !== "attention" && sections[section].nextCursor);

  const jobRow = ({ job, receivedAt }: (typeof attentionRows)[0]) => {
    const isActive = job.state === "queued" || job.state === "running";
    const elapsed =
      job.stage.elapsedMs == null ? null : job.stage.elapsedMs + (isActive ? Math.max(0, now - receivedAt) : 0);
    return (
      <li className={style.jobRow} key={job.id} data-job={job.id}>
        <div className={style.jobRowMain}>
          <Link href={`/ai/jobs/${job.id}`}>
            <strong>{actionName(job.action)}</strong>
          </Link>
          {job.problem && <span className={style.jobRowProblem}>{problemLabel(job.problem)}</span>}
          <span className={style.jobState} data-state={job.state}>
            {actionName(job.state)}
          </span>
        </div>
        {(isActive || job.state === "failed") && (
          <div className={style.jobRowStage}>
            {stageKindName(job.stage.kind)}
            {job.stage.step && job.stage.step !== job.stage.kind && ` · ${stepText(job.stage.step)}`}
            {elapsed != null && ` · ${elapsedText(elapsed)}`}
          </div>
        )}
        {job.action === "import" &&
          job.state === "failed" &&
          job.problem &&
          job.problem.displayId == null &&
          job.stage.step?.startsWith("testdata") &&
          job.publication?.state === "none" && (
            <div className={style.jobRowStage}>
              <Link href={`/p/id/${job.problem.id}`}>{aiText("打开私有草稿", "Open private draft")}</Link>
              {" · "}
              {aiText("测试数据受阻，尚未启用", "Test data blocked. No activation.")}
            </div>
          )}
        {publicationText(job.publication) && (
          <div className={style.jobRowStage}>
            {aiText("生成的测试数据：", "Generated test data: ")}
            {publicationText(job.publication)}
          </div>
        )}
        {job.attention && (
          <div className={style.jobRowAttention} role="status">
            {attentionText(job.attention)}
          </div>
        )}
        <div className={style.jobRowActions}>
          {job.relevantAction.kind === "cancel" && (
            <Button size="mini" type="button" disabled={changing === job.id} onClick={() => change("cancel", job.id)}>
              {aiText("取消", "Cancel")}
            </Button>
          )}
          {job.relevantAction.kind === "retry" && (
            <Button size="mini" type="button" disabled={changing === job.id} onClick={() => setRetrying(job.id)}>
              {aiText("从失败步骤重试", "Retry failed step")}
            </Button>
          )}
          <Link href={`/ai/jobs/${job.id}`} className={style.jobRowDetails}>
            {job.attention || job.relevantAction.kind === "details"
              ? aiText("查看原因与选项", "Reason and options")
              : aiText("详情", "Details")}
          </Link>
        </div>
      </li>
    );
  };

  const retryDialog = retrying && (
    <AiRetryPreview
      jobId={retrying}
      body={{}}
      onCancel={() => setRetrying(null)}
      onConfirm={() => {
        const id = retrying;
        setRetrying(null);
        change("retry", id);
      }}
    />
  );
  return (
    <div ref={container}>
      {retryDialog}
      {error && <Message negative>{error}</Message>}
      {paused && active.length > 0 && (
        <Message warning>
          {aiText(
            "站点管理员已暂停 AI。排队中的任务会在恢复后从中断处继续。",
            "AI is paused by the site administrator. Queued jobs continue from where they stopped when it's resumed."
          )}
        </Message>
      )}
      {heading && attentionRows.length + otherRows.length > 0 && (
        <Header as="h2" className={style.jobsHeading}>
          {heading}
        </Header>
      )}
      {!problemId && attention.length > 0 && (
        <Message info size="small" className={style.inbox}>
          {aiText(
            `${attentionTotal} 个任务需要你处理。`,
            `${attentionTotal} ${attentionTotal === 1 ? "job needs" : "jobs need"} your attention.`
          )}{" "}
          <Button size="mini" type="button" basic onClick={() => setOnlyAttention(!onlyAttention)}>
            {filtered ? aiText("显示全部任务", "Show all jobs") : aiText("只显示这些任务", "Show only these")}
          </Button>
        </Message>
      )}
      {attentionRows.length > 0 && <ul className={style.jobRows}>{attentionRows.map(jobRow)}</ul>}
      {sections.attention.nextCursor && (
        <Button
          size="mini"
          type="button"
          basic
          className={style.moreJobs}
          loading={loadingOlder === "attention"}
          onClick={() => showOlder("attention")}
        >
          {aiText("显示更早的需要处理的任务", "Show older jobs that need your attention")}
        </Button>
      )}
      {!filtered && otherRows.length > 0 && <ul className={style.jobRows}>{otherRows.map(jobRow)}</ul>}
      {!filtered && olderSection && (
        <Button
          size="mini"
          type="button"
          basic
          className={style.moreJobs}
          loading={loadingOlder === olderSection}
          onClick={() => showOlder(olderSection)}
        >
          {aiText("显示更早的任务", "Show older jobs")}
        </Button>
      )}
    </div>
  );
});

// Another account's jobs, or another problem's, start again
export default observer(function AiJobs(props: AiJobsProps) {
  return <AiJobList key={`${appState.currentUser?.id}:${props.problemId}`} {...props} />;
});
