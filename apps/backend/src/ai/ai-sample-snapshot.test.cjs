const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { hash } = require("../problem/archive-plan-harness.cjs");
const { acquireSamples, localSampleName, releaseSamples, pruneSampleInputs } = require("./ai-sample-snapshot.ts");
const { aiOperationKey } = require("./ai-operation.ts");

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ai-sample-"));
  const previous = process.env.HYHOJ_AI_SAMPLE_INPUTS_DIR;
  process.env.HYHOJ_AI_SAMPLE_INPUTS_DIR = root;
  t.after(async () => {
    if (previous === undefined) delete process.env.HYHOJ_AI_SAMPLE_INPUTS_DIR;
    else process.env.HYHOJ_AI_SAMPLE_INPUTS_DIR = previous;
    await fs.rm(root, { recursive: true, force: true });
  });
  const job = { id: randomUUID(), runToken: randomUUID(), state: {}, input: { features: { dispatch: 1 } } };
  const pairs = [{ inputFile: "private.in", outputFile: "private.out" }];
  const registered = [
    { filename: "private.in", uuid: randomUUID() },
    { filename: "private.out", uuid: randomUUID() }
  ];
  const data = new Map([
    [registered[0].uuid, "12\n"],
    [registered[1].uuid, "24\n"]
  ]);
  const downloads = [],
    reads = [],
    checks = [];
  const store = {
    async getFileSizes(uuids) {
      return uuids.map(id => Buffer.byteLength(data.get(id)));
    },
    async getContentHashes(uuids) {
      return Object.fromEntries(uuids.map(id => [id, hash(data.get(id))]));
    },
    async downloadFileToPath(id, filename, maximum) {
      downloads.push(id);
      assert(maximum <= 256 * 1024 ** 2);
      await fs.writeFile(filename, data.get(id), { flag: "wx" });
      return Buffer.byteLength(data.get(id));
    },
    async hashStoredObject(id) {
      reads.push(id);
      return { size: data.get(id).length, sha256: hash(data.get(id)) };
    }
  };
  const directory = path.join(root, job.id);
  const resolve = (snapshot, name) => path.join(directory, localSampleName(snapshot, name));
  const check = async () => {
    checks.push(job.runToken);
  };
  const acquire = (options = {}) =>
    acquireSamples(
      options.job || job,
      options.pairs || pairs,
      registered,
      store,
      options.remote === true,
      options.check || check,
      options.inline
    );
  return { acquire, store, job, registered, pairs, data, downloads, reads, checks, directory, resolve };
}

test("four concurrent qualifications and a final run share one download, leases and cleanup are isolated", async t => {
  const f = await fixture(t);
  const leases = await Promise.all(Array.from({ length: 4 }, () => f.acquire()));
  const { snapshot } = leases[0];
  assert(leases.every(l => l.snapshot === snapshot));
  assert(Object.isFrozen(snapshot) && Object.isFrozen(snapshot.hashes));
  assert.deepEqual(snapshot.hashes, { "1.in": hash("12\n"), "1.out": hash("24\n") });
  const file = f.resolve(snapshot, "1.in");
  assert.equal((await fs.stat(file)).mode & 0o777, 0o400);
  await Promise.all(leases.map(lease => lease.release()));
  assert.equal(await fs.readFile(file, "utf8"), "12\n");
  const generation = await f.acquire();
  assert.equal(generation.snapshot, snapshot);
  assert.deepEqual(
    f.downloads,
    f.registered.map(row => row.uuid)
  );
  assert.equal(f.job.state.measuredWork.objectBytes, 6);
  assert(f.checks.length >= 5, "each operation must check the job lease, even on a hit");
  const replay = path.join(f.directory, "replay.input");
  await fs.writeFile(replay, "evidence");
  const other = { ...f.job, runToken: randomUUID() };
  const replacement = await f.acquire({ job: other });
  assert.notEqual(replacement.snapshot.id, snapshot.id);
  const operation = lease => aiOperationKey(f.job.id, { sampleFiles: lease.files, sampleSnapshot: lease.snapshot });
  assert.equal(
    operation(replacement),
    operation(generation),
    "new local paths leave durable operation recovery intact"
  );
  await releaseSamples(f.job);
  assert.equal(await fs.readFile(file, "utf8"), "12\n", "the active generation still owns a lease");
  await generation.release();
  await generation.release();
  await assert.rejects(fs.stat(file), { code: "ENOENT" });
  assert.equal(await fs.readFile(f.resolve(replacement.snapshot, "1.in"), "utf8"), "12\n");
  await replacement.release();
  await releaseSamples(other);
  assert.deepEqual(await fs.readdir(f.directory), ["replay.input"]);
  assert.equal(await fs.readFile(replay, "utf8"), "evidence");
});

test("changes in registration, digest or inline set make new local and remote snapshots", async t => {
  for (const remote of [false, true]) {
    const f = await fixture(t);
    const snapshots = [];
    const claim = async inline => {
      const lease = await f.acquire({ remote, inline });
      snapshots.push(lease.snapshot);
      await lease.release();
      return lease;
    };
    const a = await claim();
    const b = await claim();
    assert.equal(a.snapshot, b.snapshot);
    f.registered[0].uuid = randomUUID();
    f.data.set(f.registered[0].uuid, "12\n");
    const c = await claim();
    assert.notEqual(
      aiOperationKey(f.job.id, { sampleFiles: a.files }),
      aiOperationKey(f.job.id, { sampleFiles: c.files })
    );
    f.data.set(f.registered[0].uuid, "13\n");
    await claim();
    await claim([{ inputData: "7", outputData: "14" }]);
    assert.equal(new Set(snapshots.map(s => s.id)).size, 4);
    assert.equal(f.downloads.length, remote ? 0 : 8);
    assert.deepEqual(f.reads, [], "modern remote files are described only by UUID and digest");
    await releaseSamples(f.job);
  }
});

test("historical hashless remote samples get one bounded content identity per claim", async t => {
  const f = await fixture(t);
  f.store.getContentHashes = async () => ({});
  for (let i = 0; i < 3; i++) {
    const lease = await f.acquire({ remote: true });
    assert.deepEqual(lease.snapshot.hashes, { "1.in": hash("12\n"), "1.out": hash("24\n") });
    await lease.release();
  }
  assert.equal(f.reads.length, 2);
  assert.equal(f.downloads.length, 0);
  await releaseSamples(f.job);
});

test("wrong hash, excessive bytes and a lost lease never seed reusable inputs", async t => {
  const f = await fixture(t);
  const original = f.store.downloadFileToPath;
  f.store.downloadFileToPath = async (id, filename) => {
    await fs.writeFile(filename, "99\n");
    return 3;
  };
  await assert.rejects(f.acquire(), /FILE_HASH_MISMATCH/);
  assert.deepEqual(await fs.readdir(f.directory), []);
  f.store.downloadFileToPath = async (...args) => {
    await original(...args);
    return 256 * 1024 ** 2 + 1;
  };
  await assert.rejects(f.acquire(), /SAMPLE_SIZE_LIMIT/);
  assert.deepEqual(await fs.readdir(f.directory), []);
  f.store.downloadFileToPath = original;
  await assert.rejects(f.acquire({ pairs: Array(1001).fill(f.pairs[0]) }), /SAMPLE_SIZE_LIMIT/);
  const getSizes = f.store.getFileSizes;
  f.store.getFileSizes = async uuids => uuids.map(() => 256 * 1024 ** 2);
  for (const remote of [true, false])
    await assert.rejects(f.acquire({ pairs: Array(17).fill(f.pairs[0]), remote }), /SAMPLE_SIZE_LIMIT/);
  f.store.getFileSizes = getSizes;
  let check = 0;
  await assert.rejects(
    f.acquire({
      check: async () => {
        if (++check === 3) throw Error("JOB_LEASE_LOST");
      }
    }),
    /JOB_LEASE_LOST/
  );
  assert.deepEqual(await fs.readdir(f.directory), []);
  const fresh = await f.acquire();
  assert.equal(await fs.readFile(f.resolve(fresh.snapshot, "1.in"), "utf8"), "12\n");
  await fresh.release();
  await releaseSamples(f.job);
});

test("after a crash only aged snapshot sides of an inactive job are scrubbed", async t => {
  const f = await fixture(t);
  const lease = await f.acquire();
  const stale = f.resolve(lease.snapshot, "1.in"),
    live = f.resolve(lease.snapshot, "1.out");
  await lease.release();
  await fs.utimes(stale, new Date(0), new Date(0));
  await fs.writeFile(path.join(f.directory, "replay.input"), "replay");
  await pruneSampleInputs(async id => id === f.job.id);
  assert.equal(await fs.readFile(stale, "utf8"), "12\n");
  await pruneSampleInputs(async () => false);
  await assert.rejects(fs.stat(stale), { code: "ENOENT" });
  assert.equal(await fs.readFile(live, "utf8"), "24\n");
  assert.equal(await fs.readFile(path.join(f.directory, "replay.input"), "utf8"), "replay");
  await releaseSamples(f.job);
});
