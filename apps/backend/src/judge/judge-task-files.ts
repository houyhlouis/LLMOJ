import { JudgeTaskType } from "@libreoj/judge-protocol";

import type { ProblemJudgeInfoTraditional } from "../problem-type/types/traditional/problem-judge-info.interface";

type Program = { filename: string; language?: string };
type Settings = ProblemJudgeInfoTraditional & { manager?: Program; interactor?: Program; grader?: Program };
type Snapshot = { judgeInfo: unknown; testData: Record<string, string> };
type Work =
  | { kind: "submission"; problemType: string; content: unknown }
  | { kind: "prepare" }
  | { kind: "evaluate"; content: unknown }
  | { kind: "hack"; target: unknown; reference: unknown };

/** Project after automatic pairing and contest overrides. Keep the persisted snapshot intact. */
export function judgeTaskFiles(snapshot: Snapshot, work: Work) {
  const info = (snapshot.judgeInfo ?? {}) as Settings;
  const names = new Set<string>();
  const languages = new Set<string>();
  const use = (program: unknown) => {
    const language = (program as { language?: string })?.language;
    if (language) languages.add(language);
  };
  let { hiddenSamples } = info;
  if (work.kind === "prepare") {
    const recipe = info.selfEval;
    names.add(recipe?.generatorFile).add(recipe?.standardFile).add(recipe?.validatorFile);
  } else {
    if (info.checker?.type === "custom") names.add(info.checker.filename);
    if (work.kind === "hack") {
      use(work.target);
      use(work.reference);
    } else use(work.content);
    if (work.kind === "submission") {
      const interaction = work.problemType === "Interaction" || work.problemType === "Communication";
      for (const subtask of info.subtasks ?? []) {
        for (const testcase of subtask.testcases ?? []) {
          names.add(testcase.inputFile);
          if (!interaction) names.add(testcase.outputFile);
        }
      }
      if (interaction) {
        const helper = work.problemType === "Interaction" ? info.interactor : info.manager;
        names.add(helper?.filename);
        use(helper);
        if (work.problemType === "Communication") names.add(info.grader?.filename);
      }
      if (info.runSamples && !(work.content as { skipSamples?: boolean })?.skipSamples) {
        for (const pair of hiddenSamples ?? []) names.add(pair.inputFile).add(pair.outputFile);
      } else hiddenSamples = undefined;
    }
  }
  const sources = Object.entries(info.extraSourceFiles ?? {}).filter(([language]) => languages.has(language));
  for (const [, files] of sources) for (const file of Object.values(files)) names.add(file);
  const judgeInfo = { ...info };
  if (info.extraSourceFiles) judgeInfo.extraSourceFiles = Object.fromEntries(sources);
  if (work.kind !== "prepare") delete judgeInfo.selfEval;
  if (work.kind !== "submission" || !hiddenSamples) delete judgeInfo.hiddenSamples;
  return {
    judgeInfo,
    testData: Object.fromEntries(Object.entries(snapshot.testData ?? {}).filter(([name]) => names.has(name)))
  };
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Code, filenames, task IDs and sample text are never ordinary file grants.
export function collectTaskFileUuids(task: { type: JudgeTaskType; extraInfo: unknown }, result: Set<string>) {
  function collect(value: unknown) {
    if (typeof value === "string") {
      if (UUID_PATTERN.test(value)) result.add(value);
    } else if (value && typeof value === "object") Object.values(value).forEach(collect);
  }
  if (task.type === JudgeTaskType.AiExecution) {
    collect(task.extraInfo);
    return;
  }
  const fields = task.extraInfo as { testData?: Record<string, string>; file?: { uuid?: string } };
  collect(fields?.testData);
  if (task.type === JudgeTaskType.Submission) collect(fields?.file?.uuid);
}
