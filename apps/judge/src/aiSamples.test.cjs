const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createHash, randomUUID } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const ts = require("typescript");

const source = ts.transpileModule(fs.readFileSync(path.join(__dirname, "aiSamples.ts"), "utf8"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true }
}).outputText;
const loaded = { exports: {} };
new Function("require", "module", "exports", source)(require, loaded, loaded.exports);
const { acquireSampleSnapshot, discardSampleSnapshots, pruneSampleSnapshots, sampleBytes, checkSnapshot } =
  loaded.exports;
const digest = bytes => createHash("sha256").update(bytes).digest("hex");

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-samples-"));
  const job = randomUUID(),
    data = { "1.in": "5\n", "1.out": "10\n" };
  const binding = {
    id: randomUUID(),
    hashes: Object.fromEntries(Object.entries(data).map(([name, value]) => [name, digest(value)]))
  };
  const creates = [];
  t.after(async () => {
    await discardSampleSnapshots(job);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const create = async directory => {
    creates.push(directory);
    await new Promise(resolve => setImmediate(resolve));
    return Object.entries(data).map(([name, value]) => {
      fs.writeFileSync(path.join(directory, name), value, { mode: 0o400, flag: "wx" });
      return name + ":" + digest(value);
    });
  };
  return {
    root,
    job,
    binding,
    data,
    creates,
    acquire: (identity = binding, check = () => {}) => acquireSampleSnapshot(root, job, identity, create, check)
  };
}

test("one immutable snapshot serves simultaneous operations, retirement waits for the last lease", async t => {
  const f = fixture(t);
  const [a, b] = await Promise.all([f.acquire(), f.acquire()]);
  assert.equal(a.directory, b.directory);
  assert.equal(f.creates.length, 1);
  assert.deepEqual(fs.readdirSync(a.directory).sort(), ["1.in", "1.out"]);
  await a.release(true);
  await a.release(true);
  await pruneSampleSnapshots(f.root, Date.now() + 2 * 86400000);
  assert.equal(fs.readFileSync(path.join(b.directory, "1.in"), "utf8"), "5\n");
  await b.release();
  assert(!fs.existsSync(b.directory));
  const retry = await f.acquire();
  assert.notEqual(retry.directory, a.directory);
  await retry.release(true);
});

test("changing claim or expected bytes creates a separate snapshot and a digest mismatch removes partials", async t => {
  const f = fixture(t);
  const a = await f.acquire();
  const b = await f.acquire({ ...f.binding, id: randomUUID() });
  assert.notEqual(a.directory, b.directory);
  await b.release(true);
  const changed = { ...f.binding, hashes: { ...f.binding.hashes, "1.in": digest("6\n") } };
  await assert.rejects(f.acquire(changed), /digest mismatch/);
  assert(!fs.existsSync(f.creates.at(-1)));
  assert.equal(fs.readFileSync(path.join(a.directory, "1.in"), "utf8"), "5\n");
  f.data["1.in"] = "6\n";
  const c = await f.acquire(changed);
  assert.notEqual(c.directory, a.directory);
  assert.equal(fs.readFileSync(path.join(c.directory, "1.in"), "utf8"), "6\n");
  await c.release(true);
  await a.release(true);
});

test("same-size warm damage and a substituted symlink are refused before reuse", async t => {
  const f = fixture(t);
  const a = await f.acquire();
  await a.release();
  const name = path.join(a.directory, "1.in");
  fs.chmodSync(name, 0o600);
  fs.writeFileSync(name, "6\n");
  await assert.rejects(f.acquire(), /digest mismatch/);
  assert(!fs.existsSync(a.directory));
  const b = await f.acquire();
  await b.release();
  const external = path.join(f.root, "external");
  fs.writeFileSync(external, "5\n");
  fs.unlinkSync(path.join(b.directory, "1.in"));
  fs.symlinkSync(external, path.join(b.directory, "1.in"));
  await assert.rejects(f.acquire(), { code: "ELOOP" });
  assert(!fs.existsSync(b.directory));
  assert.equal(fs.readFileSync(external, "utf8"), "5\n");
});

test("crash cleanup removes only old owned directories, leaves active and unrelated work", async t => {
  const f = fixture(t);
  const a = await f.acquire();
  const base = path.dirname(a.directory),
    crash = path.join(base, randomUUID()),
    unrelated = path.join(base, "other");
  for (const dir of [crash, unrelated]) {
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "partial"), "partial");
    fs.utimesSync(dir, new Date(0), new Date(0));
  }
  await pruneSampleSnapshots(f.root);
  assert(!fs.existsSync(crash));
  assert(fs.existsSync(a.directory));
  assert(fs.existsSync(unrelated));
  await a.release();
  await pruneSampleSnapshots(f.root, Date.now() + 2 * 86400000);
  assert(!fs.existsSync(a.directory));
  assert(fs.existsSync(unrelated));
});

test("sample quotas count every side and reject invalid or unbound paths", t => {
  const f = fixture(t);
  const side = 256 * 1024 ** 2;
  let total = 0;
  for (let i = 0; i < 32; i++) total = sampleBytes(total, side);
  assert.equal(total, 8 * 1024 ** 3);
  assert.throws(() => sampleBytes(total, 1), /8 GiB/);
  assert.throws(() => sampleBytes(0, side + 1), /256 MiB/);
  assert.throws(() => checkSnapshot(f.binding, ["../1.in", "1.out"]), /Invalid sample snapshot/);
  assert.throws(() => checkSnapshot({ ...f.binding, id: "../swapped" }, ["1.in", "1.out"]), /Invalid sample snapshot/);
});
