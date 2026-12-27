import React from "react";
import { Button, Header, Table } from "semantic-ui-react";

import { aiText, AiJobDetail } from "./api";
import style from "./Ai.module.less";

/** Released subtasks would get another number of cases, which changes what each case is worth */
export default function AiAllocationReview({
  detail,
  onApprove,
  busy
}: {
  detail: AiJobDetail;
  onApprove: () => void;
  busy: boolean;
}) {
  const review = detail.allocationReview;
  return (
    <section className={style.detailSection}>
      <Header as="h3">{aiText("测试点数量的变化需要确认", "Test case counts need your approval")}</Header>
      <p className={style.notes}>
        {aiText(
          "已发布的部分分题目的测试点数量会改变，这会改变每个测试点的分值。确认后任务重新排队，发布前仍会再次检查权限和题目快照。",
          "The released partial-credit subtasks would get a different number of cases, which changes what each case is worth. Approving requeues the job; permissions and the problem snapshot are checked again before publishing."
        )}
      </p>
      <div className={style.tableScroll}>
        <Table compact="very" unstackable size="small">
          <Table.Header>
            <Table.Row>
              <Table.HeaderCell>{aiText("子任务", "Subtask")}</Table.HeaderCell>
              <Table.HeaderCell>{aiText("计分", "Scoring")}</Table.HeaderCell>
              <Table.HeaderCell>{aiText("现在", "Now")}</Table.HeaderCell>
              <Table.HeaderCell>{aiText("之后", "Proposed")}</Table.HeaderCell>
              <Table.HeaderCell>{aiText("每个测试点的分值", "Points per case")}</Table.HeaderCell>
            </Table.Row>
          </Table.Header>
          <Table.Body>
            {review.changes.map(change => (
              <Table.Row key={change.subtask}>
                <Table.Cell>{change.subtask + 1}</Table.Cell>
                <Table.Cell>{change.scoringType}</Table.Cell>
                <Table.Cell>{change.previousCount}</Table.Cell>
                <Table.Cell>{change.proposedCount}</Table.Cell>
                <Table.Cell>
                  {change.proposedPointsPerCase == null
                    ? aiText("（按乘积计分，无单点分值）", "(product scoring: no per-case share)")
                    : `${[...new Set(change.previousPoints.map(p => (p == null ? "—" : String(p))))].join("/")} → ${
                        change.proposedPointsPerCase
                      }`}
                </Table.Cell>
              </Table.Row>
            ))}
          </Table.Body>
        </Table>
      </div>
      <Button primary size="small" type="button" disabled={busy} onClick={onApprove}>
        {aiText("确认并继续", "Approve and continue")}
      </Button>
    </section>
  );
}
