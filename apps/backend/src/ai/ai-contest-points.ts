import { Locale } from "../common/locale.type";
import { ProblemContentSectionType as Kind } from "../problem/problem-content.interface";

export const sourceScoreHeading = "AtCoder contest score";
export const localScoreNote = "The local maximum is 100 points.";
export function contestPoints(sections: { sectionTitle?: string; text?: string }[]) {
  const scores = sections.filter(s => s.sectionTitle === sourceScoreHeading || s.sectionTitle === "Score");
  if (scores.length !== 1) return undefined;
  return /^(?:Score|Points)\s*:\s*\$?(\d{1,9}(?:\.\d{1,4})?)\$?\s*(?:points?)?\.?$/i.exec(
    scores[0].text?.replace(localScoreNote, "").trim() || ""
  )?.[1];
}
export function localizedContestPoints(points: string, locale: Locale) {
  return locale === Locale.zh_CN
    ? { type: Kind.Text, sectionTitle: "AtCoder 原比赛分值", text: `原比赛满分为 ${points} 分。本站满分为 100 分。` }
    : { type: Kind.Text, sectionTitle: sourceScoreHeading, text: `Score : $${points}$ points\n\n${localScoreNote}` };
}
