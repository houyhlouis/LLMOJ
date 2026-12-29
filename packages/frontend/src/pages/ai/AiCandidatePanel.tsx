import React, { useRef, useState } from "react";
import { Button, Form, Message, Modal, Segment, Table } from "semantic-ui-react";

import formatDateTime from "@/utils/formatDateTime";
import { usePoll } from "@/utils/hooks/usePoll";
import { aiCall, aiText } from "./api";
import { AiJobMetrics, AiJobMetricsData } from "./AiJobMetrics";
import { AiPublication } from "./AiPublication";
import { labelledBy } from "./AiStartOptions";

interface Result {
  status: string;
  score: number | null;
}

/** The submissions that are judged with the new data before anyone relies on it */
interface Comparisons {
  status: "none" | "running" | "complete" | "incomplete" | "waived";
  requested: number;
  authorized: number;
  completed: number;
  failed: number;
  skipped: number;
  revoked: number;
  running: number;
  /** Names exactly these outcomes: a waiver is for them, not for later ones */
  digest: string;
  canWaive: boolean;
}

export interface AiCandidate {
  state: "pending" | "approved" | "discarded" | "stale" | "expired";
  digest: string;
  createdAt: string;
  expiresAt: string;
  /** Absent on older servers, like `comparisons` */
  publication?: AiPublication;
  cases: { added: number; removed: number; kept: number };
  referenceAgreement: { agreed: number; total: number };
  rejectedPrograms: { name: string; verdict: string }[];
  cost: AiJobMetricsData | null;
  scoreChanges: {
    inspected: number;
    changed: number;
    rows: { submissionId: number; before: Result; after: Result }[];
  };
  comparisons?: Comparisons;
}

const MAX_REASON = 500;

function stateText({ state, publication, expiresAt }: AiCandidate) {
  const until = formatDateTime(expiresAt)[1];
  if (state === "approved")
    return (
      {
        active: aiText("已批准，当前用于评测", "Approved, and used for judging now"),
        superseded: aiText("已批准，之后被其他数据替换", "Approved, and replaced by other data since")
      }[publication?.state as string] || aiText("已批准", "Approved")
    );
  return {
    pending: aiText(
      `等待你确认，截止 ${until}。在此之前，评测仍使用原有数据`,
      `Waiting for your approval until ${until}. Until then, judging goes on with the present data`
    ),
    discarded: aiText("已放弃", "Discarded"),
    stale: aiText("题目已修改，这组数据已失效", "The problem changed, so this data set is out of date"),
    expired: aiText("已过期", "Expired")
  }[state];
}

/** Wrong solutions that a job wrote for its own checks have numbers only, others a name */
function programLabel(name: string): string {
  const [, index] = /^target-(\d+)$/.exec(name) ?? [];
  return index ? aiText(`第 ${Number(index) + 1} 个`, `No. ${Number(index) + 1}`) : name;
}

const countsText = (c: Comparisons) =>
  aiText(
    `请求 ${c.requested} · 已授权 ${c.authorized} · 进行中 ${c.running} · 已完成 ${c.completed} · 失败 ${c.failed} · 已跳过 ${c.skipped} · 权限已撤销 ${c.revoked}`,
    `requested ${c.requested} · authorized ${c.authorized} · running ${c.running} · completed ${c.completed} · failed ${c.failed} · skipped ${c.skipped} · access revoked ${c.revoked}`
  );

/** What the comparisons say. "No changes" is only said of comparisons that were completed. */
function ComparisonSummary({ comparisons, changed }: { comparisons: Comparisons; changed: number }) {
  const { status, requested, completed } = comparisons;
  if (status === "none")
    return <p>{aiText("没有请求与已有提交对比。", "No comparison with existing submissions was requested.")}</p>;
  const result = !completed
    ? aiText("还没有完成的对比。", "No comparison is completed yet.")
    : changed
      ? aiText(
          `已完成的 ${completed} 项对比中，有 ${changed} 个提交的分数或结果会改变。`,
          `In ${completed} completed ${completed === 1 ? "comparison" : "comparisons"}, the score or verdict of ${changed} ${
            changed === 1 ? "submission" : "submissions"
          } would change.`
        )
      : aiText(
          `已完成的 ${completed} 项对比中，没有分数或结果变化。`,
          `No score or verdict changes in ${completed} completed ${completed === 1 ? "comparison" : "comparisons"}.`
        );
  return (
    <>
      <p>
        <strong>{aiText("与已有提交对比", "Comparison with existing submissions")}</strong>
        {": "}
        {countsText(comparisons)}
      </p>
      <p>{result}</p>
      {status === "running" && (
        <p role="status">
          {aiText(
            `正在对比（${completed}/${requested}）。全部完成后才能批准。`,
            `Comparing (${completed} of ${requested} done). You can approve once all are done.`
          )}
        </p>
      )}
      {status === "incomplete" && (
        <Message warning size="small">
          {aiText(
            "必需的对比没有全部完成，因此不能直接批准。",
            "Some of the required comparisons couldn't be completed, so this data can't simply be approved."
          )}
          {!comparisons.canWaive &&
            ` ${aiText("拥有题目管理权限的任务所有者可以豁免。", "An owner of the job who may manage the problem can waive them.")}`}
        </Message>
      )}
      {status === "waived" && <p>{aiText("未完成的对比已获豁免。", "The incomplete comparisons were waived.")}</p>}
    </>
  );
}

/** Asks for the reason to go on without some comparisons. It is for the outcomes shown, and is recorded. */
export function WaiverDialog(props: {
  comparisons: Comparisons;
  busy: boolean;
  error: string;
  onWaive: (reason: string) => void;
  onClose: () => void;
}) {
  const { failed, skipped, revoked } = props.comparisons;
  const [reason, setReason] = useState("");
  const outstanding = [
    failed && aiText(`${failed} 项失败`, `${failed} failed`),
    skipped && aiText(`${skipped} 项已跳过`, `${skipped} skipped`),
    revoked && aiText(`${revoked} 项的查看权限已撤销`, `${revoked} no longer accessible to you`)
  ].filter(Boolean);
  return (
    <Modal open size="tiny" closeOnDimmerClick={false} onClose={() => !props.busy && props.onClose()}>
      <Modal.Header>{aiText("豁免未完成的对比", "Waive the incomplete comparisons")}</Modal.Header>
      <Modal.Content>
        {props.error && <Message negative>{props.error}</Message>}
        <p>
          {aiText(
            `未完成：${outstanding.join("，")}。豁免后，这组数据会立即用于评测。`,
            `Not completed: ${outstanding.join(", ")}. Once you waive them, this data judges submissions at once.`
          )}
        </p>
        <Form onSubmit={e => e.preventDefault()}>
          <Form.TextArea
            {...labelledBy(
              "ai-waiver-reason",
              aiText("请说明为何可以安全启用这组数据", "Explain why it is safe to activate this data")
            )}
            required
            rows={4}
            maxLength={MAX_REASON}
            value={reason}
            disabled={props.busy}
            onChange={(_event, { value }) => setReason(String(value))}
          />
        </Form>
        <p>
          {aiText(
            "系统会记录你的账号、豁免的对比和原因。",
            "Your account, the waived comparisons and the reason will be recorded."
          )}
        </p>
      </Modal.Content>
      <Modal.Actions>
        <Button type="button" disabled={props.busy} onClick={props.onClose}>
          {aiText("返回", "Back")}
        </Button>
        <Button
          type="button"
          negative
          loading={props.busy}
          disabled={props.busy || !reason.trim()}
          onClick={() => props.onWaive(reason.trim())}
        >
          {aiText("豁免并启用", "Waive and activate")}
        </Button>
      </Modal.Actions>
    </Modal>
  );
}

// The candidate isn't this account's to see (any more), or there is no such job
const NO_ACCESS = ["PERMISSION_DENIED", "NO_SUCH_JOB"];
// What was shown isn't what is there now: a decision about it doesn't count
const CHANGED = ["CANDIDATE_COMPARISONS_CHANGED", "CANDIDATE_DIGEST_MISMATCH"];

/**
 * Generated test data waiting for the owner's approval: it judges nothing and nobody sees it until approved.
 * Shown only when the job has a candidate (the site or job chose to review generated data first).
 */
export const AiCandidatePanel: React.FC<{ jobId: string; refreshKey?: unknown; onDecided?: () => void }> = ({
  jobId,
  refreshKey,
  onDecided
}) => {
  const [candidate, setCandidate] = useState<AiCandidate>(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    // The last read failed: what is shown may be out of date, so nothing can be decided on it
    [unread, setUnread] = useState(false),
    [waiving, setWaiving] = useState(false);
  // Counts the owner's decisions: a read that began before one no longer shows the candidate's state
  const decisions = useRef(0);

  // Comparisons fill in while the candidate waits. Later its data can be replaced, or a submission be hidden from its
  // owner: what is shown is then no longer true, or no longer theirs to see.
  const waiting = candidate?.state === "pending";
  const read = usePoll(
    async (signal, first) => {
      // Most jobs have no candidate, and get none without a change of the job
      if (!first && !candidate && !unread) return;
      const before = decisions.current;
      const isCurrent = () => !signal.aborted && before === decisions.current;
      try {
        const response = await aiCall<{ candidate: AiCandidate | null }>("candidate", { jobId }, { signal });
        if (!isCurrent()) return;
        setCandidate(response.candidate);
        setUnread(false);
      } catch (e) {
        if (!isCurrent()) return;
        const noAccess = NO_ACCESS.includes(e.code);
        setUnread(!noAccess);
        if (noAccess) setCandidate(null);
      }
    },
    [jobId, refreshKey],
    { intervalMs: waiting ? 10000 : 30000 }
  );

  const unreadMessage = unread && (
    <Message negative size="small" role="alert">
      {aiText("无法更新这组数据的状态。", "The state of the generated data couldn't be updated.")}{" "}
      <Button size="mini" type="button" onClick={read}>
        {aiText("重试", "Try again")}
      </Button>
    </Message>
  );
  if (!candidate) return unreadMessage || null;
  const act = async (method: "approveCandidate" | "discardCandidate", waiver?: { digest: string; reason: string }) => {
    setBusy(true);
    setError("");
    decisions.current++;
    try {
      const response = await aiCall<{ candidate: AiCandidate }>(
        method,
        method === "approveCandidate" ? { jobId, digest: candidate.digest, ...(waiver ? { waiver } : {}) } : { jobId }
      );
      decisions.current++;
      setCandidate(response.candidate);
      setWaiving(false);
      onDecided?.();
    } catch (e) {
      setError(e.message);
      if (CHANGED.includes(e.code)) setWaiving(false);
      // The reply may have been lost after the decision was carried out, or something else has changed
      read();
    } finally {
      setBusy(false);
    }
  };
  const { cases, referenceAgreement, scoreChanges, comparisons } = candidate;
  const complete = !comparisons || ["none", "complete"].includes(comparisons.status);
  return (
    <Segment>
      <p>
        <strong>{aiText("生成的测试数据", "Generated test data")}</strong> · {stateText(candidate)}
      </p>
      <p>
        {aiText(
          `新增 ${cases.added} 个测试点，删除 ${cases.removed} 个，保留 ${cases.kept} 个`,
          `${cases.added} test cases added, ${cases.removed} removed, ${cases.kept} kept`
        )}
        {referenceAgreement.total > 0 &&
          aiText(
            `；参考程序在 ${referenceAgreement.agreed}/${referenceAgreement.total} 个测试点上结果一致`,
            `; the reference programs agree on ${referenceAgreement.agreed} of ${referenceAgreement.total}`
          )}
        {aiText("。", ".")}
      </p>
      {candidate.rejectedPrograms.length > 0 && (
        <p>
          {aiText("被拒绝的错误程序：", "Incorrect programs it rejects: ")}
          {candidate.rejectedPrograms.map(p => `${programLabel(p.name)} (${p.verdict})`).join(aiText("、", ", "))}
        </p>
      )}
      {comparisons ? (
        <ComparisonSummary comparisons={comparisons} changed={scoreChanges.changed} />
      ) : (
        <p>
          {aiText(
            `可查看的 ${scoreChanges.inspected} 个提交中，有 ${scoreChanges.changed} 个分数会改变。`,
            `Of ${scoreChanges.inspected} submissions you can inspect, ${scoreChanges.changed} would change score.`
          )}
        </p>
      )}
      {scoreChanges.rows.length > 0 && (
        <Table compact="very" unstackable size="small">
          <Table.Body>
            {scoreChanges.rows.map(row => (
              <Table.Row key={row.submissionId}>
                <Table.Cell>
                  <a href={`/s/${row.submissionId}`}>#{row.submissionId}</a>
                </Table.Cell>
                <Table.Cell>
                  {row.before ? `${row.before.status} ${row.before.score ?? ""}` : "-"} →{" "}
                  {row.after ? `${row.after.status} ${row.after.score ?? ""}` : "-"}
                </Table.Cell>
              </Table.Row>
            ))}
          </Table.Body>
        </Table>
      )}
      {candidate.cost && <AiJobMetrics metrics={candidate.cost} />}
      {unreadMessage}
      {error && !waiving && (
        <Message negative size="small">
          {error}
        </Message>
      )}
      {waiting && (
        <>
          <Button
            primary
            size="small"
            type="button"
            loading={busy && !waiving}
            disabled={busy || unread || !complete}
            onClick={() => act("approveCandidate")}
          >
            {aiText("批准并启用", "Approve and activate")}
          </Button>
          {comparisons?.status === "incomplete" && comparisons.canWaive && (
            <Button
              size="small"
              type="button"
              disabled={busy || unread}
              onClick={() => {
                setError("");
                setWaiving(true);
              }}
            >
              {aiText("豁免未完成的对比…", "Waive the incomplete comparisons…")}
            </Button>
          )}
          <Button size="small" type="button" disabled={busy || unread} onClick={() => act("discardCandidate")}>
            {aiText("放弃", "Discard")}
          </Button>
        </>
      )}
      {waiting && waiving && comparisons && (
        <WaiverDialog
          // A reason was written for the outcomes it was shown with
          key={comparisons.digest}
          comparisons={comparisons}
          busy={busy}
          error={error}
          onWaive={reason => act("approveCandidate", { digest: comparisons.digest, reason })}
          onClose={() => setWaiving(false)}
        />
      )}
    </Segment>
  );
};
