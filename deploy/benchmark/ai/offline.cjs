// Invokes the real workflow without sockets. Only the provider, persistence and runner are simulated.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createRequire } = require("node:module");
const { randomUUID } = require("node:crypto");
const { parseArgs } = require("node:util");

const bytes = value => Buffer.byteLength(value);
const jsonBytes = value => bytes(JSON.stringify(value));
const empty = async () => {};
const scenarios = {
  existing: {},
  import: { create: true },
  tutorial: { create: true, tutorial: true },
  shortlist: { create: true, tutorial: true, shortlist: true },
  checker: { create: true, checker: true },
  four: { create: true, checker: true, four: true },
  metadata: { create: true, metadata: true }
};

function load(tree) {
  if (
    tree === "/opt/LLMOJ" ||
    tree.startsWith("/opt/LLMOJ/") ||
    fs.realpathSync(tree) !== tree ||
    fs.existsSync(path.join(tree, "config/install-complete.json"))
  )
    throw new Error("Use a trusted checkout.");
  const ai = createRequire(path.resolve(tree, "apps/backend/src/ai/ai-prompt-replay.fixture.cjs"));
  const recorder = ai("./ai-prompt-replay.fixture.cjs");
  return {
    ...recorder,
    ...ai("./ai-job-options.ts"),
    ...ai("./ai-model-dispatch.ts"),
    ...ai("./ai-plan-schema.ts"),
    ...ai("./ai-difficulty.ts"),
    ...ai("./ai-prompt-projection.ts"),
    ...ai("./codeforces-calibration.ts"),
    ...ai("./ai-operation.ts"),
    ...ai("@libreoj/judge-protocol"),
    ...ai("../../../judge/src/aiQuality.ts"),
    provider: ai("./ai-provider.ts")
  };
}

function simulatedResult(api, request) {
  const stamp = new Date().toISOString();
  const samples = (request.samples?.length || 0) + (request.sampleFiles?.length || 0);
  return {
    operation: { key: api.aiOperationKey(request.jobId, request), origin: "local", result: "new" },
    execution: {
      contract: api.AI_EXECUTION_PROTOCOL_VERSION,
      qualityPolicy: api.AI_QUALITY_POLICY_VERSION,
      receiptVersion: api.AI_RECEIPT_VERSION,
      attemptId: randomUUID(),
      runtime: { judgeProgram: "1".repeat(64), sandboxImage: "fixture", arch: "x64" },
      startedAt: stamp,
      finishedAt: stamp,
      reuse: { builds: 0, inputs: 0 }
    },
    validation: {
      profiles: api.aiContractDigest(request.profiles),
      samplesPassed: samples,
      sampleInputsPassed: samples,
      inputsPassed: 0
    }
  };
}

async function workflow(api, options, prepare) {
  const features = api.aiJobFeatures({
    LLMOJ_AI_CALIBRATION_SHORTLIST: options.shortlist ? "1" : "0",
    LLMOJ_AI_SHARED_QUALIFICATION: options.shared ? "1" : "0"
  });
  const { svc, job, quality, plan, source } = api.generationFixture("10", features);
  const { workflow } = svc.services;
  for (const method of [
    "ensureTaskContract",
    "compileArtifact",
    "qualifyCandidate",
    "runGenerationSandbox",
    "prepareSampleFiles"
  ])
    delete workflow[method];
  const owner = { id: 1 },
    problem = { id: 1, type: "Traditional", ownerId: 1, isPublic: false };
  const tag = { id: 1, en_US: "Addition", zh_CN: "加法" };
  const code = "int main(){return 0;}";
  const solution = options.tutorial ? "\n\n```cpp\n" + code + "\n```" : "";
  const input = {
    locale: "en_US",
    title: "Addition",
    description: api.constraints,
    input: "Two integers.",
    output: "The sum.",
    limitsAndHints: ""
  };
  const translation = {
    locale: "zh_CN",
    title: "相加",
    description: "求两数之和。",
    input: "两个整数。",
    output: "它们的和。",
    limitsAndHints: ""
  };
  const discussions = [];
  const manager = {
    findOneBy: async entity => entity.name === "ProblemEntity" ? problem :
      entity.name === "ProblemStatementRevisionEntity" ? null : { judgeInfo: source.judgeInfo },
    update: empty
  };
  const config = {
    llm: { type: "chat", structuredOutput: "json_schema", model: "chat" },
    search: {},
    sourcePolicy: "off"
  };
  Object.assign(job, {
    action: options.create ? "import" : "testdata",
    ownerId: 1,
    problemId: options.create ? null : 1,
    attempt: 1
  });
  if (options.create) job.input.markdown = api.constraints;
  if (options.metadata) job.input.workflow = "metadata_only";
  delete source.judgeInfo.hiddenSamples;
  plan.needsSpj = !!options.checker;
  if (options.one) quality.targets.pop();
  if (options.four) {
    for (const [id, algorithm, reason, construction] of [
      [
        "abs",
        "Sum the absolute values of both inputs",
        "Negative operands incorrectly contribute positive values",
        "Use opposite signs with a strictly negative sum"
      ],
      [
        "equal",
        "Skip the second operand when the values are equal",
        "Deduplication drops one equal operand",
        "Repeat a positive operand"
      ]
    ])
      quality.targets.push({ id, kind: "wrong", subtasks: [1], algorithm, reason, construction });
  }
  const calls = [],
    compiles = [],
    judgeCalls = [],
    checkpoints = [];
  const stop = new Error("Final dispatch reached.");
  svc.config = async () => config;
  svc.checkpoint = async (value, step, progress) => {
    Object.assign(value, { step, progress });
    checkpoints.push({ step, stateBytes: jsonBytes(value.state) });
  };
  svc.assertJob = svc.assertSnapshot = svc.assertImportAuthorization = async () => owner;
  svc.editable = async () => problem;
  svc.recordAiAudit = svc.saveInTransaction = empty;
  svc.commitProblem = async (_job, _snapshot, write) => write(manager, problem, owner);
  svc.problems = {
    getProblemJudgeInfo: async () => [source.judgeInfo, false],
    getProblemAllLocalizedContents: async () => source.statements,
    getProblemSamples: async () => source.samples,
    getProblemFiles: async () => [],
    getProblemTagsByProblem: async () => [],
    getProblemTagIdsByProblem: async () => [],
    getAllProblemTags: async () => [{ id: tag.id }],
    getProblemTagAllLocalizedNames: async () => ({ en_US: tag.en_US, zh_CN: tag.zh_CN }),
    setProblemTags: empty,
    invalidateProblemTagCaches: empty,
    createProblem: async (_owner, _type, value, _tags, after) => {
      source.statements = value.localizedContents;
      const committed = [];
      await after(problem, manager, undefined, publish => committed.push(publish));
      for (const publish of committed) publish();
      return problem;
    },
    applyStatement: async (transaction, current, patch) => {
      assert.equal(transaction, manager);
      if (patch.localizedContents.some(entry => entry.title !== undefined)) source.statements = patch.localizedContents;
      if (patch.difficulty !== undefined) current.difficulty = patch.difficulty;
      if (patch.originalProblem !== undefined) current.originalProblem = patch.originalProblem;
      return { revision: api.aiContractDigest(patch) };
    },
    invalidateStatement: empty,
    updateProblemStatement: async (_problem, value) => {
      source.statements = value.localizedContents;
    }
  };
  svc.db = {
    transaction: async (_level, read) => read(manager),
    getRepository: () => ({
      find: async () => discussions,
      findOneBy: async ({ id }) => discussions.find(d => d.id === id)
    })
  };
  svc.discussions = {
    userHasPermission: async () => true,
    userHasCreateDiscussionPermission: async () => true,
    getDiscussionContent: async row => row.content,
    createDiscussion: async (_owner, title, content) => {
      const row = { title, content, id: discussions.length + 1 };
      discussions.push(row);
      return row;
    }
  };
  svc.execution = {
    mode: () => "local",
    availableCapabilities: async () => [api.AI_RUNNER_CAPABILITIES],
    release: empty,
    replay: async (_job, request) => {
      assert.equal(request.replay.check, "compile");
      compiles.push(request.replay.role);
      return { ...simulatedResult(api, request), replay: { runs: [{ outcome: "passed" }] } };
    },
    run: async (_job, request) => {
      judgeCalls.push(request.operation || "generate");
      if (request.quality) await options.observeQuality?.(request);
      if (judgeCalls.at(-1) === "generate") throw stop;
      const result = simulatedResult(api, request);
      if (request.operation === "qualify") {
        result.qualification = {
          fuzzPassed: request.quality.fuzzCases.length,
          candidates: request.quality.challenges.map(item => item.id),
          baselines: [],
          ...(request.sharedQualification
            ? {
                sharedQualification: 1,
                cohort: api.aiContractDigest(request.quality.fuzzCases)
              }
            : {})
        };
      } else assert.equal(request.operation, "validate-reference");
      return result;
    }
  };
  const responses = [
    [
      "Extract this programming problem",
      { problemType: problem.type, localizedContents: [input], judgeInfo: source.judgeInfo, samples: source.samples }
    ],
    ["Translate the statement", translation],
    ["Classify the algorithms", { tags: [tag] }],
    ["Estimate Codeforces difficulty", { difficulty: 1200 }],
    ["Write an original", { en_US: "Add the two numbers." + solution, zh_CN: "把两个数相加。" + solution }],
    ["Design a test-data plan", plan],
    ["Independently analyze", quality]
  ];
  const scenario = prepare && await prepare({
    svc, job, source, config, owner, problem, plan, quality, responses, calls, stop, manager, code
  });
  const original = api.provider.generateText;
  api.provider.generateText = async (_config, system, prompt) => {
    const identity = api.currentModelDispatch();
    await identity.bindIdentity({ stageId: identity.stageId, generationId: identity.generationId });
    const stage = job.state.workflow.stages.find(entry => entry.id === identity.stageId);
    calls.push({ role: stage.stage, systemBytes: bytes(system), promptBytes: bytes(prompt) });
    const scripted = scenario?.reply?.(stage.stage, prompt, _config);
    if (scripted !== undefined) return typeof scripted === "string" ? scripted : JSON.stringify(scripted);
    if (prompt.startsWith("Generate ONLY ")) return code;
    const response = responses.find(([prefix]) => prompt.startsWith(prefix));
    assert.ok(response, "Unexpected dispatch for " + stage.stage);
    return JSON.stringify(response[1]);
  };
  try {
    if (scenario?.execute) await scenario.execute();
    else if (options.metadata) await svc.execute(job);
    else await assert.rejects(svc.execute(job), error => error === stop);
  } finally {
    api.provider.generateText = original;
  }
  return {
    generations: calls.length,
    promptBytes: calls.reduce((n, row) => n + row.systemBytes + row.promptBytes, 0),
    compileAdmissions: compiles.length,
    preflights: judgeCalls.filter(name => name === "qualify").length,
    sampleValidations: judgeCalls.filter(name => name === "validate-reference").length,
    checkpointCallbacks: checkpoints.length,
    stateBytes: checkpoints.reduce((n, row) => n + row.stateBytes, 0),
    calls,
    compiles,
    judgeCalls
  };
}

// Run the real dispatch loop on the real planning requests. All callbacks succeed on
// purpose, so early exits and cache reuse cannot hide the logical comparison count.
async function differential(api, targets, shared) {
  let rows = 0,
    comparisons = 0,
    builds = 0,
    boundaries;
  const index = item => item.subtask + "/" + item.seed;
  const preflight = new Set(),
    final = new Set();
  const result = await workflow(api, {
    one: targets === 1,
    four: targets === 4,
    shared,
    async observeQuality(request) {
      const cohort = request.operation === "qualify" ? preflight : final;
      for (const item of request.quality.fuzzCases) cohort.add(index(item));
      if (request.boundaryCases) {
        const exported = new Set(request.cases.map(index));
        const indices = new Set(request.boundaryCases.map(index));
        boundaries = { planned: indices.size, alsoInFinalCases: indices.intersection(exported).size };
      }
      builds +=
        [request.stdCode, request.makeCode, request.validatorCode, request.checkerCode].filter(Boolean).length +
        api.qualitySources(request.quality).length;
      const trial = new api.AiQuality(request.quality, {
        execute: async (role, input, args) => {
          if (role === "quality-small-make") return Buffer.from("1 " + args[1] + "\n");
          const [a, b] = input.toString().trim().split(" ").map(Number);
          return Buffer.from(String(a + b) + "\n");
        },
        compare: async (_input, actual, expected) => {
          assert.ok(actual.equals(expected));
          comparisons++;
        },
        validate: async () => {
          rows++;
        },
        checkCanceled() {},
        progress() {},
        customChecker: false
      });
      await trial.runDifferential();
    }
  });
  return {
    targets,
    shared,
    rows,
    comparisons,
    commonDifferentialIndices: preflight.intersection(final).size,
    boundaries,
    logicalBuildRequests: builds + result.compileAdmissions,
    outerOperations: result.judgeCalls.length + result.compileAdmissions
  };
}

async function metadata(api, shortlist) {
  const svc = api.services(),
    source = api.snapshot("10");
  const features = api.aiJobFeatures({ LLMOJ_AI_CALIBRATION_SHORTLIST: shortlist ? "1" : "0" });
  const job = { id: "metadata", action: "all", input: { features }, state: { completed: [] }, progress: 0 };
  const config = { llm: { type: "chat" }, search: { type: "tavily", apiKey: randomUUID() } };
  const reviews = [];
  let searches = 0,
    difficultyBytes;
  svc.references = async () => {
    searches++;
    return JSON.stringify({
      results: Array.from({ length: 6 }, (_, i) => ({
        title: "Other subject",
        url: `https://fixture.example/unrelated/${searches}/${i}`,
        content: "No matching rule or source here. ".repeat(200)
      }))
    });
  };
  svc.checkpoint = empty;
  svc.assertSnapshot = svc.assertJob = async () => ({ id: 1 });
  svc.problems.applyStatement = async (_manager, _problem, patch) => ({ revision: api.aiContractDigest(patch) });
  svc.commitProblem = async (_job, _snapshot, write) => write({ update: empty }, { type: source.type, id: 3 });
  const original = api.provider.generateText;
  api.provider.generateText = async (_config, system, prompt) => {
    const size = bytes(system) + bytes(prompt);
    if (prompt.startsWith("Estimate Codeforces difficulty")) {
      difficultyBytes = size;
      return JSON.stringify({ difficulty: 1200 });
    }
    reviews.push(size);
    return JSON.stringify({
      candidates: [],
      queries: Array.from({ length: 6 }, (_, i) => `insufficient evidence query ${reviews.length} ${i}`)
    });
  };
  try {
    for (const action of ["source", "difficulty"])
      await svc.edit(job, { id: 1 }, { type: source.type, id: 3 }, config, source, action);
  } finally {
    api.provider.generateText = original;
  }
  const input = JSON.stringify(api.metadataInput("difficulty", api.promptSource(source)));
  const anchors = shortlist ? api.shortlistCalibration(input) : api.calibrationExamples;
  return {
    searches,
    reviewBytes: reviews,
    difficultyBytes,
    anchorCount: anchors.length,
    calibrationBytes: bytes(api.renderCalibration(anchors, true))
  };
}

async function replay(tree) {
  const api = load(tree);
  const workflows = {},
    sensitivity = {},
    comparisons = [];
  for (const [name, options] of Object.entries(scenarios)) workflows[name] = await workflow(api, options);
  for (const variant of ["10", "300", "long", "bilingual", "interaction", "unprojected"]) {
    const fixture = api.generationFixture(variant, variant === "unprojected" ? {} : api.aiJobFeatures({}));
    const calls = await fixture.run();
    const systemBytes = calls.reduce((n, row) => n + bytes(row.system), 0);
    const userBytes = calls.reduce((n, row) => n + bytes(row.prompt), 0);
    sensitivity[variant] = { generations: calls.length, systemBytes, userBytes, promptBytes: systemBytes + userBytes };
  }
  for (const targets of [1, 2, 4])
    for (const shared of [false, true]) comparisons.push(await differential(api, targets, shared));
  return {
    version: 1,
    scope: {
      simulated: ["model replies", "persistence", "runner receipts", "all-pass solver and checker callbacks"],
      stop: "final generation dispatch",
      bytes: "UTF-8 system plus prompt excluding schema and provider framing",
      state: "Cumulative JSON at checkpoint callbacks including the stop. Duration fields vary with the clock.",
      measuredCompilerTimeMs: null,
      billedTokens: null,
      measuredSqlBytes: null
    },
    workflows,
    sensitivity,
    qualitySchemaBytes: jsonBytes(api.qualityPlanSchema([{ id: 1 }])),
    metadata: { full: await metadata(api, false), shortlist: await metadata(api, true) },
    comparisons
  };
}

module.exports = { replay, workflow, load };
if (require.main === module) {
  const { values } = parseArgs({ options: { tree: { type: "string", default: path.resolve(__dirname, "../../..") } } });
  // Set the same optional-source policy for every checkout tested in this process.
  process.env.LLMOJ_AI_REQUIRE_VERIFIED_PROVENANCE = "0";
  replay(path.resolve(values.tree))
    .then(report => console.log(JSON.stringify(report, null, 2)))
    .catch(error => {
      console.error(error);
      process.exitCode = 1;
    });
}
