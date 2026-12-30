/* Run with the judge's installed dependencies: node --test apps/judge/src/fileContent.test.cjs. */
// A judge checks the files of a task against the SHA-256 recorded when they were uploaded, also the copies it keeps,
// and announces a digest of its own program that only its source files change.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const ts = require("typescript");

const sha256 = data => crypto.createHash("sha256").update(data).digest("hex");
const noop = () => {};

function load(file, overrides) {
  const source = ts.transpileModule(fs.readFileSync(path.join(__dirname, file), "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true }
  }).outputText;
  const loaded = { exports: {} };
  new Function("require", "module", "exports", "__dirname", source)(
    name => (name in overrides ? overrides[name] : name === "./judge-program" ? require("./judge-program.ts") : require(name)),
    loaded,
    loaded.exports,
    __dirname
  );
  return loaded.exports;
}

// The file cache with a server whose stored files are `stored` (by UUID)
function fileCache(max = 1024 * 1024) {
  const dataStore = fs.mkdtempSync(path.join(os.tmpdir(), "llmoj-judge-files-"));
  const stored = {};
  const downloads = [];
  const logs = [];
  const hashes = [];
  const io = Object.create(fs);
  Object.defineProperty(io, "promises", { value: Object.create(fs.promises) });
  io.createReadStream = (filename, ...args) => {
    hashes.push(path.basename(filename));
    return fs.createReadStream(filename, ...args);
  };
  const { LRUCache } = require("lru-cache");
  const file = load("file.ts", {
    fs: io,
    "./aiTelemetry": load("aiTelemetry.ts", {}),
    "lru-cache": { LRUCache: class extends LRUCache { constructor() { super({ max }); } } },
    "./config": { __esModule: true, default: { dataStore, maxConcurrentDownloads: 2 } },
    "./rpc": { __esModule: true, default: { requestFiles: async uuids => uuids.map(uuid => `http://minio/${uuid}`) } },
    "./fsNative": {
      exists: async p => fs.existsSync(p),
      ensureDir: async p => fs.mkdirSync(p, { recursive: true })
    },
    "./utils": {
      safelyJoinPath: (...parts) => path.join(...parts),
      download: async (url, destination, _description, hashContent) => {
        const uuid = url.split("/").pop();
        downloads.push(uuid);
        fs.writeFileSync(destination, stored[uuid]);
        if (hashContent) return sha256(stored[uuid]);
      }
    },
    winston: { __esModule: true, default: { info: v => logs.push(v), verbose: noop, warn: v => logs.push(v), error: noop } }
  });
  return { file, dataStore, stored, downloads, hashes, io, logs, kept: uuid => path.join(dataStore, uuid) };
}

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";

test("a file with its recorded content is downloaded and kept; one without is neither", async t => {
  const { file, dataStore, stored, downloads, kept, logs } = fileCache();
  t.after(() => fs.rmSync(dataStore, { recursive: true, force: true }));
  stored[A] = "1 2\n";
  stored[B] = "changed after upload\n";
  await file.ensureFiles([A], { [A]: sha256("1 2\n") });
  assert.equal(fs.readFileSync(kept(A), "utf8"), "1 2\n");
  assert.equal(await file.getFileHash(A), sha256("1 2\n"));

  await assert.rejects(file.ensureFiles([B], { [B]: sha256("original\n") }), error => {
    assert(error instanceof file.FileContentError);
    assert.match(error.message, new RegExp(`^Test data file ${B} doesn't match its recorded content`));
    assert.match(error.message, new RegExp(sha256("original\n").slice(0, 12)));
    return true;
  });
  assert.equal(fs.existsSync(kept(B)), false, "not kept");
  assert.deepEqual(fs.readdirSync(path.join(dataStore, "temp")), [], "and not left behind");
  assert.deepEqual(downloads, [A, B]);
  assert(logs.length && ![A, B, sha256(stored[A]), sha256(stored[B])].some(text => JSON.stringify(logs).includes(text)));
});

test("warm hits share hashes and repair a same-size replacement or in-place edit with restored mtime", async t => {
  const { file, dataStore, stored, downloads, hashes, kept } = fileCache();
  t.after(() => fs.rmSync(dataStore, { recursive: true, force: true }));
  stored[A] = "input\n";
  const expected = { [A]: sha256(stored[A]) };
  const readers = () => Promise.all(Array.from({ length: 12 }, () => file.ensureFiles([A], expected)));
  await readers();
  assert.equal(hashes.length, 1);
  await readers();
  assert.equal(hashes.length, 1, "healthy hits read metadata only");
  await fs.promises.writeFile(kept(B), "other\n");
  await fs.promises.rename(kept(B), kept(A));
  await readers();
  assert.equal(hashes.length, 3, "one hash of the changed copy and one of the replacement download");
  const stamp = new Date("2026-01-01T12:00:00Z");
  fs.utimesSync(kept(A), stamp, stamp);
  assert.equal(await file.getFileHash(A), expected[A]);
  fs.writeFileSync(kept(A), "local\n");
  fs.utimesSync(kept(A), stamp, stamp);
  await readers();
  assert.deepEqual(downloads, [A, A, A]);
  assert.equal(fs.readFileSync(kept(A), "utf8"), stored[A]);

  // A changed source object still fails the integrity check on a repair.
  stored[A] = "other\n";
  fs.writeFileSync(kept(A), stored[A]);
  await assert.rejects(file.ensureFiles([A], expected), file.FileContentError);
  assert.equal(fs.existsSync(kept(A)), false);
});

test("cold files, LRU eviction, removal and read failures cannot supply an earlier digest", async t => {
  const { file, dataStore, stored, kept, downloads, hashes, io } = fileCache(1);
  t.after(() => fs.rmSync(dataStore, { recursive: true, force: true }));
  fs.writeFileSync(kept(A), "one");
  fs.writeFileSync(kept(B), "two");
  await Promise.all([file.getFileHash(A), file.getFileHash(A)]);
  await file.getFileHash(B);
  assert.equal(await file.getFileHash(A), sha256("one"));
  assert.deepEqual(hashes, [A, B, A]);
  fs.unlinkSync(kept(A));
  await assert.rejects(file.getFileHash(A), { code: "ENOENT" });
  stored[A] = "new";
  await file.ensureFiles([A], { [A]: sha256("new") });
  assert.deepEqual(downloads, [A]);
  fs.writeFileSync(kept(B), "longer");
  const read = io.createReadStream;
  io.createReadStream = () => { throw Object.assign(new Error("unreadable fixture"), { code: "EACCES" }); };
  await assert.rejects(file.getFileHash(B), { code: "EACCES" });
  io.createReadStream = read;
  assert.equal(await file.getFileHash(B), sha256("longer"));
});

test("a repeated non-round timestamp during one filesystem tick cannot prime a stale hash", async t => {
  const { file, dataStore, kept, io, hashes } = fileCache();
  t.after(() => fs.rmSync(dataStore, { recursive: true, force: true }));
  fs.writeFileSync(kept(A), "aa");
  const now = Date.now();
  const tick = BigInt(now) * 1_000_000n + 123_789n;
  io.promises.stat = async (filename, options) => ({ ...await fs.promises.stat(filename, options), ctimeNs: tick, mtimeNs: tick });
  const reading = file.getFileHash(A);
  await new Promise(resolve => setTimeout(resolve, 30));
  fs.writeFileSync(kept(A), "bb");
  assert.equal(await reading, sha256("bb"));
  assert.equal(await file.getFileHash(A), sha256("bb"));
  assert.equal(hashes.length, 1);
});

test("two early timer wakes cannot make a new unchanged download fail verification", async t => {
  const { file, dataStore, stored, downloads, hashes, io } = fileCache();
  t.after(() => fs.rmSync(dataStore, { recursive: true, force: true }));
  stored[A] = "first case";
  let wall = 1000000;
  const tick = BigInt(wall) * 1_000_000n;
  t.mock.method(Date, "now", () => wall);
  const waits = [];
  t.mock.method(require("node:timers/promises"), "setTimeout", async ms => {
    waits.push(ms);
    wall += waits.length <= 2 ? ms - 1 : ms;
  });
  io.promises.stat = async (name, options) => ({ ...(await fs.promises.stat(name, options)), ctimeNs: tick });
  await file.ensureFiles([A], { [A]: sha256(stored[A]) });
  assert.deepEqual(downloads, [A]);
  assert.deepEqual(hashes, [A]);
  assert.equal(await file.getFileHash(A), sha256(stored[A]));
  assert.ok(wall >= 1001001);
});

test("a reopened timestamp tick invalidates both shared and task-local hashes", async t => {
  const { file, dataStore, io, kept, hashes, downloads, stored } = fileCache(1);
  t.after(() => fs.rmSync(dataStore, { recursive: true, force: true }));
  const tick = 1_000_000_000n;
  let wall = 3000;
  t.mock.method(Date, "now", () => wall);
  t.mock.method(require("node:timers/promises"), "setTimeout", async ms => (wall += ms));
  io.promises.stat = async (name, options) => ({
    ...(await fs.promises.stat(name, options)),
    ctimeNs: tick,
    mtimeNs: tick
  });
  fs.writeFileSync(kept(A), "aa");
  assert.equal(await file.getFileHash(A), sha256("aa"));
  wall = 1000;
  stored[A] = "bb";
  fs.writeFileSync(kept(A), stored[A]);
  assert.equal(await file.getFileHash(A), sha256("bb"));
  assert.deepEqual(hashes, [A, A]);
  await file.withTaskFiles(async () => {
    await file.ensureFiles([A], { [A]: sha256("bb") });
    wall = 1000;
    fs.writeFileSync(kept(A), "cc");
    assert.equal(await file.getFileHash(A), sha256("bb"));
    assert.equal(fs.readFileSync(kept(A), "utf8"), "bb");
    assert.deepEqual(downloads, [A]);
    wall = 1000;
    fs.writeFileSync(kept(A), "dd");
    await file.withTaskFiles(async () => assert.equal(await file.getFileHash(A), sha256("dd")));
    assert.equal(await file.getFileHash(A), sha256("bb"));
    assert.equal(fs.readFileSync(kept(A), "utf8"), "bb");
    assert.deepEqual(downloads, [A, A]);
    fs.writeFileSync(kept(B), "ee");
    await file.ensureFiles([A, B], { [A]: sha256("bb"), [B]: sha256("ee") });
    assert.deepEqual(downloads, [A, A], "verification survives eviction from the single-entry cache");
  });
});

test("a clock step during hashing discards the uncertain read, and a stuck clock has a finite bound", async t => {
  const { file, dataStore, io, kept, hashes } = fileCache();
  t.after(() => fs.rmSync(dataStore, { recursive: true, force: true }));
  const tick = 1_000_000_000n;
  let wall = 3000;
  t.mock.method(Date, "now", () => wall);
  const waits = [];
  t.mock.method(require("node:timers/promises"), "setTimeout", async ms => {
    waits.push(ms);
    if (waits.length === 1) wall += ms;
  });
  fs.writeFileSync(kept(A), "aa");
  io.promises.stat = async (name, options) => {
    if (hashes.length === 1 && !waits.length) {
      wall = 1000;
      fs.writeFileSync(kept(A), "bb");
    }
    return { ...(await fs.promises.stat(name, options)), ctimeNs: tick, mtimeNs: tick };
  };
  assert.equal(await file.getFileHash(A), sha256("bb"));
  assert.deepEqual(hashes, [A, A]);
  wall = 1000;
  await assert.rejects(file.getFileHash(A), file.FileContentError);
  assert.deepEqual(waits, [1001, 1001, 1001]);
  assert.deepEqual(hashes, [A, A]);
});

test("without recorded hashes (an older server, or files from before), files are used as before", async t => {
  const { file, dataStore, stored, downloads, kept } = fileCache();
  t.after(() => fs.rmSync(dataStore, { recursive: true, force: true }));
  stored[A] = "x\n";
  await file.ensureFiles([A]);
  fs.writeFileSync(kept(A), "y\n");
  await file.ensureFiles([A], { [B]: sha256("unrelated") });
  assert.deepEqual(downloads, [A]);
  assert.equal(fs.readFileSync(kept(A), "utf8"), "y\n");
});

test("a retried storage download hashes only the complete successful stream", async t => {
  const { Readable } = require("node:stream");
  const dataStore = fs.mkdtempSync(path.join(os.tmpdir(), "llmoj-transfer-"));
  t.after(() => fs.rmSync(dataStore, { recursive: true, force: true }));
  let tries = 0;
  const request = async () => {
    const mine = ++tries;
    async function* chunks() {
      yield Buffer.from(mine === 1 ? "partial" : "final");
      if (mine === 1) throw Error("interrupted");
      yield Buffer.from(" data");
    }
    return { data: Readable.from(chunks()) };
  };
  const { download } = load("utils.ts", {
    "./aiStorage":load("aiStorage.ts",{}),
    axios: { __esModule: true, default: request },
    "./config": { __esModule: true, default: { downloadRetry: 2, downloadTimeout: 1000 } },
    "./safeFile": {}, "./fsNative": {}
  });
  const destination = path.join(dataStore, "download");
  assert.equal(await download("http://storage.invalid/file", destination, "fixture", true), sha256("final data"));
  assert.equal(fs.readFileSync(destination, "utf8"), "final data");
  assert.equal(tries, 2);
});

test("the judge program digest covers its source files, not its tests, and is the same for the same sources", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "llmoj-judge-program-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { judgeProgramDigest, JUDGE_PROGRAM_SOURCES } = load("runtimeIdentity.ts", {
    "./config": { __esModule: true, default: { sandbox: { rootfsId: "f".repeat(64) } } },
    "./systemInfo": { __esModule: true, default: async () => ({}) }
  });
  const write = (file, content) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), content);
  };
  write("apps/judge/index.mjs", "start");
  write("apps/judge/src/rpc.ts", "rpc");
  write("apps/judge/src/task/submission/index.ts", "judge");
  const first = judgeProgramDigest(root);
  assert.match(first, /^[0-9a-f]{64}$/);
  assert.equal(judgeProgramDigest(root), first);

  write("apps/judge/src/rpc.test.cjs", "a test");
  write("apps/judge/native/builtin_checkers/smoke-test.mjs", "a smoke test");
  write("apps/judge/vendor/testlib/README.md", "not compiled");
  write("apps/judge/dist/build.js", "build output");
  assert.equal(judgeProgramDigest(root), first, "tests and other files don't count");

  write("apps/judge/src/task/submission/index.ts", "judge differently");
  const changed = judgeProgramDigest(root);
  assert.notEqual(changed, first);
  write("apps/judge/vendor/testlib/testlib.h", "#pragma once");
  assert.notEqual(judgeProgramDigest(root), changed, "the bundled testlib header counts");

  // A file moved to another name is a different program
  fs.renameSync(path.join(root, "apps/judge/src/rpc.ts"), path.join(root, "apps/judge/src/rpc2.ts"));
  assert.notEqual(judgeProgramDigest(root), changed);
  assert(JUDGE_PROGRAM_SOURCES.includes("packages/simple-sandbox/native"));

  // This repository's judge
  assert.match(judgeProgramDigest(), /^[0-9a-f]{64}$/);
});

test("the announced runtime names the judge program, the sandbox image, Node.js and the machine", async () => {
  const { default: getRuntimeInfo, judgeProgramDigest } = load("runtimeIdentity.ts", {
    "./config": { __esModule: true, default: { sandbox: { rootfsId: "f".repeat(64) } } },
    "./systemInfo": {
      __esModule: true,
      default: async () => ({ os: "Ubuntu 26.04", kernel: "Linux 7.0.0", arch: "x64", cpu: { model: "Intel i7" } })
    }
  });
  const runtime = await getRuntimeInfo();
  assert.deepEqual(runtime, {
    judgeProgram: judgeProgramDigest(),
    sandboxImage: "f".repeat(64),
    node: process.version,
    os: "Ubuntu 26.04",
    kernel: "Linux 7.0.0",
    arch: "x64",
    cpu: "Intel i7"
  });
  assert.equal(await getRuntimeInfo(), runtime, "computed once");
});

test("a file changed while another downloads is repaired before hydration completes",async t=>{
  const {file,dataStore,stored,downloads,kept}=fileCache();
  t.after(()=>fs.rmSync(dataStore,{recursive:true,force:true}));
  stored[A]="good";
  fs.writeFileSync(kept(A),stored[A]);
  Object.defineProperty(stored,B,{get(){
    fs.writeFileSync(kept(A),"evil");
    return "second";
  }});
  await file.withTaskFiles(()=>file.ensureFiles([A,B],{[A]:sha256("good"),[B]:sha256("second")}));
  assert.equal(fs.readFileSync(kept(A),"utf8"),stored[A]);
  assert.deepEqual(downloads,[B,A]);
});

test("two testcases sharing a UUID verify identity and repair a replacement between uses",async t=>{
  const {file,dataStore,stored,downloads,kept}=fileCache();
  t.after(()=>fs.rmSync(dataStore,{recursive:true,force:true}));
  stored[A]="good";
  const digest=sha256(stored[A]);
  await file.withTaskFiles(async()=>{
    await file.ensureFiles([A],{[A]:digest});
    assert.equal(await file.getFileHash(A),digest);
    fs.writeFileSync(kept(B),"evil");
    fs.renameSync(kept(B),kept(A));
    assert.equal(await file.getFileHash(A),digest);
    assert.equal(fs.readFileSync(kept(A),"utf8"),stored[A]);
    assert.deepEqual(downloads,[A,A]);
  });
});

test("independent stat and digest limits span assignments and unchanged UUIDs share one digest", async t => {
  const { file, dataStore, io, kept, hashes } = fileCache();
  t.after(() => fs.rmSync(dataStore, { recursive: true, force: true }));
  const names = Array.from({length: 96}, () => crypto.randomUUID());
  const expected = Object.fromEntries(names.map(name => [name, sha256(name)]));
  const stats = [];
  let metadata = 0, reading = 0, peakStats = 0, peakDigests = 0;
  for (const name of names) fs.writeFileSync(kept(name), name);
  io.promises.stat = async (filename, options) => {
    stats.push(path.basename(filename));
    peakStats = Math.max(peakStats, ++metadata);
    try {
      const info = await fs.promises.stat(filename, options);
      return { ...info, ctimeNs: 1n };
    } finally { metadata--; }
  };
  const read = io.createReadStream;
  io.createReadStream = (...args) => {
    peakDigests = Math.max(peakDigests, ++reading);
    const stream = read(...args);
    stream.once("end", () => reading--);
    return stream;
  };
  const run = list => file.withTaskFiles(async () => {
    await file.ensureFiles([...list, ...list], expected);
    await file.ensureFiles(list, expected);
    for (const name of list) assert.equal(await file.getFileHash(name), expected[name]);
  });
  await Promise.all([run(names.slice(0, 48)), run(names.slice(48))]);
  assert.equal(hashes.length, names.length);
  assert.ok(peakStats > 2 && peakStats <= 16, peakStats);
  assert.ok(peakDigests > 1 && peakDigests <= 4, peakDigests);
  stats.length = 0;
  await run(names);
  assert.equal(hashes.length, names.length);
  // Initial check, two completed hydrations, and one testcase reuse.
  assert.deepEqual(stats.sort(), names.flatMap(name=>Array(4).fill(name)).sort());
  fs.writeFileSync(kept(names[0]), "edited");
  assert.equal(await file.getFileHash(names[0]), sha256("edited"));
});

test("a concurrent waiter checks its own expected hash when joining another task's transfer", async t => {
  const { file, dataStore, stored, downloads } = fileCache();
  t.after(() => fs.rmSync(dataStore, { recursive: true, force: true }));
  stored[A] = "actual";
  const first = file.ensureFiles([A]);
  const second = file.ensureFiles([A], { [A]: sha256("other") });
  await Promise.all([first, assert.rejects(second, file.FileContentError)]);
  assert.deepEqual(downloads, [A]);
});
