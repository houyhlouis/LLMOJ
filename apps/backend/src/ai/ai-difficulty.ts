import { calibrationExamples, type CalibrationAnchor } from "./codeforces-calibration";
import { AiError } from "./ai.types";

const words = (text: string) =>
  new Set(
    text
      .toLowerCase()
      .normalize("NFKC")
      .match(/[a-z0-9]{3,}/g) || []
  );

/** Keep every band represented. With sparse matches, expand to two anchors per band.
 * Rank from authored text only, never the expected answer or target rating. */
export function shortlistCalibration(problem: string, pool: CalibrationAnchor[] = calibrationExamples) {
  const terms = words(problem);
  const ranked = pool
    .map(row => ({
      row,
      score: [...words(`${row.title} ${row.tags.join(" ")}`)].filter(term => terms.has(term)).length
    }))
    .sort((a, b) => b.score - a.score || a.row.id.localeCompare(b.row.id, "en"));
  const matching = ranked.filter(item => item.score > 0);
  const selected = new Set(matching.slice(0, 8).map(item => item.row.id));
  const leadingBand = matching[0]?.row.rating;
  const counts = new Map<number, number>();
  for (const { row } of ranked) {
    const count = counts.get(row.rating) || 0;
    const neighbors = leadingBand !== undefined && Math.abs(row.rating - leadingBand) <= 200;
    if (count < (matching.length < 8 || neighbors ? 2 : 1)) selected.add(row.id);
    counts.set(row.rating, count + 1);
  }
  return ranked.filter(item => selected.has(item.row.id)).map(item => item.row);
}

const validRating = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 800 && value <= 4000 && value % 100 === 0;
const within = (value: unknown, limit: number): value is string =>
  typeof value === "string" && !!value.trim() && value.length <= limit;

export function difficultyEvidence(value: Record<string, unknown>, offered: CalibrationAnchor[]) {
  if (!value || !validRating(value.difficulty)) throw new AiError("INVALID_AI_DIFFICULTY");
  if (Object.keys(value).every(key => key === "difficulty")) return { kind: "rating_only" as const };
  const { range, confidence, rationale, solutionOutline, comparisonAnchors } = value;
  if (
    !Array.isArray(range) ||
    range.length !== 2 ||
    !range.every(validRating) ||
    range[0] > value.difficulty ||
    range[1] < value.difficulty ||
    !["low", "medium", "high"].some(item => item === confidence) ||
    !within(rationale, 3000) ||
    !within(solutionOutline, 2000) ||
    !Array.isArray(comparisonAnchors) ||
    comparisonAnchors.length < 3 ||
    comparisonAnchors.length > 8 ||
    new Set(comparisonAnchors).size !== comparisonAnchors.length ||
    !comparisonAnchors.every(id => offered.some(row => row.id === id))
  )
    throw new AiError("INVALID_AI_DIFFICULTY");
  return {
    kind: "calibrated" as const,
    range,
    confidence,
    rationale,
    solutionOutline,
    comparisonAnchors
  };
}
