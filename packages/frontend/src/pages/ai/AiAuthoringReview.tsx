import React, { useEffect, useRef } from "react";
import { Button, Message } from "semantic-ui-react";

import CapacityHint from "@/components/CapacityHint";
import { Link } from "@/utils/hooks";
import { aiText, stepText } from "./api";
import { AiAttachmentReviewList } from "./AiAttachmentReview";
import { stepNames } from "./AiAuthoringFields";
import { AiEstimateView } from "./AiEstimate";
import AiJudgeReview from "./AiJudgeReview";
import AiUrlReview from "./AiUrlReview";
import { Authoring, AuthoringGoal, AuthoringPlan, conditionText, METADATA_STEPS, permissionNames } from "./authoring";
import { offersManualEntry } from "./urlImport";
import style from "./Ai.module.less";

const confirmText = (goal: AuthoringGoal) =>
  ({
    import: aiText("创建私有草稿", "Create private draft"),
    metadata: aiText("开始补全", "Start metadata work"),
    translate: aiText("开始翻译", "Start translating"),
    tutorial: aiText("开始编写题解", "Start the tutorial"),
    complete: aiText("开始出题", "Start authoring")
  })[goal];

const isMetadata = (action: string) => (METADATA_STEPS as string[]).includes(action);

/** The work in the server's order. Metadata that is done side by side is one entry with its parts. */
function workOf(actions: string[], engine: string): { name: string; parts: string[] }[] {
  const work: { name: string; parts: string[] }[] = [];
  let group: string[] = null;
  for (const action of actions) {
    if (engine === "graph" && isMetadata(action) && action !== "source") {
      if (!group) work.push({ name: aiText("补全信息", "Complete metadata"), parts: (group = []) });
      group.push(stepNames[action as keyof typeof stepNames]());
    } else {
      group = null;
      work.push({
        name:
          action === "import"
            ? aiText("创建私有草稿", "Create a private draft")
            : isMetadata(action)
              ? stepNames[action as keyof typeof stepNames]()
              : stepText(action),
        parts: []
      });
    }
  }
  return work;
}

const limitText = (value: number) => (value ? value.toLocaleString() : aiText("未设上限", "No limit"));

function Costs({ plan }: { plan: AuthoringPlan }) {
  const { limits, phases } = plan;
  return (
    <details>
      <summary>{aiText("费用与限制", "Costs and limits")}</summary>
      <ul className={style.runList}>
        {phases.map((phase, i) => (
          <li key={i}>
            {stepText(phase.action)}
            {phase.model && ` · ${phase.model}`}
            {phase.optional && ` · ${aiText("按需", "if needed")}`}
          </li>
        ))}
      </ul>
      {limits && (
        <dl className={`${style.facts} ${style.shortFacts}`}>
          <dt>{aiText("每个任务的请求", "Requests per job")}</dt>
          <dd>{limitText(limits.jobRequests)}</dd>
          <dt>{aiText("每日请求", "Requests per day")}</dt>
          <dd>{limitText(limits.userDailyRequests)}</dd>
          <dt>{aiText("每日词元", "Tokens per day")}</dt>
          <dd>{limitText(limits.userDailyTokens)}</dd>
        </dl>
      )}
    </details>
  );
}

/**
 * What will be done, with which rights, what becomes public and what it may cost; and one button that starts exactly
 * that. It stands where it was asked for, and the choices beside it stay usable.
 */
export default function AiAuthoringReview({
  goal,
  authoring,
  held,
  onChangeScope,
  onManualEntry
}: {
  goal: AuthoringGoal;
  authoring: Authoring;
  /** Something that it's about is being replaced at the moment */
  held?: boolean;
  /** Leads back to the choices */
  onChangeScope: () => void;
  /** Leads to the fields for text and images, after a link that can't be read */
  onManualEntry?: () => void;
}) {
  const { view, isCurrent, phase, error, selected, expiresAt } = authoring;
  const heading = useRef<HTMLHeadingElement>(null);
  const shown = !!view;
  // The look at it was asked for: that's where to go on. Later estimates leave the focus where it is.
  useEffect(() => {
    if (shown) heading.current?.focus();
  }, [shown]);
  const lost = phase === "lost" && (
    <Message warning visible role="alert">
      <p>{aiText("可能已开始，请勿重复创建。", "The job may have started. Avoid creating a duplicate.")}</p>
      <Button type="button" size="small" primary onClick={() => void authoring.repeat()}>
        {aiText("核对原请求", "Retry the same request")}
      </Button>
      <Link href="/ai/import">{aiText("查看任务", "View jobs")}</Link>
    </Message>
  );
  const failure = error && (
    <Message negative visible role="alert">
      {error.text}
      {["LLM_NOT_CONFIGURED", "SEARCH_NOT_CONFIGURED"].includes(error.code) && (
        <>
          {" "}
          <Link href="/ai/configuration">{aiText("配置模型与搜索", "Configure model and search")}</Link>
        </>
      )}
      {onManualEntry && offersManualEntry(error.code) && (
        <p>
          <Button type="button" size="small" basic onClick={onManualEntry}>
            {aiText("改用文本或图片", "Use text or image")}
          </Button>
        </p>
      )}
    </Message>
  );
  if (!view)
    return (
      <>
        {failure}
        {lost}
      </>
    );
  const { scope, sources, extraction, searchPolicy, attachmentReview, limits, estimatedGenerations, urlReview } = view;
  const missing = permissionNames(scope.unavailable);
  const blocked = scope.unavailable.length > 0 || scope.gaps.length > 0 || !!limits?.paused;
  const busy = phase === "starting" || phase === "lost";
  return (
    <section className={style.authoringReview} aria-busy={!isCurrent || phase === "checking"}>
      <h2 ref={heading} tabIndex={-1}>
        {aiText("本次操作", "Selected work")}
      </h2>
      <p role="status" className={style.notes}>
        {(!isCurrent || phase === "checking") && aiText("正在检查…", "Checking…")}
      </p>
      {urlReview && <AiUrlReview review={urlReview} />}
      {view.judging && <AiJudgeReview authoring={authoring} disabled={busy} />}
      {extraction && !urlReview && (
        <p>
          {extraction === "structured"
            ? aiText("已识别题面，无需模型提取", "Statement recognized. No extraction call needed.")
            : aiText("需要模型识别题面", "Model extraction needed")}
        </p>
      )}
      {sources && (
        <p className={style.notes}>
          {aiText("草稿保持私有", "Draft stays private")}
          {expiresAt &&
            ` · ${aiText(
              `${urlReview ? "预览" : "上传"}有效至 ${new Date(expiresAt).toLocaleTimeString("zh-CN", { timeStyle: "short" })}`,
              `${urlReview ? "Preview" : "Upload"} valid until ${new Date(expiresAt).toLocaleTimeString("en-US", { timeStyle: "short" })}`
            )}`}
        </p>
      )}
      {urlReview && searchPolicy === "off" && (
        <p className={style.notes}>
          {aiText("只读取了此页面，没有进行网络搜索。", "Only this page was read. No web search was made.")}
        </p>
      )}
      <ol className={style.runList}>
        {workOf(scope.actions, view.engine).map(({ name, parts }, i) => (
          <li key={i}>
            {name}
            {parts.length > 0 && aiText(`：${parts.join("、")}`, `: ${parts.join(", ")}`)}
          </li>
        ))}
      </ol>
      {searchPolicy === "required" && (
        <p>{aiText("必须核实来源，才能继续发布", "A verified source is required before publication.")}</p>
      )}
      {searchPolicy !== "off" && (
        <p className={style.notes}>
          {aiText(
            "相似题目不能证明本题或样例的出处。",
            "A similar problem does not prove the origin of this statement or its samples."
          )}
        </p>
      )}
      {scope.optionalUnavailable.includes("source") && (
        <p>{aiText("未配置搜索，将跳过来源查找", "Search is unavailable. Source lookup will be skipped.")}</p>
      )}
      <p className={style.notes}>
        {aiText("所需权限：", "Required permissions: ")}
        {permissionNames(scope.requirements).join(aiText("、", ", "))}
      </p>
      {blocked && (
        <Message warning visible role="alert">
          {limits?.paused && <p>{conditionText("AI_PAUSED")}</p>}
          {missing.length > 0 && (
            <p>
              {aiText("缺少权限：", "Missing permissions: ")}
              {missing.join(aiText("、", ", "))}
            </p>
          )}
          {scope.gaps.map(gap => (
            <p key={gap}>{conditionText(gap) ?? gap}</p>
          ))}
          <Button type="button" size="small" basic onClick={onChangeScope}>
            {aiText("调整范围", "Change scope")}
          </Button>
        </Message>
      )}
      {attachmentReview && (
        <AiAttachmentReviewList
          review={attachmentReview}
          selected={selected}
          disabled={busy}
          onSelect={authoring.setSelected}
        />
      )}
      <div aria-live="polite">
        <AiEstimateView estimate={estimatedGenerations} />
        {searchPolicy !== "off" && !scope.optionalUnavailable.includes("source") && (
          <p className={style.notes}>{aiText("搜索可能另行计费", "Searches may cost extra")}</p>
        )}
      </div>
      <Costs plan={view} />
      {goal === "complete" && <CapacityHint role="AiExecution" />}
      {failure}
      {lost}
      {!lost && (
        <div className={style.authoringConfirm}>
          <Button
            type="button"
            primary
            fluid
            loading={phase === "starting"}
            disabled={!isCurrent || !!phase || blocked || held}
            aria-describedby={blocked ? "ai-authoring-blocked" : undefined}
            onClick={() => void authoring.confirm()}
          >
            {phase === "starting" ? aiText("正在提交…", "Starting…") : confirmText(goal)}
          </Button>
          {held && <small role="status">{aiText("正在读取新文件…", "Reading the new file…")}</small>}
          {blocked && (
            <small id="ai-authoring-blocked">
              {aiText("上面的问题解决后才能开始。", "This can start once the points above are settled.")}
            </small>
          )}
        </div>
      )}
    </section>
  );
}
