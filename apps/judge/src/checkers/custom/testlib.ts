import { v4 as uuid } from "uuid";

import { checkerExit } from "./process-exit";

import { safelyJoinPath } from "../../utils";
import { omittableStringToString, readFileOmitted } from "../../omittableString";

import { CustomChecker } from ".";
import { parseTestlibMessage } from "..";

export const checker: CustomChecker = {
  validate(checkerConfig) {
    if (checkerConfig.language !== "cpp") return "testlib checkers must be written in C++";
    return null;
  },

  async runChecker(
    checkerConfig,
    inputFile,
    outputFile,
    answerFile,
    code,
    workingDirectory,
    runSandboxForCustomChecker
  ) {
    const stderrFile = safelyJoinPath(workingDirectory, uuid());
    const exit = await checkerExit(
      runSandboxForCustomChecker(null, null, stderrFile.inside, [
        inputFile.inside,
        outputFile.inside,
        answerFile.inside
      ])
    );

    if (typeof exit === "string") return exit;

    const MESSAGE_LENGTH_LIMIT = 256;
    const message = await readFileOmitted(stderrFile.outside, MESSAGE_LENGTH_LIMIT);

    // WA/PE/partial scores legitimately use a nonzero testlib exit. The ordinary
    // success verdict must agree with the process exit status.
    if (exit !== 0 && omittableStringToString(message).startsWith("ok"))
      return `Custom checker reported success but exited with code ${exit}`;

    return parseTestlibMessage(message);
  }
};
