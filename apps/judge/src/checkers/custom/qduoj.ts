import { checkerExit } from "./process-exit";

import { safelyJoinPath } from "../../utils";
import { prependOmittableString, readFileOmitted } from "../../omittableString";

import { CustomChecker } from ".";

enum QduOjCheckerReturnCode {
  AC = 0,
  WA = 1,
  ERROR = 255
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
    const messageFile = safelyJoinPath(workingDirectory, "message.txt");

    const exit = await checkerExit(
      runSandboxForCustomChecker(inputFile.inside, null, messageFile.inside, [inputFile.inside, outputFile.inside])
    );

    if (typeof exit === "string") return exit;

    const MESSAGE_LENGTH_LIMIT = 256;
    const message = await readFileOmitted(messageFile.outside, MESSAGE_LENGTH_LIMIT);
    const friendlyMessage = message || "(empty)";

    if (!(exit in QduOjCheckerReturnCode)) {
      return prependOmittableString(
        `QDUOJ checker exited with an unrecognized return code: ${exit}.\n\n`,
        friendlyMessage,
        true
      );
    } else if (exit === QduOjCheckerReturnCode.ERROR) {
      return prependOmittableString(`QDUOJ checker exited with error.\n\n`, friendlyMessage, true);
    }

    return {
      score: exit === QduOjCheckerReturnCode.AC ? 100 : 0,
      checkerMessage: message
    };
  }
};
