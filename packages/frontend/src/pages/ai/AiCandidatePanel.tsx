import React, { useEffect, useRef, useState } from "react";
import { Button, Message, Segment, Table } from "semantic-ui-react";

import { aiCall, aiText } from "./api";
import { AiJobMetrics, AiJobMetricsData } from "./AiJobMetrics";

interface Result {
  status: string;
  score: number | null;
}

export interface AiCandidate {
  state: "pending" | "approved" | "discarded" | "stale" | "expired";
  digest: string;
  createdAt: string;
  expiresAt: string;
  cases: { added: number; removed: number; kept: number };
  referenceAgreement: { agreed: number; total: number };
  rejectedPrograms: { name: string; verdict: string }[];
  cost: AiJobMetricsData | null;
  scoreChanges: {
    inspected: number;
    changed: number;
    rows: { submissionId: number; before: Result; after: Result }[];
  };
}

const states: Record<AiCandidate["state"], [string, string]> = {
  pending: ["等待你确认", "Waiting for your approval"],
  approved: ["已启用", "Approved and active"],
  discarded: ["已放弃", "Discarded"],
  stale: ["题目已修改，这组数据已失效", "The problem changed, so this data set is out of date"],
  expired: ["已过期", "Expired"]
};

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
    [tick, setTick] = useState(0);
  // Counts the owner's decisions: a read that began before one no longer shows the candidate's state
  const decisions = useRef(0);

  useEffect(() => {
    let current = true;
    const before = decisions.current;
    aiCall<{ candidate: AiCandidate | null }>("candidate", { jobId })
      .then(response => current && before === decisions.current && setCandidate(response.candidate))
      .catch(() => undefined);
    return () => {
      current = false;
    };
  }, [jobId, refreshKey, tick]);

  // Score comparisons fill in while the candidate waits for approval
  const waiting = candidate?.state === "pending";
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => setTick(x => x + 1), 10000);
    return () => clearInterval(timer);
  }, [waiting]);

  if (!candidate) return null;
  const act = async (method: "approveCandidate" | "discardCandidate") => {
    setBusy(true);
    setError("");
    decisions.current++;
    try {
      const response = await aiCall<{ candidate: AiCandidate }>(
        method,
        method === "approveCandidate" ? { jobId, digest: candidate.digest } : { jobId }
      );
      decisions.current++;
      setCandidate(response.candidate);
      onDecided?.();
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };
  const { cases, referenceAgreement, scoreChanges } = candidate;
  return (
    <Segment>
      <p>
        <strong>{aiText("生成的测试数据", "Generated test data")}</strong> · {aiText(...states[candidate.state])}
      </p>
      <p>
        {aiText(
          `新增 ${cases.added} 个测试点，删除 ${cases.removed} 个，保留 ${cases.kept} 个；参考程序在 ${referenceAgreement.agreed}/${referenceAgreement.total} 个测试点上结果一致。`,
          `${cases.added} test cases added, ${cases.removed} removed, ${cases.kept} kept; the reference programs agree on ${referenceAgreement.agreed} of ${referenceAgreement.total}.`
        )}
      </p>
      {candidate.rejectedPrograms.length > 0 && (
        <p>
          {aiText("被拒绝的错误程序：", "Incorrect programs it rejects: ")}
          {candidate.rejectedPrograms.map(p => `${p.name} (${p.verdict})`).join(", ")}
        </p>
      )}
      <p>
        {aiText(
          `可查看的 ${scoreChanges.inspected} 个提交中，有 ${scoreChanges.changed} 个分数会改变。`,
          `Of ${scoreChanges.inspected} submissions you can inspect, ${scoreChanges.changed} would change score.`
        )}
      </p>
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
      {error && (
        <Message negative size="small">
          {error}
        </Message>
      )}
      {candidate.state === "pending" && (
        <>
          <Button
            primary
            size="small"
            type="button"
            loading={busy}
            disabled={busy}
            onClick={() => act("approveCandidate")}
          >
            {aiText("启用这组数据", "Approve this data")}
          </Button>
          <Button size="small" type="button" disabled={busy} onClick={() => act("discardCandidate")}>
            {aiText("放弃", "Discard")}
          </Button>
        </>
      )}
    </Segment>
  );
};
