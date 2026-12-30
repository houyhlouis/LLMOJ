const { test } = require("node:test");
const assert = require("node:assert/strict");
const { generationFixture, services } = require("./ai-prompt-replay.fixture.cjs");
const {
  cleanSavedPlan,
  resolveTestPlan,
  runnerChecker,
  initialJudging,
  configuredChecker
} = require("./ai-test-plan.ts");
const { generationRevision } = require("./ai-repair.ts");
const { aiJobFeatures } = require("./ai-job-options.ts");
const secret = "UNEXPECTED_MODEL_VALUE";
const options = { fileIo: null, resumed: false, problemType: "Traditional", communicationMode: "run-twice" };
const example = () => generationFixture("10", aiJobFeatures({}));

test("fresh plans reject unknown fields and malformed nested values before any artifact checkpoint", async () => {
  for (const inject of [
    p => (p.builtinChecker = { type: "tokens", caseSensitive: true, secret }),
    p => (p.checker = { filename: secret }),
    p => (p.compileAndRunOptions = { compiler: secret }),
    p => (p.extraSourceFiles = { cpp: secret }),
    p => (p.fileIo = { inputFilename: "x", outputFilename: "y", path: secret }),
    p => (p.scoring = secret),
    p => (p.subtasks[0].scoringType = secret),
    p => (p.subtasks[0].memoryLimit = secret),
    p => (p.subtasks[0].coverage = [{ secret }]),
    p => (p.outputComparison = secret),
    p => (p.needsSpj = secret),
    p => (p.spjReason = { secret }),
    p => (p.publicInterface = { functions: [{ name: "ok", signature: "int ok();", secret }] }),
    p => (p.timeLimitMs = { secret })
  ]) {
    const { job, svc, source, plan } = example();
    inject(plan);
    const states = [];
    svc.checkpoint = async current => states.push(structuredClone(current.state));
    svc.roleModel = async role => {
      assert.equal(role, "testdata.plan");
      return plan;
    };
    await assert.rejects(
      svc.testdata(job, { id: 1 }, { id: 1, type: "Traditional" }, { llm: {} }, source, 0, 100),
      error => error.code === "INVALID_TEST_PLAN" && !String(error).includes(secret)
    );
    assert(states.length);
    assert(!JSON.stringify([states, job.state]).includes(secret));
    assert.equal(job.state.plan, undefined);
  }
});

test("legacy injected comparison fields are discarded with a diagnostic, nested overrides cannot be resumed", () => {
  const { plan } = example();
  const state = { plan: { ...plan, builtinChecker: { type: "binary", secret }, taskContract: { secret } } };
  cleanSavedPlan(state);
  assert.deepEqual(state.plan, plan);
  assert.deepEqual(state.warnings, ["INVALID_TEST_PLAN"]);
  state.plan.subtasks[0].testcases = [secret];
  assert.throws(() => cleanSavedPlan(state), /INVALID_TEST_PLAN/);
  assert.equal(state.plan, undefined);
  assert(!JSON.stringify(state).includes(secret));
});

test("configured comparison precedes model, output hints and file/resource proposals across every dispatched operation", async () => {
  for (const checker of [
    { type: "integers" },
    { type: "binary" },
    { type: "floats", precision: 5 },
    ...["lines", "tokens"].flatMap(type => [true, false].map(caseSensitive => ({ type, caseSensitive })))
  ]) {
    const { source, plan, job, svc } = example();
    const fileIo = { inputFilename: "author.in", outputFilename: "author.out" };
    Object.assign(source.judgeInfo, { checker, timeLimit: 2300, memoryLimit: 128, fileIo });
    source.statements[0].contentSections.push({
      type: "Text",
      sectionTitle: "Output",
      text: "Letter case is ignored. Absolute error 1e-5."
    });
    Object.assign(plan, {
      needsSpj: true,
      timeLimitMs: 1,
      memoryLimitMiB: 1,
      fileIo: null,
      caseSensitive: !checker.caseSensitive,
      outputComparison: checker.type === "tokens" ? "lines" : "tokens"
    });
    const resolved = resolveTestPlan(job, source, plan, { ...options, fileIo });
    assert.equal(resolved.needsSpj, false);
    assert.deepEqual(resolved.fileIo, fileIo);
    assert.equal(resolved.timeLimitMs, 2300);
    assert.equal(resolved.memoryLimitMiB, 128);
    job.state.plan = resolved;
    assert.deepEqual(runnerChecker(job, source), checker);
    svc.snapshot = async () => source;
    job.state.stdCode = "int main(){}";
    const { request } = await svc.replayRequest(
      job,
      { id: 1, type: "Traditional" },
      { programs: ["std"], check: "compile", role: "std", artifacts: [], repeat: 1 }
    );
    assert.deepEqual(request.checker, checker);
    assert.equal(request.profiles.roles.checker, undefined);
    assert.equal(request.profiles.roles.std.timeLimitMs, 2300);
    const revision = value => generationRevision({ checker: value, stdCode: "int main(){}" }, {}).digest;
    assert.notEqual(revision(checker), revision({ type: "floats", precision: 4 }));
  }
});

test("only an importing job's own untouched default permits generated comparison", () => {
  const { job, source, plan } = example();
  source.id = 7;
  job.action = "import";
  source.judgeInfo.checker = { type: "lines", caseSensitive: false };
  job.state.initialJudging = initialJudging(job, source.id, source.judgeInfo);
  plan.needsSpj = true;
  assert.equal(resolveTestPlan(job, source, plan, options).needsSpj, true);
  assert.equal(resolveTestPlan({ ...job, id: "other" }, source, plan, options).needsSpj, false);
  assert.equal(resolveTestPlan(job, { ...source, id: 8 }, plan, options).needsSpj, false);
  source.judgeInfo.timeLimit++;
  assert.deepEqual(configuredChecker(job, source), source.judgeInfo.checker);
});

test("unsupported or missing existing helpers fail closed even with cached programs", async t => {
  const fs = require("node:fs"),
    path = require("node:path");
  const old = process.env.HYHOJ_AI_SAMPLE_INPUTS_DIR;
  const dir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "test-plan-"));
  process.env.HYHOJ_AI_SAMPLE_INPUTS_DIR = dir;
  t.after(() => {
    if (old === undefined) delete process.env.HYHOJ_AI_SAMPLE_INPUTS_DIR;
    else process.env.HYHOJ_AI_SAMPLE_INPUTS_DIR = old;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  for (const [checker, error] of [
    [{ type: "custom" }, /AI_PROTOCOL_HELPER_MISSING/],
    [
      { type: "custom", interface: "testlib", language: "java", filename: "test.java" },
      /AI_PROTOCOL_HELPER_UNSUPPORTED/
    ],
    ...["legacy", "lemon", "hustoj", "qduoj", "domjudge"].map(value => [
      { type: "custom", interface: value, language: "cpp", filename: "old.cpp" },
      /AI_PROTOCOL_HELPER_UNSUPPORTED/
    ])
  ]) {
    const { job, source } = example();
    source.judgeInfo.checker = checker;
    job.state.checkerCode = "int main(){}";
    assert.throws(() => configuredChecker(job, source), error);
  }
  const svc = services(),
    job = { id: "fixture", input: {}, state: { checkerCode: "int main(){}" } };
  svc.assertSnapshot = async () => {};
  const snapshot = {
    judgeInfo: { checker: { type: "custom", interface: "testlib", language: "cpp", filename: "missing.cpp" } }
  };
  await assert.rejects(svc.readExistingAiHelpers(job, { type: "Traditional" }, snapshot), /AI_PROTOCOL_HELPER_MISSING/);
});

test("replay cannot silently change a checker or use a different registered file under the same name", async () => {
  const svc = services();
  const checker = {
    type: "custom",
    interface: "testlib",
    filename: "old.cpp",
    language: "cpp",
    compileAndRunOptions: { compiler: "g++", std: "c++17", O: "2", m: "64" }
  };
  const { job, source } = example();
  source.judgeInfo.checker = checker;
  job.state.plan = { needsSpj: true, timeLimitMs: 1000, memoryLimitMiB: 256 };
  job.state.judging = { checker, fileIds: { "old.cpp": "original" } };
  job.state.checkerCode = "int main(){}";
  const plan = { programs: ["checker"], role: "checker", check: "compile", artifacts: [], repeat: 1 };
  const problem = { id: 1, type: "Traditional" };
  let uuid = "replacement";
  svc.snapshot = async () => source;
  svc.problemFiles = { getProblemFiles: async () => [{ filename: "old.cpp", uuid }] };
  await assert.rejects(svc.replayRequest(job, problem, plan), /PROBLEM_CHANGED_DURING_AI/);
  uuid = "original";
  const { request } = await svc.replayRequest(job, problem, plan);
  assert.equal(request.replay.programs.checker, job.state.checkerCode);
  assert.equal(request.profiles.roles.checker.origin, "problem");
  const original = { ...source.judgeInfo, timeLimit: 1000, memoryLimit: 256, fileIo: null };
  Object.assign(job.state.judging, { timeLimit: 1000, memoryLimit: 256, fileIo: null });
  source.judgeInfo = { ...original };
  delete source.judgeInfo.fileIo;
  source.statements = [{ locale: "en_US", title: "Task", contentSections: [
    { type: "Text", sectionTitle: "Input", text: "Input file: local.in" },
    { type: "Text", sectionTitle: "Output", text: "Output file: local.out" }
  ] }];
  const standard = (await svc.replayRequest(job, problem, plan)).request;
  assert.equal(standard.stdFileIo, null);
  assert.equal(standard.profiles.roles.std.fileIo, undefined);
  job.state.stdFileIo = { inputFilename: "local.in", outputFilename: "local.out" };
  await assert.rejects(svc.replayRequest(job, problem, plan), /INVALID_AI_FILE_IO/);
  delete job.state.stdFileIo;
  for (const change of [
    { checker: { ...checker, timeLimit: 700 } },
    { checker: undefined },
    { timeLimit: 2500 },
    { memoryLimit: 128 },
    { extraSourceFiles: { cpp: { "new.h": "old.cpp" } } },
    { fileIo: { inputFilename: "test.in", outputFilename: "test.out" } }
  ]) {
    source.judgeInfo = { ...original, ...change };
    await assert.rejects(svc.replayRequest(job, problem, plan), /PROBLEM_CHANGED_DURING_AI/);
  }
});
