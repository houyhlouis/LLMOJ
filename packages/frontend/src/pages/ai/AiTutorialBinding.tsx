import React, { useEffect, useState } from "react";
import { Button, Message } from "semantic-ui-react";
import { Link } from "@/utils/hooks";
import formatDateTime from "@/utils/formatDateTime";
import { aiCall, aiText, AiJob, AiTutorialAssurance, AiTutorialView } from "./api";
import style from "./Ai.module.less";

type Tested = Pick<AiTutorialView, "status" | "assurance">;

/** How far the code was tested, of an older tutorial by what it passed. Null: it shows no code. */
export function assuranceOf({ status, assurance }: Tested): AiTutorialAssurance {
  if (status === "no-code") return null;
  if (assurance) return assurance;
  if (status === "qualified") return "active";
  if (status === "passed-samples") return "sample-tested";
  return status === "rejected" || status === "superseded" ? status : "untested";
}

const assuranceName = (assurance: AiTutorialAssurance) =>
  ({
    untested: aiText("代码未测试", "Code untested"),
    "sample-tested": aiText("代码通过样例", "Code passed samples"),
    "independently-verified": aiText("代码通过独立验证，尚未启用", "Code independently verified, awaiting activation"),
    active: aiText("当前参考程序", "Active reference"),
    // Problems whose data has no second solution to compare with
    "data-tested": aiText("当前参考程序，未经独立核验", "Active reference, not independently verified"),
    superseded: aiText("已由其他版本替代", "Superseded"),
    rejected: aiText("代码未通过验证", "Code rejected")
  })[assurance as string] || aiText("未附代码", "No code");

const notProof = () => aiText("代码测试不能证明题解正确。", "Code tests do not prove the explanation.");

const assuranceLabel = (view: Tested) => {
  const assurance = assuranceOf(view);
  return (
    <span className={style.assurance} data-assurance={assurance || "none"}>
      {assuranceName(assurance)}
    </span>
  );
};

// What a tutorial's code passed, for the job's owner
const ownerText = (view: AiTutorialView) => {
  const why = [view.subject, view.reason].filter(Boolean).join(": ");
  const detail = why ? ` (${why})` : "";
  return (
    {
      "no-code": aiText("题解中没有可运行的 C++ 程序", "it shows no C++ program the job could run"),
      unchecked: aiText("题解中的代码尚未检查", "its code hasn't been checked"),
      "passed-samples": aiText(
        `题解中的代码通过了全部 ${view.samplesPassed || 0} 组官方样例；尚未用当前生效的测试数据验证`,
        `its code passed the ${view.samplesPassed || 0} official ${
          view.samplesPassed === 1 ? "sample" : "samples"
        }; it isn't verified with the test data in use`
      ),
      rejected: aiText(
        `题解中的代码未通过官方样例${detail}，测试数据没有使用它（见失败详情）`,
        `its code failed an official sample check${detail}, so the test data doesn't use it (see Failure details)`
      ),
      qualified: aiText(
        "题解中的代码就是生成并检验当前测试数据的标程",
        "its code is the reference solution that the test data in use was made and checked with"
      ),
      superseded: aiText(
        "当前的测试数据使用了另一份标程，题解中的代码没有作为标程检验",
        "the test data in use was made with another reference solution; its code wasn't checked as the reference"
      )
    }[view.status] || view.status
  );
};

/**
 * The job's AI tutorials and what their code passed (review Part III, H08), and the correction its owner can ask for:
 * the tutorials' code replaced by the reference solution the test data was made with.
 */
export default function AiTutorialBinding({
  job,
  busy,
  onCorrect
}: {
  job: AiJob;
  busy: boolean;
  onCorrect: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const tutorials = job.result.tutorials || [];
  if (!tutorials.length) return null;
  const correction = job.result.tutorialCorrection;
  return (
    <div className={style.tutorialBinding}>
      {tutorials.map(view => (
        <p className={style.jobDetail} key={view.discussionId}>
          <Link href={`/d/${view.discussionId}`}>{view.locale === "zh_CN" ? "题解-AI" : "Tutorial-AI"}</Link>{" "}
          {assuranceLabel(view)}
          {view.assurance === "independently-verified" ? "" : ` · ${ownerText(view)}`}
          {view.corrected &&
            aiText(
              ` · 代码已于 ${formatDateTime(view.corrected)[1]} 替换为标程`,
              ` · code replaced by the reference solution on ${formatDateTime(view.corrected)[1]}`
            )}
        </p>
      ))}
      <p className={style.notes}>{notProof()}</p>
      {correction === "available" && !confirming && (
        <Button size="mini" type="button" disabled={busy} onClick={() => setConfirming(true)}>
          {aiText("在题解中改用标程的代码", "Use the reference solution's code in the tutorials")}
        </Button>
      )}
      {correction === "available" && confirming && (
        <div role="group" aria-label={aiText("确认修订题解", "Confirm the correction")}>
          <p>
            {aiText(
              "替换代码并修订说明，保留原讨论和可见性。",
              "Replace the code and revise the explanation, preserving each discussion and its visibility."
            )}
          </p>
          <Button
            size="mini"
            type="button"
            primary
            disabled={busy}
            onClick={() => {
              setConfirming(false);
              onCorrect();
            }}
          >
            {aiText("确认修订", "Correct the tutorials")}
          </Button>
          <Button size="mini" type="button" onClick={() => setConfirming(false)}>
            {aiText("取消", "Cancel")}
          </Button>
        </div>
      )}
      {correction === "pending" && (
        <p className={style.notes}>
          {aiText("正在用标程的代码改写题解……", "Rewriting the tutorials with the reference solution's code…")}
        </p>
      )}
      {correction === "FILE_IO" && (
        <p className={style.notes}>
          {aiText(
            "题目要求读写指定文件，而标程使用标准输入输出，因此不能直接作为题解代码。",
            "The problem reads and writes named files, and the reference solution uses standard input and output, so it can't be the tutorials' code as it is."
          )}
        </p>
      )}
    </div>
  );
}

/** Shown with a tutorial discussion an AI job published: how far its code is tested. Nothing for any other. */
export function AiTutorialStatus({ discussionId }: { discussionId: number }) {
  const [tutorial, setTutorial] = useState<Tested>(null);
  useEffect(() => {
    let mounted = true;
    aiCall<{ tutorial?: Tested }>("tutorialStatus", { discussionId })
      .then(result => mounted && setTutorial(result.tutorial || null))
      .catch(() => mounted && setTutorial(null));
    return () => {
      mounted = false;
    };
  }, [discussionId]);
  if (!tutorial) return null;
  const good = ["active", "data-tested", "independently-verified", "sample-tested"].includes(assuranceOf(tutorial));
  return (
    <Message size="small" info={good} warning={!good} className={style.tutorialStatus}>
      {aiText("AI 题解", "AI-written tutorial")} {assuranceLabel(tutorial)} {notProof()}
    </Message>
  );
}
