/* Run with the judge's installed dependencies: node --test apps/judge/src/checkers/builtin.test.cjs. */
// The built-in checkers run as a program of their own: each check starts it with the two files, a time limit and a
// cap on its message, and only that child is ever signalled. The cases with the real program run once the native
// code is built (pnpm build:native); the others use small stand-in programs.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const childProcess = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const ts = require("typescript");

const SOURCE = path.join(__dirname, "..");
const loaded = new Map();
const batchClock = { now: () => 0 };

// Loads a source file of the judge with its relative imports, as the judge's TypeScript loader would
function load(file) {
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
    name => name === "perf_hooks" && file.endsWith("/builtinBatch.ts") ? { performance: batchClock } : (name.startsWith(".") ? load(resolve(name)) : require(name)),
    module,
    module.exports,
    path.dirname(file)
  );
  return module.exports;
}

const builtin = load(path.join(SOURCE, "checkers/builtin.ts"));
function testWithChecker(name, check) {
  const built = fs.existsSync(builtin.BUILTIN_CHECKER_PROGRAM);
  const skip = !built && process.env.LLMOJ_REQUIRE_NATIVE !== "1" && "built-in checker executable is absent (pnpm build:native)";
  test(`required native: ${name}`, { skip }, async () => {
    assert.ok(built, `Missing required checker executable: ${builtin.BUILTIN_CHECKER_PROGRAM}`);
    await check();
  });
}
const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llmoj-builtin-checker-"));
process.on("exit", () => fs.rmSync(directory, { recursive: true, force: true }));
const write = (name, content) => {
  const file = path.join(directory, name);
  fs.writeFileSync(file, content);
  return file;
};

const openDescriptors = () => fs.readdirSync("/proc/self/fd").length;
// Child processes of this test process that still exist (zombies included)
const children = () =>
  fs
    .readdirSync("/proc/self/task")
    .flatMap(task => fs.readFileSync(`/proc/self/task/${task}/children`, "utf8").split(" ").filter(Boolean));

// Every signal the wrapper sends: [pid of the child it signals, its pid as known when started]
const signalled = [];
const originalKill = childProcess.ChildProcess.prototype.kill;
childProcess.ChildProcess.prototype.kill = function kill(signal) {
  signalled.push([this.pid, this.exitCode, this.signalCode]);
  return originalKill.call(this, signal);
};

// Generous, so that only the case with a limit of its own times out, also on a slow or busy machine
const LIMITS = { time: 10000, message: 4096 };
async function run(script, limits = LIMITS) {
  const output = fs.openSync(write("output", "1 2 3\n"), "r");
  const answer = fs.openSync(write("answer", "4 5 6\n"), "r");
  try {
    return await builtin.runCheckerProcess("/bin/sh", ["-c", script], [output, answer], limits);
  } finally {
    fs.closeSync(output);
    fs.closeSync(answer);
  }
}

test("a checker's message is what it wrote to standard error, whatever its exit status", async () => {
  assert.deepEqual(await run("printf 'wrong answer 1' >&2; exit 1"), {
    message: "wrong answer 1",
    code: 1,
    signal: null
  });
  // The files are descriptors 3 and 4, standard input and output are /dev/null
  assert.equal((await run("cat <&3 >&2; cat <&4 >&2; cat >&2; echo out")).message, "1 2 3\n4 5 6\n");
});

test("a checker that runs too long, writes too much or crashes fails the check and is reaped", async () => {
  const before = { descriptors: openDescriptors(), children: children().length };
  signalled.length = 0;

  const slow = await run("sleep 30", { time: 200, message: 4096 });
  assert.equal(slow.failure, "The built-in checker didn't finish in 0.2 s");
  assert.equal(slow.signal, "SIGKILL");

  const flood = await run("while :; do printf 0123456789abcdef >&2; done");
  assert.equal(flood.failure, "The built-in checker wrote more than 4096 bytes");

  const crash = await run("kill -SEGV $$");
  assert.deepEqual(crash, { failure: "The built-in checker was killed by SIGSEGV", code: null, signal: "SIGSEGV" });

  // Signals went only to running children this module started, never to 0, -1 or a reaped process
  assert.equal(signalled.length, 2);
  for (const [pid, exitCode, signalCode] of signalled) {
    assert(Number.isInteger(pid) && pid > 0, `signalled ${pid}`);
    assert.equal(exitCode, null);
    assert.equal(signalCode, null);
  }
  assert.equal(openDescriptors(), before.descriptors);
  assert.equal(children().length, before.children);
});

test("a process the checker left behind holding standard error doesn't keep the check waiting", async () => {
  const started = Date.now();
  const result = await run("sleep 5 >&2 & printf 'ok' >&2");
  assert.equal(result.message, "ok");
  assert(Date.now() - started < 4000, "waited for the stray process");
});

test("a checker that can't be started rejects, and nothing is signalled", async () => {
  signalled.length = 0;
  const file = fs.openSync(write("input", ""), "r");
  try {
    await assert.rejects(builtin.runCheckerProcess(path.join(directory, "missing"), [], [file, file], LIMITS), {
      code: "ENOENT"
    });
  } finally {
    fs.closeSync(file);
  }
  assert.deepEqual(signalled, []);
});

test("optional (prlimit): a check without descriptors rejects and cleans up", t => {
  // A judge that ran out of descriptors (EMFILE) when starting a checker: run it with a small descriptor limit
  const report = path.join(directory, "prlimit.json");
  const script = `
    const childProcess = require("child_process");
    const signalled = [];
    const kill = childProcess.ChildProcess.prototype.kill;
    childProcess.ChildProcess.prototype.kill = function (signal) { signalled.push(this.pid); return kill.call(this, signal); };
    const builtin = (${load.toString()})(${JSON.stringify(path.join(SOURCE, "checkers/builtin.ts"))});
    const file = fs.openSync(${JSON.stringify(write("input", "1\n"))}, "r");
    main();
    async function main() {
    // libuv's first child process sets up its signal handling for good
    await builtin.runCheckerProcess("/bin/true", [], [file, file], { time: 1000, message: 100 });
    const descriptors = fs.readdirSync("/proc/self/fd").length;
    const filler = [];
    for (;;) { try { filler.push(fs.openSync("/dev/null", "r")); } catch { break; } }
    fs.closeSync(filler.pop());
    const done = outcome => {
      for (const fd of filler) fs.closeSync(fd);
      fs.writeFileSync(${JSON.stringify(report)}, JSON.stringify({ ...outcome, signalled, leaked: fs.readdirSync("/proc/self/fd").length - descriptors }));
    };
    builtin.runCheckerProcess("/bin/true", [], [file, file], { time: 1000, message: 100 }).then(
      () => done({ started: true }),
      error => done({ code: error.code })
    );
    }
  `;
  const prlimit = ["/usr/bin/prlimit", "/bin/prlimit"].find(candidate => fs.existsSync(candidate));
  if (!prlimit) return t.skip("requires prlimit to lower the descriptor limit");
  const result = childProcess.spawnSync(
    prlimit,
    [
      "--nofile=64",
      process.execPath,
      "-e",
      `
    const ts = require("typescript"), fs = require("fs"), path = require("path");
    const loaded = new Map();
    ${script}`
    ],
    { cwd: __dirname, stdio: ["ignore", "ignore", "inherit"] }
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0);
  const outcome = JSON.parse(fs.readFileSync(report, "utf8"));
  assert.equal(outcome.code, "EMFILE");
  assert.deepEqual(outcome.signalled, []);
  assert(outcome.leaked <= 0, `leaked ${outcome.leaked} descriptors`);
});

test("checker arguments", () => {
  assert.deepEqual(builtin.builtinCheckerArguments({ type: "integers" }), ["integers"]);
  assert.deepEqual(builtin.builtinCheckerArguments({ type: "floats", precision: 6 }), ["floats", "6"]);
  assert.deepEqual(builtin.builtinCheckerArguments({ type: "tokens", caseSensitive: false }), ["tokens", "0"]);
  assert.deepEqual(builtin.builtinCheckerArguments({ type: "lines", caseSensitive: true }), ["lines", "1"]);
  assert.deepEqual(builtin.builtinCheckerArguments({ type: "binary" }), ["binary"]);
  assert.throws(() => builtin.builtinCheckerArguments({ type: "floats", precision: 1.5 }));
  assert.throws(() => builtin.builtinCheckerArguments({ type: "custom" }));
});

testWithChecker("the checker program judges as testlib reports", async () => {
  const answer = write("answer", "1 2 3\n");
  const check = (output, checker) => builtin.runBuiltinChecker(write("output", output), answer, checker);
  assert.deepEqual(await check("1 2 3", { type: "integers" }), {
    score: 100,
    checkerMessage: 'ok 3 number(s): "1 2 3"\n'
  });
  assert.equal((await check("1 2 4", { type: "integers" })).score, 0);
  assert.equal((await check("1.0000001 2 3", { type: "floats", precision: 6 })).score, 100);
  assert.equal((await check("1 2 3\n\n", { type: "lines", caseSensitive: true })).score, 100);
  assert.equal((await check("1 2 3\n", { type: "binary" })).score, 100);
  assert.equal((await check("1 2 3", { type: "binary" })).score, 0);

  // A link in place of the output is an empty output, never followed
  const link = path.join(directory, "link");
  fs.rmSync(link, { force: true });
  fs.symlinkSync(answer, link);
  const linked = await builtin.runBuiltinChecker(link, answer, { type: "integers" });
  assert.equal(linked.score, 0);
  assert.match(linked.checkerMessage, /expected 3 elements but found 0/);
});

testWithChecker(
  "checks leave no descriptors or processes behind",
  async () => {
    const output = write("output", "1 2 3\n");
    const answer = write("answer", "1 2 3\n");
    await builtin.runBuiltinChecker(output, answer, { type: "integers" });
    const before = { descriptors: openDescriptors(), children: children().length };
    for (let round = 0; round < 50; round++)
      // eslint-disable-next-line no-await-in-loop
      await Promise.all(
        Array.from({ length: 20 }, () =>
          builtin.runBuiltinChecker(output, answer, { type: "tokens", caseSensitive: true })
        )
      );
    assert.equal(openDescriptors(), before.descriptors);
    assert.equal(children().length, before.children);
  }
);

testWithChecker("regeneration preserves the ordinary judge's comparison and verdicts", async () => {
  require("../../../backend/src/redis/register-typescript.cjs");
  const { resolveTestPlan, runnerChecker } = require("../../../backend/src/ai/ai-test-plan.ts");
  const integer = { type: "integers" };
  const floats = { type: "floats", precision: 6 };
  const binary = { type: "binary" };
  const outcomes = [
    [integer, "1 -2\n", "\t1\n-2  ", 100],
    [integer, "1\n", "+01\n"],
    [integer, "1\n", "1.0\n", 0],
    [integer, "1\n", "1 2\n", 0],
    [floats, "1\n", "1.0000009\n", 100],
    [floats, "1\n", "1.00001\n", 0],
    [floats, "1\n", "NaN\n", 0],
    [binary, "a\0b\n", "a\0b\n", 100],
    [binary, "a\0b\n", "a\0b", 0],
    [binary, "a\0b", "a\0c", 0]
  ];
  for (const type of ["tokens", "lines"]) {
    for (const caseSensitive of [true, false]) {
      const spec = { type, caseSensitive };
      outcomes.push([spec, "YES NO\n", "yes no\n", caseSensitive ? 0 : 100]);
      outcomes.push([spec, "YES NO\n", "YES\nNO\n", type === "tokens" ? 100 : 0]);
      outcomes.push([spec, "YES NO\n", "YES NO \t\r\n\n", 100]);
    }
  }
  for (const [checker, expected, actual, score] of outcomes) {
    const snapshot = { statements: [], judgeInfo: { checker, timeLimit: 1000, memoryLimit: 128 } };
    const job = { input: {}, state: {} };
    job.state.plan = resolveTestPlan(job, snapshot, {
      subtasks: [{ id: 1, points: 100, constraints: "all", coverage: ["bounds"] }],
      needsSpj: true,
      outputComparison: checker.type === "tokens" ? "lines" : "tokens",
      caseSensitive: !checker.caseSensitive
    }, { problemType: "Traditional", resumed: false, fileIo: null });
    const resolved = runnerChecker(job, snapshot);
    assert.deepEqual(resolved, checker);
    const run = spec => builtin.runBuiltinChecker(write("generated.out", actual), write("answer", expected), spec);
    const before = await run(checker);
    if (score != null) assert.equal(before.score, score, JSON.stringify({ checker, expected, actual, before }));
    assert.deepEqual(await run(resolved), before);
  }
});

testWithChecker("bounded comparison batches equal the isolated checker, including messages and scores", async () => {
  const { compareBuiltin, BUILTIN_BATCH } = load(path.join(SOURCE, "checkers/builtinBatch.ts"));
  const modes = [
    { type: "binary" }, { type: "integers" },
    ...["tokens", "lines"].flatMap(type => [true, false].map(caseSensitive => ({ type, caseSensitive }))),
    ...[...Array.from({ length: 17 }, (_, i) => i), 17, 30].map(precision => ({ type: "floats", precision }))
  ];
  const common = [
    ["", ""], ["", "1"], ["1", ""], ["1", "1\n"], ["1\r\n", "1\n"],
    ["1\t2  \n\n", "1 2\n"], ["1\r2", "1\n2"], ["\n\n", "\n"],
    ["A", "a"], ["1\0abc", "1\0xyz"], [Buffer.from([255, 195]), Buffer.from([192, 128])],
    ["\ufeff42", "42"], ["1 2 3", "1 2 4"], ["1 2 3", "1 2"], ["1 2", "1 2 3"],
    ["a".repeat(64), "b".repeat(65)], ["1\n2\n\n", "1\n2\n"], ["\n2\n", "\n2"]
  ];
  const numbers = [
    ["-0", "0"], ["+1", "1"], ["01", "1"], ["-01", "0"], ["1.e3", "1000"], [".1", "0.1"],
    ["-1E-3", "-0.001"], ["inf", "0"], ["-inf", "inf"], ["nan", "nan"], ["1e", "1"],
    ["1e999", "123"], ["1e-999", "0"], ["0.00048828125", "-0.00048828125"],
    ["-9223372036854775808", "9223372036854775807"], ["9223372036854775808", "1"],
    ["1 2 3 4 5", "1 2 3 4 5"], ["1 2 3 4 5 6", "1 2 3 4 5 6"],
    ["1 ".repeat(20) + "2", "1 ".repeat(21)]
  ];
  let inside = 0, outside = 0;
  for (const mode of modes) {
    const pairs = [...common];
    if (mode.type === "integers" || mode.type === "floats") pairs.push(...numbers);
    if (mode.type === "floats") {
      const e = 10 ** -mode.precision + 1e-15;
      for (const factor of [1 - Number.EPSILON, 1, 1 + Number.EPSILON]) {
        pairs.push([String(e * factor), "0"], [String(1e9 * (1 + e) * factor), "1e9"]);
      }
    }
    if (mode.type !== "floats" || mode.precision === 6)
      for (const size of [BUILTIN_BATCH.bytes - 1, BUILTIN_BATCH.bytes, BUILTIN_BATCH.bytes + 1, 2 ** 21 - 1, 2 ** 21, 2 ** 21 + 1, 2 ** 23]) {
        const data = Buffer.alloc(size, 32);
        pairs.push([data, " "], [" ", data]);
      }
    const before = inside;
    for (const [i, [a, b]] of pairs.entries()) {
      const actual = write("batch.out", a), expected = write("batch.ans", b);
      const isolated = () => builtin.runBuiltinChecker(actual, expected, mode);
      const reference = await isolated();
      const fromBatch = () => compareBuiltin(
        i % 2 ? { path: actual } : Buffer.from(a), i % 3 ? Buffer.from(b) : { path: expected },
        mode, () => { outside++; return isolated(); }, () => { inside++; }
      );
      assert.deepEqual(await fromBatch(), reference, JSON.stringify({ mode, i }));
    }
    if (mode.precision == null || mode.precision <= 16) assert.ok(inside > before, JSON.stringify(mode));
    for (const missing of [0, 1]) {
      const files = [write("batch.exists", "1"), write("batch.other", "1")];
      files[missing] = path.join(directory, "missing");
      const isolated = () => builtin.runBuiltinChecker(...files, mode);
      const info = error => [error.code, error.message];
      assert.deepEqual(
        await compareBuiltin(...files.map(path => ({ path })), mode, isolated, assert.fail).catch(info),
        await isolated().catch(info)
      );
    }
  }
  // Sparse files exercise both sides of the runner's 16 MiB output and
  // 256 MiB streamed sample limits, without allocating them in the judge.
  for (const bound of [2 ** 20, 2 ** 24, 2 ** 25, 2 ** 28]) {
    for (const size of [bound - 1, bound, bound + 1]) {
      const huge = write("batch.huge", ""), tiny = write("batch.tiny", "z");
      fs.truncateSync(huge, size);
      for (const [a,b] of [[huge, tiny], [tiny, huge]]) {
        const mode = { type: "binary" };
        const isolated = () => builtin.runBuiltinChecker(a, b, mode);
        assert.deepEqual(await compareBuiltin({path:a}, {path:b}, mode, isolated, assert.fail), await isolated());
      }
    }
  }
  const group = await Promise.all(Array.from({ length: BUILTIN_BATCH.items * 3 }, (_, i) =>
    compareBuiltin(Buffer.from(String(i)), Buffer.from(String(i)), { type: "integers" }, assert.fail, () => {})));
  assert.ok(group.every((r, i) => r.score === 100 && r.checkerMessage === `ok 1 number(s): "${i}"\n`));
  assert.ok(inside > 100 && outside > 10);
});

test("a batch which runs out of time mid-comparison defers exactly once to isolation", async t => {
  const { compareBuiltin, BUILTIN_BATCH } = load(path.join(SOURCE, "checkers/builtinBatch.ts"));
  let reads = 0, isolated = 0;
  t.mock.method(batchClock, "now", () => ++reads <= 2 ? 0 : BUILTIN_BATCH.milliseconds + 1);
  const result = { score: 100, checkerMessage: "isolated" };
  assert.equal(await compareBuiltin(Buffer.from("1"), Buffer.from("1"), { type: "integers" },
    async () => { isolated++; return result; }, assert.fail), result);
  assert.equal(isolated, 1);
  assert.ok(reads >= 3);
});
