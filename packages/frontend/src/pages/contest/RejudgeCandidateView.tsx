import React, { useEffect, useState } from "react";
import { Button, Checkbox, Header, Label, Message, Table } from "semantic-ui-react";

import { contestFailure, contestRequest, tr } from "./api";

interface Result {
  status: string;
  score: number | null;
}

interface Candidate {
  state: "judging" | "ready" | "applied" | "discarded" | "reverted" | "stale";
  digest: string;
  counts: { total: number; judged: number; changed: number };
}

interface CandidatePage {
  candidate: Candidate;
  changes: {
    submissionId: number;
    problemId: number;
    submitterId: number;
    submitterName: string;
    before: Result;
    after: Result;
  }[];
  rankChanges: {
    userId: number;
    username: string;
    virtual: boolean;
    before: { rank: number; score: number };
    after: { rank: number; score: number };
  }[];
  nextCursor: string | null;
}

const errors: Record<string, [string, string]> = {
  CANDIDATE_MODE_DISABLED: ["本站点已关闭重测审核。", "Reviewed rejudges are turned off on this site."],
  CANDIDATE_INCOMPLETE: ["重测还没有完成，不能发布。", "The rejudge hasn't finished, so it can't be published."],
  CANDIDATE_STALE: [
    "此后题目数据或正式结果已改变，这次重测已过期。",
    "Problem data or official results changed since, so this rejudge is out of date."
  ],
  CANDIDATE_FINISHED: ["这次重测已被处理。", "This rejudge was already handled."],
  CANDIDATE_DIGEST_MISMATCH: [
    "结果已更新，请重新查看后再发布。",
    "The results changed. Review them again before publishing."
  ]
};

const states: Record<Candidate["state"], [string, string]> = {
  judging: ["评测中", "Judging"],
  ready: ["待审核", "Ready for review"],
  applied: ["已发布", "Published"],
  discarded: ["已放弃", "Discarded"],
  reverted: ["已撤销", "Reverted"],
  stale: ["已过期", "Out of date"]
};

const result = (r: Result) => (r ? `${r.status} ${r.score ?? ""}` : "-");

/** A candidate rejudge: the jury sees what would change, then publishes it as a whole, discards it, or reverts it. */
export const RejudgeCandidateView: React.FC<{
  contestId: number;
  batchId: number;
  problemName: (problemId: number) => string;
  onChanged: () => void;
}> = ({ contestId, batchId, problemName, onChanged }) => {
  const [page, setPage] = useState<CandidatePage>(null),
    [error, setError] = useState(""),
    [confirmed, setConfirmed] = useState(false),
    [pending, setPending] = useState(false);

  async function call(action: string, body: object) {
    const reply = await contestRequest(action)({ id: contestId, batchId, ...body });
    const { requestError, requestErrorCode, response } = reply;
    const code = requestErrorCode ?? response?.error;
    if (response?.candidate) setPage(current => (current ? { ...current, candidate: response.candidate } : current));
    if (requestError || code)
      throw new Error(errors[code] ? tr(...errors[code]) : reply.requestFailure || code || contestFailure(reply));
    return response;
  }

  async function load(cursor?: string) {
    try {
      const next: CandidatePage = await call("rejudgeCandidate", cursor ? { cursor } : {});
      setPage(current =>
        cursor && current
          ? {
              ...next,
              changes: current.changes.concat(next.changes),
              rankChanges: current.rankChanges.concat(next.rankChanges)
            }
          : next
      );
    } catch (e) {
      setError(e.message);
    }
  }
  useEffect(() => {
    load();
  }, [batchId]);

  async function act(action: string, body: object = {}) {
    if (pending) return;
    setPending(true);
    setError("");
    try {
      await call(action, body);
      onChanged();
      await load();
    } catch (e) {
      setError(e.message);
      // A stale or already handled candidate: show its current state
      await load();
    } finally {
      setPending(false);
    }
  }

  if (!page)
    return error ? (
      <Message negative size="small">
        {error}
      </Message>
    ) : null;
  const { candidate } = page;
  return (
    <div>
      <Header as="h4">
        {tr("重测结果审核", "Review the rejudge")} · {tr(...states[candidate.state])}
      </Header>
      <p>
        {tr(
          `已评测 ${candidate.counts.judged}/${candidate.counts.total}，结果变化 ${candidate.counts.changed} 个。发布前，正式结果、排名和统计都不会改变。`,
          `${candidate.counts.judged} of ${candidate.counts.total} judged, ${candidate.counts.changed} results change. Official results, standings and statistics don't change until you publish.`
        )}
      </p>
      {error && (
        <Message negative size="small">
          {error}
        </Message>
      )}
      {page.rankChanges.length > 0 && (
        <Table compact="very" unstackable size="small">
          <Table.Header>
            <Table.Row>
              <Table.HeaderCell>{tr("选手", "Participant")}</Table.HeaderCell>
              <Table.HeaderCell>{tr("排名", "Rank")}</Table.HeaderCell>
              <Table.HeaderCell>{tr("分数", "Score")}</Table.HeaderCell>
            </Table.Row>
          </Table.Header>
          <Table.Body>
            {page.rankChanges.map(row => (
              <Table.Row key={row.userId}>
                <Table.Cell>
                  {row.username}
                  {row.virtual && (
                    <Label size="mini" basic>
                      {tr("虚拟参赛", "virtual")}
                    </Label>
                  )}
                </Table.Cell>
                <Table.Cell>
                  {row.before?.rank ?? "-"} → {row.after?.rank ?? "-"}
                </Table.Cell>
                <Table.Cell>
                  {row.before?.score ?? "-"} → {row.after?.score ?? "-"}
                </Table.Cell>
              </Table.Row>
            ))}
          </Table.Body>
        </Table>
      )}
      {page.changes.length > 0 && (
        <Table compact="very" unstackable size="small">
          <Table.Header>
            <Table.Row>
              <Table.HeaderCell>{tr("提交", "Submission")}</Table.HeaderCell>
              <Table.HeaderCell>{tr("题目", "Problem")}</Table.HeaderCell>
              <Table.HeaderCell>{tr("提交者", "By")}</Table.HeaderCell>
              <Table.HeaderCell>{tr("结果变化", "Result")}</Table.HeaderCell>
            </Table.Row>
          </Table.Header>
          <Table.Body>
            {page.changes.map(change => (
              <Table.Row key={change.submissionId}>
                <Table.Cell>
                  <a href={`/s/${change.submissionId}`}>#{change.submissionId}</a>
                </Table.Cell>
                <Table.Cell>{problemName(change.problemId)}</Table.Cell>
                <Table.Cell>{change.submitterName}</Table.Cell>
                <Table.Cell>
                  {result(change.before)} → {result(change.after)}
                </Table.Cell>
              </Table.Row>
            ))}
          </Table.Body>
        </Table>
      )}
      {page.nextCursor && (
        <Button size="small" onClick={() => load(page.nextCursor)}>
          {tr("更多", "More")}
        </Button>
      )}
      {candidate.state === "ready" && (
        <div>
          <Checkbox
            label={tr(
              "我已审核以上变化，发布后会替换正式结果。",
              "I've reviewed these changes; publishing replaces the official results."
            )}
            checked={confirmed}
            onChange={(_e, { checked }) => setConfirmed(!!checked)}
          />{" "}
          <Button
            primary
            size="small"
            loading={pending}
            disabled={pending || !confirmed}
            onClick={() => act("applyRejudge", { digest: candidate.digest, confirm: true })}
          >
            {tr("发布结果", "Publish the results")}
          </Button>
          <Button size="small" disabled={pending} onClick={() => act("discardRejudge")}>
            {tr("放弃", "Discard")}
          </Button>
        </div>
      )}
      {(candidate.state === "judging" || candidate.state === "stale") && (
        <Button size="small" disabled={pending} onClick={() => act("discardRejudge")}>
          {tr("放弃", "Discard")}
        </Button>
      )}
      {candidate.state === "applied" && (
        <Button size="small" negative disabled={pending} onClick={() => act("revertRejudge")}>
          {tr("撤销发布", "Revert the publication")}
        </Button>
      )}
    </div>
  );
};
