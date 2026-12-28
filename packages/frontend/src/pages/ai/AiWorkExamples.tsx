import React from "react";
import { Button, Form } from "semantic-ui-react";

import { aiText } from "./api";
import style from "./Ai.module.less";

/** Which programs the examples are for: a test package has both */
export interface AiExampleKinds {
  validator: boolean;
  checker: boolean;
}

/** Examples of one subtask that the problem's author has checked. The texts are sent as they are, to the last newline. */
export interface AiExample {
  subtask: string;
  input: string;
  boundary: string;
  invalidInput: string;
  whitespace: "tokens" | "strict";
  answer: string;
  alternative: string;
  invalidOutput: string;
}
const TEXTS: [keyof AiExample, keyof AiExampleKinds | null, () => string][] = [
  ["input", null, () => aiText("合法输入", "Legal input")],
  ["boundary", "validator", () => aiText("边界输入", "Boundary input")],
  ["invalidInput", "validator", () => aiText("非法输入", "Invalid input")],
  ["answer", "checker", () => aiText("正确答案", "Correct answer")],
  ["alternative", "checker", () => aiText("另一种正确答案", "Another valid answer")],
  ["invalidOutput", "checker", () => aiText("错误答案", "Wrong answer")]
];
const MAX_BYTES = 65536;

const fieldsOf = (kinds: AiExampleKinds) => TEXTS.filter(([, kind]) => !kind || kinds[kind]);
const size = (text: string) => new TextEncoder().encode(text).length;

/** What the server gets, or null while something is missing or can't be sent */
export function examplesToSend(examples: AiExample[], kinds: AiExampleKinds) {
  const rows = examples.map(example => ({
    subtask: Number(example.subtask),
    ...(kinds.validator ? { whitespace: example.whitespace } : {}),
    ...Object.fromEntries(fieldsOf(kinds).map(([key]) => [key, example[key]]))
  }));
  const numbers = rows.map(({ subtask }) => subtask);
  const complete = examples.every(example =>
    // An invalid input or output may well be empty
    fieldsOf(kinds).every(
      ([key]) => (key === "invalidInput" || key === "invalidOutput" || example[key]) && size(example[key]) <= MAX_BYTES
    )
  );
  if (!complete || !numbers.every(n => Number.isInteger(n) && n >= 1 && n <= 1000)) return null;
  if (new Set(numbers).size !== numbers.length || size(JSON.stringify(rows)) > 1024 * 1024) return null;
  return rows.sort((a, b) => a.subtask - b.subtask);
}

/** Examples are a help and never needed: the public samples and independently written ones are used in any case */
export default function AiWorkExamples({
  value,
  kinds,
  disabled,
  onChange
}: {
  value: AiExample[];
  kinds: AiExampleKinds;
  disabled: boolean;
  onChange: (value: AiExample[]) => void;
}) {
  const change = (index: number, fields: Partial<AiExample>) =>
    onChange(value.map((example, i) => (i === index ? { ...example, ...fields } : example)));
  const add = () => {
    const used = value.map(({ subtask }) => Number(subtask) || 0);
    onChange([
      ...value,
      {
        ...{ subtask: String(Math.max(0, ...used) + 1), whitespace: "tokens" },
        ...{ input: "", boundary: "", invalidInput: "", answer: "", alternative: "", invalidOutput: "" }
      }
    ]);
  };
  return (
    <details className={style.startOptionsToggle}>
      <summary>{aiText("你已核对的样例（可选）", "Examples you have checked (optional)")}</summary>
      <p className={style.notes}>
        {aiText(
          "公开样例和独立编写的样例会自动使用。你填写的样例优先，仅用于本站的检查，不会发给模型。",
          "Public samples and independently written examples are used anyway. Yours take precedence. They are only used for this site's checks and are never sent to a model."
        )}
      </p>
      {value.map((example, index) => (
        <fieldset key={index} className={style.workExample} disabled={disabled}>
          <legend>{aiText(`子任务 ${example.subtask}`, `Subtask ${example.subtask}`)}</legend>
          <Form.Input
            id={`ai-example-${index}-subtask`}
            className={style.workCount}
            label={aiText("子任务编号", "Subtask number")}
            type="number"
            min={1}
            max={1000}
            value={example.subtask}
            onChange={(_e, { value: subtask }) => change(index, { subtask })}
          />
          <div className={style.workExampleTexts}>
            {fieldsOf(kinds).map(([key, , name]) => (
              <Form.TextArea
                key={key}
                id={`ai-example-${index}-${key}`}
                label={name()}
                rows={3}
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
                value={example[key]}
                onChange={(_e, { value: text }) => change(index, { [key]: String(text) })}
              />
            ))}
          </div>
          {kinds.validator && (
            <div
              className={style.choices}
              role="radiogroup"
              aria-label={aiText("输入中的空白", "Whitespace in inputs")}
            >
              {(
                [
                  ["tokens", aiText("允许空白变化", "Flexible whitespace")],
                  ["strict", aiText("严格格式", "Strict format")]
                ] as const
              ).map(([whitespace, name]) => (
                <label key={whitespace}>
                  <input
                    type="radio"
                    name={`ai-example-${index}-whitespace`}
                    checked={example.whitespace === whitespace}
                    onChange={() => change(index, { whitespace })}
                  />
                  {name}
                </label>
              ))}
            </div>
          )}
          <Button type="button" size="mini" basic onClick={() => onChange(value.filter((_, i) => i !== index))}>
            {aiText("移除这组样例", "Remove these examples")}
          </Button>
        </fieldset>
      ))}
      <Button type="button" size="small" basic disabled={disabled} onClick={add}>
        {aiText("添加一个子任务的样例", "Add examples for a subtask")}
      </Button>
      {value.length > 0 && !examplesToSend(value, kinds) && (
        <p className={style.notes} role="status">
          {aiText(
            "请填写每组样例的全部内容，或移除这组样例。子任务编号不能重复。",
            "Fill in every field of these examples or remove them. Each subtask can appear once."
          )}
        </p>
      )}
    </details>
  );
}
