import React, { useState } from "react";
import CapacityHint from "@/components/CapacityHint";
import { Button, Dropdown, Form, Header, Message } from "semantic-ui-react";
import { observer } from "mobx-react";
import { appState } from "@/appState";
import { Link } from "@/utils/hooks";
import { AiJobSummary, aiText, actionName, startAiJob } from "./api";
import AiJobs from "./AiJobs";
import AiStartOptions, { defaultStartOptions, startOptionFields } from "./AiStartOptions";
import AiWorkDialog, { workGoals } from "./AiWorkDialog";
import style from "./Ai.module.less";
import { keyboardMenu } from "@/utils/keyboard";
export { startAiAfterSave } from "./api";

/** The single steps. A translation fills in what is missing, or suggests changes to what is there. */
const steps: { action: string; fields?: Record<string, string>; text: () => string }[] = [
  { action: "source", text: () => actionName("source") },
  { action: "translate", text: () => aiText("翻译：补全缺失的内容", "Translate: fill in what is missing") },
  {
    action: "translate",
    fields: { translationMode: "review", translationTarget: "zh_CN" },
    text: () => aiText("翻译：对中文题面提出修改建议", "Translate: suggest changes to the Chinese statement")
  },
  {
    action: "translate",
    fields: { translationMode: "review", translationTarget: "en_US" },
    text: () => aiText("翻译：对英文题面提出修改建议", "Translate: suggest changes to the English statement")
  },
  ...["tags", "difficulty", "tutorial", "testdata"].map(action => ({ action, text: () => actionName(action) }))
];

export const AiProblemPanel = observer(function AiProblemPanel({
  problemId,
  problemType,
  unsaved,
  onCompleted
}: {
  problemId: number;
  problemType: string;
  /** The page has changes that the saved problem doesn't have */
  unsaved?: boolean;
  onCompleted?: (job: AiJobSummary) => void;
}) {
  const [count, setCount] = useState(20),
    [error, setError] = useState(""),
    [pending, setPending] = useState(false),
    [refreshKey, setRefreshKey] = useState(0),
    [startOptions, setStartOptions] = useState(defaultStartOptions),
    [work, setWork] = useState<"solve" | "verify">(null);
  if (!appState.currentUserHasPrivilege("UseAi" as any)) return null;
  const generate = async (action: string, fields: Record<string, string> = {}) => {
    setPending(true);
    setError("");
    try {
      await startAiJob({
        problemId,
        action,
        count,
        ...fields,
        // The order of work applies to "Run all"; what the model may see of uploaded samples to test data
        ...startOptionFields({
          workflow: action === "all" ? startOptions.workflow : "default",
          corpusPolicy: ["all", "testdata"].includes(action) ? startOptions.corpusPolicy : "private",
          candidatePreview: ["all", "testdata"].includes(action) ? startOptions.candidatePreview : "site"
        })
      });
      setRefreshKey(x => x + 1);
    } catch (e) {
      setError(e.message);
    } finally {
      setPending(false);
    }
  };
  const canGenerate =
    ["Traditional", "Interaction", "Communication"].includes(problemType) &&
    appState.currentUserHasPrivilege("GenerateTestdata" as any);
  // Its answers can be compared, and the site lets a model work on a solution by itself
  const canSolve = problemType === "Traditional" && !!appState.serverPreference.misc.aiSolutions;
  const invalidCount = !Number.isInteger(count) || count < 5 || count > 1000;
  return (
    <section className={style.problemPanel}>
      <div className={style.panelHeading}>
        <Header as="h3">{aiText("AI 辅助", "AI assistance")}</Header>
        <Link href="/ai/configuration">{aiText("配置 AI API", "AI API Configuration")}</Link>
      </div>
      <p className={style.notes}>
        {aiText(
          "使用已保存的题面与评测协议执行。生成数据时优先验证题解中的 C++ 标程，再决定是否独立生成。任务在后台继续运行，返回页面可查看进度。",
          "Uses the saved statement and judging protocol. Test-data generation first checks C++ reference code from tutorials before deciding whether to generate it independently. Jobs continue in the background; return here to check progress."
        )}
      </p>
      {problemType === "SubmitAnswer" && (
        <p className={style.notes}>
          {aiText(
            "提交答案题可使用题面信息、翻译和题解等 AI 功能，暂不支持自动生成数据。",
            "Output-only tasks support AI metadata, translation and tutorials; automatic test-data generation is not available."
          )}
        </p>
      )}
      {error && <Message negative>{error}</Message>}
      {canGenerate && <CapacityHint role="AiExecution" />}
      <Form className={style.problemToolbar} onSubmit={e => e.preventDefault()}>
        {canGenerate && (
          <>
            <Form.Input
              inline
              className={style.caseCount}
              label={aiText("数据组数", "Test cases")}
              aria-label={aiText("测试数据组数（5–1000）", "Test cases (5–1000)")}
              type="number"
              min={5}
              max={1000}
              value={count}
              onChange={(_e, value) => setCount(Number(value.value))}
            />
            <Button
              size="small"
              type="button"
              primary
              disabled={pending || invalidCount}
              loading={pending}
              onClick={() => generate("all")}
            >
              {actionName("all")}
            </Button>
          </>
        )}
        <Dropdown
          {...keyboardMenu}
          button
          className="small"
          text={aiText("单步执行", "Run a step")}
          disabled={pending}
          aria-label={aiText("单步执行 AI 功能", "Run an AI step")}
        >
          <Dropdown.Menu>
            {canSolve &&
              (["solve", "verify"] as const).map(goal => (
                <Dropdown.Item key={goal} text={aiText(...workGoals[goal].name)} onClick={() => setWork(goal)} />
              ))}
            {steps
              .filter(({ action }) => action !== "testdata" || canGenerate)
              .map(({ action, fields, text }, i) => (
                <Dropdown.Item
                  key={i}
                  text={text()}
                  disabled={action === "testdata" && invalidCount}
                  onClick={() => generate(action, fields)}
                />
              ))}
          </Dropdown.Menu>
        </Dropdown>
        {canGenerate && <span className={style.rangeNote}>{aiText("5–1000 组", "5–1000 cases")}</span>}
      </Form>
      <details className={style.startOptionsToggle}>
        <summary>{aiText("更多选项", "More options")}</summary>
        <Form onSubmit={e => e.preventDefault()}>
          <AiStartOptions value={startOptions} onChange={setStartOptions} disabled={pending} testdata={canGenerate} />
        </Form>
      </details>
      <AiJobs
        problemId={problemId}
        refreshKey={refreshKey}
        // Work on a solution changes nothing about the problem
        onCompleted={job => !["solve", "verify"].includes(job.action) && onCompleted?.(job)}
      />
      {work && (
        <AiWorkDialog
          key={work}
          problemId={problemId}
          order={{ goal: work }}
          unsaved={unsaved}
          onClose={() => setWork(null)}
        />
      )}
    </section>
  );
});
export default AiProblemPanel;
