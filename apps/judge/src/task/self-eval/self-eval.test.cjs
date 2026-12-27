const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const vm = require("node:vm");
const crypto = require("node:crypto");
const ts = require("typescript");
const protocol = require("@libreoj/judge-protocol");
class ConfigurationError extends Error {}
class CanceledError extends Error {}
function fixture(root, scores = []) {
  const calls = [],
    downloads = [],
    compiles = [],
    checkerCalls = [];
  const sources = {};
  const dependencies = {
    winston: { __esModule: true, default: { error: () => {} } },
    "@libreoj/judge-protocol": protocol,
    "simple-sandbox": { SandboxStatus: { OK: "OK", RuntimeError: "RuntimeError" } },
    "../hack": {
      checkedCompile: async content => {
        compiles.push(content);
        return { content, async dereference() {} };
      },
      runProgram: async (_id, content, compiled, input, time, memory, _fileIo, parameters, privateCase) => {
        calls.push({ code: compiled.content.code, input, parameters, time, memory, ...(privateCase && {privateCase}) });
        return {
          status: "OK",
          output: Buffer.from(compiled.content.code === "make" ? "hidden input" : "answer"),
          timeUsed: 1,
          memoryUsed: 2
        };
      }
    },
    "../../file": {
      ensureFiles: async ids => downloads.push(...ids),
      FileContentError: class FileContentError extends Error {},
      getFile: name => sources[name]
    },
    "../../error": { ConfigurationError, CanceledError },
    "../../compile": {},
    "../submission/common": { getExtraSourceFiles: () => ({}) },
    "../../checkers": {
      checkerMemory: info => (info.checker.type === "custom" ? info.checker.memoryLimit || info.memoryLimit : 0)
    },
    "../../taskQueue": { runTaskQueued: async (_reservation, callback) => callback(root) },
    "../../utils": {
      safelyJoinPath: (base, name) =>
        typeof base === "string"
          ? path.join(base, name)
          : { outside: path.join(base.outside, name), inside: path.join(base.inside, name) }
    },
    "../../sandbox": { SANDBOX_INSIDE_PATH_WORKING: "/working" },
    "../../fsNative": { ensureDir: async directory => fsp.mkdir(directory, { recursive: true }) },
    "../../checkers/builtin": {
      runBuiltinChecker: async () => {
        checkerCalls.push("builtin");
        return { score: scores[checkerCalls.length - 1] ?? 100 };
      }
    },
    "../../checkers/custom": {
      validateCustomChecker: () => {},
      runCustomChecker: async (_id, checker, _time, _memory, compiled) => {
        checkerCalls.push({ checker, source: compiled.content.code });
        return { score: 100, message: "secret checker diagnostic" };
      }
    },
    "../../omittableString": { isOmittableString: value => typeof value === "string" }
  };
  const module = { exports: {} };
  const code = ts.transpileModule(fs.readFileSync(path.join(__dirname, "index.ts"), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }
  }).outputText;
  vm.runInNewContext(`(function(require,module,exports){${code}\n})`, { Buffer, console })(
    name => dependencies[name] || require(name),
    module,
    module.exports
  );
  const recipe = { subtaskIds: [1] };
  for (const [role, content] of [
    ["generator", "make"],
    ["standard", "std"]
  ]) {
    const name = role + ".cpp";
    sources[name] = path.join(root, name);
    fs.writeFileSync(sources[name], content);
    recipe[role + "File"] = name;
    recipe[role + "Sha256"] = crypto.createHash("sha256").update(content).digest("hex");
  }
  function task(extraInfo) {
    const progress = [];
    return { taskId: "prediction", extraInfo, reportProgressRaw: value => progress.push(value), progress };
  }
  return { ...module.exports, calls, downloads, compiles, checkerCalls, sources, recipe, task };
}
test("manual make.cpp/std.cpp can prepare a fixed set without a separate validator", async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "llmoj-selfeval-unit-"));
  try {
    const f = fixture(root);
    const extra = {
      scope: "contest:7:problem:1",
      judgeInfo: { timeLimit: 1000, memoryLimit: 128, selfEval: f.recipe },
      testData: { "generator.cpp": "generator.cpp", "standard.cpp": "standard.cpp" }
    };
    const first = f.task(extra);
    await f.onSelfEvalPrepare(first);
    assert.equal(first.progress.at(-1).status, "Ready");
    assert.deepEqual(
      f.calls.map(call => call.code),
      ["make", "std"]
    );
    assert.equal(f.compiles.length, 2);
    assert(f.compiles.every(content => content.compileAndRunOptions.std === "c++17"));
    assert.equal(f.calls[0].input, f.calls[0].parameters.join(" ") + "\n");
    const second = f.task(extra);
    await f.onSelfEvalPrepare(second);
    assert.deepEqual(first.progress.at(-1).cases, second.progress.at(-1).cases);
    assert.equal(f.downloads.includes(undefined), false);
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});
test("the official SPJ file and metadata are reused and checker diagnostics stay hidden", async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "llmoj-selfeval-spj-unit-"));
  try {
    const f = fixture(root);
    f.sources["official-spj"] = path.join(root, "checker.cpp");
    await fsp.writeFile(f.sources["official-spj"], "official spj source");
    const checker = {
      type: "custom",
      filename: "checker.cpp",
      interface: "testlib",
      language: "cpp",
      compileAndRunOptions: { std: "c++17" }
    };
    const job = f.task({
      judgeInfo: { checker, timeLimit: 1000, memoryLimit: 128, subtasks: [{ scoringType: "Sum", points: 100 }] },
      testData: { "checker.cpp": "official-spj", "formal.in": "do-not-download" },
      content: { language: "cpp", code: "participant", compileAndRunOptions: {} },
      cases: [
        {
          subtask: 1,
          input: Buffer.from("hidden input").toString("base64"),
          output: Buffer.from("answer").toString("base64")
        }
      ]
    });
    await f.onSelfEval(job);
    assert.equal(job.progress.at(-1).status, "Accepted");
    assert.equal(job.progress.at(-1).score, 100);
    assert.deepEqual(f.checkerCalls, [{ checker, source: "official spj source" }]);
    assert.deepEqual(f.downloads, ["official-spj"]);
    assert.doesNotMatch(JSON.stringify(job.progress), /hidden input|checker diagnostic|input|output|source/);
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});
test("the fixed prediction's rescaled cases and final score share the exact calculation", async t => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "prediction-fraction-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const f = fixture(root, [92, 50, 48]);
  const job = f.task({
    judgeInfo: {
      checker: { type: "binary" }, timeLimit: 1000, memoryLimit: 128,
      subtasks: [0.5, 3, 46.5, 50].map(points => ({ points, scoringType: "Sum" }))
    },
    testData: {},
    content: { language: "cpp", code: "participant", compileAndRunOptions: {} },
    cases: [2, 3, 1].map(subtask => ({ subtask, input: "", output: "" }))
  });
  await f.onSelfEval(job);
  const result = job.progress.at(-1);
  assert.deepEqual([result.status, result.score], ["PartiallyCorrect", 53]);
  assert.deepEqual(structuredClone(result.subtasks), [
    { score: 5.52, fullScore: 6 }, { score: 46.5, fullScore: 93 }, { score: 0.48, fullScore: 1 }
  ]);
});
test("source hash drift refuses preparation before any generator can run", async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "llmoj-selfeval-hash-unit-"));
  try {
    const f = fixture(root);
    f.recipe.generatorSha256 = "0".repeat(64);
    const job = f.task({
      scope: "contest:7:problem:1",
      judgeInfo: { timeLimit: 1000, memoryLimit: 128, selfEval: f.recipe },
      testData: { "generator.cpp": "generator.cpp", "standard.cpp": "standard.cpp" }
    });
    await f.onSelfEvalPrepare(job);
    assert.equal(job.progress.at(-1).status, "ConfigurationError");
    assert.equal(f.calls.length, 0);
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test("the generator and validator run with the limits the AI job checked them with, or as before without them", async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "llmoj-selfeval-limits-unit-"));
  try {
    const f = fixture(root);
    f.sources["validator.cpp"] = path.join(root, "validator.cpp");
    fs.writeFileSync(f.sources["validator.cpp"], "validator");
    const testData = { "generator.cpp": "generator.cpp", "standard.cpp": "standard.cpp", "validator.cpp": "validator.cpp" };
    const recipe = {
      ...f.recipe,
      validatorFile: "validator.cpp",
      validatorSha256: crypto.createHash("sha256").update("validator").digest("hex")
    };
    const limits = { generator: { timeLimit: 5000, memoryLimit: 512 }, validator: { timeLimit: 4000, memoryLimit: 384 } };
    for (const [selfEval, expected] of [
      [{ ...recipe, limits }, [[5000, 512], [4000, 384], [700, 64]]],
      [recipe, [[1000, 128], [1000, 128], [700, 64]]],
      [{ ...recipe, limits: { validator: limits.validator } }, [[1000, 128], [4000, 384], [700, 64]]]
    ]) {
      f.calls.length = 0;
      const job = f.task({ scope: "contest:7:problem:1", judgeInfo: { timeLimit: 700, memoryLimit: 64, selfEval }, testData });
      await f.onSelfEvalPrepare(job);
      assert.equal(job.progress.at(-1).status, "Ready");
      // Generator, validator, then the reference solution with the problem's limits
      assert.deepEqual(f.calls.map(call => [call.time, call.memory]), expected);
    }
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test("a versioned prediction recipe supplies a separate case value only to its generator",async t=>{
  const root=await fsp.mkdtemp(path.join(os.tmpdir(),"llmoj-prediction-"));
  t.after(()=>fsp.rm(root,{recursive:true,force:true}));
  const f=fixture(root);
  const job=f.task({scope:"practice",
    judgeInfo:{timeLimit:1000,memoryLimit:128,selfEval:{...f.recipe,caseValueVersion:1}},
    testData:{"generator.cpp":"generator.cpp","standard.cpp":"standard.cpp"}
  });
  await f.onSelfEvalPrepare(job);
  assert.equal(job.progress.at(-1).status,"Ready");
  const [subtask,index,value,ordinal]=f.calls[0].input.trim().split(" ");
  assert.equal(f.calls[0].parameters.join(" "),subtask+" "+index);
  assert.equal(ordinal,"0");
  assert.ok(f.calls[0].privateCase);
  assert.ok(f.calls.slice(1).every(call => !call.privateCase));
  assert.match(value,/^[0-9a-f]{64}$/);
  assert.equal(JSON.stringify([f.calls.slice(1),job.progress]).includes(value),false);
});
