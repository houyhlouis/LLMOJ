/* Run with the judge's installed dependencies: node --test apps/judge/src/checkers/score.test.cjs. */
// A checker's score is its whole first token (review N06): testlib's points may be decimal, Lemon and legacy scores
// are whole numbers, and anything malformed or above 100 is the checker's failure, never a truncated score.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const ts = require("typescript");

const loaded = new Map();
function load(file, overrides = {}) {
  if (loaded.has(file)) return loaded.get(file).exports;
  const source = ts.transpileModule(fs.readFileSync(file, "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true }
  }).outputText;
  const module = { exports: {} };
  loaded.set(file, module);
  const resolve = name => {
    const base = path.resolve(path.dirname(file), name);
    return [`${base}.ts`, path.join(base, "index.ts")].find(candidate => fs.existsSync(candidate));
  };
  new Function("require", "module", "exports", "__dirname", source)(
    name => (name in overrides ? overrides[name] : name.startsWith(".") ? load(resolve(name)) : require(name)),
    module,
    module.exports,
    path.dirname(file)
  );
  return module.exports;
}

const { parseCheckerScore, parseTestlibMessage } = load(path.join(__dirname, "index.ts"));
const score = message => {
  const result = parseTestlibMessage(message);
  return typeof result === "string" ? result : result.score;
};

test("testlib's points: the whole number, decimal or not, from 0 to 100", () => {
  for (const [message, expected] of [
    ["points 37", 37],
    ["points 37.5", 37.5],
    ["points 37.5 partial answer", 37.5],
    ["points 0", 0],
    ["points 100", 100],
    ["points 100.0", 100],
    ["points 0.0000000001", 0.0000000001],
    ["points 42\n", 42]
  ])
    assert.equal(score(message), expected, message);
});

test("malformed or out-of-range points are the checker's failure, not a truncated score", () => {
  for (const message of [
    "points 37abc",
    "points 37.5.1",
    "points 1e2",
    "points -5",
    "points NaN",
    "points Infinity",
    "points .5",
    "points 5.",
    "points",
    "points ",
    "points\t37",
    "points37"
  ]) {
    const result = parseTestlibMessage(message);
    assert.equal(typeof result, "string", message);
    assert.match(result, /^Couldn't parse testlib's message: /, message);
  }
  for (const message of ["points 100.9", "points 101", "points 1000000"])
    assert.match(parseTestlibMessage(message), /^Got an invalid score from testlib's message: /, message);
});

test("partially correct (N) is N / 2; other verdicts are as before", () => {
  assert.equal(score("partially correct (75) close"), 37.5);
  assert.equal(score("partially correct (200)"), 100);
  assert.match(parseTestlibMessage("partially correct (201)"), /invalid score/);
  assert.match(parseTestlibMessage("partially correct (75x)"), /Couldn't parse/);
  assert.equal(score("ok 3 numbers"), 100);
  assert.equal(score("wrong answer 1st differs"), 0);
  assert.equal(score("wrong output format Expected integer"), 0);
  const fail = parseTestlibMessage("FAIL answer file is broken");
  assert.equal(fail.score, undefined, "FAIL is a judgement failure");
  assert.match(parseTestlibMessage("unknown verdict"), /Couldn't parse/);
  assert.match(parseTestlibMessage(""), /\(empty\)/);
});

test("Lemon and legacy scores are whole numbers: the first token, from 0 to 100", () => {
  for (const [text, expected] of [
    ["100", 100],
    ["37\n", 37],
    ["  42  ", 42],
    ["0", 0],
    ["88 points", 88],
    ["37.5", "malformed"],
    ["37abc", "malformed"],
    ["-1", "malformed"],
    ["1e2", "malformed"],
    ["", "malformed"],
    ["101", "range"],
    ["100.9", "malformed"]
  ])
    assert.equal(parseCheckerScore(text, false), expected, JSON.stringify(text));
});

const sandboxSource = path.resolve(__dirname, "../../../../packages/simple-sandbox/src");
const { SandboxStatus } = load(path.join(sandboxSource, "interfaces.ts"));
const { SandboxProcess } = load(path.join(sandboxSource, "sandboxProcess.ts"), {
  "./nativeAddon": {
    waitForProcess(execution, done) {
      done(null, { status: execution.termination, code: execution.code, userCpuTimeNanoseconds: "0" });
    },
    finalizeSandboxCgroup(execution) {
      return { cpuTimeNanoseconds: execution.cpu, memoryPeakBytes: execution.memory, oomKillCount: "0" };
    }
  }
});
const utils = load(path.join(__dirname, "../utils.ts"), { "./config": {}, "./fsNative": {} });
load(path.join(__dirname, "custom/process-exit.ts"), { "simple-sandbox": { SandboxStatus } });

// Only native wait/cgroup measurements are supplied by the fixture. The actual child determines its protocol
// exit or signal, writes its score/diagnostic files and goes through the production SandboxProcess classifier.
function checkerCompletion(name, work, config, stdin, stdout, stderr, parameters = []) {
  const { code, message = "", points = "", event } = config;
  const messageFile = name === "domjudge" ? path.join(work, "judgemessage.txt")
    : name === "lemon" ? parameters[5] : stderr;
  const scoreFile = name === "lemon" ? parameters[4] : stdout;
  const err = fs.openSync(messageFile || "/dev/null", "w");
  const out = fs.openSync(scoreFile || "/dev/null", "w");
  const script = 'printf "%s" "$1" >&2; printf "%s" "$2"; if [ -n "$4" ]; then kill -s "$4" "$$"; fi; exit "$3"';
  let child;
  try {
    const signal = event === "signal" ? "TERM" : event === "output" ? "XFSZ" : "";
    child = spawnSync(event === "start" ? path.join(work,"absent-checker") : "/bin/sh",
      ["-c", script, "checker", message, points, String(code), signal], { stdio: ["ignore", out, err] });
  } finally { fs.closeSync(out); fs.closeSync(err); }
  if (child.error) return Promise.reject(child.error);
  const execution = {
    termination: child.signal ? "signaled" : "exited", code: child.signal ? os.constants.signals[child.signal] : child.status,
    cpu: event === "time" ? "2000000" : "0", memory: "1024"
  };
  if (!child.signal) assert.equal(child.status, code);
  return new SandboxProcess({ time: event === "time" ? 1 : -1, memory: event === "memory" ? 10 : -1 },
    child.pid, execution).waitForStop();
}
async function runCheckerExit(t, name, code, message = "", extra = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llmoj-checker-exit-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const work = { inside: directory, outside: directory };
  const files = ["case.in","contestant","case.ans"].map(name => {
    const file = utils.safelyJoinPath(work, name);
    fs.writeFileSync(file.outside, "data");
    return file;
  });
  const { checker } = load(path.join(__dirname, "custom", name + ".ts"));
  return checker.runChecker({}, ...files, null, work,
    (...args) => checkerCompletion(name, directory, {code, message, ...extra}, ...args));
}

test("a testlib checker that reports success must also exit successfully", async t => {
  const run = (code, message) => runCheckerExit(t, "testlib", code, message);
  assert.equal((await run(0, "ok fine")).score, 100);
  assert.match(await run(1, "ok fine"), /reported success but exited with code 1/);
  assert.equal((await run(7, "points 37.5 half")).score, 37.5);
  assert.match(await run(7, "points 37abc"), /Couldn't parse/);
});

for (const [name, code] of [["domjudge", 42], ["domjudge", 43], ["qduoj", 1], ["hustoj", 1]]) {
  test(`${name} interprets ordinary protocol exit ${code}`, async t => {
    const result = await runCheckerExit(t, name, code, "comparison complete");
    assert.equal(result.score, name === "domjudge" && code === 42 ? 100 : 0);
    if (name !== "hustoj") assert.equal(result.checkerMessage, "comparison complete");
  });
}

test("zero exits receive full credit in qduoj and hustoj, and testlib reads its WA (controls)", async t => {
  for (const name of ["qduoj", "hustoj"])
    assert.equal((await runCheckerExit(t, name, 0)).score, 100);
  assert.deepEqual(await runCheckerExit(t, "testlib", 1, "wrong answer differs"), {
    score: 0, checkerMessage: "wrong answer differs"
  });
});

const outcomes = {
  domjudge: [{code:42, message:"correct"}, {code:43, message:"differs"}, /error return code: 91.*unknown/s],
  qduoj: [{code:0, message:"correct"}, {code:1, message:"differs"}, /unrecognized return code: 91.*unknown/s],
  hustoj: [{code:0}, {code:1}, 0], // HUSTOJ defines every normal nonzero exit as WrongAnswer.
  testlib: [{code:0, message:"ok correct"}, {code:1, message:"wrong answer differs"}, /Couldn't parse.*unknown/],
  lemon: [{code:0, points:"100", message:"correct"}, {code:0, points:"0",message:"differs"}, /Lemon checker exited with code 91/],
  legacy: [{code:0, points:"100", message:"correct"}, {code:0, points:"0",message:"differs"}, /Legacy checker exited with code 91/]
};
for (const [name, [correct, wrong, unknown]] of Object.entries(outcomes)) {
  test(`custom checker process outcomes for ${name}`, async t => {
    for (const [result, expected] of [[correct,100],[wrong,0]]) {
      const value = await runCheckerExit(t, name, result.code, result.message, result);
      assert.equal(value.score, expected);
      assert.equal(value.checkerMessage, result.message);
    }
    const unrecognized = await runCheckerExit(t, name, 91, "unknown");
    if (typeof unknown === "number") assert.equal(unrecognized.score, unknown);
    else assert.match(unrecognized, unknown);
    for (const [event, error] of [
      ["signal", /RuntimeError \(signal 15\)/], ["time", /TimeLimitExceeded/],
      ["memory",/MemoryLimitExceeded/], ["output",/OutputLimitExceeded/],
      ["start",/could not run.*ENOENT/]
    ]) {
      const value = await runCheckerExit(t, name, correct.code, correct.message, {...correct,event});
      assert.match(value, error);
    }
    if (name === "qduoj") assert.match(await runCheckerExit(t, name, 255, "broken"), /exited with error.*broken/s);
  });
}

test("custom checker verdicts through Traditional and SubmitAnswer submissions", async t => {
  const protocol = require("@libreoj/judge-protocol");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "llmoj-checker-submission-"));
  t.after(() => fs.rmSync(root, {recursive:true,force:true}));
  const work = path.join(root, "working");
  const data = {};
  for (const name of ["1.in","1.ans","checker.cpp"]) {
    data[name] = path.join(root,name);
    fs.writeFileSync(data[name],name);
  }
  const file = {getFile: id => id, ensureFiles: async ids => {
    for (const id of ids) await fs.promises.access(id);
  }, getFileHash: id => id, FileContentError: class extends Error {}};
  class Compiled {
    success = true;
    compileTaskHash = "compiled";
    binaryDirectory = root;
    async dereference() {}
  }
  const compiler = {CompileResultSuccess: Compiled, compile: async () => new Compiled()};
  const fsNative = {
    copy: fs.promises.copyFile, ensureDir: name => fs.promises.mkdir(name,{recursive:true}),
    ensureDirSync: name => fs.mkdirSync(name,{recursive:true}), calcSize: async () => 10
  };
  let scenario;
  const language = () => ({run: parameters => parameters});
  const sandbox = {
    SANDBOX_INSIDE_PATH_WORKING:work, SANDBOX_INSIDE_PATH_BINARY:root,
    CpuAffinityStrategy:{Checker:"checker", UserProgram:"contestant"},
    async runSandbox(_task, config) {
      if (config.cpuAffinity === "contestant") {
        await fs.promises.writeFile(config.stdoutFile, "contestant output");
        return {status:SandboxStatus.OK,termination:"exited",code:0,time:0,memory:0};
      }
      assert.equal(config.cpuAffinity,"checker");
      return checkerCompletion(scenario.name, work, scenario.verdict, config.stdinFile, config.stdoutFile,
        config.stderrFile, config.parameters);
    }
  };
  const custom = load(path.join(__dirname,"custom/index.ts"), {"../../sandbox":sandbox,"../../languages":language});
  const taskRoot = path.join(__dirname,"../task/submission");
  const common = load(path.join(taskRoot,"common.ts"), {
    ".":protocol, "../../taskQueue":{runTaskQueued: (_request,run) => run(root)}
  });
  const base = {
    "..":protocol, "../common":common, "../../../file":file, "../../../utils":utils,
    "../../../compile":compiler, "../../../sandbox":sandbox, "../../../languages":language, "../../../fsNative":fsNative,
    "../../../checkers/custom":custom, "../../../checkers/builtin":{}, "simple-sandbox":{SandboxStatus},
    "../../../config":{serverSideConfig:{limit:{outputSize:1000,dataDisplay:100,stderrDisplay:100,dataDisplayForSubmitAnswer:100}}},
    "../../../rpc":{isCanceled:()=>false}, "../submissionFile":{ARCHIVE_ERROR_MESSAGES:{}}
  };
  const handlers = {};
  for (const directory of ["traditional","submit-answer"]) {
    const judgeInfo = load(path.join(taskRoot,directory,"judgeInfo.ts"), base);
    handlers["./"+directory] = load(path.join(taskRoot,directory,"index.ts"), {...base,"./judgeInfo":judgeInfo});
  }
  class AnswerArchive {
    async waitForDownload() {}
    async unzip(wanted) {
      assert.deepEqual(wanted,["1.ans"]);
      return {status:{"1.ans":{success:true,path:data["1.ans"]}}};
    }
    async dispose() {}
  }
  const {default:onSubmission} = load(path.join(taskRoot,"index.ts"), {
    ...handlers,"./submissionFile":{SubmissionFile:AnswerArchive},"./interaction":{},"./communication":{},
    "../../file":file
  });
  for (const problemType of ["Traditional","SubmitAnswer"]) {
    for (const [name,[correct,wrong]] of Object.entries(outcomes)) {
      for (const [verdict, status, score] of [
        [correct,"Accepted",100],[wrong,"WrongAnswer",0],[{...correct,event:"time"},"JudgementFailed",0]
      ]) {
        scenario = {name, verdict};
        let finished;
        await onSubmission({
          taskId:"checker-submit",extraInfo:{
            problemType, submissionContent:{code:"contestant",language:"cpp"}, testData:data,
            file:problemType === "SubmitAnswer" ? {uuid:"answer-archive"} : undefined,
            judgeInfo:{timeLimit:1000,memoryLimit:128,checker:{type:"custom",filename:"checker.cpp",language:"cpp",
              interface:name,timeLimit:50,memoryLimit:32},
              subtasks:[{scoringType:"Sum",testcases:[{inputFile:"1.in",outputFile:"1.ans"}]}]}
          },
          reportProgressRaw(progress) {if (progress.progressType === protocol.SubmissionProgressType.Finished) finished = progress;}
        });
        assert.deepEqual([finished.status,finished.score], [status,score], String(finished.systemMessage || [problemType,name,status]));
        const [testcase] = Object.values(finished.testcaseResult);
        assert.deepEqual([testcase.status,testcase.score], [status,score]);
        if (status === "JudgementFailed") assert.match(testcase.systemMessage,/TimeLimitExceeded/);
        else assert.equal(testcase.checkerMessage,verdict.message);
      }
    }
  }
});

test("a regenerated traditional task keeps its registered testlib checker and verdicts", async t => {
  require("../../../backend/src/redis/register-typescript.cjs");
  const { resolveAiProfiles, publishedChecker } = require("../../../backend/src/ai/ai-judging-contract.ts");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "checker-publication-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const spec = {
    type: "custom", interface: "testlib", filename: "author.cpp", language: "cpp",
    compileAndRunOptions: { compiler: "g++", std: "c++17", O: "2", m: "64" },
    timeLimit: 1250, memoryLimit: 96
  };
  const profiles = resolveAiProfiles({
    problemType: "Traditional", judgeInfo: { checker: spec }, checker: true, timeLimitMs: 1000, memoryLimitMiB: 128
  });
  const published = publishedChecker(profiles, spec, "generated.cpp");
  assert.deepEqual(published, spec);
  const source = path.join(root, spec.filename), executable = path.join(root, "checker");
  fs.writeFileSync(source, '#include <testlib.h>\nint main(int argc,char** argv){registerTestlibCmd(argc,argv);'
    + 'if(ouf.readInt()!=ans.readInt())quitf(_wa,"different");quitf(_ok,"same");}\n');
  // "64" is an option of its own only on x86-64
  const { cArchitectureFlags } = load(path.join(__dirname, "../architecture.ts"));
  const build = spawnSync(spec.compileAndRunOptions.compiler, [
    "-std=c++17", "-O2", ...cArchitectureFlags(spec.compileAndRunOptions.m),
    "-I" + path.resolve(__dirname, "../../vendor/testlib"), source, "-o", executable
  ], { encoding: "utf8" });
  assert.equal(build.status, 0, String(build.error || build.stderr));
  const work = { inside: root, outside: root };
  const [input, output, answer] = ["case.in", "actual", "answer"].map(name => utils.safelyJoinPath(work, name));
  fs.writeFileSync(input.outside, "42\n");
  fs.writeFileSync(answer.outside, "42\n");
  async function run(checkerSpec) {
    const { checker } = load(path.join(__dirname, "custom", checkerSpec.interface + ".ts"));
    assert.equal(checker.validate(checkerSpec), null);
    assert.equal(path.join(root, checkerSpec.filename), source);
    return checker.runChecker(checkerSpec, input, output, answer, null, work, (_in, _out, stderr, args) => {
      const errorFile = fs.openSync(stderr, "w");
      let child;
      try {
        child = spawnSync(executable, args, { stdio: ["ignore", "ignore", errorFile] });
      } finally {
        fs.closeSync(errorFile);
      }
      assert.ifError(child.error);
      return new SandboxProcess({ time: checkerSpec.timeLimit, memory: checkerSpec.memoryLimit * 1024 * 1024 }, child.pid, {
        termination: "exited", code: child.status, cpu: "0", memory: "1024"
      }).waitForStop();
    });
  }
  for (const [text, score] of [["42\n", 100], ["41\n", 0]]) {
    fs.writeFileSync(output.outside, text);
    const original = await run(spec);
    assert.equal(original.score, score, JSON.stringify(original));
    assert.deepEqual(await run(published), original);
  }
});
