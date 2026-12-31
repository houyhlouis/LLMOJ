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
    LLMOJ_AI_SHARED_QUALIFICATION: options.shared ? "1" : "0",
    LLMOJ_AI_VERIFICATION_RECEIPTS: "0",
    LLMOJ_AI_DATASET_SEEDS:"0"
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
    tagCatalog: async () => [{id:tag.id,names:{en_US:tag.en_US,zh_CN:tag.zh_CN}}],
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
      return { revision: (await svc.snapshot(current, transaction)).statementRevision };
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
    deferForCompletedRun: async () => false,
    release: empty,
    replay: async (_job, request) => {
      assert.equal(request.replay.check, "compile");
      compiles.push(request.replay.role);
      return {
        ...simulatedResult(api, request),
        ...(request.buildReceipts?.admission && { buildReceiptId: randomUUID() }),
        replay: { runs: [{ outcome: "passed" }] }
      };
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
          ...options.qualification?.(request),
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

// Run the actual authoring path up to the final dispatch on synthetic incident shapes.
// The old workload stays separate so its exact byte and checkpoint comparisons remain useful.
async function recoveryScenarios(api) {
  const records = {};
  for (const [name, shape] of Object.entries({
    plan: { invalid: true },
    fourth: { targets: 4, malformed: 4 },
    grouped: { targets: 3, malformed: 3, groups: 16 },
    baseline: { targets: 3, baseline: 3 },
    mixed: { targets: 3, baseline: 2 }
  })) {
    let targetCalls = 0, replacements = 0, finalCases, finalTargets;
    const run = await workflow(api, {
      shared: true,
      four: true,
      qualification(request) {
        if (replacements || !shape.baseline) return {};
        const group = request.quality.challenges;
        return {
          baselines: group.slice(0, shape.baseline).map(c => ({ id: c.id, sample: 1, verdict: "WA", corpus: "public_example" })),
          fuzzPassed: group.length === shape.baseline ? 0 : request.quality.fuzzCases.length
        };
      },
      observeQuality(request) {
        if (request.operation === "qualify") return;
        finalCases = request.cases.length;
        finalTargets = request.quality.challenges.length;
      }
    }, ({job,plan,quality}) => {
      Object.assign(job.input, { authoring: 1, engine: "legacy", allocationMode: "coverage", count: 20 });
      quality.targets.length = shape.targets || 1;
      if (shape.groups) {
        plan.subtasks = Array.from({length: shape.groups}, (_, i) => ({
          ...plan.subtasks[0], id: i + 1, points: 100 / shape.groups
        }));
        quality.targets.forEach((target, i) => { target.subtasks = [i + 1]; });
      }
      return {
        reply(role, prompt) {
          if (role === "testdata.plan" && shape.invalid)
            return { ...plan, subtasks: [{ ...plan.subtasks[0], coverage: Array(13).fill("boundary") }] };
          if (role === "testdata.plan-repair") return plan;
          if (role === "testdata.challenge" && ++targetCalls === shape.malformed)
            return "No executable program";
          if (role === "testdata.challenge-repair") return "int main() {return 0;}";
          if (role === "testdata.target-replacement") {
            replacements++;
            const slots = JSON.parse(prompt.split("Slots to replace: ")[1].split("\n")[0]);
            return {targets: slots.map((slot,index) => ({
              ...slot, algorithm: "Synthetic alternate algorithm " + index, construction: "New boundary family " + index
            }))};
          }
        }
      };
    });
    records[name] = { ...run, finalCases, finalTargets, replacements };
  }
  return records;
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
    recovery: await recoveryScenarios(api),
    sensitivity,
    qualitySchemaBytes: jsonBytes(api.qualityPlanSchema([{ id: 1 }])),
    metadata: { full: await metadata(api, false), shortlist: await metadata(api, true) },
    comparisons
  };
}

// Run real admissions, individual or shared qualification and a fresh final
// delivery. Count calls at the native boundary, independently of telemetry.
async function physical(tree, counts = [1, 2, 3], beforeBatch = false, development = 16) {
  const ai = createRequire(path.resolve(tree, "apps/backend/src/ai/ai-runner-contract.fixture.cjs"));
  const { admissionFixture, provisionDataset, source } = ai("./ai-runner-contract.fixture.cjs");
  const { bindSampleOrigins } = ai("./ai-sample-origin.ts");
  const { sharedQualification } = ai("./ai-qualification.ts");
  const { createHash } = require("node:crypto");
  const results = [];
  for (const targets of counts)
    for (const arm of beforeBatch ? ["individual", "shared"] : ["legacy", "individual", "shared", "filtered", "seeded"]) {
      const shared = !["legacy","individual"].includes(arm), legacy = arm === "legacy";
      const cleanup = [];
      try {
        const fixture = admissionFixture(
          { after: fn => cleanup.push(fn) },
          true
        );
        const {calls,job,request,workflow,admit,qualify,rows,layout}=fixture;
        calls.beforeBatch = beforeBatch;
        if (beforeBatch) calls.slots = 1;
        job.input.features = ai("./ai-job-options.ts").aiJobFeatures({
          LLMOJ_AI_DEVELOPMENT_CASES:String(development),
          LLMOJ_AI_WHOLE_PROGRAM:arm === "seeded" ? "1" : "0",
          LLMOJ_AI_VERIFICATION_RECEIPTS: legacy ? "0" : "1",
          LLMOJ_AI_BUILD_RECEIPTS: legacy ? "0" : "1",
          LLMOJ_AI_SHARED_QUALIFICATION: shared ? "1" : "0"
        });
        if (!["filtered","seeded"].includes(arm)) delete job.input.features.developmentCases;
        else Object.assign(request,ai("./ai-qualification.ts").verificationPolicy(job));
        if (arm === "seeded") {
          await provisionDataset({after:fn=>cleanup.push(fn)},fixture);
          ai("./ai-execution-receipts.ts").buildPolicy(job);
          request.profiles.roles.generator.wholeProgram = true;
          request.profiles.roles.validator.wholeProgram = true;
        }
        if (legacy) {
          delete job.state.buildReceiptVersion;
          delete job.state.verificationVersion;
          delete request.buildReceipts;
          delete request.verification;
        }
        assert.equal(sharedQualification(job, true), shared);
        const challenges = request.quality.challenges;
        if (targets === 1) challenges.pop();
        if (targets === 3) challenges.push({ ...challenges[0], id: "third", code: source("third") });
        const ordinals = challenges.map((_, i) => i);
        // One visible sample, plus an independently protected stored pair which
        // cannot be satisfied by any previous run, even on the warm worker.
        const files = [{ inputFile: "1.in", outputFile: "1.out", inputUuid: randomUUID(), outputUuid: randomUUID() }];
        const snapshot = { id: randomUUID(), hashes: {}, protectedInputs: ["1.in"] };
        for (const [name, text] of Object.entries({ "1.in": "3\n", "1.out": "6\n" })) {
          snapshot.hashes[name] = createHash("sha256").update(text).digest("hex");
          fs.writeFileSync(path.join(layout.sampleDirectory, "s-" + snapshot.id + "-" + name), text);
        }
        bindSampleOrigins(snapshot, new Map([["1.in", "protected_holdout"]]));
        layout.openSample = async name => fs.openSync(path.join(layout.sampleDirectory, name), "r");
        workflow.prepareSampleFiles = async () => ({ files, snapshot });
        const admissions = {
          make: request.makeCode,
          validator: request.validatorCode,
          std: request.stdCode,
          "quality-small-make": request.quality.smallMakeCode,
          "quality-oracle": request.quality.oracleCode,
          "quality-alt-0": request.quality.alternatives[0].code,
          ...Object.fromEntries(challenges.map((challenge, i) => ["quality-challenge-" + i, challenge.code]))
        };
        for (const cache of ["cold", "warm"]) {
          const start = rows.size;
          calls.executed.length = calls.compiled.length = calls.checker = calls.inProcess = calls.copies.length = calls.requests.length = 0;
          for (const [role, code] of Object.entries(admissions)) await admit(role, code);
          if (shared) await qualify(ordinals);
          else for (const i of ordinals) await qualify(i);
          const result = await workflow.runSandbox(
            job,
            {
              ...request,
              ...(shared && { sharedQualification: 1 }),
              sampleFiles: files,
              sampleSnapshot: snapshot,
              // The final delivery must run again, as opposed to recollection.
              referenceRetryRevision: cache === "cold" ? 1 : 2
            },
            empty
          );
          assert.equal(result.operation.result, "new");
          const operations = [...rows.values()].slice(start).filter(row => row.kind === "operation");
          const total = key => operations.reduce((n, o) => n + (o.summary.counters[key] || 0), 0);
          const programs = calls.executed.length,
            comparisons = calls.checker + calls.inProcess,
            compilerCalls = calls.compiled.length;
          const generated = calls.executed.filter(name => name === "make" || name === "quality-small-make").length;
          const links = result.execution.builds?.items.filter(item => item.selfEval) || [];
          assert.equal(links.length, arm === "seeded" ? 2 : 0);
          const reproductions = total("reproductions");
          const witnesses = generated - reproductions;
          const copies = calls.copies.length, bytes = calls.copies.reduce((sum, item) => sum + item.bytes, 0);
          const copied = kind => calls.copies.filter(item => item.kind === kind).length;
          if (legacy) {
            assert.equal(operations.length, 0);
            assert.equal(calls.inProcess, 0);
            assert.ok(calls.requests.every(r => !r.verification && !r.buildReceipts && !r.sharedQualification));
          } else {
            assert.deepEqual(
              [programs, comparisons, compilerCalls, witnesses, calls.checker],
              ["programLaunches", "comparisons", "compilerSteps", "generatedWitnesses", "isolatedComparisons"].map(total)
            );
            assert.equal(compilerCalls, cache === "cold" ? targets + 6 + (arm === "seeded" ? 2 : 0) : 0);
            if (beforeBatch) assert.equal(calls.inProcess, 0);
            else for (const field of ["copies", "bytes", "builds", "inputs", "comparisons"]) {
              const fromReceipts = operations.reduce((n, o) => n + (o.summary.preparation?.[field] || 0), 0);
              assert.equal(fromReceipts, field === "copies" ? copies : field === "bytes" ? bytes : copied(field), field);
            }
          }
          assert.equal(result.corpus.length, 5);
          assert.equal(result.validation.quality.challengesKilled, targets);
          results.push({
            targets,
            arm,
            beforeBatch,
            ...(job.input.features.developmentCases && {development:job.input.features.developmentCases}),
            shared,
            cache,
            programs,
            comparisons,
            isolatedComparisons: calls.checker,
            launches: programs + calls.checker,
            copies, bytes,
            buildsStaged: copied("builds"), inputsStaged: copied("inputs"), comparisonFiles: copied("comparisons"),
            witnesses, reproductions, publicationLinks: links.length,
            compilerCalls,
            finalCases: result.corpus.length,
            kills: result.validation.quality.challengesKilled
          });
        }
      } finally {
        for (const release of cleanup.reverse()) await release();
      }
    }
  return results;
}

async function transfers(tree) {
  const ai=createRequire(path.resolve(tree,"apps/backend/src/ai/ai-transfer.fixture.cjs"));
  const {deliveryFixture}=ai("./ai-transfer.fixture.cjs");
  const {AiExecutionService}=ai("./ai-execution.service.ts");
  const storage=[];
  for (const mode of ["local","remote","failover"]) for (const updated of [false,true]) {
    const fixture=await deliveryFixture({mode,updated,large:true});
    try {
      await fixture.send();
      await fixture.receive();
      await fixture.publish();
      await fixture.finish();
      assert.equal(fixture.links.length,10);
      storage.push({mode,updated,...fixture.totals()});
    } finally {await fixture.dispose();}
  }
  // Replay the wait loop on a virtual clock with a 28.7 s operation,
  // using the old interval as a control. Count only actual repository
  // reads and report ownership callbacks independently of their policy.
  const waiting=[];
  const now=Date.now;
  try {
    for(const mode of ["one-second","notification","lost"]) {
      let time=0,reads=0,checks=0;
      Date.now=()=>time;
      const service=Object.create(AiExecutionService.prototype);
      service.connection={getRepository:()=>({findOneBy:async()=>{
        reads++;
        return {state:time>=28700?"Complete":"Running"};
      }})};
      service.completionHints={register:()=>({dispose(){},async wait(){
        time+=mode==="one-second"?1000:5000;
        if(mode==="notification")time=Math.min(28700,time);
      }})};
      await service.waitFor(randomUUID(),{cases:[]},undefined,async()=>{checks++;},empty,empty);
      waiting.push({mode,reads,checks,time});
    }
  } finally {Date.now=now;}
  return {waiting,storage};
}

module.exports = { replay, workflow, load, physical,transfers };
if (require.main === module) {
  const { values } = parseArgs({
    options: { tree: { type: "string", default: path.resolve(__dirname, "../../..") }, physical: { type: "boolean" }, transfers:{type:"boolean"},"development-cases":{type:"string"}, "before-batch": { type: "boolean" } }
  });
  // Set the same optional-source policy for every checkout tested in this process.
  process.env.LLMOJ_AI_REQUIRE_VERIFIED_PROVENANCE = "0";
  (values.transfers?transfers(path.resolve(values.tree)):values.physical ? physical(path.resolve(values.tree), undefined, !!values["before-batch"],Number(values["development-cases"]||16)) : replay(path.resolve(values.tree)))
    .then(report => console.log(JSON.stringify(report, null, 2)))
    .catch(error => {
      console.error(error);
      process.exitCode = 1;
    });
}
