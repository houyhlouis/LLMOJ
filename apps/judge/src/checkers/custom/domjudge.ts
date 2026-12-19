import { checkerExit } from "./process-exit";

import { safelyJoinPath } from "../../utils";
import { prependOmittableString, readFileOmitted } from "../../omittableString";

import { CustomChecker } from ".";

enum DomjudgeCheckerReturnCode {
  AC = 42,
  WA = 43
}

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
      runSandboxForCustomChecker(outputFile.inside, null, null, [
        inputFile.inside,
        answerFile.inside,
        workingDirectory.inside
      ])
    );

    if (typeof exit === "string") return exit;

    const MESSAGE_LENGTH_LIMIT = 256;
    const message = await readFileOmitted(
      safelyJoinPath(workingDirectory.outside, "judgemessage.txt"),
      MESSAGE_LENGTH_LIMIT
    );

    if (!(exit in DomjudgeCheckerReturnCode)) {
      return prependOmittableString(`DOMjudge checker exited with an error return code: ${exit}.\n`, message, true);
    }

    return {
      score: exit === DomjudgeCheckerReturnCode.AC ? 100 : 0,
      checkerMessage: message
    };
  }
};
