import { similarSolutions } from "./authorship";

import { assertAiQualityResult, type AiQualityRequest } from "../ai-testdata-quality";

// Both generations of the runner share this check. A historical aggregate
// remains readable but cannot be upgraded to physical verification evidence.
export function assessSelection(
  result: unknown,
  quality: AiQualityRequest,
  cases: { subtask: number; seed: number }[],
  standard: string,
  official: boolean
) {
  const rows = assertAiQualityResult(result, quality, cases, official);
  const similar = similarSolutions([standard, quality.oracleCode, ...quality.alternatives.map(a => a.code)]);
  return { rows, similar };
}
