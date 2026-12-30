import React from "react";

import { Link } from "@/utils/hooks";
import { AiJobSummary, aiText, AiTranslationReview } from "./api";
import style from "./Ai.module.less";

/** Where the editor shows a job's suggestions beside the statement */
export const suggestionsUrl = (problem: AiJobSummary["problem"], jobId: string) =>
  `/p/${problem.displayId ?? `id/${problem.id}`}/edit?suggestions=${jobId}`;

/** A translation job can propose other wording for text that was there before. Only the editor takes it over. */
export default function AiTranslationSuggestions({
  jobId,
  problem,
  review
}: {
  jobId: string;
  problem: AiJobSummary["problem"];
  review: AiTranslationReview;
}) {
  const { length } = review.changes;
  if (!length) return null;
  const [zh, en] = review.locale === "zh_CN" ? ["中文", "Chinese"] : ["英文", "English"];
  return (
    <section className={style.detailSection}>
      <p>
        {aiText(
          `对${zh}题面有 ${length} 条翻译建议。题面尚未因此改变。`,
          `There ${length === 1 ? "is 1 suggestion" : `are ${length} suggestions`} for the ${en} statement. They haven't changed it.`
        )}{" "}
        <Link href={suggestionsUrl(problem, jobId)}>
          {aiText("在编辑页面中查看并选择", "Review and choose them in the editor")}
        </Link>
      </p>
    </section>
  );
}
