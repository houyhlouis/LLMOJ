import { ProblemType } from "./problem.entity";
import type { ProblemJudgeInfo } from "./problem-judge-info.interface";

/** Both problem pages and contests expose the same capability to contestant clients. */
export function hasLinkedGrader(type: ProblemType, settings: unknown) {
  return (
    (type === ProblemType.Communication || type === ProblemType.Interaction) &&
    !!(settings as { grader?: unknown })?.grader
  );
}

/** Preserve contestant limits and submission controls without file bindings, private helpers or generation recipes. */
export function publicJudgeSettings(settings: unknown, headers: Set<string>, type: ProblemType) {
  type Limits = { timeLimit?: number; memoryLimit?: number };
  const info = (settings || {}) as Limits & {
    runSamples?: boolean;
    fileIo?: { inputFilename: string; outputFilename: string };
    extraSourceFiles?: { cpp?: Record<string, string> };
    subtasks?: (Limits & { testcases?: (Limits & { userOutputFilename?: string; outputFile?: string })[] })[];
  };
  const limits = (item: Limits) => ({ timeLimit: item.timeLimit, memoryLimit: item.memoryLimit });
  return {
    ...limits(info),
    runSamples: !!info.runSamples,
    ...(type === ProblemType.Traditional &&
      info.fileIo && {
        fileIo: { inputFilename: info.fileIo.inputFilename, outputFilename: info.fileIo.outputFilename }
      }),
    ...(hasLinkedGrader(type, info) && {
      grader: {},
      extraSourceFiles: {
        cpp: Object.fromEntries(
          Object.keys(info.extraSourceFiles?.cpp || {})
            .filter(name => headers.has(name))
            .map(name => [name, name])
        )
      }
    }),
    subtasks: info.subtasks?.map(group => ({
      ...limits(group),
      testcases: group.testcases?.map(testcase => ({
        ...limits(testcase),
        // Output-only contestants need the upload name, including when it defaults to the answer filename.
        ...(type === ProblemType.SubmitAnswer && {
          userOutputFilename: testcase.userOutputFilename || testcase.outputFile
        })
      }))
    }))
  } as ProblemJudgeInfo;
}
