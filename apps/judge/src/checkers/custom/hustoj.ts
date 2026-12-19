import { checkerExit } from "./process-exit";

import { CustomChecker } from ".";

export const checker: CustomChecker = {
  async runChecker(
    checkerConfig,
    inputFile,
    outputFile,
    answerFile,
    code,
    workingDirectory,
    runSandboxForCustomChecker
  ) {
    const exit = await checkerExit(
      runSandboxForCustomChecker(null, null, null, [inputFile.inside, answerFile.inside, outputFile.inside])
    );

    if (typeof exit === "string") return exit;

    return {
      score: exit === 0 ? 100 : 0
    };
  }
};
