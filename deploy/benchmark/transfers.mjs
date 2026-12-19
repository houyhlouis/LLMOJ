// An attempt has four qualifications and one final run. The old sample policy
// is reproduced by releasing the snapshot after each operation. Stage G always
// does a real activation against the fixture's SQL and object-store adapters.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';

const require = createRequire(import.meta.url);
const { transferFixture } = require('../../apps/backend/src/ai/ai-transfer.fixture.cjs');
const { acquireSamples, releaseSamples } = require('../../apps/backend/src/ai/ai-sample-snapshot.ts');
const { acquireSampleSnapshot, discardSampleSnapshots } = require('../../apps/judge/src/aiSamples.ts');
const { ExecutionScheduler } = require('../../apps/judge/src/executionScheduler.ts');
const { scoreContest } = require('../../apps/backend/src/contest/contest-scoring.ts');
const digest = data => createHash('sha256').update(data).digest('hex');
const pct = (xs, fraction) => [...xs].sort((a, b) => a - b)[Math.ceil(xs.length * fraction) - 1];
const times = xs => ({ p50Ms: pct(xs, .5), p95Ms: pct(xs, .95) });
const attempts = 5;
const submissions = Array.from({ length: 128 }, (_, i) => ({
  id: i + 1, submitterId: 1 + i % 64, contestProblemId: 1, submitTime: new Date(i * 1000),
  status: 'PartiallyCorrect', score: 50, problemDataVersionId: 1,
  subtasks: [0, 1].map(n => ({ score: Math.floor(i / 64) === n ? 50 : 0, fullScore: 50 }))
}));

async function attempt(root, { remote, strategy, warm, loaded, pairs, sideBytes }) {
  const promoted = strategy === 'promote';
  process.env.LLMOJ_AI_REMOTE_PROMOTION = promoted ? '1' : '0';
  const f = await transferFixture({ remote, pairs, bytes: sideBytes });
  const files = ['1.in', '1.out'].map((filename, n) => ({ filename, uuid: randomUUID(), data: Buffer.alloc(sideBytes, n) }));
  const hashes = Object.fromEntries(files.map(({ uuid, data }) => [uuid, digest(data)]));
  let sampleBytes = 0;
  const store = {
    async getContentHashes() { return hashes; },
    async getFileSizes(ids) { return ids.map(id => files.find(file => file.uuid === id).data.length); },
    async downloadFileToPath(uuid, target, limit) {
      const { data } = files.find(file => file.uuid === uuid);
      assert(data.length <= limit);
      await fs.writeFile(target, data);
      sampleBytes += data.length;
      return data.length;
    }
  };
  const operation = async () => {
    const lease = await acquireSamples(f.job, [{ inputFile: '1.in', outputFile: '1.out' }], files, store, remote, async () => {});
    try {
      if (remote) {
        const held = await acquireSampleSnapshot(root, f.job.id, lease.snapshot, async directory => {
          const ids = [];
          for (const { filename, uuid, data } of files) {
            await store.downloadFileToPath(uuid, path.join(directory, filename), sideBytes);
            ids.push(filename + ':' + digest(data));
          }
          return ids;
        }, () => {});
        await held.release(strategy === 'refetch');
      }
    } finally {
      await lease.release();
      if (strategy === 'refetch') await releaseSamples(f.job);
    }
  };
  const scheduler = new ExecutionScheduler(2, 512);
  let passes = 0, done = false;
  const contender = async () => {
    while (loaded && !done) {
      const release = await scheduler.acquire();
      try {
        const scores = scoreContest('strictioi', new Date(0), [{ id: 1, weight: 1 }], submissions);
        assert.equal(scores.length, 64);
        assert.equal(scores[63].score, 100);
        passes++;
        await nextTurn();
      } finally { release(); }
    }
  };
  try {
    if (warm) await operation();
    sampleBytes = 0;
    const release = await scheduler.acquire({ ai: true });
    const start = performance.now();
    const ordinary = contender();
    let publication, end;
    try {
      for (let i = 0; i < attempts; i++) await operation();
      publication = performance.now();
      await f.collect();
      await f.stage();
      await f.finish();
      end = performance.now();
    } finally {
      done = true;
      release();
      await ordinary;
    }
    assert.equal(f.registry.length, pairs * 2);
    assert.equal(f.links.length, pairs * 2);
    assert.equal(f.manifests[0].state, 'approved');
    assert.equal(passes > 0, loaded);
    const total = pairs * 2 * sideBytes;
    const expected = strategy === 'refetch' ? attempts : warm ? 0 : 1;
    assert.equal(sampleBytes, expected * 2 * sideBytes);
    assert.deepEqual(f.traffic, { judgeUpload: remote ? total : 0, collection: remote && !promoted ? total : 0,
      backendUpload: promoted ? 0 : total, readback: total, copy: promoted ? total : 0 });
    return { elapsed: end - start, publication: end - publication, passes, traffic: {
      sampleToBackend: remote ? 0 : sampleBytes, sampleToJudge: remote ? sampleBytes : 0, ...f.traffic } };
  } finally {
    await Promise.all([releaseSamples(f.job), discardSampleSnapshots(f.job.id), f.dispose()]);
  }
}

export async function measureTransfers({ trials = 20, pairs = 20, sideBytes = 16384 } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'llmoj-transfer-measure-'));
  const previous = { HYHOJ_AI_SAMPLE_INPUTS_DIR: process.env.HYHOJ_AI_SAMPLE_INPUTS_DIR,
    LLMOJ_AI_REMOTE_PROMOTION: process.env.LLMOJ_AI_REMOTE_PROMOTION };
  process.env.HYHOJ_AI_SAMPLE_INPUTS_DIR = root;
  const rows = [];
  try {
    for (const remote of [false, true]) for (const warm of [false, true]) for (const loaded of [false, true]) {
      const policies = remote ? ['refetch', 'reuse', 'promote'] : ['refetch', 'reuse'];
      const runs = new Map(policies.map(policy => [policy, []]));
      // Rotate policy order across trials to share process warm-up.
      for (let trial = 0; trial < trials; trial++) for (let i = 0; i < policies.length; i++) {
        const strategy = policies[(trial + i) % policies.length];
        runs.get(strategy).push(await attempt(root, { remote, strategy, warm, loaded, pairs, sideBytes }));
      }
      for (const [strategy, samples] of runs) {
        for (const run of samples) assert.deepEqual(run.traffic, samples[0].traffic);
        rows.push({ runner: remote ? 'remote' : 'local', strategy, warm, loaded,
          bytes: samples[0].traffic, time: times(samples.map(s => s.elapsed)),
          publication: times(samples.map(s => s.publication)), contestantPasses: samples.reduce((n, s) => n + s.passes, 0) });
      }
    }
    return { trials, pairs, sideBytes, sampleOperations: attempts, rows,
      scope: 'One sample pair. Warm primes it before measurement. Timing includes acquisition through activation. ' +
        'Judge output prepared before timing. File-backed samples, memory object store and SQL double. ' +
        'Loaded runs share two execution slots with Strict IOI scoring. No compiler, network or storage latency claim.' };
  } finally {
    for (const [name, value] of Object.entries(previous))
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    await fs.rm(root, { recursive: true, force: true });
  }
}

if (import.meta.main) console.log(JSON.stringify(await measureTransfers()));
