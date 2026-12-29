import React, { useState } from "react";
import { Button, Message, Table } from "semantic-ui-react";
import { observer } from "mobx-react";

import { saveBlob } from "@/utils/downloadFile";
import { aiText } from "./api";
import { JobPart, Reading } from "./AiJobPanels";
import { workName } from "./AiJobProgress";
import AiProtocolReport from "./AiProtocolReport";
import AiWorkDialog, { AiRepairable } from "./AiWorkDialog";
import { AiJobStatus, AiVerificationReport } from "./jobClient";
import { counted, formatCount } from "./modelSettings";
import style from "./Ai.module.less";

/*
 * How test data, a validator or a checker stood up to the site's own checks. What wasn't checked is said to be unknown,
 * and never counts as passed.
 */

type Text = [zh: string, en: string];
type Report = NonNullable<AiVerificationReport["report"]>;
type Outcome = Report["state"];

const headlines: Record<Outcome, Text> = {
  pass: ["核验通过", "Verification passed"],
  fail: ["核验未通过", "Verification failed"],
  inconclusive: ["证据不足，需要复核", "Insufficient evidence. Review required"]
};
const outcomes: Record<Outcome, Text> = {
  pass: ["通过", "Passed"],
  fail: ["未通过", "Failed"],
  inconclusive: ["证据不足", "Insufficient"]
};
const checks: Record<string, Text> = {
  challenge: ["错误解法", "Incorrect solutions"],
  validatorControls: ["校验器：合法与非法输入", "Validator: legal and invalid inputs"],
  checkerControls: ["检查器：正确与错误答案", "Checker: correct and wrong answers"],
  witnesses: ["检出缺陷的测试点", "Cases that catch the defects"],
  performance: ["慢速解法的重复确认", "Slow solutions, confirmed repeatedly"],
  existing: ["现有数据", "Present data"],
  regression: ["原来的失败", "The original failure"],
  abi: ["程序接口", "Program interface"],
  simulation: ["独立模拟", "Independent simulation"],
  framing: ["异常消息", "Malformed messages"],
  isolation: ["程序隔离", "Isolation of the programs"]
};
const sources: Record<string, Text> = {
  samples: ["公开样例", "public samples"],
  derived: ["自动变形的样例", "derived examples"],
  independent: ["独立编写的样例", "independently written examples"],
  reviewed: ["你核对过的样例", "your own examples"]
};
const families: Record<string, Text> = {
  endpoint: ["边界", "Endpoints"],
  range: ["数值范围", "Numeric range"],
  duplicates: ["重复值", "Duplicates"],
  greedy: ["贪心", "Greedy choice"],
  state: ["状态", "State"],
  graph: ["图的假设", "Graph assumptions"],
  complexity: ["复杂度", "Complexity"],
  stability: ["数值稳定性", "Numeric stability"],
  certificate: ["方案有效性", "Certificates"],
  protocol: ["通信协议", "Protocol"]
};
const named = (names: Record<string, Text>, key: string) => (names[key] ? aiText(...names[key]) : workName(key));

const examples: Record<string, Text> = {
  illegal: ["非法输入", "invalid input"],
  legal: ["合法输入", "legal input"],
  boundary: ["边界输入", "boundary input"],
  alternative: ["另一种正确答案", "another valid answer"],
  wrong: ["错误答案", "wrong answer"],
  answer: ["正确答案", "correct answer"]
};
// Why a wrong or slow solution can't show that the data is good
const unsuitable: Record<string, Text> = {
  "near-constant-output": ["几乎总是输出同一个答案", "it nearly always gives the same answer"],
  "two-distinct-correct-answers-required": ["答对的小数据只有同一种答案", "it's right about one single answer only"],
  "missing-small-pass": ["没有答对任何小数据", "it's wrong on every small input"],
  "failed-small-case": ["慢速解法在小数据上出错", "it's meant to be slow, but it's wrong on a small input"],
  "small-case-execution-failed": ["在小数据上运行出错或超限", "it crashes or exceeds a limit on a small input"],
  "failed-sample": ["未通过公开样例，不能检验新数据", "the public samples already catch it"]
};

/** What is missing for a check: a part of the work, or an example on which two sessions disagree */
function missingText(missing: string): string {
  const [, challenge, why] = /^quality-challenge-(\d+)-(.+)$/.exec(missing) ?? [];
  if (challenge) {
    const reason = unsuitable[why]
      ? aiText(...unsuitable[why])
      : aiText("不适合检验数据", "not suitable for testing data");
    const number = Number(challenge) + 1;
    return aiText(
      `需要更合适的错误解法（第 ${number} 个）：${reason}`,
      `Incorrect solution ${number} is unsuitable: ${reason}`
    );
  }
  const [, subtask, label] = /^subtask-(\d+)-(.+)$/.exec(missing) ?? [];
  if (!subtask) return aiText(`缺少：${named(checks, missing)}`, `Missing: ${named(checks, missing)}`);
  const example = examples[label] ? aiText(...examples[label]) : label;
  return aiText(
    `子任务 ${subtask} 的样例有争议，请核对：${example}`,
    `The sessions disagree on an example of subtask ${subtask}. Please check: ${example}`
  );
}

/** "1–3, 7": the numbers of cases, or of defects in the table */
export function ranges(numbers: number[]): string {
  const sorted = [...numbers].sort((a, b) => a - b),
    parts: [number, number][] = [];
  for (const n of sorted) {
    const last = parts[parts.length - 1];
    if (last && n === last[1] + 1) last[1] = n;
    else parts.push([n, n]);
  }
  return parts.map(([from, to]) => (from === to ? `${from}` : `${from}–${to}`)).join(aiText("、", ", "));
}

/** What a proposal does to the present data, the losses and the unknown first */
function Changes({ changes, targets }: { changes: Report["changes"]; targets: Report["targets"] }) {
  const defects = (indices: number[]) =>
    indices
      .map(index => (targets[index - 1] ? named(families, targets[index - 1].family) : String(index)))
      .join(aiText("、", ", "));
  const rows: [string, string, boolean?][] = [
    [aiText("不再检出", "Lost detection"), defects(changes.lost), true],
    [aiText("未测试的组合", "Untested combinations"), changes.unknown ? formatCount(changes.unknown) : "", true],
    [aiText("仍未检出", "Still not detected"), defects(changes.surviving)],
    [aiText("新检出", "Newly detected"), defects(changes.newlyDetected)],
    [aiText("新增测试点", "Added cases"), ranges(changes.added)],
    [aiText("替换测试点", "Replaced cases"), ranges(changes.replaced)],
    [aiText("移除测试点", "Removed cases"), ranges(changes.removed)]
  ];
  const shown = rows.filter(([, value]) => value);
  return (
    <>
      <h3>{aiText("与现有数据的差别", "Changes to the present data")}</h3>
      {shown.length ? (
        <dl className={style.facts}>
          {shown.map(([name, value, warn]) => (
            <React.Fragment key={name}>
              <dt>{name}</dt>
              <dd className={warn ? style.attention : undefined}>{value}</dd>
            </React.Fragment>
          ))}
        </dl>
      ) : (
        <p>{aiText("没有差别。", "No changes.")}</p>
      )}
    </>
  );
}

/** A program that was written as a draft. It's only text here. */
function Helper({ helper }: { helper: Report["helper"] }) {
  const name = `${helper.role}.cpp`;
  return (
    <>
      <h3>{aiText(`草稿：${workName(helper.role)}`, `Draft: ${workName(helper.role)}`)}</h3>
      <p>
        {aiText(
          "题目没有更改。需要时请自行下载并上传。",
          "The problem is unchanged. Download it and upload it yourself if you want to use it."
        )}
      </p>
      <Button
        type="button"
        size="small"
        onClick={() => saveBlob(new Blob([helper.source], { type: "text/plain;charset=utf-8" }), name)}
      >
        {aiText(`下载 ${name}`, `Download ${name}`)}
      </Button>
      <details className={style.startOptionsToggle}>
        <summary>{aiText("查看源码", "View source")}</summary>
        <pre className={style.helperSource} tabIndex={0}>
          {helper.source}
        </pre>
      </details>
    </>
  );
}

function CheckTable({ rows }: { rows: Report["obligations"] }) {
  return (
    <Table unstackable compact="very" basic="very" className={style.checkTable}>
      <Table.Header>
        <Table.Row>
          <Table.HeaderCell scope="col">{aiText("检查", "Check")}</Table.HeaderCell>
          <Table.HeaderCell scope="col">{aiText("结果", "Result")}</Table.HeaderCell>
        </Table.Row>
      </Table.Header>
      <Table.Body>
        {rows.map(({ id, outcome, evidence, missing }) => (
          <Table.Row key={id}>
            <Table.Cell>
              {named(checks, id)}
              {!!evidence?.length && (
                <small>
                  {aiText("依据：", "Based on ")}
                  {evidence.map(source => named(sources, source)).join(aiText("、", ", "))}
                </small>
              )}
              {missing && <small>{missingText(missing)}</small>}
            </Table.Cell>
            <Table.Cell data-outcome={outcome}>{aiText(...outcomes[outcome])}</Table.Cell>
          </Table.Row>
        ))}
      </Table.Body>
    </Table>
  );
}

function Tables({ report }: { report: Report }) {
  const { obligations, coverage, targets } = report;
  // What needs a look comes first. The checks that passed are a list to consult.
  const open = obligations.filter(check => check.outcome !== "pass");
  const passed = obligations.filter(check => check.outcome === "pass");
  return (
    <>
      {open.length > 0 && <CheckTable rows={open} />}
      {passed.length > 0 && (
        <details className={style.startOptionsToggle}>
          <summary>
            {aiText(`${formatCount(passed.length)} 项检查已通过`, `${counted(passed.length, "check")} passed`)}
          </summary>
          <CheckTable rows={passed} />
        </details>
      )}
      {coverage.length > 0 && (
        <Table unstackable compact="very" basic="very" className={style.checkTable}>
          <Table.Header>
            <Table.Row>
              <Table.HeaderCell scope="col">{aiText("子任务", "Subtask")}</Table.HeaderCell>
              <Table.HeaderCell scope="col">{aiText("测试点", "Cases")}</Table.HeaderCell>
              <Table.HeaderCell scope="col">{aiText("不同输入", "Distinct inputs")}</Table.HeaderCell>
            </Table.Row>
          </Table.Header>
          <Table.Body>
            {coverage.map(({ id, cases, distinct }) => (
              <Table.Row key={id}>
                <Table.Cell>{id}</Table.Cell>
                <Table.Cell>{formatCount(cases)}</Table.Cell>
                <Table.Cell>{formatCount(distinct)}</Table.Cell>
              </Table.Row>
            ))}
          </Table.Body>
        </Table>
      )}
      {targets.length > 0 && (
        <Table unstackable compact="very" basic="very" className={style.checkTable}>
          <Table.Header>
            <Table.Row>
              <Table.HeaderCell scope="col">{aiText("缺陷", "Defect")}</Table.HeaderCell>
              <Table.HeaderCell scope="col">{aiText("检出", "Detected")}</Table.HeaderCell>
              <Table.HeaderCell scope="col">{aiText("未检出", "Survived")}</Table.HeaderCell>
              <Table.HeaderCell scope="col">{aiText("未测试", "Untested")}</Table.HeaderCell>
            </Table.Row>
          </Table.Header>
          <Table.Body>
            {targets.map(({ family, kind, tested, unknown, kills, familyVerified }, index) => (
              <Table.Row key={index}>
                <Table.Cell>
                  {named(families, family)}
                  <small>
                    {kind === "slow" ? aiText("慢速解法", "Slow solution") : aiText("错误解法", "Wrong solution")}
                    {familyVerified === false && aiText("（缺陷类型未确认）", " (type of defect not confirmed)")}
                  </small>
                </Table.Cell>
                <Table.Cell
                  data-outcome={
                    !kills ? (tested ? "fail" : undefined) : familyVerified === false ? "inconclusive" : "pass"
                  }
                >
                  {formatCount(kills)}
                </Table.Cell>
                <Table.Cell>{formatCount(tested - kills)}</Table.Cell>
                <Table.Cell data-outcome={unknown ? "inconclusive" : undefined}>{formatCount(unknown)}</Table.Cell>
              </Table.Row>
            ))}
          </Table.Body>
        </Table>
      )}
      {report.uncoveredFamilies?.length > 0 && (
        <p>
          <strong>
            {aiText("没有合适的错误解法，未覆盖：", "Not covered, for want of a realistic wrong solution: ")}
          </strong>
          {report.uncoveredFamilies.map(family => named(families, family)).join(aiText("、", ", "))}
        </p>
      )}
      {report.mutations?.length > 0 && (
        <details className={style.startOptionsToggle}>
          <summary>{aiText("参考程序的小改动（仅供参考）", "Small changes to the reference (a hint only)")}</summary>
          <Table unstackable compact="very" basic="very" className={style.checkTable}>
            <Table.Header>
              <Table.Row>
                <Table.HeaderCell scope="col">{aiText("改动", "Change")}</Table.HeaderCell>
                <Table.HeaderCell scope="col">{aiText("检出", "Detected")}</Table.HeaderCell>
                <Table.HeaderCell scope="col">{aiText("未测试", "Untested")}</Table.HeaderCell>
              </Table.Row>
            </Table.Header>
            <Table.Body>
              {report.mutations.map(({ family, tested, rejected, unknown }, index) => (
                <Table.Row key={index}>
                  <Table.Cell>{named(families, family)}</Table.Cell>
                  <Table.Cell>
                    {formatCount(rejected)} / {formatCount(tested)}
                  </Table.Cell>
                  <Table.Cell>{formatCount(unknown)}</Table.Cell>
                </Table.Row>
              ))}
            </Table.Body>
          </Table>
        </details>
      )}
    </>
  );
}

export default observer(function AiVerification({
  job,
  part: { part, failed, again }
}: {
  job: AiJobStatus;
  part: JobPart<AiVerificationReport>;
}) {
  const [repair, setRepair] = useState<AiRepairable>(null);
  if (!part) return <Reading failed={failed} again={again} />;
  const { report } = part;
  const working = ["queued", "running"].includes(job.status);
  if (!report)
    return working ? (
      <p role="status">{aiText("正在核验，还没有结论。", "Verifying. No result yet.")}</p>
    ) : (
      <p>{aiText("没有核验结论。", "There is no verification result.")}</p>
    );
  return (
    <section aria-label={aiText("核验报告", "Verification report")}>
      <Message
        size="small"
        positive={report.state === "pass" && !report.similar}
        negative={report.state === "fail"}
        warning={report.state === "inconclusive" || (report.state === "pass" && report.similar)}
        visible
      >
        <Message.Header>{aiText(...headlines[report.state])}</Message.Header>
        {report.similar && <p>{aiText("解法过于相似，请复核。", "The solutions look alike. Please review them.")}</p>}
        {job.publication.state !== "active" && ["data", "strengthen", "repair"].includes(part.goal) && (
          <p>{aiText("题目当前使用的数据没有变更。", "The problem's present data is unchanged.")}</p>
        )}
      </Message>
      {failed && <Reading failed again={again} />}
      {report.protocol && <AiProtocolReport protocol={report.protocol} />}
      {report.changes && <Changes changes={report.changes} targets={report.targets} />}
      {report.helper && <Helper helper={report.helper} />}
      {!working && part.repairs.length > 0 && (
        <div className={style.jobPageActions}>
          {part.repairs.map(artifact => (
            <Button key={artifact} type="button" size="small" onClick={() => setRepair(artifact)}>
              {aiText(`修复：${workName(artifact)}`, `Repair: ${workName(artifact)}`)}
            </Button>
          ))}
        </div>
      )}
      <Tables report={report} />
      {repair && (
        <AiWorkDialog
          problemId={job.problemId}
          order={{ goal: "repair", repair: { id: job.id, revision: job.revision, artifact: repair } }}
          onClose={() => setRepair(null)}
        />
      )}
    </section>
  );
});
