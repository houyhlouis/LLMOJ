import React, { useRef, useState } from "react";
import { Button, Form, Message } from "semantic-ui-react";
import { observer } from "mobx-react";

import { useNavigationChecked } from "@/utils/hooks";
import { aiText } from "./api";
import AiAuthoringFields from "./AiAuthoringFields";
import AiAuthoringReview from "./AiAuthoringReview";
import { defaultStartOptions } from "./AiStartOptions";
import { authoringFields, AuthoringGoal, AuthoringOptions, METADATA_STEPS, useAuthoring } from "./authoring";
import style from "./Ai.module.less";

type ProblemGoal = Exclude<AuthoringGoal, "import">;

export const authoringGoals: Record<ProblemGoal, () => string> = {
  complete: () => aiText("完成出题", "Complete authoring"),
  metadata: () => aiText("补全题目信息", "Complete metadata"),
  translate: () => aiText("翻译题面", "Translate statement"),
  tutorial: () => aiText("编写题解", "Generate tutorial")
};

/** How a translation deals with what's there. People's own text is never replaced unasked. */
function TranslationFields({
  value,
  disabled,
  onChange
}: {
  value: AuthoringOptions;
  disabled: boolean;
  onChange: (value: AuthoringOptions) => void;
}) {
  const choices: [string, Partial<AuthoringOptions>, string][] = [
    [
      "fill",
      { translationMode: undefined, translationTarget: undefined },
      aiText("补全缺失的内容", "Fill in what is missing")
    ],
    [
      "zh_CN",
      { translationMode: "review", translationTarget: "zh_CN" },
      aiText("仅查看建议：中文题面", "Review suggestions only: Chinese statement")
    ],
    [
      "en_US",
      { translationMode: "review", translationTarget: "en_US" },
      aiText("仅查看建议：英文题面", "Review suggestions only: English statement")
    ]
  ];
  const chosen = value.translationMode === "review" ? value.translationTarget : "fill";
  return (
    <fieldset className={style.choices} disabled={disabled}>
      <legend>{aiText("怎样翻译？", "How should it be translated?")}</legend>
      {choices.map(([key, change, name]) => (
        <label key={key}>
          <input
            type="radio"
            name="ai-translation"
            checked={chosen === key}
            onChange={() => onChange({ ...value, ...change })}
          />
          {name}
        </label>
      ))}
    </fieldset>
  );
}

/** One piece of work on a problem that exists: its choices, and what they mean, before anything starts */
export default observer(function AiAuthoringPanel({
  problemId,
  revision,
  goal,
  unsaved,
  onClose
}: {
  problemId: number;
  /** Of the statement that the page shows, if it shows one */
  revision?: string;
  goal: ProblemGoal;
  /** The page has changes that the saved problem doesn't have, and the work is about the saved one */
  unsaved?: boolean;
  onClose: () => void;
}) {
  const navigation = useNavigationChecked();
  const choices = useRef<HTMLDivElement>(null);
  const [options, setOptions] = useState<AuthoringOptions>({
    ...{ goal, steps: METADATA_STEPS, tutorial: true, count: 20, data: defaultStartOptions },
    ...{ problemType: "auto", communicationMode: "auto" }
  });
  const { count, steps } = options;
  const usable =
    !unsaved &&
    (goal !== "metadata" || steps.length > 0) &&
    (goal !== "complete" || (Number.isInteger(count) && count >= 5 && count <= 1000));
  const authoring = useAuthoring(authoringFields(options), {
    subject: { problemId, ...(revision ? { expectedRevision: revision } : {}) },
    ready: usable,
    onStarted: id => navigation.navigate(`/ai/jobs/${id}`)
  });
  const busy = ["starting", "lost"].includes(authoring.phase);
  return (
    <section
      className={style.authoringPanel}
      aria-label={authoringGoals[goal]()}
      onKeyDown={event => {
        if (event.key === "Escape" && !busy) onClose();
      }}
    >
      <h3>{authoringGoals[goal]()}</h3>
      {unsaved && <Message warning visible content={aiText("请先保存题目。", "Save the problem first.")} />}
      <Form onSubmit={event => event.preventDefault()}>
        <div ref={choices} tabIndex={-1} className={style.importGoals}>
          {goal === "translate" ? (
            <TranslationFields value={options} disabled={busy} onChange={setOptions} />
          ) : (
            <AiAuthoringFields
              value={options}
              goals={[goal]}
              sourceRequired={authoring.view?.searchPolicy === "required"}
              disabled={busy}
              onChange={setOptions}
            />
          )}
          {goal === "tutorial" && (
            <p className={style.notes}>
              {aiText(
                "需要与题目匹配、已启用的参考程序。会创建中文和英文两篇题解。",
                "Needs an active reference program that matches the problem. Creates one tutorial in Chinese and one in English."
              )}
            </p>
          )}
        </div>
        {!authoring.view && authoring.phase === "checking" && <p role="status">{aiText("正在检查…", "Checking…")}</p>}
        <AiAuthoringReview goal={goal} authoring={authoring} onChangeScope={() => choices.current?.focus()} />
      </Form>
      <Button type="button" size="small" disabled={authoring.phase === "starting"} onClick={onClose}>
        {aiText("返回", "Back")}
      </Button>
    </section>
  );
});
