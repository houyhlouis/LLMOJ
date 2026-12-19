import fs from "fs";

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
    const stdoutFile = safelyJoinPath(workingDirectory, uuid());
    const stderrFile = safelyJoinPath(workingDirectory, uuid());

    await Promise.all([
      fs.promises.rename(outputFile.outside, safelyJoinPath(workingDirectory.outside, "user_out")),
      fs.promises.rename(inputFile.outside, safelyJoinPath(workingDirectory.outside, "input")),
      fs.promises.rename(answerFile.outside, safelyJoinPath(workingDirectory.outside, "answer")),
      fs.promises.writeFile(safelyJoinPath(workingDirectory.outside, "code"), code || "")
    ]);

    const exit = await checkerExit(runSandboxForCustomChecker(null, stdoutFile.inside, stderrFile.inside));

    if (typeof exit === "string") return exit;
    if (exit !== 0) return `Legacy checker exited with code ${exit}`;

    const SCORE_LENGTH_LIMIT = 10;
    const scoreText = await readFileLimited(stdoutFile.outside, SCORE_LENGTH_LIMIT);
    if (!scoreText) return "Legacy checker returned empty score";

    // A whole number from 0 to 100, as the whole first token
    const score = parseCheckerScore(scoreText, false);
    if (typeof score !== "number") return `Legacy checker returned an invalid score: ${scoreText || "(empty)"}`;

    const MESSAGE_LENGTH_LIMIT = 256;
    const message = await readFileOmitted(stderrFile.outside, MESSAGE_LENGTH_LIMIT);

    return {
      score,
      checkerMessage: message
    };
  }
};
