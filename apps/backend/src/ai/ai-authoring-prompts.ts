import { jobErrorCode } from "./ai-error-code";
import type { AiQualityTarget } from "./ai-testdata-quality";
import type { TaskState } from "./ai-task-definition";
import type { existingScoring } from "./ai-judging-contract";
import type { initialContract } from "./ai-initial-plan";

export const coverageFamilies = [
  "The judge checks published examples separately and excludes copies from new data.",
  "Each coverage entry creates ONE extra input slot, in addition to minimum, maximum and challenge slots.",
  "Describe a varied family of NEW legal inputs per entry, never an exact sample, fixed list, duplicate slot, group quota or output check.",
  "Use nearby parameters and similar behaviors for sample-inspired coverage. Keep all stated subtask requirements."
].join(" ");

export function initialPrompt(
  count: number,
  effectiveFileIo: unknown,
  establishedScoring: ReturnType<typeof existingScoring>,
  projected: boolean,
  contract: ReturnType<typeof initialContract> | undefined,
  protocolInstructions: string,
  data: string,
  disjoint = false
) {
  const recovery = !!contract;
  const groupFields =
    contract?.output.name === "initial_test_plan_v2"
      ? ',"scoringType":"Sum","dependencies":[],"timeLimitMs":null,"memoryLimitMiB":null'
      : "";
  return `Design a test-data plan following EXACTLY the subtask constraints and scores in this statement. There will be ${count} input/output pairs. Return JSON {"subtasks":[{"id":1,"points":100,"constraints":"precise legal bounds and special properties","coverage":["minimum","maximum","adversarial structures"]${groupFields}}],"needsSpj":false,"spjReason":"...","caseSensitive":true,"outputComparison":"tokens","timeLimitMs":1000,"memoryLimitMiB":256,"fileIo":null}. The effective judging fileIo is already verified as ${JSON.stringify(
    effectiveFileIo
  )}; echo it unchanged. A null value means stdin/stdout. The backend keeps this authoritative setting regardless of your suggestion. Filenames in attachments or sample data are not contestant file-I/O requirements. Never infer file names from an archive, source website, problem title, or generic input-file prose. ${
    establishedScoring
      ? `The problem's judging settings already define ${
          establishedScoring.policy.subtasks.length
        } subtasks in this order, worth ${JSON.stringify(
          establishedScoring.policy.subtasks.map(item => item.points)
        )} points: when the statement's subtasks correspond to them one to one, return exactly these, in this order, with ids 1..${
          establishedScoring.policy.subtasks.length
        } and these points. Otherwise return the statement's own subtasks; never invent a correspondence. `
      : ""
  }If no subtasks exist create one full-constraint subtask worth 100. Each subtask must have at least one generated case; retain every stated subtask, at most 1000 subtasks; coverage mode allocates minimum/maximum and adversarial families independently of score denominators; legacy score_ratio mode preserves equal points per case. Scores must sum to 100. Parse the stated time limit into milliseconds and memory limit into MiB (1 MB is treated as 1 MiB). If not stated, use the supplied ${recovery && projected ? "limits" : "judgeInfo limits"}. Decide whether multiple valid answers or floating tolerance require a special checker. Case-insensitive exact token equality uses the builtin token comparator. caseSensitive must be a boolean: false if the statement accepts any letter case, true otherwise. For case-insensitive token equality alone, use needsSpj=false and caseSensitive=false. Preserve every explicitly permitted output format. outputComparison is tokens by default, so legal spaces, CRLF and line wrapping are equivalent; use lines ONLY if the statement explicitly makes line structure significant. Floating tolerance is never approximated by token equality: require SPJ with the exact stated tolerance, including absolute/relative combination. Reject nonfinite values and extra tokens. State both per-field bounds and global constraints (including sums over test cases, relationships, and invariants after EVERY update) in each subtask. Maximum individual values must never violate a combined bound. Do not invent missing ranges. ${disjoint ? `${coverageFamilies} ` : ""}${protocolInstructions}${contract ? ` ${contract.instructions}` : ""}\n${data}`;
}

export function priorFailure(state: TaskState) {
  const previousFailure = jobErrorCode(state.generationFailure);
  const repair = previousFailure
    ? `\nPrevious attempt failed validation: ${previousFailure}. Correct the cause in this new implementation.`
    : "";
  return repair;
}

export function programContext(task: string, repair: string) {
  return `Harness: self-contained GCC 14 C++17, main, stdin/stdout, no freopen. Preserve all constraints and output tolerances. Task: ${task}${repair}`;
}

export function challengePrompt(target: AiQualityTarget, context: string) {
  return `Generate ONLY challenge.cpp implementing this REALISTIC attempted solution exactly: ${JSON.stringify(
    target
  )}. This is a deliberate test-data strength probe, NOT an answer generator. Preserve its natural logical defect or asymptotic behavior from the target; do not repair it into the fully correct algorithm. It must compile, parse the original input correctly, pass ALL official samples and at least one small legal input in EACH applicable subtask. No artificial sleeps, deliberate infinite loop/crash, empty output, constant answers, sample hardcoding or undefined behavior inserted solely to cause rejection. A slow target must compute correct answers on ALL tractable differential inputs and official samples, and fail only with TLE/MLE from real worst-case time/memory complexity at legal full bounds; WA/RE invalidates this probe. A wrong target must produce legitimate plausible answers on normal cases and diverge on its specified natural counterexample. ${context}`;
}

/** Generic rules only. The generator never receives a rejected input, hash, position or private verdict. */
export function generatorDiversity(redesign: boolean, boundedDraws = false) {
  return [
    redesign ? "Design an independent generator from scratch with varied legal families." : "",
    "Generate distinct inputs across samples, boundaries, differential tests and every subtask whenever the domain permits.",
    "Every scenario, including indices 1 and 2, needs alternatives on redraw. When the fourth stdin token is nonzero, never repeat a fixed example.",
    ...(boundedDraws
      ? [
          "Bounded draw schedule: validation makes at most 8 attempts per slot, with ordinals 0 through 7. There is no draw 8.",
          "The separate differential suite can already occupy EVERY tiny input, including the entire minimum-size range. Those inputs are unavailable.",
          "Use the requested minimum, maximum or illustrative family on draw 0. On draw 1 vary free parameters and nearby sizes.",
          "Branch FIRST on ordinal >= 2, before handling any fixed index. On draws 2 through 7 sample broadly with testlib rnd over the full legal subtask domain. Prefer midrange and large sizes beyond tiny tests. Vary all free parameters.",
          "This fallback applies even to indices 1 and 2. Never clamp it back to a narrow boundary range, a fixed list or a singleton unless required by the actual subtask. Preserve the distinguishing property for a mandatory target."
        ]
      : [
          "For a singleton minimum or maximum use the nearest legal sizes in the same family on redraw, and vary all free data using the private case value.",
          "For each nonzero redraw, use the case value via testlib to choose from a broad legal range. Cycling a short list by ordinal or index can collide across subtasks even when each slot looks distinct."
        ]),
    "Provide eight genuinely different possibilities per scenario where feasible. Preserve every required subtask property and every aggregate constraint.",
    "Vary semantic parameters, never just whitespace. Do not leak the case value."
  ].join(" ");
}

export const disjointScenarios = [
  "Follow the behavior of each family. The statement and subtask constraints are binding.",
  "Examples, fixed lists and counts in coverage descriptions are illustrations. They do not restrict the domain of a slot.",
  "Official samples are tested separately and excluded from the generated dataset. Never assign a slot to reproducing samples or draw from a pool of examples.",
  "For a sample family, produce an analogous NEW input with different legal parameters, including on the first draw.",
  "For nonzero redraws give uniqueness precedence over illustrative families. After narrow alternatives, sample broadly across the legal subtask domain using the case value.",
  "For target slots retain the distinguishing property. Always enforce each actual limit and subtask rule, even on fallback draws."
].join(" ");
