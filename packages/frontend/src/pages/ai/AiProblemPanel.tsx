import React, { useState } from "react";
import CapacityHint from "@/components/CapacityHint";
import { Button, Dropdown, Form, Header, Message } from "semantic-ui-react";
import { observer } from "mobx-react";
import { appState } from "@/appState";
import { Link } from "@/utils/hooks";
import { AiJobSummary, aiText, actionName, startAiJob } from "./api";
import AiJobs from "./AiJobs";
import AiAuthoringPanel, { authoringGoals } from "./AiAuthoringPanel";
import AiStartOptions, { defaultStartOptions, startOptionFields } from "./AiStartOptions";
import AiWorkDialog, { AiWorkOrder, workGoals } from "./AiWorkDialog";
import style from "./Ai.module.less";
import { keyboardMenu } from "@/utils/keyboard";
export { startAiAfterSave } from "./api";

type Order = { name: keyof typeof workGoals; order: AiWorkOrder };
const solutionOrders: Order[] = [
  { name: "solve", order: { goal: "solve" } },
  { name: "verify", order: { goal: "verify" } }
];
/** Verified by programs of independent sessions, and never in use before somebody approves it */
const traditionalOrders: Order[] = [
  { name: "official", order: { goal: "data" } },
  { name: "strengthen", order: { goal: "strengthen" } },
  { name: "validator", order: { goal: "validator" } },
  { name: "checker", order: { goal: "checker" } }
];
const protocolOrders: Order[] = [
  { name: "official", order: { goal: "data" } },
  { name: "helper", order: { goal: "helper" } }
];

/** The single steps that have no review of their own */
const steps = ["source", "tags", "difficulty", "testdata"];

export const AiProblemPanel = observer(function AiProblemPanel({
  problemId,
  problemType,
  unsaved,
  revision,
  onCompleted
}: {
  problemId: number;
  problemType: string;
  /** The page has changes that the saved problem doesn't have */
  unsaved?: boolean;
  /** Of the statement that the page shows, if it shows one */
  revision?: string;
  onCompleted?: (job: AiJobSummary) => void;
}) {
  const [count, setCount] = useState(20),
    [error, setError] = useState(""),
    [pending, setPending] = useState(false),
    [refreshKey, setRefreshKey] = useState(0),
    [startOptions, setStartOptions] = useState(defaultStartOptions),
    [work, setWork] = useState<AiWorkOrder>(null),
    [authoring, setAuthoring] = useState<keyof typeof authoringGoals>(null);
  if (!appState.currentUserHasPrivilege("UseAi" as any)) return null;
  const generate = async (action: string) => {
    setPending(true);
    setError("");
    try {
      await startAiJob({
        problemId,
        action,
        // The options are about test data
        ...(action === "testdata" ? { count, ...startOptionFields({ ...startOptions, workflow: "default" }) } : {})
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
  // The site lets models work on programs by themselves, and the answers can be compared or a helper judges them
  const canSolve =
    ["Traditional", "Interaction", "Communication"].includes(problemType) &&
    !!appState.serverPreference.misc.aiSolutions;
  const dataOrders = problemType === "Traditional" ? traditionalOrders : protocolOrders;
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
      <div className={style.problemToolbar}>
        {(Object.keys(authoringGoals) as (keyof typeof authoringGoals)[])
          .filter(goal => goal !== "complete" || canGenerate)
          .map(goal => (
            <Button
              key={goal}
              size="small"
              type="button"
              primary={goal === "complete"}
              aria-expanded={authoring === goal}
              onClick={() => setAuthoring(authoring === goal ? null : goal)}
            >
              {authoringGoals[goal]()}
            </Button>
          ))}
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
              solutionOrders.map(({ name, order }) => (
                <Dropdown.Item key={name} text={aiText(...workGoals[name].name)} onClick={() => setWork(order)} />
              ))}
            {canSolve && canGenerate && (
              <>
                <Dropdown.Divider />
                {dataOrders.map(({ name, order }) => (
                  <Dropdown.Item key={name} text={aiText(...workGoals[name].name)} onClick={() => setWork(order)} />
                ))}
              </>
            )}
            {canSolve && <Dropdown.Divider />}
            {steps
              .filter(action => action !== "testdata" || canGenerate)
              .map(action => (
                <Dropdown.Item
                  key={action}
                  text={actionName(action)}
                  disabled={action === "testdata" && invalidCount}
                  onClick={() => generate(action)}
                />
              ))}
          </Dropdown.Menu>
        </Dropdown>
      </div>
      {authoring && (
        <AiAuthoringPanel
          key={authoring}
          problemId={problemId}
          revision={revision}
          goal={authoring}
          unsaved={unsaved}
          onClose={() => setAuthoring(null)}
        />
      )}
      {canGenerate && (
        <details className={style.startOptionsToggle}>
          <summary>{aiText("测试数据的选项", "Options for test data")}</summary>
          <Form onSubmit={e => e.preventDefault()}>
            <Form.Input
              className={style.importCount}
              label={aiText("测试数据组数（5–1000）", "Test cases (5–1000)")}
              id="ai-problem-count"
              type="number"
              min={5}
              max={1000}
              value={count}
              onChange={(_e, value) => setCount(Number(value.value))}
            />
            <AiStartOptions value={startOptions} onChange={setStartOptions} disabled={pending} ordered={false} />
          </Form>
        </details>
      )}
      <AiJobs
        problemId={problemId}
        refreshKey={refreshKey}
        // Work on a solution changes nothing about the problem
        onCompleted={job => !["solve", "verify"].includes(job.action) && onCompleted?.(job)}
      />
      {work && (
        <AiWorkDialog
          key={work.goal}
          problemId={problemId}
          problemType={problemType}
          order={work}
          unsaved={unsaved}
          onClose={() => setWork(null)}
        />
      )}
    </section>
  );
});
export default AiProblemPanel;
