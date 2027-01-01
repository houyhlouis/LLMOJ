import { Points, roundPoints } from "@judge-protocol/point-allocation";

/** Keep the usual one decimal except when rounding would hide a partial award. */
export function displayPoints(points = 0, maximum = 100) {
  const value = points || 0;
  const ordinary = roundPoints(value, 1);
  if (value <= 0 || value >= maximum || (ordinary > 0 && ordinary < roundPoints(maximum, 1))) return String(ordinary);
  const detail = roundPoints(value, 5);
  if (!detail) return "<0.00001";
  if (detail >= maximum) return `<${maximum}`;
  return String(detail);
}

/** Use only the group results visible on this finished submission. No change to the integer contest score. */
export function partialScoreNote({
  status,
  score,
  subtasks,
  locale
}: {
  status: string;
  score: number;
  subtasks: { score: number; fullScore: number }[];
  locale: string;
}) {
  if (
    status !== "PartiallyCorrect" ||
    !subtasks.length ||
    subtasks.some(
      s => !Number.isFinite(s.score) || !Number.isFinite(s.fullScore) || s.score < 0 || s.score > s.fullScore
    )
  )
    return null;
  const total = subtasks.reduce((sum, s) => sum.add(Points.from(s.score)), Points.from(0));
  if (total.round() !== score || (total.round(5) === score && score !== 100 && score !== 0)) return null;
  const detail = displayPoints(total.toNumber());
  if (detail === String(score)) return null;
  return locale === "zh_CN"
    ? `部分得分。各组得分合计约 ${detail} 分，本站将总分四舍五入为 ${score} 分。`
    : `Partial credit. The group scores total approximately ${detail} points. The site rounds the total to ${score}.`;
}
