import React from "react";

import { Link } from "@/utils/hooks";
import { aiError, aiText, AiJob } from "./api";
import style from "./Ai.module.less";

// Warnings shown with a job's results
export const JOB_WARNINGS = [
  "GENERATED_DATA_REVIEW_RECOMMENDED",
  "REFERENCE_SAMPLES_UNAVAILABLE",
  "TUTORIAL_REFERENCE_REJECTED",
  "TUTORIAL_REFERENCE_UNAVAILABLE",
  "PROTOCOL_ATTACHMENT_SAMPLES_NOT_APPLICABLE",
  "TESTDATA_QUALITY_PROTOCOL_UNSUPPORTED",
  "CASE_CAPACITY_ADJUSTED",
  "DIFFERENTIAL_INPUTS_REPEATED",
  "FINAL_CASES_REPEATED",
  "source_unverified",
  "OPTIONAL_REFERENCE_SEARCH_UNAVAILABLE",
  "SOURCE_REVIEW_REQUIRED"
];

/** What the job made besides test data: its reference solution and tutorials, and what to look at. */
export default function AiJobResults({ job, warnings }: { job: AiJob; warnings: string[] }) {
  const { result } = job;
  return (
    <section className={style.detailSection}>
      {result.referenceSource && (
        <p className={style.jobDetail}>
          {result.referenceSource.kind === "tutorial"
            ? aiText("标程来自题解", "Reference solution from a tutorial")
            : aiText("标程由 AI 独立生成", "Reference solution generated independently by AI")}
          {result.referenceSource.discussionId && (
            <>
              {" · "}
              <Link href={`/d/${result.referenceSource.discussionId}`}>{aiText("查看题解", "View tutorial")}</Link>
            </>
          )}
          {" · "}
          {result.referenceSource.validated
            ? aiText(
                `已通过 ${result.referenceSource.samplesPassed} 组样例校验`,
                `Passed ${result.referenceSource.samplesPassed} sample ${
                  result.referenceSource.samplesPassed === 1 ? "check" : "checks"
                }`
              )
            : aiText("尚未通过样例校验", "Not yet sample-validated")}
        </p>
      )}
      {result.discussionIds && !result.tutorials?.length && (
        <p className={style.jobDetail}>
          {Object.entries(result.discussionIds).map(([locale, discussionId], index) => (
            <React.Fragment key={locale}>
              {index > 0 && " · "}
              <Link href={`/d/${discussionId}`}>{locale === "zh_CN" ? "题解-AI" : "Tutorial-AI"}</Link>
            </React.Fragment>
          ))}
        </p>
      )}
      {(warnings || result.warnings || [])
        .filter(warning => JOB_WARNINGS.includes(warning))
        .map(warning => (
          <p className={style.notes} key={warning}>
            {aiError(warning)}
          </p>
        ))}
    </section>
  );
}
