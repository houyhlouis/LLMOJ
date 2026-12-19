import { pairTestcaseFiles, PairingOptions } from "@libreoj/judge-protocol";

import type { ProblemFileEntity } from "../../problem/problem-file.entity";

export function testcasePairingOptions(type: string): PairingOptions {
  return {
    direction: type === "SubmitAnswer" ? "outputToInput" : "inputToOutput",
    counterpartOptional: type !== "Traditional"
  };
}

function automaticSubtasks(testData: ProblemFileEntity[], options: PairingOptions) {
  const { pairs, ambiguous } = pairTestcaseFiles(
    testData.map(file => file.filename),
    options
  );
  const scoringType = "Sum" as const;
  // Reading an old automatic configuration must still yield a pinnable snapshot. The judge reports
  // the specific conflict before running any testcase; discarding ambiguous cases could award a false 100.
  if (ambiguous.length) {
    const { file, candidates } = ambiguous[0];
    return [{ scoringType, testcases: [], automaticPairingError: { file, candidates } }];
  }
  return [{ scoringType, testcases: pairs.map(({ inputFile, outputFile }) => ({ inputFile, outputFile })) }];
}

export function autoMatchInputToOutput(testData: ProblemFileEntity[], outputOptional = false) {
  return automaticSubtasks(testData, { direction: "inputToOutput", counterpartOptional: outputOptional });
}

export function autoMatchOutputToInput(testData: ProblemFileEntity[], inputOptional = false) {
  return automaticSubtasks(testData, { direction: "outputToInput", counterpartOptional: inputOptional });
}
