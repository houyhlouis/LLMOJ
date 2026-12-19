import React, { useEffect, useRef, useState } from "react";
import { Button, Dropdown, Form, Header, Label, Message, Progress, Table } from "semantic-ui-react";
import { v4 as uuid } from "uuid";

import { contestRequest, formatDate, problemLetter, tr } from "./api";
import { RejudgeCandidateView } from "./RejudgeCandidateView";

export interface RejudgeBatch {
  id: number;
  operationId: string;
  mode?: "official" | "candidate";
  operatorName: string;
  state: "running" | "completed" | "stopped" | "cancelled";
  reason?: string;
  createdAt: string;
  finishedAt?: string;
  counts: { total: number; queued: number; dispatched: number; done: number; skipped: number; failed: number };
  problems: { problemId: number; dataVersionId: number; total: number; done: number; failed: number }[];
}

interface RejudgeItem {
  submissionId: number;
  problemId: number;
  submitterId: number;
  status: "queued" | "dispatched" | "done" | "skipped" | "failed";
  reason?: string;
  finishedAt?: string;
}

const states: Record<RejudgeBatch["state"], [string, string]> = {
  running: ["进行中", "Running"],
  completed: ["已完成", "Completed"],
  stopped: ["已停止", "Stopped"],
  cancelled: ["已取消", "Cancelled"]
};
const itemStates: Record<RejudgeItem["status"], [string, string]> = {
  queued: ["排队中", "Queued"],
  dispatched: ["评测中", "Judging"],
  done: ["已完成", "Done"],
  skipped: ["已跳过", "Skipped"],
  failed: ["失败", "Failed"]
};
const errors: Record<string, [string, string]> = {
  REJUDGE_IN_PROGRESS: ["这场比赛已有一个正在进行的重测。", "A rejudge of this contest is already running."],
  REJUDGE_OPERATION_MISMATCH: [
    "这次重测请求与之前的不一致，请刷新页面。",
    "This rejudge request doesn't match the earlier one. Reload the page."
  ],
  PERMISSION_DENIED: ["没有重测此比赛的权限。", "You don't have permission to rejudge this contest."]
};

const reasons: Record<string, [string, string]> = {
  PERMISSION_DENIED: ["操作者已没有重测权限", "The operator lost the permission to rejudge"],
  CANCELLED_BY_OPERATOR: ["已被管理者停止", "Stopped by a manager"],
  SUBMISSION_FAKE: ["提交已被标记为虚假提交", "The submission was marked fake"],
  SUBMISSION_HACKED: ["提交已被 Hack", "The submission was hacked"],
  SUBMISSION_DELETED: ["提交已被删除", "The submission was deleted"],
  SUBMISSION_OWNER_CHANGED: ["提交的所有者已改变", "The submission changed owner"],
  SUBMISSION_LEFT_CONTEST: ["提交已不属于这场比赛", "The submission no longer belongs to this contest"],
  SUBMISSION_SUPERSEDED: ["已被另一次评测取代", "Another judging replaced it"],
  DATA_VERSION_UNAVAILABLE: ["所需的评测数据不可用", "The judging data it needs is unavailable"],
  DISPATCH_FAILED: ["无法发送评测", "It couldn't be sent for judging"],
  JUDGE_TASK_FAILED: ["评测失败", "The judging failed"]
};
const reasonText = (code: string) => (code ? (reasons[code] ? tr(...reasons[code]) : code) : "");

async function call(action: string, body: unknown) {
  const { requestError, requestErrorCode, response } = await contestRequest(action)(body);
  const code = requestErrorCode ?? response?.error;
  if (requestError || code)
    throw new Error(
      errors[code]
        ? tr(...errors[code])
        : code || tr("请求失败，请稍后重试。", "Request failed. Please try again later.")
    );
  return response;
}

/** Contest-wide rejudges: start one (all problems or a selection), follow its progress, resume or cancel it. */
export const ContestRejudgePanel: React.FC<{
  contestId: number;
  problems: { id: number; problemId: number; title: string }[];
}> = ({ contestId, problems }) => {
  const [batches, setBatches] = useState<RejudgeBatch[]>([]),
    [selection, setSelection] = useState<number[]>([]),
    [confirming, setConfirming] = useState(false),
    [pending, setPending] = useState(false),
    [error, setError] = useState(""),
    [shown, setShown] = useState<RejudgeBatch>(null),
    [items, setItems] = useState<RejudgeItem[]>([]),
    [itemFilter, setItemFilter] = useState(""),
    [nextCursor, setNextCursor] = useState<string>(null),
    [candidateMode, setCandidateMode] = useState(false),
    [asCandidate, setAsCandidate] = useState(false),
    [reviewing, setReviewing] = useState<number>(null);
  // Kept until the server answers, so that repeating a request whose reply was lost never starts a second batch.
  const operation = useRef<{ id: string; problemIds: number[]; mode: string }>(null);

  async function load() {
    try {
      const response = await call("rejudgeBatches", { id: contestId });
      setBatches(response.batches);
      setCandidateMode(!!response.candidateMode);
    } catch (e) {
      setError(e.message);
    }
  }

  const running = batches.some(batch => batch.state === "running");
  useEffect(() => {
    load();
  }, [contestId]);
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(load, 5000);
    return () => clearInterval(timer);
  }, [running, contestId]);

  async function act(action: () => Promise<unknown>) {
    if (pending) return;
    setPending(true);
    setError("");
    try {
      await action();
    } catch (e) {
      setError(e.message);
    } finally {
      setPending(false);
      load();
    }
  }

  function start() {
    const problemIds = [...selection].sort((a, b) => a - b);
    const mode = candidateMode && asCandidate ? "candidate" : "official";
    if (
      !operation.current ||
      operation.current.problemIds.join() !== problemIds.join() ||
      operation.current.mode !== mode
    )
      operation.current = { id: uuid(), problemIds, mode };
    return act(async () => {
      await call("startRejudge", {
        id: contestId,
        operationId: operation.current.id,
        ...(operation.current.mode === "candidate" ? { mode: "candidate" } : {}),
        ...(problemIds.length ? { problemIds } : {})
      });
      operation.current = null;
      setConfirming(false);
    });
  }

  async function showItems(batch: RejudgeBatch, status: string, cursor?: string) {
    try {
      const response = await call("rejudgeBatch", {
        id: contestId,
        batchId: batch.id,
        ...(status ? { status } : {}),
        ...(cursor ? { cursor } : {})
      });
      setShown(response.batch);
      setItems(current => (cursor ? current.concat(response.items) : response.items));
      setNextCursor(response.nextCursor ?? null);
      setItemFilter(status);
    } catch (e) {
      setError(e.message);
    }
  }

  const problemName = (problemId: number) => {
    const index = problems.findIndex(p => p.problemId === problemId);
    return index < 0 ? `#${problemId}` : `${problemLetter(index)}. ${problems[index].title}`;
  };

  return (
    <div>
      <Header as="h3">{tr("重测", "Rejudge")}</Header>
      <Dropdown
        multiple
        selection
        clearable
        placeholder={tr("全部题目", "All problems")}
        value={selection}
        options={problems.map((p, i) => ({ key: p.id, value: p.problemId, text: `${problemLetter(i)}. ${p.title}` }))}
        onChange={(_e, { value }) => setSelection(value as number[])}
      />{" "}
      {confirming ? (
        <>
          <Button negative loading={pending} disabled={pending} onClick={start}>
            {tr("确认重测", "Confirm rejudge")}
          </Button>
          <Button disabled={pending} onClick={() => setConfirming(false)}>
            {tr("取消", "Cancel")}
          </Button>
        </>
      ) : (
        <Button disabled={running} onClick={() => setConfirming(true)}>
          {selection.length
            ? tr("重测所选题目的提交", "Rejudge the selected problems")
            : tr("重测本场比赛提交", "Rejudge contest submissions")}
        </Button>
      )}
      {confirming && candidateMode && (
        <Form.Checkbox
          label={tr(
            "先审核再发布：重测结果在发布前不影响正式结果和排名",
            "Review before publishing: the new results don't affect official results or standings until published"
          )}
          checked={asCandidate}
          onChange={(_e, { checked }) => setAsCandidate(!!checked)}
        />
      )}
      {confirming && (
        <Message warning size="small">
          {tr(
            "将按每道题当前的评测数据重测所选提交；已有的结果会在新结果出来后被替换。重测较多时会分批进行，不会挤占普通评测。",
            "The selected submissions are judged again with each problem's current test data; their results are replaced when the new ones are in. Large rejudges run in steps and don't hold up ordinary judging."
          )}
        </Message>
      )}
      {error && (
        <Message negative size="small">
          {error}
        </Message>
      )}
      {batches.length > 0 && (
        <Table compact="very" unstackable size="small">
          <Table.Header>
            <Table.Row>
              <Table.HeaderCell>{tr("开始时间", "Started")}</Table.HeaderCell>
              <Table.HeaderCell>{tr("操作者", "By")}</Table.HeaderCell>
              <Table.HeaderCell>{tr("状态", "State")}</Table.HeaderCell>
              <Table.HeaderCell>{tr("进度", "Progress")}</Table.HeaderCell>
              <Table.HeaderCell />
            </Table.Row>
          </Table.Header>
          <Table.Body>
            {batches.map(batch => {
              const { total, done, skipped, failed } = batch.counts;
              return (
                <Table.Row key={batch.id}>
                  <Table.Cell>{formatDate(batch.createdAt)}</Table.Cell>
                  <Table.Cell>{batch.operatorName}</Table.Cell>
                  <Table.Cell>
                    {tr(...states[batch.state])}
                    {batch.reason && <div>{reasonText(batch.reason)}</div>}
                  </Table.Cell>
                  <Table.Cell>
                    <Progress
                      size="tiny"
                      percent={total ? Math.round(((done + skipped + failed) / total) * 100) : 100}
                      error={failed > 0}
                      success={batch.state === "completed" && failed === 0}
                    />
                    {tr(
                      `共 ${total}：完成 ${done}，跳过 ${skipped}，失败 ${failed}`,
                      `${total} in all: ${done} done, ${skipped} skipped, ${failed} failed`
                    )}
                  </Table.Cell>
                  <Table.Cell>
                    <Button size="mini" onClick={() => showItems(batch, "")}>
                      {tr("详情", "Details")}
                    </Button>
                    {batch.mode === "candidate" && (
                      <Button
                        size="mini"
                        primary
                        onClick={() => setReviewing(reviewing === batch.id ? null : batch.id)}
                      >
                        {tr("审核", "Review")}
                      </Button>
                    )}
                    {batch.state === "running" && (
                      <Button
                        size="mini"
                        disabled={pending}
                        onClick={() => act(() => call("cancelRejudge", { id: contestId, batchId: batch.id }))}
                      >
                        {tr("停止", "Stop")}
                      </Button>
                    )}
                    {batch.state !== "running" && batch.state !== "completed" && !running && (
                      <Button
                        size="mini"
                        disabled={pending}
                        onClick={() => act(() => call("resumeRejudge", { id: contestId, batchId: batch.id }))}
                      >
                        {tr("继续", "Resume")}
                      </Button>
                    )}
                    {batch.state === "completed" && failed > 0 && !running && (
                      <Button
                        size="mini"
                        disabled={pending}
                        onClick={() => act(() => call("resumeRejudge", { id: contestId, batchId: batch.id }))}
                      >
                        {tr("重试失败项", "Retry failed")}
                      </Button>
                    )}
                  </Table.Cell>
                </Table.Row>
              );
            })}
          </Table.Body>
        </Table>
      )}
      {reviewing && (
        <RejudgeCandidateView contestId={contestId} batchId={reviewing} problemName={problemName} onChanged={load} />
      )}
      {shown && (
        <div>
          <Header as="h4">
            {tr("重测详情", "Rejudge details")} · {formatDate(shown.createdAt)}{" "}
            <Button size="mini" basic icon="close" onClick={() => setShown(null)} />
          </Header>
          {shown.problems.map(p => (
            <Label key={p.problemId} basic size="small">
              {problemName(p.problemId)}: {p.done}/{p.total}
              {p.failed > 0 && tr(`，失败 ${p.failed}`, `, ${p.failed} failed`)}
            </Label>
          ))}
          <div>
            <Dropdown
              selection
              compact
              value={itemFilter}
              options={[{ key: "all", value: "", text: tr("全部", "All") }].concat(
                Object.entries(itemStates).map(([value, text]) => ({ key: value, value, text: tr(...text) }))
              )}
              onChange={(_e, { value }) => showItems(shown, value as string)}
            />
          </div>
          <Table compact="very" unstackable size="small">
            <Table.Body>
              {items.map(item => (
                <Table.Row key={item.submissionId}>
                  <Table.Cell>
                    <a href={`/s/${item.submissionId}`}>#{item.submissionId}</a>
                  </Table.Cell>
                  <Table.Cell>{problemName(item.problemId)}</Table.Cell>
                  <Table.Cell>{tr(...itemStates[item.status])}</Table.Cell>
                  <Table.Cell>{reasonText(item.reason)}</Table.Cell>
                </Table.Row>
              ))}
            </Table.Body>
          </Table>
          {nextCursor && (
            <Button size="small" onClick={() => showItems(shown, itemFilter, nextCursor)}>
              {tr("更多", "More")}
            </Button>
          )}
        </div>
      )}
    </div>
  );
};
