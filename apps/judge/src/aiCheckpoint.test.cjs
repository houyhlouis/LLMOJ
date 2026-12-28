/* Run: node --test apps/judge/src/aiCheckpoint.test.cjs (after building packages/judge-protocol) */
// What an AI run keeps for its next attempt (review Part III, W03/W04): a job's builds, by everything their binary
// depends on, and the inputs its generators made, by generator build; and their cleanup.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const ts = require("typescript");

const protocol = require("@libreoj/judge-protocol");

const RUNTIME = { judgeProgram: "a".repeat(64), sandboxImage: "bbe9c69b2027", arch: "x64" };
const JOB = "0f6c1d2e-3b4a-4c5d-8e9f-0a1b2c3d4e5f";
const KEY = "b".repeat(64);

// `free`: bytes the data store's file system has free
function load(t, free = 1e12) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "llmoj-ai-checkpoint-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = ts.transpileModule(fs.readFileSync(path.join(__dirname, "aiCheckpoint.ts"), "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true }
  }).outputText;
  const loaded = { exports: {} };
  const runtime = { ...RUNTIME };
  const stubs = {
    "./aiReceipts": { AI_RECEIPTS: "ai-receipts" },
    winston: { __esModule: true, default: { warn: () => {} } },
    "@libreoj/judge-protocol": protocol,
    "./config": { __esModule: true, default: { dataStore: root } },
    "./runtimeIdentity": {
      __esModule: true,
      default: async () => ({ ...runtime, node: "v24", os: "x", kernel: "y", cpu: "z" })
    }
  };
  new Function("require", "module", "exports", source)(
    name => {
      if (name === "fs")
        return { ...fs, promises: { ...fs.promises, statfs: async () => ({ bavail: free, bsize: 1 }) } };
      return ["crypto", "path"].includes(name)
        ? require(name)
        : stubs[name] || assert.fail(`Unexpected import ${name}`);
    },
    loaded,
    loaded.exports
  );
  return { ...loaded.exports, root, runtime };
}

const inputs = (overrides = {}) => ({
  source: "int main(){}",
  options: { compiler: "g++", std: "c++17", O: "2", m: "64" },
  testlib: false,
  extraSources: null,
  grader: null,
  runtime: RUNTIME,
  ...overrides
});

test("a build's key covers its source, options, headers, extra sources, grader and the judge's runtime", t => {
  const { buildKey } = load(t);
  const base = buildKey(inputs());
  assert.match(base, /^[0-9a-f]{64}$/);
  assert.equal(buildKey(inputs()), base, "stable");
  assert.equal(
    buildKey({ ...inputs(), options: { m: "64", O: "2", std: "c++17", compiler: "g++" } }),
    base,
    "whatever order the fields are in"
  );
  for (const changed of [
    { source: "int main(){return 0;}" },
    { options: { compiler: "g++", std: "c++20", O: "2", m: "64" } },
    { options: { compiler: "clang++", std: "c++17", O: "2", m: "64" } },
    { testlib: true },
    { extraSources: { "lib.h": "int f();" } },
    { grader: "int main(){}" },
    { runtime: { ...RUNTIME, judgeProgram: "c".repeat(64) } },
    { runtime: { ...RUNTIME, sandboxImage: "bdbacc14b183" } },
    { runtime: { ...RUNTIME, arch: "arm64" } }
  ])
    assert.notEqual(buildKey(inputs(changed)), base, JSON.stringify(changed));
});

test("a job's builds are taken back exactly, counted, and never from another job", async t => {
  const { JobBuilds, buildKey, root } = load(t);
  const builds = new JobBuilds(JOB);
  const key = buildKey(inputs());
  assert.equal(await builds.take(key), null);
  const binary = crypto.randomBytes(4096);
  await builds.keep(key, binary);
  const file = path.join(root, "ai-builds", JOB, key);
  assert.equal(fs.statSync(file).mode & 0o777, 0o500);
  assert.deepEqual(await builds.take(key), binary);
  assert.equal(builds.reused, 1);
  assert.equal(await new JobBuilds("1f6c1d2e-3b4a-4c5d-8e9f-0a1b2c3d4e5f").take(key), null, "another job's");
  assert.equal(await builds.take("../" + key), null, "only keys");
  assert.throws(() => new JobBuilds("../x"), /Invalid job UUID/);
  // A link where a build would be isn't followed
  const other = buildKey(inputs({ source: "x" }));
  fs.symlinkSync(file, path.join(root, "ai-builds", JOB, other));
  assert.equal(await builds.take(other), null);
  assert.equal(builds.reused, 1);
});

test("a stop before the cache rename leaves neither the binary nor a temporary file", async t => {
  const { JobBuilds, root } = load(t);
  const directory = path.join(root, "ai-builds", JOB);
  for (const verified of [false, true]) {
    const builds = new JobBuilds(JOB, verified);
    await builds.keep(KEY, Buffer.from("unfinished"), () =>
      fs.readdirSync(directory).some(name => name.startsWith("."))
    );
    assert.equal(await builds.take(KEY), null);
    assert.deepEqual(fs.readdirSync(directory), []);
  }
});

test("a generator's inputs are replayed only for the same generator build on the same runtime", async t => {
  const { GeneratorInputs, root } = load(t);
  const first = new GeneratorInputs(JOB, KEY, RUNTIME);
  assert.equal(await first.take("make", 1, 7), null);
  await first.keep("make", 1, 7, Buffer.from("5\n1 2 3 4 5\n"));
  await first.keep("quality-small-make", 2, 3, Buffer.from("1\n"));
  // Whatever else of the run changed: another reference solution or checker is checked on the same inputs
  const again = new GeneratorInputs(JOB, KEY, RUNTIME);
  assert.equal((await again.take("make", 1, 7)).toString(), "5\n1 2 3 4 5\n");
  assert.equal((await again.take("quality-small-make", 2, 3)).toString(), "1\n");
  assert.equal(await again.take("make", 1, 8), null, "another case index");
  assert.equal(await again.take("quality-small-make", 1, 7), null, "another generator");
  assert.equal(again.reused, 2);
  assert.equal(await new GeneratorInputs(JOB, "c".repeat(64), RUNTIME).take("make", 1, 7), null, "another build");
  assert.equal(
    await new GeneratorInputs(JOB, KEY, { ...RUNTIME, judgeProgram: "d".repeat(64) }).take("make", 1, 7),
    null,
    "after the judge was upgraded"
  );
  for (const name of ["std", "checker", "../make"])
    await assert.rejects(() => again.take(name, 1, 7), /Invalid generated input/);
  assert.throws(() => new GeneratorInputs(JOB, "short", RUNTIME), /Invalid AI generator/);
  // Kept files are written whole: no temporary file is left
  const directory = fs.readdirSync(path.join(root, "ai-corpus", JOB));
  assert.equal(directory.length, 1);
  assert.deepEqual(fs.readdirSync(path.join(root, "ai-corpus", JOB, directory[0])).sort(), [
    "make-1-7.in",
    "quality-small-make-2-3.in"
  ]);
  await again.discard();
  assert.equal(await new GeneratorInputs(JOB, KEY, RUNTIME).take("make", 1, 7), null, "discarded once completed");
});

test("no input is kept when the disk is nearly full: they're only an optimization", async t => {
  const { GeneratorInputs } = load(t, 2 * 1024 * 1024 * 1024);
  const inputs = new GeneratorInputs(JOB, KEY, RUNTIME);
  await inputs.keep("make", 1, 7, Buffer.from("1\n"));
  assert.equal(await inputs.take("make", 1, 7), null);
});

test("a generator keeps at most so many bytes of inputs; past them, inputs are generated again", async t => {
  const { GeneratorInputs } = load(t);
  const inputs = new GeneratorInputs(JOB, KEY, RUNTIME, 10);
  await inputs.keep("make", 1, 1, Buffer.from("123456\n"));
  await inputs.keep("make", 1, 2, Buffer.from("123456\n"));
  // Counted again after a restart, from what's there
  const again = new GeneratorInputs(JOB, KEY, RUNTIME, 14);
  await again.keep("make", 1, 3, Buffer.from("1234\n"));
  await again.keep("make", 1, 4, Buffer.from("123456\n"));
  assert.deepEqual(
    await Promise.all([1, 2, 3, 4].map(async index => (await again.take("make", 1, index))?.toString() ?? null)),
    ["123456\n", null, "1234\n", null]
  );
});

test("what's kept goes a day after its last use, never while a run holds the job; a job's cleanup deletes it", async t => {
  const { JobBuilds, GeneratorInputs, buildKey, holdingJob, discardJob, pruneAiCheckpoints, root } = load(t);
  const old = "2f6c1d2e-3b4a-4c5d-8e9f-0a1b2c3d4e5f";
  const task = "3f6c1d2e-3b4a-4c5d-8e9f-0a1b2c3d4e5f";
  const activeTask = "4f6c1d2e-3b4a-4c5d-8e9f-0a1b2c3d4e5f";
  for (const job of [JOB, old]) {
    await new JobBuilds(job).keep(buildKey(inputs()), Buffer.from("binary"));
    await new GeneratorInputs(job, KEY, RUNTIME).keep("make", 1, 1, Buffer.from("1\n"));
  }
  for (const id of [task, activeTask, task+"-aB123z", activeTask+"-abcdef"])
    fs.mkdirSync(path.join(root, "ai-work", id, "output"), { recursive: true });
  fs.mkdirSync(path.join(root, "ai-work", "not-a-task"), { recursive: true });
  const day = 24 * 60 * 60 * 1000;
  const later = Date.now() + day + 60000;
  const exists = (...parts) => fs.existsSync(path.join(root, ...parts));
  await holdingJob(JOB, async () => {
    await pruneAiCheckpoints(new Set([activeTask]), later);
    assert(exists("ai-builds", JOB) && exists("ai-corpus", JOB), "held by a run");
    await discardJob(JOB);
    assert(exists("ai-builds", JOB), "not even by its cleanup");
  });
  assert(!exists("ai-builds", old) && !exists("ai-corpus", old), "a day after its last use");
  assert(!exists("ai-work", task), "a workspace a restart left behind");
  assert(!exists("ai-work", task+"-aB123z"), "an interrupted invocation's workspace");
  assert(exists("ai-work", activeTask+"-abcdef"), "a leased invocation's workspace");
  assert(exists("ai-work", activeTask) && exists("ai-work", "not-a-task"), "a running task's, and nothing else");
  await pruneAiCheckpoints(new Set(), Date.now());
  assert(exists("ai-builds", JOB), "not before a day");
  await discardJob(JOB);
  assert(!exists("ai-builds", JOB) && !exists("ai-corpus", JOB));
  await discardJob("../x");
});

test("versioned build checkpoints reject corruption and intact binary envelopes from a different build or job", async t => {
  const { JobBuilds, buildKey, root } = load(t);
  const execution = { role: "std", profile: { timeLimitMs: 1000 }, contract: 9 };
  const key = buildKey(inputs(), execution);
  for (const changed of [{ role: "oracle" }, { profile: { timeLimitMs: 2000 } }, { contract: 10 }])
    assert.notEqual(buildKey(inputs(), { ...execution, ...changed }), key);
  assert.notEqual(buildKey(inputs()), key, "legacy layout");
  const builds = new JobBuilds(JOB, true);
  const legacy = new JobBuilds(JOB);
  const file = (jobId, k) => path.join(root, "ai-builds", jobId, "v2-" + k);
  await legacy.keep(key, Buffer.from("legacy program"));
  assert.equal(await builds.take(key), null);
  const content = Buffer.from("benign dummy build");
  await builds.keep(key, content);
  assert.deepEqual(await builds.take(key), content);
  const other = buildKey(inputs({ source: "different program" }), execution);
  await fs.promises.copyFile(file(JOB, key), file(JOB, other));
  assert.equal(await builds.take(other), null);
  const peer = "ff6c1d2e-3b4a-4c5d-8e9f-0a1b2c3d4e5f";
  const otherJob = new JobBuilds(peer, true);
  await otherJob.keep(key, content);
  await fs.promises.chmod(file(peer, key), 0o600);
  await fs.promises.copyFile(file(JOB, key), file(peer, key));
  assert.equal(await otherJob.take(key), null);
  const corrupted = await fs.promises.readFile(file(JOB, key));
  corrupted[corrupted.length - 1] ^= 1;
  await fs.promises.chmod(file(JOB, key), 0o600);
  await fs.promises.writeFile(file(JOB, key), corrupted);
  assert.equal(await builds.take(key), null);
  assert.equal(builds.reused, 1);
  assert.equal((await legacy.take(key)).toString(), "legacy program");
  await builds.keep(key, content);
  assert.deepEqual(await builds.take(key), content, "a fresh successful compile replaces the damaged entry");
});

test("generated inputs bind job, generator, runtime, cohort, role, subtask and index to accepted bytes", async t => {
  const { GeneratorInputs, root } = load(t);
  const create = (runtime = RUNTIME, cohort = "shared-preflight", generator = KEY) =>
    new GeneratorInputs(JOB, generator, runtime, undefined, cohort);
  const generator = create();
  const get = object => object.take("quality-small-make", 1, 5);
  const input = Buffer.from("2 3\n");
  await generator.keep("quality-small-make", 1, 5, input);
  assert.deepEqual(await get(generator), input);
  const jobDir = path.join(root, "ai-corpus", JOB);
  const sourceDirectory = path.join(jobDir, fs.readdirSync(jobDir)[0]);
  const original = path.join(sourceDirectory, "quality-small-make-1-5.in");
  for (const [role, subtask, index] of [
    ["make", 1, 5],
    ["quality-small-make", 2, 5],
    ["quality-small-make", 1, 6]
  ]) {
    await fs.promises.copyFile(original, path.join(sourceDirectory, `${role}-${subtask}-${index}.in`));
    assert.equal(await generator.take(role, subtask, index), null);
  }
  for (const scope of [
    create(RUNTIME, "shared-final"),
    create({ ...RUNTIME, arch: "arm64" }),
    create(RUNTIME, "shared-preflight", "d".repeat(64))
  ]) {
    const before = new Set(fs.readdirSync(jobDir));
    await scope.keep("quality-small-make", 1, 5, input);
    const dir = fs.readdirSync(jobDir).find(x => !before.has(x));
    const target = path.join(jobDir, dir, path.basename(original));
    await fs.promises.chmod(target, 0o600);
    await fs.promises.copyFile(original, target);
    assert.equal(await get(scope), null, "a copied intact envelope belongs to the original identity");
    assert.equal(scope.reused, 0);
  }
  const legacy = new GeneratorInputs(JOB, KEY, RUNTIME);
  assert.equal(await get(legacy), null);
  await legacy.keep("quality-small-make", 1, 5, Buffer.from("legacy"));
  await fs.promises.chmod(original, 0o600);
  const raw = await fs.promises.readFile(original);
  raw[0] ^= 1;
  await fs.promises.writeFile(original, raw);
  assert.equal(await get(generator), null);
  assert.equal(generator.reused, 1);
  assert.equal((await get(legacy)).toString(), "legacy");
  await generator.keep("quality-small-make", 1, 5, input);
  assert.deepEqual(await get(generator), input);
});

test("local operations isolate outputs, exclude cleanup while draining and never release a sibling", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-operation-"));
  fs.chmodSync(root, 0o2750);
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const source = ts.transpileModule(fs.readFileSync(path.join(__dirname, "aiLocalOperations.ts"), "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true }
  }).outputText;
  const loaded = {};
  new Function("exports", "require", source)(loaded, require);
  const active = new loaded.LocalOperations();
  const keys = Array.from({ length: 4 }, () => crypto.randomUUID());
  const pending = keys.map(() => Promise.withResolvers());
  const started = keys.map(() => Promise.withResolvers());
  const operations = keys.map((id, i) =>
    active.hold(JOB, id, async () => {
      const dir = await loaded.operationDirectory(root, JOB, id, process.getgid());
      fs.writeFileSync(path.join(dir, "result.json"), id, { flag: "wx" });
      started[i].resolve();
      await pending[i].promise;
      assert.equal(fs.readFileSync(path.join(dir, "result.json"), "utf8"), id);
    })
  );
  await Promise.all(started.map(s => s.promise));
  const output = path.join(root, JOB);
  fs.utimesSync(output, new Date(0), new Date(0));
  const scratch = fs.mkdtempSync(path.join(root, ".samples-"));
  const protocolScratch = fs.mkdtempSync(path.join(root, ".protocol-"));
  const single = fs.mkdtempSync(path.join(root, "prior-"));
  const oldJob = path.join(root, crypto.randomUUID());
  fs.renameSync(single, oldJob);
  for (const dir of [oldJob, scratch, protocolScratch]) fs.utimesSync(dir, new Date(0), new Date(0));
  await loaded.pruneScratchOutputs(root, 86400000);
  assert(!fs.existsSync(scratch));
  assert(!fs.existsSync(protocolScratch));
  assert(fs.existsSync(oldJob));
  assert(fs.existsSync(output));
  for (const name of [JOB, ...keys.map(key => path.join(JOB, key))]) {
    const stat = fs.statSync(path.join(root, name));
    assert.equal(stat.mode & 0o2000, 0o2000, "all descendants must inherit the backend group");
    assert.equal(stat.gid, process.getgid());
  }
  await assert.rejects(
    active.hold(JOB, keys[1], async () => {}),
    /already running/
  );
  await assert.rejects(
    active.hold(JOB, undefined, async () => {}),
    /already running/
  );
  pending[0].reject(Error("cancelled"));
  await assert.rejects(operations[0], /cancelled/);
  await assert.rejects(active.discardOutput(root, JOB, keys[1], process.getgid()), /already running/);
  await active.discardOutput(root, JOB, keys[0], process.getgid());
  assert(!fs.existsSync(path.join(output, keys[0])));
  assert(fs.existsSync(path.join(output, keys[1], "result.json")));
  await assert.rejects(
    active.hold(JOB, undefined, async () => {}),
    /already running/
  );
  for (const item of pending.slice(1)) item.resolve();
  await Promise.all(operations.slice(1));
  assert.equal(active.has(JOB), false);
  await active.hold(JOB, undefined, async () =>
    assert.rejects(
      active.hold(JOB, keys[1], async () => {}),
      /already running/
    )
  );
  await assert.rejects(loaded.operationDirectory(root, JOB, "..", process.getgid()));
  const alias = crypto.randomUUID();
  fs.symlinkSync(root, path.join(root, JOB, alias));
  await assert.rejects(loaded.operationDirectory(root, JOB, alias, process.getgid()));
  await assert.rejects(active.discardOutput(root, JOB, alias, process.getgid()));
  await assert.rejects(active.discardOutput(root, JOB, "..", process.getgid()));
});
