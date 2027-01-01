import { createHash } from "crypto";

import {
  allocatedPoints,
  allocationError,
  compareTestcaseFilenames,
  pairTestcaseFiles,
  TestcaseFilePair
} from "@libreoj/judge-protocol";

import { canonicalJson } from "./canonical-json";
import { ProblemFileEntity } from "./problem-file.entity";
import { ProblemType } from "./problem.entity";

import { testcasePairingOptions } from "../problem-type/common/auto-match-input-output";
import type { ProblemTypeFactoryService } from "../problem-type/problem-type-factory.service";

export interface JudgeDataFile {
  filename: string;
  size: number;
  sha256: string;
}

export interface ArchiveFileChanges {
  added: { filename: string; size: number }[];
  replaced: { filename: string; oldSize: number; size: number }[];
  skipped: { filename: string; reason: string }[];
  renamed: { from: string; to: string }[];
}

interface RawJudgeInfo {
  subtasks?: { scoringType?: string; points?: number; testcases: (TestcaseFilePair & { points?: number })[] }[];
  checker?: { type?: string; filename?: string };
  interactor?: { filename?: string };
  manager?: { filename?: string };
  grader?: { filename?: string };
  extraSourceFiles?: Record<string, Record<string, string>>;
  hiddenSamples?: TestcaseFilePair[];
  selfEval?: { generatorFile?: string; validatorFile?: string; standardFile?: string };
}

export function judgeDataDigest(type: ProblemType, judgeInfo: unknown, files: JudgeDataFile[]) {
  // Object identities belong to the optimistic revision. The digest is reproducible from content alone.
  const testData = files
    .map(({ filename, size, sha256 }) => ({ filename, size, sha256 }))
    .sort((a, b) => compareTestcaseFilenames(a.filename, b.filename));
  return createHash("sha256").update(canonicalJson({ type, judgeInfo, testData })).digest("hex");
}

// An invalid draft still has a numeric display total. The write validator supplies its exact diagnostic.
function pointShares(items: { points?: number }[]) {
  const numeric = items.map(({ points }) => ({
    points: points == null || (Number.isFinite(points) && points >= 0 && points <= 100) ? points : 0
  }));
  const shares = allocatedPoints(numeric);
  const error = allocationError(numeric);
  return { shares, total: error ? error.sum : items.length ? 100 : 0 };
}

export const JUDGE_DATA_REPORT_LIMIT = 500;
const byFilename = (a: { filename: string }, b: { filename: string }) =>
  compareTestcaseFilenames(a.filename, b.filename);

/** Used for both live settings and proposed ZIP state. Validation filters a private copy of the caller's input. */
export function describeJudgeData(
  type: ProblemType,
  judgeInfo: RawJudgeInfo,
  submittable: boolean,
  files: JudgeDataFile[],
  baseRevision: string,
  validator: ReturnType<ProblemTypeFactoryService["type"]>,
  noLimit: boolean,
  changes: ArchiveFileChanges = { added: [], replaced: [], skipped: [], renamed: [] },
  proposedPairing?: ReturnType<typeof pairTestcaseFiles>
) {
  const names = new Set(files.map(f => f.filename));
  const used = new Set<string>();
  const problems: { severity: "error" | "warning"; code: string; args: (string | number)[] }[] = [];
  const entities = files.map(file => Object.assign(new ProblemFileEntity(), { filename: file.filename }));
  try {
    validator.validateAndFilterJudgeInfo(structuredClone(judgeInfo), entities, noLimit);
  } catch (e) {
    if (!Array.isArray(e) && !(e instanceof TypeError)) throw e;
    // Older validators assume a nested settings row is an object. Treat a malformed draft as a validation error.
    const [code, ...args] = Array.isArray(e) ? e : ["INVALID_JUDGE_INFO"];
    problems.push({
      severity: "error",
      code,
      args: args.map(arg =>
        typeof arg === "string" || Number.isFinite(arg)
          ? arg
          : arg && typeof arg === "object"
            ? canonicalJson(arg)
            : String(arg ?? "")
      )
    });
  }
  if (!submittable) problems.push({ severity: "warning", code: "PROBLEM_NOT_SUBMITTABLE", args: [] });

  const automatic = judgeInfo.subtasks == null;
  const pairing = proposedPairing ?? (automatic ? pairTestcaseFiles(names, testcasePairingOptions(type)) : undefined);
  const ambiguous = (pairing?.ambiguous || []).map(({ file, candidates }) => ({ input: file, candidates }));
  if (automatic && proposedPairing && ambiguous.length)
    problems.push({ severity: "error", code: "EXPLICIT_TESTCASES_REQUIRED", args: [] });
  const source = automatic ? ("auto" as const) : ("explicit" as const);
  const groups: NonNullable<RawJudgeInfo["subtasks"]> = automatic
    ? [{ scoringType: "Sum", testcases: pairing.pairs }]
    : Array.isArray(judgeInfo.subtasks)
      ? judgeInfo.subtasks.filter(s => s && typeof s === "object")
      : [];
  const subtaskPoints = pointShares(groups);
  const subtasks = groups.map((subtask, index) => {
    const cases = Array.isArray(subtask.testcases) ? subtask.testcases.filter(c => c && typeof c === "object") : [];
    const weights = pointShares(cases);
    const testcases = cases.map((c, i) => {
      const inputFile = typeof c.inputFile === "string" ? c.inputFile : "";
      const outputFile =
        (type === ProblemType.Traditional || type === ProblemType.SubmitAnswer) && typeof c.outputFile === "string"
          ? c.outputFile
          : "";
      used.add(inputFile);
      used.add(outputFile);
      return { inputFile, outputFile, points: weights.shares[i], source };
    });
    return {
      index,
      scoringType: typeof subtask.scoringType === "string" ? subtask.scoringType : "Sum",
      points: subtaskPoints.shares[index],
      testcasePointsTotal: weights.total,
      testcaseCount: testcases.length,
      testcases
    };
  });
  if (!subtasks.some(s => s.testcases.length) && !ambiguous.length && !problems.some(p => p.code === "NO_TESTCASES"))
    problems.push({ severity: "error", code: "NO_TESTCASES", args: [] });

  const references: { kind: string; filename: string; exists: boolean }[] = [];
  const seen = new Set<string>();
  const reference = (kind: string, filename: string) => {
    if (typeof filename !== "string" || seen.has(`${kind}/${filename}`)) return;
    used.add(filename);
    seen.add(`${kind}/${filename}`);
    references.push({ kind, filename, exists: names.has(filename) });
  };
  if (type === ProblemType.Traditional || type === ProblemType.SubmitAnswer) {
    if (judgeInfo.checker?.type === "custom") reference("checker", judgeInfo.checker.filename);
  }
  if (type === ProblemType.Interaction) {
    reference("interactor", judgeInfo.interactor?.filename);
    if (judgeInfo.grader) reference("grader", judgeInfo.grader.filename);
  }
  if (type === ProblemType.Communication) {
    reference("manager", judgeInfo.manager?.filename);
    reference("grader", judgeInfo.grader?.filename);
  }
  if (type === ProblemType.Traditional) {
    for (const sample of Array.isArray(judgeInfo.hiddenSamples) ? judgeInfo.hiddenSamples : []) {
      reference("hiddenSample", sample?.inputFile);
      reference("hiddenSample", sample?.outputFile);
    }
    reference("selfEvalGenerator", judgeInfo.selfEval?.generatorFile);
    reference("selfEvalValidator", judgeInfo.selfEval?.validatorFile);
    reference("selfEvalStandard", judgeInfo.selfEval?.standardFile);
  }
  if (type !== ProblemType.SubmitAnswer) {
    for (const dictionary of Object.values(judgeInfo.extraSourceFiles || {})) {
      for (const filename of Object.values(dictionary || {})) reference("extra", filename);
    }
  }
  const unused = [...names].filter(name => !used.has(name)).sort(compareTestcaseFilenames);
  const counts = {
    subtasks: subtasks.length,
    testcases: subtasks.reduce((sum, s) => sum + s.testcaseCount, 0),
    ambiguous: ambiguous.length,
    references: references.length,
    problems: problems.length,
    added: changes.added.length,
    replaced: changes.replaced.length,
    skipped: changes.skipped.length,
    renamed: changes.renamed.length,
    unused: unused.length
  };
  let truncated = false;
  const limit = <T>(rows: T[], max = JUDGE_DATA_REPORT_LIMIT) => {
    if (rows.length > max) truncated = true;
    return rows.slice(0, max);
  };
  let remainingCases = JUDGE_DATA_REPORT_LIMIT;
  const shownSubtasks = limit(subtasks).map(s => {
    const testcases = limit(s.testcases, remainingCases);
    remainingCases -= testcases.length;
    return { ...s, testcases };
  });
  return {
    digest: judgeDataDigest(type, judgeInfo, files),
    baseRevision,
    files: {
      added: limit([...changes.added].sort(byFilename)),
      replaced: limit([...changes.replaced].sort(byFilename)),
      skipped: limit(changes.skipped),
      renamed: limit(changes.renamed),
      unused: limit(unused)
    },
    subtasks: shownSubtasks,
    totalPoints: subtaskPoints.total,
    ambiguous: limit(ambiguous).map(a => ({ ...a, candidates: limit(a.candidates) })),
    references: limit(references),
    problems: limit(problems),
    counts,
    truncated
  };
}
