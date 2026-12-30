import { calibrationExamples, type CalibrationAnchor } from "./codeforces-calibration";
import { AiError } from "./ai.types";

// Translate topic vocabulary only. Preserve mathematical identifiers and Latin words in mixed statements.
export const topicNames: Record<string, string> = {
  "binary search": "二分查找",
  "two pointers": "双指针",
  "brute force": "暴力枚举",
  "dynamic programming": "动态规划",
  dp: "动态规划",
  "data structures": "数据结构",
  "dfs and similar": "深度优先搜索",
  greedy: "贪心",
  graphs: "图论",
  trees: "树形",
  "shortest paths": "最短路",
  "number theory": "数论",
  math: "数学",
  strings: "字符串",
  hashing: "哈希",
  combinatorics: "组合数学",
  sortings: "排序",
  geometry: "几何",
  games: "博弈",
  "constructive algorithms": "构造",
  implementation: "模拟",
  bitmasks: "位掩码",
  probabilities: "概率",
  flows: "网络流",
  dsu: "并查集",
  "divide and conquer": "分治",
  matrices: "矩阵",
  interactive: "交互",
  "graph matchings": "图匹配",
  schedules: "调度",
  "ternary search": "三分查找"
};
export function calibrationTerms(text: string) {
  const extra = Object.entries(topicNames)
    .filter(([, name]) => text.includes(name))
    .map(([tag]) => tag);
  const result = new Set(
    [text, ...extra]
      .join(" ")
      .toLowerCase()
      .normalize("NFKC")
      .match(/[a-z0-9]{3,}|\bdp\b/g) || []
  );
  if (result.has("dynamic") && result.has("programming")) result.add("dp");
  return result;
}

/** Keep every band represented. With sparse matches, expand to two anchors per band.
 * Rank from authored text only, never the expected answer or target rating. */
export function shortlistCalibration(problem: string, pool: CalibrationAnchor[] = calibrationExamples) {
  const terms = calibrationTerms(problem);
  const ranked = pool
    .map(row => ({
      row,
      score: [...calibrationTerms(`${row.title} ${row.tags.join(" ")}`)].filter(term => terms.has(term)).length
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
