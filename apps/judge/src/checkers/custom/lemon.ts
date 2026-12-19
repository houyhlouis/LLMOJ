import { v4 as uuid } from "uuid";

import { checkerExit } from "./process-exit";

import { safelyJoinPath, readFileLimited } from "../../utils";
import { readFileOmitted } from "../../omittableString";

import { CustomChecker } from ".";
import { parseCheckerScore } from "..";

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
    const scoreFile = safelyJoinPath(workingDirectory, uuid());
    const messageFile = safelyJoinPath(workingDirectory, uuid());

    const exit = await checkerExit(
      runSandboxForCustomChecker(null, null, null, [
        inputFile.inside,
        outputFile.inside,
        answerFile.inside,
        "100",
        scoreFile.inside,
        messageFile.inside
      ])
    );

    if (typeof exit === "string") return exit;
    if (exit !== 0) return `Lemon checker exited with code ${exit}`;

    const SCORE_LENGTH_LIMIT = 10;
    const scoreText = await readFileLimited(scoreFile.outside, SCORE_LENGTH_LIMIT);
    if (!scoreText) return "Lemon checker returned empty score";

    // A whole number from 0 to 100, as the whole first token
    const score = parseCheckerScore(scoreText, false);
    if (typeof score !== "number") return `Lemon checker returned an invalid score: ${scoreText || "(empty)"}`;

    const MESSAGE_LENGTH_LIMIT = 256;
    const message = await readFileOmitted(messageFile.outside, MESSAGE_LENGTH_LIMIT);

    return {
      score,
      checkerMessage: message
    };
  }
};
