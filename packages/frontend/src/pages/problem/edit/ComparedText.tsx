import React from "react";

import style from "./StatementReviewDialog.module.less";

import { useLocalizer } from "@/utils/hooks";
import { compareLines, DiffLine } from "./statementReview";

/** Longer texts show only the lines near a change. Null stands for lines left out. */
function linesNearChanges(all: DiffLine[]): (DiffLine | null)[] {
  if (all.length <= 14) return all;
  const near = all.map((_line, i) => all.slice(Math.max(i - 2, 0), i + 3).some(line => line.in !== "both"));
  return all.flatMap((line, i) => (near[i] ? [line] : near[i - 1] || i === 0 ? [null] : []));
}

interface ComparedTextProps {
  /** Null: this version doesn't have it */
  mine: string | null;
  theirs: string | null;
  /** The one to show, with what the other one doesn't have marked */
  version: "mine" | "theirs";
  label: string;
}

/** One of two versions of a text */
const ComparedText: React.FC<ComparedTextProps> = ({ mine, theirs, version, label }) => {
  const _ = useLocalizer("problem_edit");
  const text = version === "mine" ? mine : theirs;
  if (!text)
    return (
      <p className={style.empty}>{text === null ? _(".review.missing") : `(${_(".content_editor.note_empty")})`}</p>
    );
  const shown = linesNearChanges(compareLines(mine ?? "", theirs ?? "")).filter(
    line => !line || line.in === "both" || line.in === version
  );
  return (
    <pre className={style.lines} tabIndex={0} role="region" aria-label={label}>
      {shown.map((line, i) =>
        !line ? (
          <span key={i} className={style.skipped}>
            {"⋯\n"}
          </span>
        ) : line.in === "both" ? (
          <React.Fragment key={i}>{`${line.text}\n`}</React.Fragment>
        ) : (
          // Spaces at the end would be a difference that nobody sees
          <mark key={i}>{`${line.text.replace(/\s+$/, spaces => "·".repeat(spaces.length))}\n`}</mark>
        )
      )}
    </pre>
  );
};
export default ComparedText;
