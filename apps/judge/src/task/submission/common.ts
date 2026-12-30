import toposort from "toposort";
import { allocationError, stopsGroup, submissionSamples, submissionScorer } from "@libreoj/judge-protocol";
import winston from "winston";

import { TestcaseResources, testcaseResources } from "./testcaseResources";

import { Disposer } from "../../posixUtils";
import { runTaskQueued } from "../../taskQueue";

import { SubmissionTask, ProblemSample, SubmissionStatus } from ".";

interface TestcaseConfigCommon {
  timeLimit?: number;
  memoryLimit?: number;
  inputFile?: string;
  outputFile?: string;
  points?: number;
}

interface JudgeInfoCommon<TestcaseConfig extends TestcaseConfigCommon> {
  runSamples?: boolean;
  timeLimit?: number;
  memoryLimit?: number;
  subtasks: {
    timeLimit?: number;
    memoryLimit?: number;
    testcases: TestcaseConfig[];
    scoringType: "Sum" | "GroupMin" | "GroupMul";
    allOrNothing?: boolean;
    points?: number;
    dependencies?: number[];
  }[];
}

interface SubmissionContentCommon {
  skipSamples?: boolean;
}

interface TestcaseResultCommon {
  status: string;
  score: number;
}

function getSubtaskOrder(judgeInfo: JudgeInfoCommon<TestcaseConfigCommon>) {
  return toposort.array(
    [...judgeInfo.subtasks.keys()],
    judgeInfo.subtasks.reduce<[number, number][]>(
      (edges, subtask, i) => edges.concat((subtask.dependencies || []).map(dependency => [dependency, i])),
      []
    )
  );
}

export async function runCommonTask<
  JudgeInfo extends JudgeInfoCommon<TestcaseConfig>,
  TestcaseConfig extends TestcaseConfigCommon,
  SubmissionContent extends SubmissionContentCommon,
  TestcaseResult extends TestcaseResultCommon,
  ExtraParameters
>({
  task,
  extraParameters,
  onTestcase
}: {
  task: SubmissionTask<JudgeInfo, SubmissionContent, TestcaseResult, ExtraParameters>;
  extraParameters: ExtraParameters;
  onTestcase: (
    task: SubmissionTask<JudgeInfo, SubmissionContent, TestcaseResult, ExtraParameters>,
    judgeInfo: JudgeInfo,
    sampleId: number,
    sample: ProblemSample,
    subtaskIndex: number,
    testcaseIndex: number,
    testcase: TestcaseConfig,
    extraParameters: ExtraParameters,
    taskWorkingDirectory: string,
    resources: TestcaseResources,
    disposer?: Disposer
  ) => Promise<TestcaseResult>;
}) {
  const { judgeInfo } = task.extraInfo;

  const samples = submissionSamples(
    task.extraInfo.samples,
    judgeInfo.runSamples,
    task.extraInfo.submissionContent?.skipSamples
  );
  const scorer = submissionScorer(judgeInfo.subtasks);
  task.events.startedRunning(samples.length, scorer.fullScores);
  let aborted = false;

  const runTestcaseQueued = async (
    sampleId: number,
    sample: ProblemSample,
    subtaskIndex: number,
    testcaseIndex: number,
    testcase: TestcaseConfig
  ) => {
    const isSample = sampleId != null;

    const execute = () => {
      if (aborted) return null;
      const resources = testcaseResources(judgeInfo, testcase, isSample ? undefined : judgeInfo.subtasks[subtaskIndex]);
      return runTaskQueued({ memory: resources.peakMemory }, async (taskWorkingDirectory, disposer) => {
        if (aborted) return null;
        if (isSample) {
          winston.verbose(`Running sample testcase ${sampleId}`);
          task.events.sampleTestcaseRunning(sampleId);
        } else {
          winston.verbose(`Running testcase ${subtaskIndex}.${testcaseIndex}`);
          task.events.testcaseRunning(subtaskIndex, testcaseIndex);
        }

        return await onTestcase(
          task,
          judgeInfo,
          sampleId,
          sample,
          subtaskIndex,
          testcaseIndex,
          testcase,
          extraParameters,
          taskWorkingDirectory,
          resources,
          disposer
        );
      });
    };
    const result = isSample
      ? await task.events.runSampleOnce(sampleId, sample, extraParameters, execute)
      : await task.events.runTestcaseOnce(subtaskIndex, testcaseIndex, extraParameters, execute);

    if (isSample) {
      task.events.sampleTestcaseFinished(sampleId, sample, result);
      winston.verbose(`Finished sample testcase ${sampleId}`);
    } else {
      task.events.testcaseFinished(subtaskIndex, testcaseIndex, result);
      winston.verbose(`Finished testcase ${subtaskIndex}.${testcaseIndex}`);
    }

    return result;
  };

  let firstNonAcceptedStatus: string = null;

  // Run samples first
  let samplesFailed = false;
  if (samples.length) {
    for (const i of samples.keys()) {
      if (samplesFailed) {
        task.events.sampleTestcaseFinished(i, samples[i], null);
        continue;
      }

      const result = await runTestcaseQueued(i, samples[i], null, null, null);

      if (result.status !== "Accepted") {
        samplesFailed = true;
        firstNonAcceptedStatus = result.status;
      }
    }
  }

  for (const subtaskIndex of getSubtaskOrder(judgeInfo)) {
    const subtask = judgeInfo.subtasks[subtaskIndex];
    const scoringType = subtask.scoringType ?? "Sum";

    // If samples failed, skip all subtasks
    // If any of a subtask's dependencies failed, skip it
    if (samplesFailed || !scorer.enabled(subtaskIndex)) {
      task.events.subtaskScoreUpdated(subtaskIndex, scorer.record(subtaskIndex, null).score);
      for (const i of subtask.testcases.keys()) {
        task.events.testcaseFinished(subtaskIndex, i, null);
      }
      continue;
    }

    let results: TestcaseResult[];
    if (scoringType === "Sum") {
      const runs = subtask.testcases.map((testcase, i) => runTestcaseQueued(null, null, subtaskIndex, i, testcase));
      try {
        results = await Promise.all(runs);
      } catch (error) {
        // Stop queued cases and keep the binaries until all running cases settle.
        aborted = true;
        await Promise.allSettled(runs);
        throw error;
      }
    } else {
      results = [];
      for (const [i, testcase] of subtask.testcases.entries()) {
        const result = await runTestcaseQueued(null, null, subtaskIndex, i, testcase);
        results.push(result);
        if (stopsGroup(subtask, result)) break;
      }
      for (let i = results.length; i < subtask.testcases.length; i++)
        task.events.testcaseFinished(subtaskIndex, i, null);
    }

    if (firstNonAcceptedStatus === null) {
      for (const result of results) {
        if (result.status !== "Accepted") {
          firstNonAcceptedStatus = result.status;
          break;
        }
      }
    }

    task.events.subtaskScoreUpdated(subtaskIndex, scorer.record(subtaskIndex, results).score);
  }

  const roundedScore = scorer.finish().score;
  if (firstNonAcceptedStatus === null && roundedScore !== 100) {
    // This shouldn't happen
    throw new Error("Couldn't determine submission result status");
  } else if (firstNonAcceptedStatus === null) {
    task.events.finished(SubmissionStatus.Accepted, roundedScore);
  } else {
    task.events.finished(firstNonAcceptedStatus as unknown as SubmissionStatus, roundedScore);
  }
}

interface JudgeInfoWithSubtasks {
  subtasks: {
    points?: number;
    scoringType?: "Sum" | "GroupMin" | "GroupMul";
    automaticPairingError?: { file: string; candidates: string[] };
    testcases: {
      points?: number;
      inputFile?: string;
      outputFile?: string;
    }[];
  }[];
}

/* eslint-disable no-throw-literal */
export function validateJudgeInfoSubtasks(
  judgeInfo: JudgeInfoWithSubtasks,
  testData: Record<string, string>,
  enableInputFile: boolean | "optional" = true,
  enableOutputFile: boolean | "optional" = true
) {
  const pairingError = judgeInfo.subtasks[0]?.automaticPairingError;
  if (pairingError) throw `Ambiguous testcase file ${pairingError.file}: ${pairingError.candidates.join(", ")}.`;

  function checkPoints(items: { points?: number }[], scope: string) {
    const error = allocationError(items);
    if (error?.kind === "invalid") throw `${scope}: invalid points for item ${error.index + 1}.`;
    if (error) throw `${scope}: allocated points total ${error.sum}, expected 100.`;
  }
  checkPoints(judgeInfo.subtasks, "Subtasks");
  if (
    judgeInfo.subtasks.length === 0 ||
    (judgeInfo.subtasks.length === 1 && judgeInfo.subtasks[0].testcases.length === 0)
  )
    throw "No testcases.";
  judgeInfo.subtasks.forEach((subtask, i) => {
    // GroupMin and GroupMul do not use case weights. Old stored groups with unused weights remain scoreable.
    if ((subtask.scoringType ?? "Sum") === "Sum") checkPoints(subtask.testcases, `Subtask ${i + 1} testcases`);
    if (subtask.testcases.length === 0) throw `Subtask ${i + 1} has no testcases.`;

    subtask.testcases.forEach(({ inputFile, outputFile }, j) => {
      if (enableInputFile && !(!inputFile && enableInputFile === "optional") && !(inputFile in testData))
        throw `Input file ${inputFile} referenced by subtask ${i + 1}'s testcase ${j + 1} doesn't exist.`;
      if (enableOutputFile && !(!outputFile && enableOutputFile === "optional") && !(outputFile in testData))
        throw `Output file ${outputFile} referenced by subtask ${i + 1}'s testcase ${j + 1} doesn't exist.`;
    });
  });
}
/* eslint-enable no-throw-literal */

interface JudgeInfoWithExtraSourceFiles {
  extraSourceFiles?: Partial<Record<string, Record<string, string>>>;
}

/* eslint-disable no-throw-literal */
export function validateJudgeInfoExtraSourceFiles(
  judgeInfo: JudgeInfoWithExtraSourceFiles,
  testData: Record<string, string>
) {
  if (!judgeInfo.extraSourceFiles) return;

  Object.entries(judgeInfo.extraSourceFiles).forEach(([language, fileMap]) => {
    Object.entries(fileMap).forEach(([dst, src]) => {
      if (!(src in testData))
        throw `Extra source file ${src} (mapped to ${dst}, for language ${language}) doesn't exist.`;
    });
  });
}
/* eslint-enable no-throw-literal */

export function getExtraSourceFiles(
  judgeInfo: JudgeInfoWithExtraSourceFiles,
  testData: Record<string, string>,
  language: string
): Record<string, string> {
  return Object.fromEntries(
    Object.entries((judgeInfo.extraSourceFiles || {})[language] || {}).map(([dst, src]) => [dst, testData[src]])
  );
}
