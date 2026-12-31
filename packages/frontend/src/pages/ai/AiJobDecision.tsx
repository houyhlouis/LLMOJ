import React, { useEffect, useRef, useState } from "react";
import { Button, Message } from "semantic-ui-react";

import { appState } from "@/appState";
import { aiText } from "./api";
import { JOB_STATUS_ID, workName, workNames } from "./AiJobProgress";
import {
  AiJobError,
  AiJobStatus,
  AiRetryChoice,
  AiRetryPlan,
  cancelJob,
  confirmRetry,
  previewRetry,
  readJob
} from "./jobClient";
import style from "./Ai.module.less";

const changedText = () => aiText("任务已更新，请重新确认。", "The job changed. Review again.");
const checkingText = () => aiText("结果待确认，正在重新读取。", "Checking whether the action took effect.");
const isConflict = (error: unknown) =>
  error instanceof AiJobError && ["STALE_REVISION", "RETRY_PREVIEW_CHANGED"].includes(error.code);

/** A decision that opens in place, takes the focus, and gives it back */
function Confirmation({ title, onBack, children }: { title: string; onBack: () => void; children: React.ReactNode }) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    const opener = document.activeElement as HTMLElement;
    heading.current?.focus();
    return () => {
      // Unless something else has the focus since
      if (document.activeElement === document.body && opener?.isConnected) opener.focus();
    };
  }, []);
  return (
    <section
      className={style.confirmation}
      aria-label={title}
      onKeyDown={event => {
        if (event.key === "Escape") onBack();
      }}
    >
      <h2 ref={heading} tabIndex={-1}>
        {title}
      </h2>
      {children}
    </section>
  );
}

const retryName = ({ mode, role }: AiRetryChoice) =>
  ({
    continue: aiText("查看重试方案", "Review retry"),
    "validate-samples": aiText("重新检查样例", "Check samples again"),
    std: aiText("重写标程", "Rewrite reference solution"),
    "replace-scoring": aiText("确认新计分方式", "Approve new scoring"),
    regenerate: aiText("重新设计数据", "Redesign test data"),
    repair: aiText(`修复${workName(role || "")}`, `Repair ${workName(role || "")}`)
  })[mode];

const minutes = (seconds: number) => Math.max(1, Math.round(seconds / 60)).toLocaleString();

interface ScoringSeen {
  revision: number;
  /** The digest that names it */
  proposal: string;
}

/** What a retry keeps, repeats and may cost, before it starts */
function RetryConfirmation({
  job,
  choice,
  scoringSeen,
  onBack,
  onStarted,
  onReadAgain
}: {
  job: AiJobStatus;
  choice: AiRetryChoice;
  /** The proposed scoring that is on the page, if there is one, and of which revision of the job it is */
  scoringSeen: ScoringSeen | null;
  onBack: () => void;
  onStarted: () => void;
  onReadAgain: () => void;
}) {
  const [plan, setPlan] = useState<AiRetryPlan>(null),
    [agreed, setAgreed] = useState(false),
    [requireReview, setRequireReview] = useState(false),
    [busy, setBusy] = useState(false),
    [notice, setNotice] = useState(""),
    [error, setError] = useState(""),
    [attempt, setAttempt] = useState(0);
  const shown = useRef<number>(null);
  const { id, revision } = job;
  useEffect(() => {
    const controller = new AbortController();
    // What was shown and agreed to was for the job as it was
    if (shown.current != null && shown.current !== revision) setNotice(changedText());
    shown.current = revision;
    setPlan(null);
    setAgreed(false);
    setError("");
    previewRetry(id, { ...choice, ...(requireReview && { review: "required" as const }) }, controller.signal)
      .then(answer => {
        if (controller.signal.aborted) return;
        if (requireReview && (answer.choice.review !== "required" || answer.approval !== "review")) {
          setError(
            aiText("无法确认启用前审核，请刷新任务。", "Could not confirm review before activation. Refresh this job.")
          );
          return;
        }
        setPlan(answer);
      })
      .catch(e => {
        if (!controller.signal.aborted) setError(e.message);
      });
    return () => controller.abort();
  }, [id, choice.mode, choice.role, revision, attempt, requireReview, appState.token]);

  async function confirm() {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await confirmRetry(id, plan);
      onStarted();
    } catch (e) {
      if (isConflict(e)) {
        setNotice(changedText());
        setAttempt(value => value + 1);
      } else if (e instanceof AiJobError && e.unconfirmed) {
        // It may have started. If not, the same confirmation can be sent again, and is still the same retry.
        setNotice(checkingText());
        try {
          const current = await readJob(id, new AbortController().signal);
          if (current.unchanged === false && current.status !== "failed") return onStarted();
          setNotice("");
        } catch {
          // Still unknown, which the message says
        }
        setError(e.message);
      } else setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  // Nobody agrees to a change of the scoring that isn't in front of them
  const unseen =
    choice.mode === "replace-scoring" &&
    !!plan &&
    !(scoringSeen?.revision === plan.revision && scoringSeen.proposal === plan.proposedDigest);
  useEffect(() => {
    if (unseen) onReadAgain();
  }, [unseen]);
  const paid = plan?.paid;
  const turnsLeft = job.budget.maxTurns > 0 ? Math.max(0, job.budget.maxTurns - job.budget.generations) : null;
  const expected = paid && (paid.minimum === paid.ordinary ? `${paid.minimum}` : `${paid.minimum}–${paid.ordinary}`);
  return (
    <Confirmation title={aiText("重试前确认", "Review before retrying")} onBack={onBack}>
      {notice && <Message warning visible size="small" role="status" content={notice} />}
      {error && <Message negative size="small" role="alert" content={error} />}
      {!plan && !error && <p role="status">{aiText("正在读取…", "Loading…")}</p>}
      {plan && (
        <>
          {plan.requestMatch === "identical" && (
            <Message
              warning
              visible
              size="small"
              role="alert"
              content={aiText(
                "这将重复上次被拒绝的请求，可能再次计费。请先检查方案或从当前草稿发起新任务。",
                "This repeats the rejected request and may incur another charge. Review the plan or start from the current draft first."
              )}
            />
          )}
          {plan.requestMatch === "unknown" && (
            <p>
              {aiText(
                "无法确认请求是否改变，可能重复计费。",
                "The previous request could not be compared. A repeat may be billed."
              )}
            </p>
          )}
          {plan.requestMatch === "changed" && (
            <p>{aiText("请求内容与上次被拒绝的请求不同。", "The request differs from the rejected one.")}</p>
          )}
          {plan.requestMatch === "correction" && (
            <p>{aiText("继续已安排的修正。", "Resume the pending correction.")}</p>
          )}
          {plan.canAddReview && (
            <label className={style.confirmationCheck}>
              <input
                type="checkbox"
                checked={requireReview}
                disabled={busy}
                onChange={event => {
                  setPlan(null);
                  setRequireReview(event.target.checked);
                }}
              />
              <span>
                {aiText("先暂存候选数据，由我确认后再启用", "Stage the data for my approval before activation")}
              </span>
            </label>
          )}
          {plan.approval && (
            <p>
              {plan.approval === "review"
                ? aiText("通过检查后需确认才能启用。", "Activation requires your approval after checks pass.")
                : aiText("通过所有检查后将自动启用。", "Activation is automatic after all checks pass.")}
            </p>
          )}
          <dl className={style.facts}>
            <dt>{aiText("保留", "Keep")}</dt>
            <dd>{workNames(plan.keep)}</dd>
            <dt>{aiText("重新执行", "Repeat")}</dt>
            <dd>{workNames(plan.repeat)}</dd>
          </dl>
          <p>
            {aiText(
              `预计新增 ${expected} 次生成，最多 ${paid.maximum} 次。`,
              `Expected new generations ${expected}. Up to ${paid.maximum} with extra work.`
            )}
            {paid.resumable > 0 &&
              ` ${aiText(`可继续获取的请求 ${paid.resumable}。`, `Pending requests ${paid.resumable}.`)}`}
            {paid.heldTokens > 0 &&
              ` ${aiText(
                `已预留 ${paid.heldTokens.toLocaleString()} 个词元。`,
                `Reserved tokens ${paid.heldTokens.toLocaleString()}.`
              )}`}
          </p>
          {turnsLeft != null && paid.maximum > turnsLeft && (
            <Message
              warning
              visible
              size="small"
              role="alert"
              content={aiText(
                `本任务的生成额度还剩 ${turnsLeft} 次。若需额外处理，任务可能在所有步骤完成前停止。请先检查可以保留的工作。`,
                `Remaining generation allowance for this job is ${turnsLeft}. Extra work may exhaust it before every step finishes. Check what the retry can keep.`
              )}
            />
          )}
          {(plan as { attemptSeconds?: number | null }).attemptSeconds != null && (
            <p>
              {aiText(
                `本次重试最长 ${minutes((plan as { attemptSeconds?: number }).attemptSeconds)} 分钟。`,
                `This attempt may take up to ${minutes((plan as { attemptSeconds?: number }).attemptSeconds)} min.`
              )}
            </p>
          )}
          {paid.uncertain > 0 && (
            <label className={style.confirmationCheck}>
              <input type="checkbox" checked={agreed} onChange={event => setAgreed(event.target.checked)} />
              <span>
                {aiText(
                  `有 ${paid.uncertain} 次请求可能已计费。我同意再次付费生成。`,
                  paid.uncertain === 1
                    ? "1 request may already have been billed. I agree to pay for new generations."
                    : `${paid.uncertain} requests may already have been billed. I agree to pay for new generations.`
                )}
              </span>
            </label>
          )}
        </>
      )}
      {unseen && (
        <p role="status">
          {aiText(
            "正在读取建议的计分方式，显示后才能确认。",
            "Loading the proposed scoring. You can confirm once it's shown."
          )}{" "}
          <Button type="button" size="mini" onClick={onReadAgain}>
            {aiText("重试读取", "Try again")}
          </Button>
        </p>
      )}
      <div className={style.jobPageActions}>
        <Button
          type="button"
          size="small"
          primary
          loading={busy}
          disabled={busy || !plan || unseen || (paid.uncertain > 0 && !agreed)}
          onClick={confirm}
        >
          {aiText("确认重试", "Confirm retry")}
        </Button>
        <Button type="button" size="small" disabled={busy} onClick={onBack}>
          {aiText("返回", "Back")}
        </Button>
      </div>
    </Confirmation>
  );
}

function CancelConfirmation({
  job,
  onBack,
  onRequested,
  onReadAgain
}: {
  job: AiJobStatus;
  onBack: () => void;
  onRequested: () => void;
  onReadAgain: () => void;
}) {
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [notice, setNotice] = useState("");
  const retrying = job.status === "failed";
  // It's this attempt that somebody wants to stop. Another one is another decision.
  const attempt = useRef(job.attempt);
  useEffect(() => {
    if (attempt.current !== job.attempt) setNotice(changedText());
    attempt.current = job.attempt;
  }, [job.attempt]);

  async function confirm() {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await cancelJob(job.id, job.revision, job.attempt);
      onRequested();
    } catch (e) {
      const { code, unconfirmed } = e as Partial<AiJobError>;
      setError(e.message);
      setBusy(false);
      // Started again: the question stays, about the new attempt. Ended by itself, or nobody knows: the page tells.
      if (code === "STALE_ATTEMPT" || code === "STALE_REVISION") onReadAgain();
      else if (code === "JOB_FINISHED" || unconfirmed) onRequested();
    }
  }

  return (
    <Confirmation
      title={retrying ? aiText("放弃重试", "Stop retrying") : aiText("取消任务", "Cancel job")}
      onBack={onBack}
    >
      <p>
        {job.solution
          ? aiText(
              "取消后无法继续此任务。已发送的请求可能计费。",
              "You cannot resume this job after cancellation. Sent requests may be billed."
            )
          : aiText(
              "取消后不能继续此任务。已启用的数据会保留，已发送的请求可能计费。",
              "You cannot resume this job after cancellation. Active data stays in use. Sent requests may be billed."
            )}
      </p>
      {notice && !error && <Message warning visible size="small" role="status" content={notice} />}
      {busy && <p role="status">{aiText("正在请求取消…", "Requesting cancellation…")}</p>}
      {error && <Message negative size="small" role="alert" content={error} />}
      <div className={style.jobPageActions}>
        <Button type="button" size="small" negative loading={busy} disabled={busy} onClick={confirm}>
          {aiText("确认取消", "Confirm cancellation")}
        </Button>
        <Button type="button" size="small" disabled={busy} onClick={onBack}>
          {aiText("返回", "Back")}
        </Button>
      </div>
    </Confirmation>
  );
}

export type AiJobChoice = { cancel: true } | { retry: AiRetryChoice };

/** The one thing to decide next: how to retry a failed job, or whether to stop one that goes on */
export default function JobDecision({
  job,
  choice,
  scoringSeen,
  disabled,
  onChoose,
  onDone,
  onReadAgain
}: {
  job: AiJobStatus;
  /** The proposed scoring that is on the page, if there is one, and of which revision of the job it is */
  scoringSeen: ScoringSeen | null;
  /** The confirmation that is open. The page opens it too, from the panel that suggests a repair. */
  choice: AiJobChoice | null;
  disabled: boolean;
  onChoose: (choice: AiJobChoice | null) => void;
  onDone: () => void;
  onReadAgain: () => void;
}) {
  const row = useRef<HTMLDivElement>(null);
  // Which control opened the confirmation. It's gone meanwhile, and the one that takes its place gets the focus back.
  const opener = useRef(-1);
  const choose = (value: AiJobChoice, { currentTarget }: { currentTarget: EventTarget }) => {
    opener.current = [...row.current.children].indexOf(currentTarget as Element);
    onChoose(value);
  };
  useEffect(() => {
    if (choice) return;
    if (opener.current >= 0) (row.current?.children[opener.current] as HTMLElement)?.focus();
    opener.current = -1;
  }, [choice]);
  const back = () => onChoose(null);
  const done = () => {
    opener.current = -1;
    onChoose(null);
    onDone();
    // What came of it
    document.getElementById(JOB_STATUS_ID)?.focus();
  };
  if (choice && "retry" in choice && job.status === "failed")
    return (
      <RetryConfirmation {...{ job, scoringSeen, onReadAgain }} choice={choice.retry} onBack={back} onStarted={done} />
    );
  if (choice && "cancel" in choice && job.canCancel)
    return <CancelConfirmation {...{ job, onReadAgain }} onBack={back} onRequested={done} />;
  const [first, ...others] = job.status === "failed" ? job.resume : [];
  if (!first && !job.canCancel) return null;
  return (
    <div className={style.jobPageActions} ref={row}>
      {first && (
        <Button
          type="button"
          size="small"
          primary
          disabled={disabled}
          onClick={event => choose({ retry: first }, event)}
        >
          {retryName(first)}
        </Button>
      )}
      {others.length > 0 && (
        <select
          className={style.otherRetries}
          aria-label={aiText("其他方式", "Other options")}
          value=""
          disabled={disabled}
          onChange={event => choose({ retry: others[Number(event.target.value)] }, event)}
        >
          <option value="" disabled>
            {aiText("其他方式", "Other options")}
          </option>
          {others.map((option, index) => (
            <option key={`${option.mode} ${option.role ?? ""}`} value={index}>
              {retryName(option)}
            </option>
          ))}
        </select>
      )}
      {job.canCancel && (
        <Button type="button" size="small" basic disabled={disabled} onClick={event => choose({ cancel: true }, event)}>
          {job.status === "failed" ? aiText("放弃重试", "Stop retrying") : aiText("取消任务", "Cancel job")}
        </Button>
      )}
    </div>
  );
}
