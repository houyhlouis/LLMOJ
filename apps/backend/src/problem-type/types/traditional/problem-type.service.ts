import { Injectable } from "@nestjs/common";

import { ValidationError, validate } from "class-validator";
import { plainToClass } from "class-transformer";

import { SubmissionTestcaseResultTraditional } from "./submission-testcase-result.interface";

import { SubmissionContentTraditional } from "./submission-content.interface";

import { ProblemJudgeInfoTraditional } from "./problem-judge-info.interface";

import { ConfigService } from "../../../config/config.service";
import { ProblemFileEntity } from "../../../problem/problem-file.entity";
import { SubmissionProgress } from "../../../submission/submission-progress.interface";
import { CodeLanguageService } from "../../../code-language/code-language.service";
import { validateMetaAndSubtasks } from "../../common/meta-and-subtasks";
import { validateChecker } from "../../common/checker";
import { validateExtraSourceFiles } from "../../common/extra-source-files";
import { autoMatchInputToOutput } from "../../common/auto-match-input-output";
import { restrictProperties } from "../../common/restrict-properties";

import { ProblemTypeServiceInterface } from "../../problem-type-service.interface";

@Injectable()
export class ProblemTypeTraditionalService implements ProblemTypeServiceInterface<
  ProblemJudgeInfoTraditional,
  SubmissionContentTraditional,
  SubmissionTestcaseResultTraditional
> {
  constructor(
    private configService: ConfigService,
    private codeLanguageService: CodeLanguageService
  ) {}

  getDefaultJudgeInfo(): ProblemJudgeInfoTraditional {
    return {
      timeLimit: Math.min(1000, this.configService.config.resourceLimit.problemTimeLimit),
      memoryLimit: Math.min(512, this.configService.config.resourceLimit.problemMemoryLimit),
      runSamples: true,
      subtasks: null,
      checker: {
        type: "lines",
        caseSensitive: false
      }
    };
  }

  shouldUploadAnswerFile(): boolean {
    return false;
  }

  enableStatistics(): boolean {
    return true;
  }

  preprocessJudgeInfo(
    judgeInfo: ProblemJudgeInfoTraditional,
    testData: ProblemFileEntity[]
  ): ProblemJudgeInfoTraditional {
    return Array.isArray(judgeInfo.subtasks)
      ? judgeInfo
      : {
          ...judgeInfo,
          subtasks: autoMatchInputToOutput(testData)
        };
  }

  validateAndFilterJudgeInfo(
    judgeInfo: ProblemJudgeInfoTraditional,
    testData: ProblemFileEntity[],
    ignoreLimits: boolean
  ): void {
    validateMetaAndSubtasks(judgeInfo, testData, {
      enableTimeMemoryLimit: true,
      enableFileIo: true,
      enableInputFile: true,
      enableOutputFile: true,
      enableUserOutputFilename: false,
      hardTimeLimit: ignoreLimits ? null : this.configService.config.resourceLimit.problemTimeLimit,
      hardMemoryLimit: ignoreLimits ? null : this.configService.config.resourceLimit.problemMemoryLimit,
      testcaseLimit: ignoreLimits ? null : this.configService.config.resourceLimit.problemTestcases
    });

    if (judgeInfo.hiddenSamples != null) {
      if (!Array.isArray(judgeInfo.hiddenSamples) || judgeInfo.hiddenSamples.length > 1000)
        // eslint-disable-next-line no-throw-literal -- The problem validation API expects an array of validation codes.
        throw ["INVALID_HIDDEN_SAMPLES"];
      const names = new Set(testData.map(file => file.filename));
      for (const sample of judgeInfo.hiddenSamples) {
        if (
          !sample ||
          typeof sample.inputFile !== "string" ||
          typeof sample.outputFile !== "string" ||
          !names.has(sample.inputFile) ||
          !names.has(sample.outputFile)
        )
          // eslint-disable-next-line no-throw-literal -- The problem validation API expects an array of validation codes.
          throw ["INVALID_HIDDEN_SAMPLES"];
        restrictProperties(sample, ["inputFile", "outputFile"]);
      }
    }

    validateChecker(judgeInfo, testData, {
      validateCompileAndRunOptions: (language, compileAndRunOptions) =>
        this.codeLanguageService.validateCompileAndRunOptions(language, compileAndRunOptions).length === 0,
      hardTimeLimit: ignoreLimits ? null : this.configService.config.resourceLimit.problemTimeLimit,
      hardMemoryLimit: ignoreLimits ? null : this.configService.config.resourceLimit.problemMemoryLimit
    });

    validateExtraSourceFiles(judgeInfo, testData);

    if (judgeInfo.selfEval != null) {
      const recipe = judgeInfo.selfEval;
      const names = new Set(testData.map(file => file.filename));
      if (
        !recipe ||
        typeof recipe !== "object" ||
        (recipe.caseValueVersion !== undefined && recipe.caseValueVersion !== 1) ||
        ![recipe.generatorFile, recipe.standardFile].every(name => typeof name === "string" && names.has(name)) ||
        ![recipe.generatorSha256, recipe.standardSha256].every(
          hash => typeof hash === "string" && /^[0-9a-f]{64}$/.test(hash)
        ) ||
        ((recipe.validatorFile != null || recipe.validatorSha256 != null) &&
          (typeof recipe.validatorFile !== "string" ||
            !names.has(recipe.validatorFile) ||
            typeof recipe.validatorSha256 !== "string" ||
            !/^[0-9a-f]{64}$/.test(recipe.validatorSha256))) ||
        !Array.isArray(recipe.subtaskIds) ||
        !recipe.subtaskIds.length ||
        recipe.subtaskIds.length > 1000 ||
        recipe.subtaskIds.some(
          id =>
            !Number.isSafeInteger(id) ||
            id < 1 ||
            id > 2147483647 ||
            (Array.isArray(judgeInfo.subtasks) && id > judgeInfo.subtasks.length)
        ) ||
        new Set(recipe.subtaskIds).size !== recipe.subtaskIds.length ||
        (Array.isArray(judgeInfo.subtasks) && recipe.subtaskIds.length !== judgeInfo.subtasks.length)
      )
        throw ["INVALID_SELF_EVAL_RECIPE"]; // eslint-disable-line no-throw-literal
      if (
        recipe.standardFileIo &&
        (!recipe.standardFileIo.inputFilename ||
          !recipe.standardFileIo.outputFilename ||
          ![recipe.standardFileIo.inputFilename, recipe.standardFileIo.outputFilename].every(name =>
            /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(name)
          ) ||
          recipe.standardFileIo.inputFilename === recipe.standardFileIo.outputFilename)
      )
        throw ["INVALID_SELF_EVAL_RECIPE"]; // eslint-disable-line no-throw-literal
      if (recipe.limits != null) {
        const { limits } = recipe;
        const valid = (value: unknown, maximum: number) =>
          Number.isSafeInteger(value) && (value as number) >= 1 && (value as number) <= maximum;
        // A recipe without its validator keeps no limits for it
        if (limits && typeof limits === "object" && !recipe.validatorFile) delete limits.validator;
        if (
          typeof limits !== "object" ||
          Array.isArray(limits) ||
          Object.keys(limits).some(key => !["generator", "validator"].includes(key)) ||
          Object.values(limits).some(
            program =>
              !program ||
              typeof program !== "object" ||
              !valid(program.timeLimit, 60000) ||
              !valid(program.memoryLimit, 4096)
          )
        )
          throw ["INVALID_SELF_EVAL_RECIPE"]; // eslint-disable-line no-throw-literal
        for (const program of Object.values(limits)) restrictProperties(program, ["timeLimit", "memoryLimit"]);
      }
      restrictProperties(recipe, [
        "generatorFile",
        "caseValueVersion",
        "standardFile",
        "validatorFile",
        "generatorSha256",
        "standardSha256",
        "validatorSha256",
        "subtaskIds",
        "standardFileIo",
        "limits"
      ]);
      restrictProperties(recipe.standardFileIo, ["inputFilename", "outputFilename"]);
    }

    restrictProperties(judgeInfo, [
      "timeLimit",
      "memoryLimit",
      "fileIo",
      "runSamples",
      "hiddenSamples",
      "subtasks",
      "checker",
      "extraSourceFiles",
      "selfEval"
    ]);
    restrictProperties(judgeInfo.fileIo, ["inputFilename", "outputFilename"]);
  }

  async validateSubmissionContent(submissionContent: SubmissionContentTraditional): Promise<ValidationError[]> {
    const errors = await validate(plainToClass(SubmissionContentTraditional, submissionContent), {
      whitelist: true,
      forbidNonWhitelisted: true
    });
    if (errors.length > 0) return errors;
    return this.codeLanguageService.validateCompileAndRunOptions(
      submissionContent.language,
      submissionContent.compileAndRunOptions
    );
  }

  // eslint-disable-next-line @typescript-eslint/explicit-module-boundary-types
  async getCodeLanguageAndAnswerSizeFromSubmissionContentAndFile(submissionContent: SubmissionContentTraditional) {
    return {
      language: submissionContent.language,

      // string.length returns the number of charactars in the string
      // Convert to a buffer to get the number of bytes
      answerSize: Buffer.from(submissionContent.code).length
    };
  }

  // eslint-disable-next-line @typescript-eslint/explicit-module-boundary-types
  getTimeAndMemoryUsedFromFinishedSubmissionProgress(
    submissionProgress: SubmissionProgress<SubmissionTestcaseResultTraditional>
  ) {
    const result = {
      timeUsed: 0,
      memoryUsed: 0
    };

    if (submissionProgress) {
      if (Array.isArray(submissionProgress.subtasks)) {
        for (const subtask of submissionProgress.subtasks) {
          for (const testcase of subtask.testcases) {
            if (!testcase?.testcaseHash) continue;
            result.timeUsed += submissionProgress.testcaseResult[testcase.testcaseHash].time;
            result.memoryUsed = Math.max(
              result.memoryUsed,
              submissionProgress.testcaseResult[testcase.testcaseHash].memory
            );
          }
        }
      }
    }

    return result;
  }
}
