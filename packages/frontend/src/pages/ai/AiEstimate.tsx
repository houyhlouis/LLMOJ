import React from "react";

import { aiText, stepText } from "./api";
import style from "./Ai.module.less";

interface Range {
  min: number;
  max: number;
}

/** How often an attempt asks a model for something new. An older server only tells `min` and `max`. */
export interface AiEstimate extends Range {
  /** What a run without trouble needs, after what it can reuse */
  ordinary?: Range;
  /** What may come on top, step by step */
  contingent?: Range;
  contingencies?: { step: string; max: number }[];
  /** Not the sum of all steps: some are alternatives */
  maximum?: number;
}

const rangeText = ({ min, max }: Range) => (min === max ? String(min) : `${min}–${max}`);

/** Shown before anything is started, so that nobody pays for more than they expected */
export const AiEstimateView: React.FC<{ estimate: AiEstimate }> = ({ estimate }) => {
  const { ordinary, contingent, contingencies = [], maximum } = estimate;
  if (maximum === 0)
    return (
      <p>
        <strong>{aiText("无需模型生成", "No model generation needed")}</strong>
      </p>
    );
  if (!ordinary || !contingent || maximum == null)
    return (
      <p>
        <strong>
          {aiText(`预计模型生成次数：${rangeText(estimate)}`, `Estimated model generations: ${rangeText(estimate)}`)}
        </strong>
      </p>
    );
  return (
    <section aria-label={aiText("预计模型生成次数", "Estimated model generations")}>
      <p>
        <strong>{aiText("预计模型生成次数", "Estimated model generations")}</strong>
      </p>
      <dl className={`${style.facts} ${style.shortFacts}`}>
        <dt>{aiText("常规步骤", "Routine steps")}</dt>
        <dd>{rangeText(ordinary)}</dd>
        <dt>{aiText("需要时追加", "Added if needed")}</dt>
        <dd>{rangeText(contingent)}</dd>
        <dt>{aiText("本次最多", "At most, this attempt")}</dt>
        <dd>{maximum}</dd>
      </dl>
      {contingencies.length > 0 && (
        <>
          <p>{aiText("可能追加的步骤：", "What may be added:")}</p>
          <ul>
            {contingencies.map(({ step, max }) => (
              <li key={step}>{aiText(`${stepText(step)}，最多 ${max} 次`, `${stepText(step)}, up to ${max}`)}</li>
            ))}
          </ul>
        </>
      )}
      <p className={style.notes}>
        {contingencies.length > 1 &&
          `${aiText("部分步骤只会执行其中之一。", "Some of these steps are alternatives.")} `}
        {aiText(
          "查询后台结果和网络重试不计入生成次数。",
          "Polls for background answers and network retries aren't new generations."
        )}
      </p>
    </section>
  );
};
