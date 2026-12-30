const assert = require("node:assert/strict");
const fs = require("node:fs");
const { Module, createRequire } = require("node:module");
const { setImmediate: nextTurn } = require("node:timers/promises");
const { test } = require("node:test");
const ts = require("typescript");
const protocol = require("@libreoj/judge-protocol");

require.extensions[".ts"] = (module, filename) =>
  module._compile(
    ts.transpileModule(fs.readFileSync(filename, "utf8"), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true }
    }).outputText,
    filename
  );

const { testcaseResources } = require("./testcaseResources.ts");
const memory = memoryLimit => ({ memoryLimit });

for (const [name, roles, testcase, subtask, expected] of [
  ["Traditional sample with a built-in checker", { checker: { type: "lines" } }, null, null, [192, 0, 0, 192]],
  [
    "Traditional custom checker inherits the problem limit",
    { checker: { type: "custom" } },
    {},
    memory(80),
    [80, 0, 192, 192]
  ],
  [
    "Traditional explicit checker",
    { checker: { type: "custom", memoryLimit: 384 } },
    memory(64),
    memory(96),
    [64, 0, 384, 384]
  ],
  [
    "Traditional larger contestant",
    { checker: { type: "custom", memoryLimit: 48 } },
    memory(128),
    memory(96),
    [128, 0, 48, 128]
  ],
  ["Interaction sample", { interactor: {} }, null, null, [192, 192, 0, 384]],
  ["Interaction interactor inherits the problem limit", { interactor: {} }, memory(96), memory(80), [96, 192, 0, 288]],
  ["Interaction explicit interactor", { interactor: memory(224) }, {}, memory(96), [96, 224, 0, 320]],
  [
    "Interaction larger checker",
    { interactor: {}, checker: { type: "custom", memoryLimit: 512 } },
    memory(96),
    null,
    [96, 192, 512, 512]
  ],
  ["Communication sample", { manager: {} }, null, null, [192, 192, 0, 384]],
  ["Communication manager inherits the problem limit", { manager: {} }, {}, memory(80), [80, 192, 0, 272]],
  ["Communication explicit manager", { manager: memory(384) }, memory(80), memory(96), [80, 384, 0, 464]],
  [
    "Communication only executes its manager and contestant",
    { manager: {}, checker: { type: "custom", memoryLimit: 512 } },
    memory(96),
    null,
    [96, 192, 0, 288]
  ]
]) {
  test(name, () => {
    const resources = testcaseResources({ memoryLimit: 192, ...roles }, testcase, subtask);
    assert.deepEqual(
      [
        resources.program.memoryLimit,
        resources.interactor?.memoryLimit || 0,
        resources.checkerMemory,
        resources.peakMemory
      ],
      expected
    );
  });
}

test("SubmitAnswer reserves only its checker's sandbox", () => {
  assert.equal(testcaseResources({ checker: { type: "lines" } }).peakMemory, 0);
  assert.equal(testcaseResources({ checker: { type: "custom", memoryLimit: 96 } }).peakMemory, 96);
});

function load(file, dependencies) {
  const filename = require.resolve(file);
  const localRequire = createRequire(filename);
  const loaded = new Module(filename);
  loaded.require = name => (Object.hasOwn(dependencies, name) ? dependencies[name] : localRequire(name));
  require.extensions[".ts"](loaded, filename);
  return loaded.exports;
}

// Run the Communication handler, both interaction stages and the actual execution queue.
// Hold the first manager in its sandbox so the test can observe which slots and MiB are still free.
function communicationJudge(memoryBudget, seeded) {
  const managerGate = Promise.withResolvers();
  const starts = [];
  const config = { maxConcurrentTasks: 2, taskWorkingDirectories: ["/slot-a", "/slot-b"], memoryBudget };
  const native = { ensureDir() {}, emptyDir() {}, copy() {} };
  const utils = load("../../utils.ts", { "./config": config, "./fsNative": native });
  const posix = {
    Disposer: class {
      dispose() {}
    },
    createPipe: () => ({ read: { close() {} }, write: { close() {} } })
  };
  const queue = load("../../taskQueue.ts", { "./config": config, "./utils": utils, "./posixUtils": posix });
  const common = load("./common.ts", { ".": protocol, "../../taskQueue": queue, winston: { verbose() {} } });
  class Compiled {
    binaryDirectory = "/compiled";
    success = true;
    async dereference() {}
  }
  const dependencies = {
    "..": protocol,
    "../common": common,
    "../../../compile": { compile: async () => new Compiled(), CompileResultSuccess: Compiled },
    "../../../utils": utils,
    "../../../file": { getFile: key => key }
  };
  const interaction = load("./interaction/index.ts", {
    ...dependencies,
    fs: { promises: { readFile: async () => "interactor" } },
    "./judgeInfo": {},
    "simple-sandbox": { SandboxStatus: { OK: "OK" } },
    "../../../languages": () => ({ run: () => ({}) }),
    "../../../config": { serverSideConfig: { limit: { dataDisplay: 256, stderrDisplay: 256 } } },
    "../../../fsNative": native,
    "../../../posixUtils": posix,
    "../../../omittableString": { ...require("../../omittableString.ts"), readFileOmitted: async () => seeded?.messages[Math.floor(starts.length / 2) - 1] || "ok" },
    "../../../sandbox": {
      SANDBOX_INSIDE_PATH_BINARY: "/binary",
      SANDBOX_INSIDE_PATH_WORKING: "/working",
      CpuAffinityStrategy: { UserProgram: "contestant", Interactor: "manager" },
      async startSandbox(id, { cpuAffinity, memory, time }) {
        starts.push([id, cpuAffinity, memory / 1048576, time]);
        return {
          stop() {},
          async waitForStop() {
            if (id === "first" && cpuAffinity === "manager") await managerGate.promise;
            return { status: "OK", memory: 0, time: 0 };
          }
        };
      }
    }
  });
  const communication = load("./communication/index.ts", {
    ...dependencies,
    fs: { promises: { readFile: async () => "manager" } },
    "../interaction/judgeInfo": {},
    "../interaction": interaction
  });
  function submit(taskId, managerMemory) {
    const single = seeded?.type === "Interaction";
    const run = single ? interaction : communication;
    return run.runTask({
      taskId,
      extraInfo: {
        problemType: seeded?.type || "Communication",
        judgeInfo: {
          memoryLimit: 192,
          timeLimit: 800,
          [single ? "interactor" : "manager"]: {
            interface: single ? "stdio" : "run-twice",
            language: "cpp",
            filename: "manager.cpp",
            memoryLimit: managerMemory,
            timeLimit: 500
          },
          subtasks: [{ memoryLimit: 80, timeLimit: 700, scoringType: "Sum", testcases: [{ inputFile: "case.in" }] }]
        },
        submissionContent: { language: "cpp", code: "contestant" },
        testData: { "manager.cpp": "manager", "case.in": "case" }
      },
      events: {
        compiling() {},
        compiled() {},
        startedRunning() {},
        runTestcaseOnce(_i, _j, _programs, run) { return run(); },
        testcaseRunning() {},
        testcaseFinished(_subtask, _testcase, result) {
          if (seeded) seeded.outcomes.push([result.status, result.score, result.interactorMessage, result.systemMessage]);
          else assert.equal(result.runs.length, 2);
        },
        subtaskScoreUpdated() {},
        finished(status, score) {
          if (!seeded) assert.deepEqual([status, score], ["Accepted", 100]);
        }
      }
    });
  }
  return { submit, scheduler: queue.executionScheduler, starts, finishManager: managerGate.resolve };
}

test("seeded Interaction and Communication preserve ordinary verdicts, scores and exact messages", async () => {
  for (const type of ["Interaction", "Communication"]) {
    for (const [seed, message, status, score] of [
      [19,"ok seed=19","Accepted",100],
      [107,"wrong answer seed=107","WrongAnswer",0],
      [229,"points 32.5 seed=229","PartiallyCorrect",32.5],
      [733,"FAIL seed=733","JudgementFailed",0]
    ]) {
      const messages = type === "Interaction" ? [message] : ["ok sender",message];
      const seeded = {type,messages,outcomes:[]};
      const {submit, starts} = communicationJudge(700,seeded);
      await submit("fixture-" + seed, 384);
      assert.equal(starts.length, messages.length*2);
      assert.deepEqual(seeded.outcomes, [[status,score,message,undefined]]);
    }
  }
});

test("two individually fitting Communication tasks wait for each other's contestant and manager", async () => {
  const { submit, scheduler, starts, finishManager } = communicationJudge(700);
  const done = Promise.all([submit("first", 384), submit("second", 384)]);
  try {
    await nextTurn();
    assert.deepEqual(starts, [
      ["first", "contestant", 80, 700],
      ["first", "manager", 384, 700]
    ]);
    assert.equal(scheduler.status.freeSlots, 1);
    assert.equal(scheduler.status.freeMemory, 700 - 464);
    assert.equal(scheduler.status.waiting, 1);
  } finally {
    finishManager();
    await done;
  }
  const stage = id => [
    [id, "contestant", 80, 700],
    [id, "manager", 384, 700]
  ];
  assert.deepEqual(starts, [...stage("first"), ...stage("first"), ...stage("second"), ...stage("second")]);
  assert.equal(scheduler.status.freeMemory, 700);
});

test("a Communication task larger than the whole memory budget waits, then takes the whole budget", async () => {
  const { submit, scheduler, starts, finishManager } = communicationJudge(400);
  const release = await scheduler.acquire({ memory: 32 });
  const done = submit("first", 384);
  try {
    await nextTurn();
    assert.equal(scheduler.status.waiting, 1);
    assert.deepEqual(starts, []);
    release();
    await nextTurn();
    assert.equal(scheduler.status.freeSlots, 1);
    assert.equal(scheduler.status.freeMemory, 0);
    assert.deepEqual(starts, [
      ["first", "contestant", 80, 700],
      ["first", "manager", 384, 700]
    ]);
  } finally {
    release();
    finishManager();
    await done;
  }
  assert.equal(scheduler.status.freeMemory, 400);
});

// The stored settings go through the Traditional handler, common scorer and public submission error mapping.
// Supply cached testcase verdicts so each allocation runs without a compiler or native sandbox.
async function scoreCachedSubmission(allocations, cachedVerdicts, onProgress = () => {}) {
  const file = { ensureFiles() {}, getFileHash: id => id, FileContentError: class extends Error {} };
  const common = load("./common.ts", { ".": protocol, "../../taskQueue": {}, winston: { verbose() {} } });
  const judgeInfoModule = load("./traditional/judgeInfo.ts", {
    "../common": common, "../../../file": file, "../../../utils": {}
  });
  class Compiled {
    success = true;
    compileTaskHash = "contestant";
    async dereference() {}
  }
  const traditional = load("./traditional/index.ts", {
    "./judgeInfo": judgeInfoModule, "..": protocol, "../common": common,
    "../../../compile": { compile: async () => new Compiled(), CompileResultSuccess: Compiled },
    "../../../file": file, "simple-sandbox": {}, "../../../sandbox": {}, "../../../config": {},
    "../../../languages": {}, "../../../utils": {}, "../../../fsNative": {}, "../../../checkers/custom": {}
  });
  const { default: onSubmission } = load("./index.ts", {
    "./traditional": {
      ...traditional,
      runTask(task) {
        const lookup = task.events.runTestcaseOnce;
        task.events.runTestcaseOnce = (i, j, programs) =>
          lookup(i, j, programs, async () => cachedVerdicts[i][j]);
        return traditional.runTask(task);
      }
    },
    "./interaction": {}, "./communication": {}, "./submit-answer": {}, "./submissionFile": {},
    "../../file": file, winston: { error() {} }
  });

  const testData = {};
  const subtasks = allocations.map(({ points, testcasePoints, dependencies, scoringType = "Sum", allOrNothing, automaticPairingError, files }, i) => ({
    points, scoringType, dependencies, allOrNothing, automaticPairingError,
    testcases: testcasePoints.map((casePoints, j) => {
      const source = files?.[j] ?? `${i}-${j}`;
      const inputFile = source + ".in", outputFile = source + ".ans";
      testData[inputFile] = inputFile;
      testData[outputFile] = outputFile;
      return { points: casePoints, inputFile, outputFile };
    })
  }));
  let finished;
  await onSubmission({
    taskId: "cached-scoring",
    extraInfo: {
      problemType: "Traditional", submissionContent: { language: "cpp", code: "" }, testData,
      judgeInfo: { subtasks, checker: { type: "binary" }, timeLimit: 1000, memoryLimit: 256 }
    },
    reportProgressRaw(progress) {
      onProgress(progress);
      if (progress.progressType === protocol.SubmissionProgressType.Finished) finished = progress;
    }
  });
  return finished;
}

const accepted = { status: "Accepted", score: 100 };
const partial = score => ({ status: "PartiallyCorrect", score });

test("parallel and later references to an identical testcase share one execution per submission", async () => {
  const groups = [
    { testcasePoints: [25, 75], files: ["same", "same"] },
    { testcasePoints: [100], files: ["same"] }
  ];
  const timeout = { status: "TimeLimitExceeded", score: 0 };
  for (const chosen of [accepted, timeout]) {
    const gate = Promise.withResolvers();
    let runs = 0;
    const execute = () => ++runs === 1 ? gate.promise : chosen === accepted ? timeout : accepted;
    const row = { get 0() { return execute(); }, get 1() { return execute(); } };
    const task = scoreCachedSubmission(groups, [row, row]);
    await nextTurn();
    assert.equal(runs, 1);
    gate.resolve(chosen);
    const final = await task;
    assert.equal(runs, 1);
    const hashes = final.subtasks.flatMap(part => part.testcases.map(ref => ref.testcaseHash));
    assert.equal(hashes.length, 3);
    assert.deepEqual(Object.keys(final.testcaseResult), [...new Set(hashes)]);
    assert.deepEqual(Object.values(final.testcaseResult), [chosen]);
    assert.deepEqual([final.status, final.score], [chosen.status, chosen.score]);
    assert.deepEqual(final.subtasks.map(part => part.score), [chosen.score / 2, chosen.score / 2]);
  }
});

test("a failed case keeps the submission open while sibling cases still use its binary", async () => {
  const slow = Promise.withResolvers();
  const started = Promise.withResolvers();
  const finished = [];
  const run = scoreCachedSubmission(
    [{ testcasePoints: [50, 50] }],
    [
      {
        get 0() {
          throw new Error("case failed");
        },
        get 1() {
          started.resolve();
          return slow.promise;
        }
      }
    ],
    progress => {
      if (progress.progressType === protocol.SubmissionProgressType.Finished) finished.push(progress.status);
    }
  );
  await started.promise;
  await nextTurn();
  assert.deepEqual(finished, []);
  slow.resolve(accepted);
  await run;
  assert.deepEqual(finished, ["SystemError"]);
});

function compilerFixture(marker, winston, runTaskQueued, ensureDirectoryEmpty = async () => {}, removed) {
  return load("../../compile.ts", {
    winston,
    fs: { promises: { writeFile: async () => {} } },
    "./config": {
      __esModule: true,
      default: { binaryCacheStore: "cache", binaryCacheMaxSize: 1000 },
      serverSideConfig: { limit: { compilerMessage: 256 } }
    },
    "./taskQueue": { runTaskQueued },
    "./languages": () => ({
      getMetaOptions: () => ({ sourceFilename: "main.cpp", binarySizeLimit: 900 }),
      compile: () => ({ messageFile: "message" })
    }),
    "./utils": {
      safelyJoinPath: (dir, name) => (typeof dir === "string" ? dir + "/" + name : { outside: name, inside: name }),
      ensureDirectoryEmpty
    },
    "./file": {},
    "./executionScheduler": {},
    "./safeFile": {},
    "./fsNative": { remove: async path => removed?.push(path), calcSize: async () => 800, copy: async () => {} },
    "./omittableString": { readFileOmitted: async () => marker },
    "simple-sandbox": { SandboxStatus: { OK: "OK" } },
    "./sandbox": {
      CpuAffinityStrategy: { Compiler: 1 },
      runSandbox: async () => ({ status: "OK", code: removed ? 0 : 1 })
    }
  });
}

for (const atStart of [true, false]) {
  test(
    "a failed ownership walk keeps every mount pinned until " + (atStart ? "setup" : "cleanup") + " settles",
    async () => {
      const slow = Promise.withResolvers();
      const started = Promise.withResolvers();
      const events = [];
      const { LauncherServer } = load("../../launcher/server.ts", {
        "./policy": { checkSandboxRequest: value => value, sandboxParameter: () => ({}) },
        "./native": {
          openDirectory: root => root,
          closeDescriptor: fd => events.push("close " + fd),
          async walkOwnership(fd, { exact }) {
            if (exact !== atStart) {
              if (atStart) events.push("restore " + fd);
              return;
            }
            if (fd === 1) throw new Error("walk failed");
            started.resolve();
            await slow.promise;
          }
        },
        "simple-sandbox": { startSandbox: () => ({ waitForStop: async () => ({}) }) }
      });
      const server = new LauncherServer({ maxSandboxes: 1 }, { uid: 1 }, { uid: 2 }, null, () => {});
      server.reply = message => events.push(message.op);
      const done = server.start(1, { mounts: [1, 2].map(root => ({ root, writable: true })) }, []);
      await started.promise;
      await nextTurn();
      assert.deepEqual(events, atStart ? [] : ["started"]);
      slow.resolve();
      await done;
      assert.deepEqual(events.slice(-3), ["close 1", "close 2", "failed"]);
    }
  );
}

test("failed compiler setup cannot release a slot still being emptied", async () => {
  const slow = Promise.withResolvers();
  const failure = new Error("unavailable directory");
  let released = false;
  const { compile } = compilerFixture(
    "diagnostic",
    { verbose() {} },
    async (_, run) => {
      try {
        return await run("compiler");
      } finally {
        released = true;
      }
    },
    async dir => {
      if (dir.endsWith("source")) throw failure;
      await slow.promise;
    }
  );
  const done = assert.rejects(compile({ language: "cpp", code: "source", compileAndRunOptions: {} }), failure);
  await nextTurn();
  assert.equal(released, false);
  slow.resolve();
  await done;
  assert.equal(released, true);
});

test("a caller joining during compiler cleanup receives the same compilation error", async () => {
  const cleaning = Promise.withResolvers();
  const release = Promise.withResolvers();
  let launches = 0;
  const { compile } = compilerFixture("missing symbol", { verbose() {} }, async (_, run) => {
    launches++;
    const result = await run("compiler");
    cleaning.resolve();
    await release.promise;
    return result;
  });
  const source = { language: "cpp", code: "broken", compileAndRunOptions: {} };
  const first = compile(source);
  await cleaning.promise;
  const late = compile(source);
  await nextTurn();
  release.resolve();
  const [a, b] = await Promise.all([first, late]);
  assert.equal(launches, 1);
  assert.equal(a.success, false);
  assert.equal(a.message, "missing symbol");
  assert.deepEqual(b, a);
  await compile(source);
  assert.equal(launches, 2, "a completed error is not cached");
});

test("each caller owns a shared successful compilation through cache eviction", async () => {
  let launches = 0;
  const removed = [];
  const { compile } = compilerFixture(
    "",
    { verbose() {} },
    async (_, run) => run("slot-" + ++launches),
    undefined,
    removed
  );
  const source = { language: "cpp", code: "first", compileAndRunOptions: {} };
  const [first, second] = await Promise.all([compile(source), compile(source)]);
  assert.equal(first, second);
  assert.equal(launches, 1);
  const other = await compile({ ...source, code: "second" });
  await other.dereference();
  await nextTurn();
  await first.dereference();
  assert.equal(removed.includes(first.binaryDirectory), false);
  await second.dereference();
  assert.equal(removed.filter(name => name === first.binaryDirectory).length, 1);
});

test("the compiler and submission failure paths keep diagnostics in the authorized result and out of the log", async () => {
  const marker = "private-" + require("node:crypto").randomUUID();
  const messages = [];
  const log = (...args) => messages.push(...args);
  const winston = { verbose: log, error: log };
  const { compile } = compilerFixture(marker, winston, async (_, run) => run("compiler"));
  const failed = await compile({language:"cpp", code:marker, compileAndRunOptions:{}});
  assert.equal(failed.success, false);
  assert.equal(failed.message, marker);
  assert(messages.some(message => message.includes("Compilation failed")));
  assert(!JSON.stringify(messages).includes(failed.compileTaskHash));

  const file = { FileContentError: class extends Error {} };
  file.ensureFiles = () => { throw new file.FileContentError(marker); };
  const handler = { validateJudgeInfo() {} };
  const {default: submit} = load("./index.ts", {
    "./traditional": handler, "./interaction": handler, "./communication": handler, "./submit-answer": handler,
    "./submissionFile": {}, "../../file": file, winston
  });
  let final;
  await submit({ taskId: "verification", extraInfo: {problemType: "Traditional", testData: {input: marker}, judgeInfo: {}},
    reportProgressRaw(progress) { if (progress.progressType === "Finished") final = progress; } });
  assert.equal(final.status, "SystemError");
  assert.equal(final.systemMessage, marker);
  assert(messages.some(message => message.includes("verification")));
  assert(!JSON.stringify(messages).includes(marker));
});

test("finished progress from all four hashers and the common runner replays on the backend", async () => {
  const { gradeSubmission } = require("../../../../backend/src/submission/submission-grade.ts");
  const marker = "private-" + require("node:crypto").randomUUID();
  const messages = [];
  const file = { ensureFiles() {}, getFileHash: id => id, FileContentError: class extends Error {} };
  const common = load("./common.ts", {
    ".": protocol, "../../taskQueue": { runTaskQueued: (_request, run) => run() }, winston: { verbose: value => messages.push(value) }
  });
  const deps = { "..": protocol, "../common": common, "../../../file": file, "../../../compile": {},
    "../../../utils": { hashData: data => data }, "../interaction": {} };
  const interaction = load("./interaction/judgeInfo.ts", deps);
  const hashers = {
    Traditional: load("./traditional/judgeInfo.ts", deps),
    SubmitAnswer: load("./submit-answer/judgeInfo.ts", deps),
    Interaction: interaction,
    Communication: load("./communication/index.ts", { ...deps, "../interaction/judgeInfo": interaction })
  };
  const run = async (problemType, error, failSample) => {
    const executed = [];
    const handler = {
      ...hashers[problemType],
      validateJudgeInfo() {},
      runTask: task => common.runCommonTask({
        task, extraParameters: [{compileTaskHash:"program"}, {compileTaskHash:"checker"}],
        onTestcase: async (_task, _info, sampleId, _sample, _group, i) => {
          executed.push(sampleId != null ? "sample-" + sampleId : "case-" + i);
          if (sampleId != null && !(failSample && sampleId === 1)) return { ...accepted, output: marker };
          return i === 1 ? partial(29) : { status: error, score: 0, checkerMessage: marker };
        }
      })
    };
    const {default: submit} = load("./index.ts", {
      "./traditional": handler, "./interaction": handler, "./communication": handler, "./submit-answer": handler,
      "./submissionFile": {}, "../../file": file, winston: {error() {}}
    });
    const extraInfo = {
      problemType, testData: { a:"in-a", b:"in-b", c:"out" }, submissionContent: {},
      samples: [{inputData:"  "}, {inputData:"",outputData:"1"},
        {hidden:true,inputFileUuid:"input",outputFileUuid:"output"}, {inputData:"",outputData:"1"}],
      judgeInfo: { checker:{type:"binary"}, manager:{}, interactor:{}, timeLimit:1, memoryLimit:1,
        runSamples:problemType !== "SubmitAnswer",
        subtasks:[{scoringType:"Sum",testcases:[{inputFile:"a",outputFile:"c"}, {inputFile:"b",outputFile:"c"}]}] }
    };
    let finished;
    await submit({taskId:"replay", extraInfo, reportProgressRaw(progress) {
      if (progress.progressType === "Finished") finished = structuredClone(progress);
    }});
    assert.equal(finished.status,error,String(finished.systemMessage || problemType));
    assert(JSON.stringify(finished).includes(marker));
    assert(messages.some(message => message.startsWith("Finished")));
    assert(!JSON.stringify(messages).includes(marker));
    const expected = failSample ? 0 : 15;
    assert.equal(finished.score,expected);
    if (failSample) {
      assert.deepEqual(executed,["sample-0","sample-1"]);
      assert.deepEqual(finished.samples[2],{});
      assert.deepEqual(finished.subtasks[0].testcases,[{},{}]);
    } else if (extraInfo.judgeInfo.runSamples) {
      assert.equal(finished.samples.length,3);
      assert.equal(finished.samples[0].testcaseHash,finished.samples[2].testcaseHash);
      assert.equal(executed.filter(key => key.startsWith("sample")).length,2);
    } else assert.equal(finished.samples,undefined);
    const {progress,scoring} = gradeSubmission({...finished,score:14},extraInfo);
    assert.deepEqual([progress.status,progress.score,progress.subtasks[0].score], [error,expected,failSample ? 0 : 14.5]);
    assert.equal(scoring.subtasks[0].accepted,false);
  };
  for (const type of Object.keys(hashers)) {
    await run(type,"JudgementFailed",false);
    if (type !== "SubmitAnswer") await run(type,"JudgementFailed",true);
    if (type === "Traditional" || type === "SubmitAnswer") await run(type,"FileError",false);
  }
});

for (const order of ["012", "021", "102", "120", "201", "210"]) {
  test(`cached fractional checker scores finishing in order ${order} give exactly 52.5 and round to 53`, async () => {
    const gates = [48, 92, 50].map(() => Promise.withResolvers());
    const completed = new Set();
    const done = scoreCachedSubmission(
      [{ points: 100, testcasePoints: [1, 6, 93] }],
      [gates.map(gate => gate.promise)],
      progress => progress.subtasks?.[0].testcases.forEach((ref, i) => {
        if (ref.testcaseHash) completed.add(i);
      })
    );
    await nextTurn();
    for (const i of order) {
      gates[i].resolve(partial([48, 92, 50][i]));
      await nextTurn();
    }
    const result = await done;
    assert.equal([...completed].join(""), order);
    assert.deepEqual([result.status, result.score, result.subtasks[0].score], ["PartiallyCorrect", 53, 52.5]);
  });
}

test("random completion orders and cache hits agree with an independent fixed-point decimal calculation", async () => {
  let seed = 17;
  const random = n => ((seed = (seed * 48271) % 2147483647) % n);
  const common = load("./common.ts", {
    ".": protocol,
    "../../taskQueue": { runTaskQueued: (_limits, execute) => execute() },
    winston: { verbose() {} }
  });
  for (let trial = 0; trial < 72; trial++) {
    const fixed = trial % 2 === 0;
    const subtasks = ["Sum", "GroupMin", "GroupMul"].map((scoringType, i) => ({
      scoringType,
      testcases: [1, 6, 93].map(points => ({ points: i === 0 && fixed ? points : undefined }))
    }));
    // All inputs are exact hundredths. The unit is divisible by every denominator, including thirds
    // and the three-factor product (10^6 for the inputs and another 10^4 for two percentages).
    const values = subtasks.map(() => [0, 1, 2].map(() => 1 + random(9999)));
    const unit = 30000000000;
    const units = [
      fixed
        ? (values[0][0] + 6 * values[0][1] + 93 * values[0][2]) * (unit / 10000)
        : values[0].reduce((a, b) => a + b) * (unit / 300),
      Math.min(...values[1]) * (unit / 100),
      values[2].reduce((a, b) => a * b) * (unit / 10000000000)
    ];
    const denominator = 3 * unit;
    const expected = Math.floor((units.reduce((a, b) => a + b) + denominator / 2) / denominator);
    const gates = values[0].map(() => Promise.withResolvers());
    const started = [], completed = [], earned = [];
    const verdict = (i, j) => {
      if (i) return partial(values[i][j] / 100);
      started.push(j);
      return gates[j].promise;
    };
    const cached = (i, j) => trial % 3 === 0 || (trial % 3 === 1 && (i + j) % 2 === 0);
    let final;
    const done = common.runCommonTask({
      task: {
        extraInfo: { judgeInfo: { subtasks } },
        events: {
          startedRunning(_samples, fullScores) { assert.deepEqual(fullScores, Array(3).fill(100 / 3)); },
          runTestcaseOnce(i, j, _programs, run) { return cached(i, j) ? verdict(i, j) : run(); },
          testcaseRunning(i, j) { assert(!cached(i, j)); },
          testcaseFinished(i, j) { if (i === 0) completed.push(j); },
          subtaskScoreUpdated(i, points) { earned[i] = points; },
          finished(status, score) { final = [status, score]; }
        }
      },
      onTestcase(_task, _info, _sampleId, _sample, i, j) { return verdict(i, j); }
    });
    await nextTurn();
    assert.deepEqual(started.toSorted(), [0, 1, 2], "all Sum cases start before any one completes");
    const order = [];
    const remaining = [0, 1, 2];
    while (remaining.length) {
      const [j] = remaining.splice(random(remaining.length), 1);
      order.push(j);
      gates[j].resolve(partial(values[0][j] / 100));
      await nextTurn();
    }
    await done;
    assert.deepEqual(completed, order);
    assert.deepEqual(earned, units.map(n => n / denominator));
    assert.deepEqual(final, ["PartiallyCorrect", expected]);
  }
});

test("automatic shares and weighted products distinguish both sides of a half without epsilon", async () => {
  for (const [score, expected] of [[52.49999999999999, 52], [52.5, 53], [52.50000000000001, 53]]) {
    const result = await scoreCachedSubmission([{ testcasePoints: [100] }], [[partial(score)]]);
    assert.equal(result.score, expected);
  }
  const split = await scoreCachedSubmission(
    [0.0000001, 99.9999999].map(points => ({ points, testcasePoints: [100] })),
    [[partial(0.49999999999999994)], [partial(0.5)]]
  );
  assert.equal(split.score, 0, "the subtask sum is just below 0.5, even if its wire approximation is exactly 0.5");
  const auto = await scoreCachedSubmission(
    [{ testcasePoints: [undefined, undefined, undefined] }], [[0.1, 0.2, 1.2].map(partial)]
  );
  assert.deepEqual([auto.subtasks[0].score, auto.score], [0.5, 1]);
});

test("a positive product below binary64 range still runs later cases and unlocks dependents", async () => {
  const result = await scoreCachedSubmission([
    { points: 0, scoringType: "GroupMul", testcasePoints: [undefined, undefined, undefined] },
    { points: 100, testcasePoints: [100], dependencies: [0] }
  ], [[partial(1e-200), partial(1e-200), accepted], [accepted]]);
  assert.equal(result.status, "PartiallyCorrect");
  assert.equal(result.score, 100);
  assert(result.subtasks.every(group => group.testcases.every(ref => ref.testcaseHash)));
});

test("display values use decimal rounding and qualification requires the full verdict", () => {
  assert.deepEqual(protocol.allocatedPoints([{ points: 99.9 }, {}, {}, {}]), [99.9, 1/30, 1/30, 1/30]);
  assert.equal(protocol.roundedScore([5.52, 46.5, null, 0.48]), 53);
  assert.equal(protocol.roundPoints(1.005, 2), 1.01);
  assert.equal(protocol.fullCaseCredit(99.99999999999999), false);
  assert.equal(protocol.stopsGroup({ allOrNothing: true }, { score: 100, status: "PartiallyCorrect" }), true);
  assert.equal(protocol.stopsGroup({ allOrNothing: true }, { score: 100 }), true);
  assert.equal(protocol.fullCaseCredit(100), true);
});

for (const [allocation, points, casePoints] of [["subtask", 80, 100], ["Sum testcase", 100, 80]]) {
  test(`an 80-point ${allocation} yields an actionable ConfigurationError before executing any case`, async () => {
    const result = await scoreCachedSubmission([{ points, testcasePoints: [casePoints] }], [[accepted]]);
    assert.deepEqual({
      cases: Object.values(result.testcaseResult ?? {}), status: result.status, score: result.score,
      message: result.systemMessage?.split("\n")[0]
    }, {
      cases: [], status: "ConfigurationError", score: 0,
      message: `${allocation === "subtask" ? "Subtasks" : "Subtask 1 testcases"}: allocated points total 80, expected 100.`
    });
  });
}

test("a 50-point subtask scoring 0.2% runs its fully correct dependent", async () => {
  const result = await scoreCachedSubmission([
    { points: 50, testcasePoints: [50, 50] },
    { points: 50, testcasePoints: [100], dependencies: [0] }
  ], [[{ status: "WrongAnswer", score: 0 }, { status: "PartiallyCorrect", score: 0.4 }], [accepted]]);
  assert.deepEqual({
    status: result.status, score: result.score, subtaskScores: result.subtasks.map(subtask => subtask.score),
    dependentRan: !!result.subtasks[1].testcases[0].testcaseHash
  }, { status: "WrongAnswer", score: 50, subtaskScores: [0.1, 50], dependentRan: true });
});

test("a perfect submission on an explicit 100-point allocation is accepted (control)", async () => {
  const result = await scoreCachedSubmission([{ points: 100, testcasePoints: [100] }], [[accepted]]);
  assert.deepEqual([result.status, result.score], ["Accepted", 100]);
});

test("the judge reports stored automatic pairing conflicts without running a subset", async () => {
  const result = await scoreCachedSubmission([{testcasePoints: [], automaticPairingError: {file: "x.in", candidates: ["x.ans","x.out"]}}], []);
  assert.deepEqual([result.status, result.systemMessage, result.testcaseResult], [
    "ConfigurationError", "Ambiguous testcase file x.in: x.ans, x.out.", undefined
  ]);
});

for (const scoringType of ["GroupMin", "GroupMul"]) {
  test(`${scoringType} retains 0.2% through the next case and dependency chain`, async () => {
    const [small, large] = [0.2, 99.8].map(score => ({status:"PartiallyCorrect",score}));
    const result = await scoreCachedSubmission([
      {points: 10, scoringType, testcasePoints: [undefined, undefined]},
      {points: 10, scoringType, testcasePoints: [undefined], dependencies:[0]},
      {points: 80, scoringType, testcasePoints: [undefined], dependencies:[1]}
    ], [[small,large],[small],[large]]);
    assert.ok(Math.abs(result.subtasks[0].score - (scoringType === "GroupMin" ? 0.02 : 0.01996)) < 1e-9);
    assert.deepEqual([result.status,result.score], ["PartiallyCorrect",80]);
    assert.ok(result.subtasks.every(subtask => subtask.testcases.every(testcase => testcase.testcaseHash)));
  });
}

test("contest all-or-nothing requires every result to be Accepted/100 and skips after a real zero", async () => {
  const allocation = [{scoringType:"GroupMin",allOrNothing:true,testcasePoints:[undefined, undefined]}];
  const lost = await scoreCachedSubmission(allocation, [[{status:"PartiallyCorrect", score:99.8}, accepted]]);
  assert.deepEqual([lost.status, lost.score, !!lost.subtasks[0].testcases[1].testcaseHash], ["PartiallyCorrect",0,false]);
  const full = await scoreCachedSubmission(allocation, [[accepted, accepted]]);
  assert.deepEqual([full.status, full.score], ["Accepted",100]);
});

test("valid unrounded integer configurations match the previous scorer's golden verdicts", async () => {
  for (const [scoringType, scores, expected] of [
    ["Sum",[50,100,0],50], ["GroupMin",[75,50,100],50], ["GroupMul",[50,80,75],30],
    ["Sum",[100,100,100],100], ["GroupMin",[100,100,100],100], ["GroupMul",[100,100,100],100]
  ]) {
    const result = await scoreCachedSubmission([{scoringType,testcasePoints:scores.map(() => undefined)}],
      [scores.map(score => ({status:score === 100 ? "Accepted" : "PartiallyCorrect", score}))]);
    assert.deepEqual([result.status,result.score], [expected === 100 ? "Accepted" : "PartiallyCorrect",expected]);
  }
});

test("legacy min and product groups still score independently of unused testcase weights", async () => {
  for (const scoringType of ["GroupMin", "GroupMul"]) {
    const result = await scoreCachedSubmission([{scoringType, points:100, testcasePoints:[30]}], [[accepted]]);
    assert.deepEqual([result.status,result.score], ["Accepted",100]);
  }
});

test("parallel task handlers preserve their wire classes through asynchronous reservation and release", async () => {
  const queue = load("../../taskQueue.ts", {
    "./config": { maxConcurrentTasks: 2, memoryBudget: 1024, taskWorkingDirectories: ["a", "b"] },
    "./utils": { ensureDirectoryEmpty: async () => {} },
    "./posixUtils": { Disposer: class { dispose() {} } }
  });
  const log = [];
  const handler = async task => {
    await nextTurn();
    await queue.runTaskQueued({ memory: task.memory }, async directory => {
      log.push([task.taskId, directory]);
      await task.finish.promise;
    });
  };
  const dispatch = load("../index.ts", {
    "../file": { withTaskFiles: run => run() }, "../taskQueue": queue, "./submission": handler, "./hack": handler, "./self-eval": {}, "./ai-execution": handler
  }).default;
  const tasks = [
    { taskId: "comparison", type: "Submission", priorityType: 4, memory: 512 },
    { taskId: "remote", type: "AiExecution", priorityType: 4, memory: 128 },
    { taskId: "live", type: "Submission", priorityType: 0, memory: 512 },
    { taskId: "verify", type: "Hack", priorityType: 3, memory: 128 }
  ].map(task => ({ ...task, finish: Promise.withResolvers() }));
  const pending = tasks.map(dispatch);
  await nextTurn();
  await nextTurn();
  assert.deepEqual(log, [["comparison", "b"], ["live", "a"]]);
  const { classes, runningAi } = queue.executionScheduler.snapshot();
  assert.equal(runningAi, 1);
  assert.equal(classes.background.waiting, 1);
  assert.equal(classes.live_contest.reservedMiB, 512);
  assert.equal(classes.verification.waiting, 1);
  tasks[2].finish.resolve();
  await pending[2];
  await nextTurn();
  assert.deepEqual(log[2], ["verify", "a"]);
  tasks[0].finish.resolve();
  await pending[0];
  await nextTurn();
  for (const task of tasks) task.finish.resolve();
  await Promise.all(pending);
  assert.deepEqual(log[3], ["remote", "b"]);
  assert.equal(queue.executionScheduler.status.freeSlots, 2);
});

test("a cleanup failure returns both the AI reservation and the working directory to the next task", async () => {
  let failed = false;
  const queue = load("../../taskQueue.ts", {
    "./config": { maxConcurrentTasks: 1, memoryBudget: 1024, taskWorkingDirectories: ["a"] },
    "./utils": { ensureDirectoryEmpty: async () => {} },
    "./posixUtils": { Disposer: class {
      dispose() {
        if (failed) return;
        failed = true;
        throw new Error("close failed");
      }
    } }
  });
  await assert.rejects(queue.runTaskQueued({ ai: true, memory: 512 }, async () => {}), /close failed/);
  assert.equal(queue.executionScheduler.status.runningAi, 0);
  assert.equal(queue.executionScheduler.status.freeSlots, 1);
  assert.equal(queue.executionScheduler.status.freeMemory, 1024);
  assert.equal(await queue.runTaskQueued({ memory: 1024 }, async directory => directory), "a");
});
