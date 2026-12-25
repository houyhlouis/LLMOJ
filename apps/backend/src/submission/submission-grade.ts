import toposort from "toposort";
import {
  type PointRatio,
  type ScoringSubtask,
  type SubmissionTestcaseProgressReference,
  type SubmissionSample,
  SubmissionProgressType,
  SubmissionStatus,
  failedSample,
  stopsGroup,
  submissionSamples,
  submissionScorer
} from "@libreoj/judge-protocol";

import type { SubmissionFinishedProgress } from "./submission-progress.interface";

export interface GradeEvidence {
  version: 1;
  layout: string;
  subtasks: { earned: PointRatio; weight: PointRatio; accepted: boolean }[];
}

// Use the historical judge's projection only as an identity. That lets a new grade
// join the original group without coalescing two distinct historical layouts.
function historicalLayout(groups: readonly ScoringSubtask[]) {
  const sum = groups.reduce((total, group) => total + (group.points ?? 0), 0);
  const omitted = groups.filter(group => group.points == null).length;
  const share = omitted ? Math.max(0, 100 - sum) / omitted : 0;
  return groups.map(group => group.points ?? share).join(",");
}

export interface GradeAssignment {
  judgeInfo: { subtasks: readonly ScoringSubtask[]; runSamples?: boolean };
  samples?: readonly SubmissionSample[];
  submissionContent?: { skipSamples?: boolean };
}

// These are the only statuses that can end the entire task, including an
// exception after some cases have run. FileError and JudgementFailed are cases.
const taskFailures = new Set([
  SubmissionStatus.ConfigurationError,
  SubmissionStatus.SystemError,
  SubmissionStatus.CompilationError,
  SubmissionStatus.Canceled
]);
const caseStatuses = new Set([
  SubmissionStatus.Accepted,
  SubmissionStatus.WrongAnswer,
  SubmissionStatus.PartiallyCorrect,
  SubmissionStatus.TimeLimitExceeded,
  SubmissionStatus.MemoryLimitExceeded,
  SubmissionStatus.OutputLimitExceeded,
  SubmissionStatus.RuntimeError,
  SubmissionStatus.FileError,
  SubmissionStatus.JudgementFailed
]);

/** Replay the assigned indexes, never the worker's projected weights or totals.
 * Older workers can have run a repeated hash twice. The recorded verdict is
 * the one shown for every reference and must determine both status and grade. */
export function gradeSubmission(
  progress: SubmissionFinishedProgress,
  assignment: GradeAssignment
): { progress: SubmissionFinishedProgress; scoring?: GradeEvidence } {
  if (!assignment || progress.progressType !== SubmissionProgressType.Finished)
    throw new Error("Missing assignment or final submission progress");
  // An exception after startedRunning retains a partial progress snapshot
  // with a top-level diagnostic. A testcase diagnostic lives on the verdict.
  const started = progress.subtasks != null || progress.samples != null || progress.testcaseResult != null;
  if (taskFailures.has(progress.status)) {
    if (started && progress.systemMessage == null) throw new Error("Missing task failure diagnostic");
    return { progress: { ...progress, score: 0 } };
  }
  const { judgeInfo, samples, submissionContent } = assignment;
  const groups = judgeInfo?.subtasks;
  if (!groups?.length || !Array.isArray(progress.subtasks) || progress.subtasks.length !== groups.length)
    throw new Error("Incomplete subtask results");

  function verdict(ref: SubmissionTestcaseProgressReference, label: string) {
    const hash = ref?.testcaseHash;
    const item = typeof hash === "string" && hash ? progress.testcaseResult?.[hash] : null;
    const status = item?.status as SubmissionStatus;
    if (
      !caseStatuses.has(status) ||
      !Number.isFinite(item.score) ||
      item.score < 0 ||
      item.score > 100 ||
      (status === SubmissionStatus.Accepted && item.score !== 100)
    )
      throw new Error(`Missing or invalid verdict for ${label}`);
    return { score: item.score, status };
  }

  const required = submissionSamples(samples, judgeInfo.runSamples, submissionContent?.skipSamples);
  const sampleFailure = failedSample(
    required.length,
    progress.samples,
    (ref, i) => verdict(ref, `sample ${i + 1}`).status
  );
  let failure = sampleFailure;
  const scorer = submissionScorer(groups);
  const subtasks = [...progress.subtasks];
  const evidence: GradeEvidence["subtasks"] = [];
  const edges = groups.flatMap((group, i) => (group.dependencies ?? []).map<[number, number]>(d => [d, i]));
  for (const i of toposort.array([...groups.keys()], edges)) {
    const group = groups[i];
    const saved = subtasks[i];
    if (!Array.isArray(saved?.testcases) || saved.testcases.length !== group.testcases.length)
      throw new Error("Incomplete testcase references");
    const cases: ReturnType<typeof verdict>[] = sampleFailure || !scorer.enabled(i) ? null : [];
    if (cases) {
      for (const j of group.testcases.keys()) {
        const item = verdict(saved.testcases[j], `subtask ${i + 1}, testcase ${j + 1}`);
        cases.push(item);
        if (item.status !== SubmissionStatus.Accepted) failure ??= item.status;
        if ((group.scoringType ?? "Sum") !== "Sum" && stopsGroup(group, item)) break;
      }
    }
    const { score } = scorer.record(i, cases);
    subtasks[i] = { ...saved, score, fullScore: scorer.fullScores[i] };
    evidence[i] = {
      ...scorer.evidence(i),
      accepted: !!cases && cases.every(item => item.status === SubmissionStatus.Accepted && item.score === 100)
    };
  }
  return {
    progress: { ...progress, status: failure ?? SubmissionStatus.Accepted, subtasks, score: scorer.finish().score },
    scoring: { version: 1, layout: historicalLayout(groups), subtasks: evidence }
  };
}
