const assert = require("node:assert/strict");
const fs = require("node:fs");
const { test } = require("node:test");
const ts = require("typescript");

require("reflect-metadata");
require.extensions[".ts"] = (module, filename) =>
  module._compile(
    ts.transpileModule(fs.readFileSync(filename, "utf8"), {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2019,
        experimentalDecorators: true,
        emitDecoratorMetadata: true,
        esModuleInterop: true
      }
    }).outputText,
    filename
  );

const { ProblemTypeTraditionalService } = require("./types/traditional/problem-type.service.ts");
const { ProblemTypeInteractionService } = require("./types/interaction/problem-type.service.ts");
const { ProblemTypeCommunicationService } = require("./types/communication/problem-type.service.ts");
const { ProblemTypeFactoryService } = require("./problem-type-factory.service.ts");
const { CodeLanguageService } = require("../code-language/code-language.service.ts");
const { ProblemEntity, ProblemType } = require("../problem/problem.entity.ts");
const { ProblemJudgeInfoEntity } = require("../problem/problem-judge-info.entity.ts");
const { bareProblemServices } = require("../problem/problem-test-services.cjs");

for (const [problemMemoryLimit, expectedMemory] of [
  [384, 384],
  [1024, 512]
]) {
  for (const problemTimeLimit of [160, 2000]) {
    const configService = { config: { resourceLimit: { problemMemoryLimit, problemTimeLimit } } };
    const interaction = new ProblemTypeInteractionService(configService);
    const services = {
      Traditional: new ProblemTypeTraditionalService(configService),
      Interaction: interaction,
      Communication: new ProblemTypeCommunicationService(interaction)
    };
    for (const [type, service] of Object.entries(services)) {
      test(`${type} memory default with maxima of ${problemMemoryLimit} MiB and ${problemTimeLimit} ms`, () => {
        assert.equal(service.getDefaultJudgeInfo().memoryLimit, expectedMemory);
      });
    }
  }
}

for (const [allocation, subtaskPoints, testcasePoints] of [
  ["subtask", 80, 100],
  ["Sum testcase", 100, 80]
]) {
  test(`the setter rejects a fully specified 80-point ${allocation} allocation`, () => {
    const resourceLimit = { problemTimeLimit: 1000, problemMemoryLimit: 256, problemTestcases: 10 };
    const service = new ProblemTypeTraditionalService({ config: { resourceLimit } });
    const info = service.getDefaultJudgeInfo();
    const testcase = { points: testcasePoints, inputFile: "1.in", outputFile: "1.ans" };
    info.subtasks = [{ points: subtaskPoints, scoringType: "Sum", testcases: [testcase] }];
    const files = [{ filename: "1.in" }, { filename: "1.ans" }];
    assert.throws(() => service.validateAndFilterJudgeInfo(info, files, false), error => {
      assert.deepEqual(error, allocation === "subtask"
        ? ["POINTS_SUM_UP_TO_LESS_THAN_100_SUBTASKS", 80]
        : ["POINTS_SUM_UP_TO_LESS_THAN_100_TESTCASES", 1, 80]);
      return true;
    });
  });
}

for (const scoringType of ["Sum", "GroupMin", "GroupMul"]) {
  test(`${scoringType} validates complete and partially specified subtask and testcase allocations`, () => {
    const service = new ProblemTypeTraditionalService({ config: {resourceLimit: {}} });
    const files = [{filename: "case.dat"}, {filename: "solution.txt"}];
    function check(subtaskPoints, testcasePoints, expected) {
      const info = service.getDefaultJudgeInfo();
      Object.assign(info, {timeLimit: 100, memoryLimit: 10,
        subtasks: subtaskPoints.map(points => ({points, scoringType,
          testcases: testcasePoints.map(points => ({points, inputFile: "case.dat", outputFile: "solution.txt"}))
        }))
      });
      if (expected) assert.throws(() => service.validateAndFilterJudgeInfo(info, files, true), error => {
        assert.deepEqual(error, expected); return true;
      });
      else assert.doesNotThrow(() => service.validateAndFilterJudgeInfo(info, files, true));
    }
    check([40, 40], [100], ["POINTS_SUM_UP_TO_LESS_THAN_100_SUBTASKS", 80]);
    check([51, 50, undefined], [100], ["POINTS_SUM_UP_TO_LARGER_THAN_100_SUBTASKS", 101]);
    check([100], [0, 80], ["POINTS_SUM_UP_TO_LESS_THAN_100_TESTCASES", 1, 80]);
    check([100], [51, 50], ["POINTS_SUM_UP_TO_LARGER_THAN_100_TESTCASES", 1, 101]);
    check([0.2, 99.8], [33.3, 33.3, 33.4]);
    check([undefined, 80, undefined], [60, undefined]);
    check([100, undefined], [undefined, 0, 100]);
  });
}
test("ambiguous auto settings require an explicit choice and arbitrary explicit file names stay valid", () => {
  const files = ["x.in", "x.ans", "x.out", "test.dat", "expected.txt"].map(filename => ({filename}));
  const service = new ProblemTypeTraditionalService({config: {resourceLimit:{problemTimeLimit:1000,problemMemoryLimit:256}}});
  const info = service.getDefaultJudgeInfo();
  assert.throws(() => service.validateAndFilterJudgeInfo(info, files, false), error => {
    assert.deepEqual(error, ["AMBIGUOUS_TESTCASE_FILES", "x.in", "x.ans, x.out"]); return true;
  });
  info.subtasks = [{scoringType: "Sum", testcases: [{inputFile:"test.dat",outputFile:"expected.txt"}]}];
  service.validateAndFilterJudgeInfo(info, files, true);
  assert.deepEqual(service.preprocessJudgeInfo(info, files).subtasks, info.subtasks);
});

test("a stale Interaction form is rejected after conversion and the Traditional defaults remain valid", async () => {
  const config = { config: { resourceLimit: { problemTimeLimit: 2000, problemMemoryLimit: 512, problemTestcases: 10 } } };
  const languages = new CodeLanguageService();
  const traditional = new ProblemTypeTraditionalService(config, languages);
  const interaction = new ProblemTypeInteractionService(config, languages);
  const factory = new ProblemTypeFactoryService(traditional, interaction);
  const problem = { id: 7, ownerId: 1, type: ProblemType.Interaction };
  const settings = { problemId: problem.id, judgeInfo: interaction.getDefaultJudgeInfo(), submittable: true };
  const files = [{ filename: "Main.java" }];
  const interactor = { filename: "Main.java", language: "java", interface: "stdio", compileAndRunOptions: {} };
  const rows = new Map([[ProblemEntity, problem], [ProblemJudgeInfoEntity, settings]]);
  const manager = {
    findOne: async entity => structuredClone(rows.get(entity)),
    update: async (entity, _criteria, fields) => Object.assign(rows.get(entity), structuredClone(fields)),
    save: async row => Object.assign(settings, structuredClone(row))
  };
  const service = bareProblemServices();
  const authorize = async (_manager, locked) => assert.equal(locked.ownerId, problem.ownerId);
  let beforeTransaction;
  Object.assign(service, {
    problemTypeFactoryService: factory,
    problemRepository: { findOneBy: () => manager.findOne(ProblemEntity) },
    getProblemFiles: async () => files,
    submissionService: { problemHasAnySubmission: async () => false },
    redisService: { generationCache: { invalidate: async () => {} } },
    authorizeProblemMutation: authorize,
    connection: {
      transaction: async (_level, write) => {
        const interleave = beforeTransaction;
        beforeTransaction = undefined;
        if (interleave) await interleave();
        return write(manager);
      }
    }
  });

  const loaded = await service.findProblemById(problem.id);
  const form = { ...interaction.getDefaultJudgeInfo(), interactor: structuredClone(interactor) };
  // Another session finishes conversion after the form was loaded and before the settings write takes its row lock.
  beforeTransaction = async () => {
    const secondLoad = await service.findProblemById(problem.id);
    assert.equal(await service.changeProblemType(secondLoad, ProblemType.Traditional, { id: problem.ownerId }), true);
    assert.deepEqual(settings.judgeInfo, traditional.getDefaultJudgeInfo());
  };
  const result = await service.updateProblemJudgeInfo(loaded, form, true, false, authorize);
  assert.equal(problem.type, ProblemType.Traditional);
  assert.deepEqual(result, ["INVALID_CHECKER_TYPE"]);
  assert.deepEqual(settings.judgeInfo, traditional.getDefaultJudgeInfo());
  assert.doesNotThrow(() => traditional.validateAndFilterJudgeInfo(structuredClone(settings.judgeInfo), files, false));
});
