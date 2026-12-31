import React from "react";
import { Message } from "semantic-ui-react";

import { actionName, aiText, stepText, type AiJobDetail } from "./api";
import type { AiJobStatus } from "./jobClient";
import style from "./Ai.module.less";

type Issue = ApiTypes.AiAuthoringValidationDto["history"][number];
const reasons: Record<Issue["reason"], [string, string]> = {
  unknown_key: ["出现未定义的字段", "Unexpected field"],
  missing_field: ["缺少必填字段", "Required field missing"],
  type_mismatch: ["JSON 类型错误", "Wrong JSON type"],
  invalid_json: ["无法解析 JSON", "Invalid JSON"],
  out_of_range: ["数值超出范围", "Value outside allowed range"],
  id_duplicate: ["子任务编号重复", "Duplicate subtask ID"],
  score_total: ["子任务总分必须为 100", "Subtask points must total 100"],
  coverage_too_many: ["覆盖项太多", "Too many coverage entries"],
  text_too_long: ["文本过长", "Text too long"],
  empty_text: ["文本为空", "Empty text"],
  resource_limits: ["请核对时间和内存限制", "Check time and memory limits"],
  protocol_conflict: ["请核对交互协议和接口", "Check the protocol and interface"],
  invalid_envelope: ["源码格式无效", "Invalid code block"],
  empty_program: ["返回的程序为空", "Empty program"],
  program_too_large: ["源码过大", "Program exceeds byte limit"],
  missing_entry: ["程序缺少 main 入口", "Missing main entry point"],
  target_infeasible: ["错误解法无法满足样例要求", "Infeasible challenge"],
  public_baseline: ["已有公开样例能拦截该解法", "A public example already catches this challenge"],
  private_baseline: ["现有非公开检查未通过", "An existing private check failed"],
  replacement_invalid: ["替代方案未保留全部要求", "Replacement failed the target requirements"]
};

export function issueText(issue: Issue) {
  const name = stepText("testdata." + issue.role);
  const parts = [
    name + (issue.ordinal ? " #" + issue.ordinal : ""),
    aiText(...(reasons[issue.reason] || ["校验失败", "Validation failed"]))
  ];
  if (issue.stage === "initial_plan") {
    if (issue.index != null) parts.push(aiText("子任务 ", "Subtask ") + (issue.index + 1));
    parts.push(issue.field);
  }
  if (issue.reason === "public_baseline" && issue.sample && issue.verdict)
    parts.push(aiText("样例 ", "Example ") + issue.sample + " " + issue.verdict);
  if (issue.reason !== "private_baseline") {
    if (issue.bytes != null) parts.push(issue.bytes.toLocaleString() + aiText(" 字节", " bytes"));
    if (issue.limit != null) parts.push(aiText("限制 ", "Limit ") + issue.limit.toLocaleString());
  }
  return parts.join(" · ");
}

export function AiAuthoringStatus({ job, detail }: { job: AiJobStatus; detail: AiJobDetail }) {
  const work = job.dataWork;
  const validation = job.authoringValidation || detail.authoringValidation;
  const failed = job.status === "failed";
  const blocked =
    failed &&
    !!work &&
    job.publication.state === "none" &&
    (detail.summary.stage.step.startsWith("testdata") || !!work.tutorialWaiting);
  const draft = job.action === "import" && detail.summary.problem && detail.summary.problem.displayId == null;
  const changed = detail.errorCode === "PROBLEM_CHANGED_DURING_AI";
  const relevant = validation?.history.filter(item => item.attempt === job.attempt) || [];
  const last = relevant[relevant.length - 1];
  const prior = !last && ["INVALID_TEST_PLAN", "INVALID_GENERATED_CODE"].includes(detail.errorCode);
  if (!failed || (!blocked && !last && !prior && !changed)) return null;
  return (
    <Message warning visible size="small" role="status">
      {blocked && (
        <Message.Header>
          {draft
            ? aiText("私有草稿已创建 · 测试数据受阻", "Private draft created · Test data blocked")
            : aiText("本次任务尚未启用测试数据", "This job has no active test data")}
        </Message.Header>
      )}
      {work?.metadata?.length > 0 && (
        <p>
          {aiText("已完成 ", "Completed ")}
          {work.metadata.map(actionName).join(" · ")}
        </p>
      )}
      {work?.tutorialWaiting && <p>{aiText("题解正在等待测试数据。", "The tutorial is waiting for test data.")}</p>}
      {blocked && draft && (
        <p>
          {aiText(
            "使用此草稿前，请先核对并启用测试数据。",
            "Check and activate the test data before using this draft in a contest."
          )}
        </p>
      )}
      {last && <p>{issueText(last)}</p>}
      {prior && (
        <p>{aiText("旧任务没有记录具体字段或原因。", "The earlier job did not record the field or reason.")}</p>
      )}
      {changed ? (
        <p>
          {aiText(
            "请打开现有草稿，重新核对题面与来源，再从当前版本发起新任务。",
            "Open the existing draft, review its statement and source, then start a new task from the current revision."
          )}
        </p>
      ) : (
        last?.next === "review" && (
          <p>
            {aiText(
              "重试前请核对失败原因及预计新增用量。",
              "Review the cause and estimated new usage before retrying."
            )}
          </p>
        )
      )}
      {validation?.history.length > 1 && (
        <details className={style.notes}>
          <summary>{aiText("校验记录", "Validation history")}</summary>
          <ul>
            {validation.history.map((issue, i) => (
              <li key={i}>
                {aiText("尝试 ", "Attempt ")}
                {issue.attempt} · {issueText(issue)}
              </li>
            ))}
          </ul>
        </details>
      )}
    </Message>
  );
}
