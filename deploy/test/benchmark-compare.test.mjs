import assert from 'node:assert/strict';
import test from 'node:test';
import { compareLive, submitFixture } from '../benchmark/compare.mjs';
import { summarizeEndpoints } from '../benchmark/metrics.mjs';
import { seedManifest, seedPlan } from '../benchmark/seed.mjs';

function series(start, low, high, oldest) {
  const histogram = (group, count, fast) => {
    const label = 'priority_type="' + group + '"';
    return ['count{' + label + '} ' + count, 'bucket{' + label + ',le="0.01"} ' + fast,
      'bucket{' + label + ',le="0.5"} ' + count, 'bucket{' + label + ',le="+Inf"} ' + count]
      .map(line => 'libreoj_judge_task_queue_time_seconds_' + line);
  };
  return ['process_start_time_seconds ' + start, 'process_resident_memory_bytes 12345',
    'libreoj_judge_oldest_queued_job_seconds ' + oldest, ...histogram('0', high, high),
    ...histogram('4', low, Math.floor(low / 2))].join('\n');
}

test('cluster aggregation sums per-class histogram deltas and RSS, checks worker identity and takes maximum age', () => {
  const before = [series(1, 8, 0, 2), series(2, 0, 0, 3)];
  const after = [series(1, 18, 2, 5), series(2, 10, 4, 1)];
  const result = summarizeEndpoints(before, after, []);
  assert.deepEqual(result.queueWaitByClass, {
    0: { waits: 6, p50BucketUpperSeconds: 0.01, p95BucketUpperSeconds: 0.01 },
    4: { waits: 20, p50BucketUpperSeconds: 0.01, p95BucketUpperSeconds: 0.5 }
  });
  assert.deepEqual(result.judgeQueue.oldestQueuedSeconds, { before: 3, after: 5 });
  assert.equal(result.processRssBytes.after, 24690);
  assert.throws(() => summarizeEndpoints(before, after.reverse(), []), /changed/);
  assert.throws(() => summarizeEndpoints(before, [series(1, 7, 0, 2), before[1]], []), /reset/);
});

function setup() {
  const plan = { rate: 20, seconds: 10, warmup: 2, submissions: 1 };
  const inputs = {};
  const calls = [];
  for (const [i, key] of ['baseline', 'candidate'].entries()) {
    plan[key] = { commit: String(i).repeat(40), cpuLimit: 2, manifest: key, problemId: 99,
      metricsUrls: ['http://127.0.0.1:' + (23401 + i * 2)] };
    inputs[key] = seedManifest(seedPlan({ seed: 7, scale: .01 }), { hostname: '127.0.0.1', port: 23400 + i * 2 }, 'private');
  }
  const io = {
    readFile: name => inputs[name],
    async load(options, manifest, profile, hooks) {
      calls.push([manifest.apiUrl, options.seconds, options.seed, !!hooks?.duringWindow]);
      return { pages: { p95Ms: 23 }, requests: { p95Ms: 11 }, arrival: {}, workload: { plannedMix: profile.pages.length },
        metrics: summarizeEndpoints([series(1, 0, 0, 0)], [series(1, 2, 1, 0)], []), judging: { accepted: 1 } };
    }
  };
  return { plan, io, calls, inputs };
}

test('identical page mix and seed, warmup excluded, no fixture passwords in output', async () => {
  const { plan, io, calls } = setup();
  const report = await compareLive(plan, 7, io);
  assert.deepEqual(calls.map(row => row.slice(1)), [[2,7,false],[10,7,true],[2,7,false],[10,7,true]]);
  assert.equal(report.baseline.webRequestP95Ms, 11);
  assert.equal(report.candidate.pageP95Ms, 23);
  assert.equal(JSON.stringify(report).includes('private'), false);
});

test('mismatched or unsafe plans stop before either workload starts', async () => {
  for (const mutate of [f => f.inputs.candidate.seed++, f => f.plan.baseline.cpuLimit++, f => f.inputs.candidate.counts.users++,
    f => f.plan.candidate.metricsUrls.push('http://127.0.0.1:4555'), f => f.inputs.baseline.apiUrl = 'http://127.0.0.1:2002',
    f => f.plan.candidate.metricsUrls[0] = 'https://other.invalid:3443', f => f.plan.submissions = 101]) {
    const f = setup();
    mutate(f);
    await assert.rejects(compareLive(f.plan, 7, f.io));
    assert.equal(f.calls.length, 0);
  }
});

test('controlled submissions require an explicitly named private sum problem and a matching terminal result', async () => {
  let status = 'Accepted', isPublic = true, submitted = 0;
  async function api(route, body, options) {
    assert.equal(options.token, 'fixture');
    if (route === 'problem/getProblem') return { meta: { isPublic, id: 99 },
      localizedContentsOfLocale: { title: 'LLMOJ qualification sum' }, samples: [{ inputData: '1 2\n', outputData: '3\n' }] };
    if (route === 'proofOfWork/issueChallenge')
      return { id: 'fixture', difficulty: 1, expiresAt: Date.now() + 5000, randomData: 'x' };
    if (route === 'submission/submit') {
      assert.equal(body.problemId, 99);
      return { submissionId: ++submitted };
    }
    assert.equal(body.submissionId, String(submitted));
    return { meta: { status, score: 100 } };
  }
  const run = () => submitFixture(api, 'fixture', 99, 1, 1);
  await assert.rejects(run());
  assert.equal(submitted, 0);
  isPublic = false;
  assert.equal((await run()).accepted, 1);
  status = 'WrongAnswer';
  await assert.rejects(run());
});
