import React from "react";
import { Message, Table } from "semantic-ui-react";

import { aiText } from "./api";
import { workName } from "./AiJobProgress";
import type { AiProtocol } from "./jobClient";
import { counted, formatCount } from "./modelSettings";
import style from "./Ai.module.less";

/*
 * How an interactive or a communication problem's programs got on with each other. Only when, how much and in which
 * direction they wrote is known here: what they wrote never leaves the server.
 */

type Text = [zh: string, en: string];
type Check = AiProtocol["checks"][number];

const kinds: Record<Check["kind"], Text> = {
  inspect: ["程序接口", "Interface"],
  link: ["编译和链接", "Compile and link"],
  simulate: ["模拟运行", "Simulation"],
  malformed: ["异常消息", "Malformed message"]
};
const simulators: Record<Check["simulator"], Text | null> = {
  author: ["题目自带的交互程序", "The problem's helper"],
  draft: ["草稿", "Draft"],
  independent: ["独立编写的模拟器", "Independent simulator"],
  none: null
};
const faults: Record<string, Text> = {
  truncated: ["消息被截断", "truncated"],
  oversized: ["消息过长", "too long"],
  empty: ["空消息", "empty"],
  non_numeric: ["不是数字", "not a number"],
  out_of_range: ["数值超出范围", "out of range"],
  silence: ["没有消息", "silence"],
  broken_pipe: ["连接中断", "broken connection"]
};
const causes: Record<string, Text> = {
  compile_error: ["编译失败", "Compilation failed"],
  missing_symbol: ["缺少题目要求的函数", "A required function is missing"],
  extra_symbol: ["定义了不该定义的函数", "A function is defined that shouldn't be"],
  wrong_signature: ["函数的参数或返回值不符", "A function has the wrong parameters or result"],
  own_main: ["不应包含 main 函数", "The program must not have a main function"],
  missing_callback: ["缺少回调函数", "A callback is missing"],
  wrong_owner: ["函数由错误的一方提供", "The wrong side provides a function"],
  bad_framing: ["消息格式错误", "Wrong message format"],
  wrong_length: ["消息长度错误", "Wrong message length"],
  no_flush: ["输出后没有刷新缓冲区", "Output wasn't flushed"],
  deadlock: ["双方都在等待对方", "Both sides wait for each other"],
  livelock: ["一直交换消息，没有进展", "Messages go on without progress"],
  excess_queries: ["询问次数过多", "Too many queries"],
  illegal_query: ["询问不合法", "Illegal query"],
  information_flow: ["得到了不该得到的信息", "Received information it must not have"],
  early_exit: ["过早退出", "Exited too early"],
  helper_failure: ["交互程序出错，无法判断解答", "The helper failed. The solution is undecided"],
  accepted_malformed: ["没有拒绝异常消息", "Accepted a malformed message"],
  rejected: ["答案错误", "Wrong answer"],
  resource_limit: ["超出时间或内存限制", "Time or memory limit"]
};
const roles: Record<string, Text> = {
  std: ["解法", "Solution"],
  interface: ["程序接口", "Interface"],
  both: ["双方", "Both sides"]
};
const uncheckedNames: Record<string, Text> = {
  information_flow: ["信息泄露", "information flow"],
  illegal_query: ["询问是否合法", "legality of queries"],
  excess_queries: ["询问次数", "number of queries"],
  non_numeric: ["非数字消息", "messages that aren't numbers"],
  out_of_range: ["超出范围的数值", "numbers out of range"],
  simulation: ["模拟运行", "simulation"],
  independence: ["独立核验", "independent verification"],
  framing: ["异常消息", "malformed messages"]
};
const frames: Record<string, Text> = {
  message: ["消息", "Message"],
  query: ["询问", "Query"],
  answer: ["回答", "Answer"],
  invalid: ["无效", "Invalid"]
};
const named = (names: Record<string, Text>, key: string) => (names[key] ? aiText(...names[key]) : workName(key));
/** What isn't checked, in words. Malformed messages that didn't fit are left out example by example (malformed.2.1). */
export function uncheckedList(keys: string[]) {
  const isExample = (key: string) => key.startsWith("malformed.");
  const { size } = new Set(keys.filter(isExample).map(key => key.split(".")[1]));
  return [
    ...keys.filter(key => !isExample(key)).map(key => named(uncheckedNames, key)),
    ...(size ? [aiText(`${size} 个样例的异常消息`, `malformed messages in ${counted(size, "example")}`)] : [])
  ].join(aiText("、", ", "));
}

function Transcript({ check: { transcript, truncated, status } }: { check: Check }) {
  if (!transcript.length && !truncated) return null;
  return (
    <details open={status === "failed"} className={style.startOptionsToggle}>
      <summary>{aiText("消息记录", "Message history")}</summary>
      <Table unstackable compact="very" basic="very" className={style.checkTable}>
        <Table.Header>
          <Table.Row>
            <Table.HeaderCell scope="col">{aiText("方向", "Direction")}</Table.HeaderCell>
            <Table.HeaderCell scope="col">{aiText("时间", "Time")}</Table.HeaderCell>
            <Table.HeaderCell scope="col">{aiText("字节", "Bytes")}</Table.HeaderCell>
          </Table.Row>
        </Table.Header>
        <Table.Body>
          {transcript.map(({ stage, direction, atMs, bytes, frame }, index) => (
            <Table.Row key={index}>
              <Table.Cell>
                {direction === "to_helper"
                  ? aiText("解法 → 交互程序", "Solution → helper")
                  : aiText("解法 ← 交互程序", "Solution ← helper")}
                <small>
                  {named(frames, frame)}
                  {stage > 1 && aiText(` · 第 ${stage} 个程序`, ` · Program ${stage}`)}
                </small>
              </Table.Cell>
              <Table.Cell>{formatCount(atMs)} ms</Table.Cell>
              <Table.Cell>{formatCount(bytes)}</Table.Cell>
            </Table.Row>
          ))}
        </Table.Body>
      </Table>
      <p className={style.notes}>
        {aiText("不显示消息内容和私有状态。", "Message contents and private state are left out.")}
        {truncated && ` ${aiText("仅显示部分记录。", "Some messages aren't shown.")}`}
      </p>
    </details>
  );
}

function CheckLine({ check }: { check: Check }) {
  const { kind, simulator, example, fault, stage, status, diagnosis } = check;
  return (
    <li data-outcome={status === "failed" ? "fail" : "pass"}>
      <strong>{aiText(...kinds[kind])}</strong>
      {[
        simulators[simulator] && aiText(...simulators[simulator]),
        example && aiText(`样例 ${example}`, `example ${example}`),
        fault && named(faults, fault),
        stage && aiText(`第 ${stage} 个程序`, `program ${stage}`),
        status === "failed" ? aiText("未通过", "Failed") : aiText("通过", "Passed")
      ]
        .filter(Boolean)
        .map(text => ` · ${text}`)}
      {diagnosis && (
        <p className={style.attention}>
          {named(roles, diagnosis.role)}
          {aiText("：", ": ")}
          {named(causes, diagnosis.cause)}
        </p>
      )}
      <Transcript check={check} />
    </li>
  );
}

/** Whether the programs that act for the problem agree, what they found, and what nobody has looked at */
export default function AiProtocolReport({ protocol }: { protocol: AiProtocol }) {
  const { agreement, assurance, checks, omitted } = protocol;
  // What failed is why somebody looks here. The checks that passed, often dozens, are a list to consult.
  const open = [
    ...checks.filter(({ status }) => status === "failed"),
    ...checks.filter(({ status }) => !["failed", "passed"].includes(status))
  ];
  const passed = checks.filter(({ status }) => status === "passed");
  const lines = (list: Check[]) => (
    <ol className={style.solutionChecks}>
      {list.map((check, index) => (
        <CheckLine key={index} check={check} />
      ))}
    </ol>
  );
  return (
    <section aria-label={aiText("交互协议", "Protocol")}>
      <h3>{aiText("交互协议", "Protocol")}</h3>
      {agreement === "agree" && assurance === "independent" && (
        <p>{aiText("两个模拟器的结论一致。", "Both simulators agree.")}</p>
      )}
      {agreement === "disagree" && (
        <Message
          warning
          visible
          size="small"
          content={aiText("两个模拟器的结论不同，请核对协议。", "The simulators disagree. Review the protocol.")}
        />
      )}
      {assurance === "author-only" && (
        <p>
          {aiText(
            "仅运行了题目自带的交互程序，缺少独立核验。",
            "Only the problem's helper ran. Independent verification is missing."
          )}
        </p>
      )}
      {protocol.unchecked.length > 0 && (
        <p>
          <strong>{aiText("未检查：", "Not checked: ")}</strong>
          {uncheckedList(protocol.unchecked)}
        </p>
      )}
      {open.length > 0 && lines(open)}
      {passed.length > 0 && (
        <details className={style.startOptionsToggle}>
          <summary>
            {aiText(
              `${formatCount(passed.length)} 项协议检查已通过`,
              `${counted(passed.length, "protocol check")} passed`
            )}
          </summary>
          {lines(passed)}
        </details>
      )}
      {omitted > 0 && (
        <p className={style.notes}>
          {aiText(`另有 ${omitted} 项更早的检查未显示。`, `${formatCount(omitted)} earlier checks aren't shown.`)}
        </p>
      )}
    </section>
  );
}
