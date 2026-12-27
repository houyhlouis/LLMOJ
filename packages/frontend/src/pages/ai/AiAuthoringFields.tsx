import React from "react";
import { Form } from "semantic-ui-react";

import { aiText } from "./api";
import AiStartOptions, { labelledBy } from "./AiStartOptions";
import { AuthoringGoal, AuthoringOptions, METADATA_STEPS, MetadataStep } from "./authoring";
import style from "./Ai.module.less";

export const stepNames: Record<MetadataStep, () => string> = {
  source: () => aiText("查找来源", "Find source"),
  translate: () => aiText("补全翻译", "Fill missing translation"),
  tags: () => aiText("添加标签", "Add tags"),
  difficulty: () => aiText("评估难度", "Estimate difficulty")
};

const goalNames: Partial<Record<AuthoringGoal, () => string>> = {
  import: () => aiText("仅创建私有草稿", "Private draft only"),
  metadata: () => aiText("补全题目信息", "Complete metadata"),
  complete: () => aiText("完成出题", "Complete authoring")
};

/** What should be done with the problem, and how. Nothing here starts anything. */
export default function AiAuthoringFields({
  value,
  goals,
  sourceRequired,
  disabled,
  onChange
}: {
  value: AuthoringOptions;
  /** The goals to choose from; with a single one, there is nothing to choose */
  goals: AuthoringGoal[];
  /** The site wants to know where the problem comes from */
  sourceRequired?: boolean;
  disabled?: boolean;
  onChange: (value: AuthoringOptions) => void;
}) {
  const change = (next: Partial<AuthoringOptions>) => onChange({ ...value, ...next });
  const { goal, steps } = value;
  const withMetadata = goal === "metadata" || goal === "complete";
  return (
    <>
      {goals.length > 1 && (
        <fieldset className={style.choices} disabled={disabled}>
          <legend>{aiText("要完成什么？", "What should we do?")}</legend>
          {goals.map(name => (
            <label key={name}>
              <input type="radio" name="ai-goal" checked={goal === name} onChange={() => change({ goal: name })} />
              {goalNames[name]?.()}
            </label>
          ))}
        </fieldset>
      )}
      {withMetadata && (
        <fieldset className={style.choices} disabled={disabled}>
          <legend>{aiText("题目信息", "Metadata")}</legend>
          {METADATA_STEPS.map(step => {
            const locked = step === "source" && sourceRequired;
            return (
              <label key={step}>
                <input
                  type="checkbox"
                  checked={locked || steps.includes(step)}
                  disabled={locked}
                  onChange={({ target }) =>
                    change({ steps: target.checked ? [...steps, step] : steps.filter(other => other !== step) })
                  }
                />
                {stepNames[step]()}
              </label>
            );
          })}
          {goal === "complete" && (
            <label>
              <input
                type="checkbox"
                checked={value.tutorial}
                onChange={({ target }) => change({ tutorial: target.checked })}
              />
              {aiText("编写双语题解", "Write bilingual tutorial")}
            </label>
          )}
          {goal === "metadata" && !steps.length && !sourceRequired && (
            <p role="alert">
              {aiText("请至少选择一项。", "Choose at least one.")}{" "}
              {goals.includes("import") && (
                <button type="button" className={style.linkButton} onClick={() => change({ goal: "import" })}>
                  {aiText("改为仅创建私有草稿", "Make it a private draft only")}
                </button>
              )}
            </p>
          )}
        </fieldset>
      )}
      {goal === "complete" && (
        <details className={style.startOptionsToggle}>
          <summary>{aiText("高级设置", "Advanced settings")}</summary>
          <Form.Input
            className={style.importCount}
            type="number"
            min={5}
            max={1000}
            {...labelledBy("ai-import-count", aiText("测试数据组数（5–1000）", "Test cases (5–1000)"))}
            disabled={disabled}
            value={value.count}
            onChange={(_e, { value: count }) => change({ count: Number(count) })}
          />
          <AiStartOptions
            value={value.data}
            onChange={data => change({ data })}
            disabled={disabled}
            idPrefix="ai-authoring"
          />
        </details>
      )}
    </>
  );
}
