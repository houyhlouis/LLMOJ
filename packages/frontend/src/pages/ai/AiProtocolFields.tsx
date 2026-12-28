import React from "react";
import { Form } from "semantic-ui-react";

import { aiText } from "./api";
import style from "./Ai.module.less";

/** What an author can say about the messages of one of the solution's programs. Empty fields are left to the server. */
export interface AiProtocolStage {
  framing: "line" | "length";
  payloadBytes: string;
  min: string;
  max: string;
  queries: string;
  command: string;
  answer: string;
  /** Which messages the program may receive, one per line in their order; alternatives with " | " between them */
  incoming: string;
}
export const emptyStage = (): AiProtocolStage => ({
  ...{ framing: "line", payloadBytes: "", min: "", max: "", queries: "", command: "", answer: "", incoming: "" }
});

const whole = (text: string, from: number, to: number) =>
  /^-?\d+$/.test(text.trim()) && Number(text) >= from && Number(text) <= to ? Number(text) : null;
const bytes = (text: string) => new TextEncoder().encode(text).length;

/** One program's part for the server: only what was declared. Null if something can't be meant. */
function stageToSend(stage: AiProtocolStage): Record<string, unknown> | null {
  const given = (key: keyof AiProtocolStage) => !!stage[key].trim();
  const numbers = {
    payloadBytes: whole(stage.payloadBytes, 1, 16384),
    min: whole(stage.min, Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER),
    max: whole(stage.max, Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER),
    queries: whole(stage.queries, 0, 240)
  };
  if ((Object.keys(numbers) as (keyof typeof numbers)[]).some(key => given(key) && numbers[key] === null)) return null;
  if (numbers.min !== null && numbers.max !== null && numbers.min > numbers.max) return null;
  if (bytes(stage.command) > 16 || bytes(stage.answer) > 16) return null;
  const frame = (text: string) => (stage.framing === "line" ? `${text}\n` : `${bytes(text)}\n${text}`);
  const incoming = stage.incoming
    .split("\n")
    .filter(line => line.trim())
    .map(line => ({ oneOf: line.split(" | ").map(text => frame(text)) }));
  if (incoming.length > 512 || incoming.some(({ oneOf }) => oneOf.length > 16)) return null;
  const queries = {
    ...(given("queries") ? { max: numbers.queries } : {}),
    ...(given("command") ? { command: stage.command.trim() } : {}),
    ...(given("answer") ? { answer: stage.answer.trim() } : {})
  };
  const integer = {
    ...(given("min") ? { min: numbers.min } : {}),
    ...(given("max") ? { max: numbers.max } : {})
  };
  return {
    ...(stage.framing === "length" ? { framing: stage.framing } : {}),
    ...(given("payloadBytes") ? { payloadBytes: numbers.payloadBytes } : {}),
    ...(Object.keys(integer).length ? { integer } : {}),
    ...(Object.keys(queries).length ? { queries } : {}),
    ...(incoming.length ? { incoming } : {})
  };
}

/** The field of the request: nothing if nothing was declared, null while something can't be sent */
export function protocolToSend(stages: AiProtocolStage[]): { protocol?: { stages: object[] } } | null {
  const parts = stages.map(stageToSend);
  if (parts.includes(null)) return null;
  while (parts.length && !Object.keys(parts[parts.length - 1]).length) parts.pop();
  return parts.length ? { protocol: { stages: parts } } : {};
}

/** Everything here can stay empty: the problem's settings, its public samples and its helper say most of it */
export default function AiProtocolFields({
  value,
  disabled,
  onChange
}: {
  /** One for an interactive problem, two for the two runs of a communication problem */
  value: AiProtocolStage[];
  disabled: boolean;
  onChange: (value: AiProtocolStage[]) => void;
}) {
  return (
    <details className={style.startOptionsToggle}>
      <summary>{aiText("协议细节（可选）", "Protocol details (optional)")}</summary>
      <p className={style.notes}>
        {aiText(
          "默认使用公开样例的输入作为初始状态，其余按题目设置和题面确定。未声明的限制由交互程序判断，报告会注明未检查的项目。",
          "Public sample inputs are the starting states, and the rest comes from the problem's settings and statement. The helper judges what isn't declared, and the report names what wasn't checked."
        )}
      </p>
      {value.map((stage, index) => {
        const id = `ai-protocol-${index}`;
        const change = (fields: Partial<AiProtocolStage>) =>
          onChange(value.map((entry, i) => (i === index ? { ...entry, ...fields } : entry)));
        const input = (key: keyof AiProtocolStage, label: string, numeric = false, placeholder = "") => (
          <Form.Input
            id={`${id}-${key}`}
            label={label}
            inputMode={numeric ? "numeric" : undefined}
            autoComplete="off"
            autoCapitalize="off"
            placeholder={placeholder}
            value={stage[key]}
            onChange={(_e, { value: text }) => change({ [key]: text })}
          />
        );
        return (
          <fieldset key={index} className={style.workExample} disabled={disabled}>
            <legend>
              {value.length === 1
                ? aiText("解法与交互程序之间的消息", "Messages between solution and helper")
                : index === 0
                  ? aiText("第一个程序（发送方）", "First program (sender)")
                  : aiText("第二个程序（接收方，在新进程中启动）", "Second program (receiver, in a fresh process)")}
            </legend>
            <Form.Field>
              <label htmlFor={`${id}-framing`}>{aiText("消息格式", "Framing")}</label>
              <select
                id={`${id}-framing`}
                value={stage.framing}
                onChange={event => change({ framing: event.target.value as AiProtocolStage["framing"] })}
              >
                <option value="line">{aiText("每行一条消息", "One message per line")}</option>
                <option value="length">{aiText("先写长度，再写内容", "Length first, then the content")}</option>
              </select>
            </Form.Field>
            <div className={style.workExampleTexts}>
              {input("payloadBytes", aiText("单条消息最多字节数", "Bytes per message, at most"), true, "16384")}
              {input("min", aiText("消息中整数的最小值", "Smallest integer in a message"), true)}
              {input("max", aiText("消息中整数的最大值", "Largest integer in a message"), true)}
              {input("queries", aiText("询问次数上限（0–240）", "Query limit (0–240)"), true)}
              {input("command", aiText("询问词", "Query word"), false, "?")}
              {input("answer", aiText("回答词", "Answer word"), false, "!")}
            </div>
            <Form.TextArea
              id={`${id}-incoming`}
              label={aiText("允许发给此程序的消息", "Messages this program may receive")}
              aria-describedby={`${id}-incoming-note`}
              rows={3}
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              value={stage.incoming}
              onChange={(_e, { value: text }) => change({ incoming: String(text) })}
            />
            <p id={`${id}-incoming-note`} className={style.notes}>
              {aiText(
                "按顺序每行一条，多种可能之间写“ | ”，如“0 | 1”。不要填写隐藏数据。",
                "One per line in their order, with “ | ” between alternatives, e.g. “0 | 1”. Leave hidden data out."
              )}
            </p>
          </fieldset>
        );
      })}
      {!protocolToSend(value) && (
        <p className={style.notes} role="status">
          {aiText("请检查上面的数字和长度。", "Check the numbers and lengths above.")}
        </p>
      )}
    </details>
  );
}
