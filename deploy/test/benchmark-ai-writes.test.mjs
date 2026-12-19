import assert from 'node:assert/strict';
import test from 'node:test';

import { measureAiWrites } from '../benchmark/ai-writes.mjs';

test('local and remote AI counters reduce SQLite writes and keep the last generated case', async t => {
  const result = await measureAiWrites({ samples: 2 });
  assert.equal(result.engine, 'SQLite');
  assert.equal(result.events, 104);
  assert.equal(result.samples, 2);
  assert.equal(result.after.progress, result.before.progress);
  assert(result.after.progress > 80);
  for (const { before, after } of [result, result.remote]) {
    assert.equal(before.writes, 104);
    assert.equal(after.writes, 4);
    assert.equal(before.generated, 20);
    assert.equal(after.generated, before.generated);
    assert(after.bytes > 0 && after.bytes < before.bytes);
    assert(after.readBytes > 0);
    for (const trial of [before, after]) assert(trial.p95Ms >= trial.p50Ms && trial.p50Ms > 0);
  }
  assert.equal(result.before.reads, 104, 'the coordinator checks each writer against its lease');
  assert.equal(result.after.reads, 4);
  assert.equal(result.remote.before.reads, 0);
  assert.equal(result.remote.after.reads, 8, 'the queue checks the lease and the writer checks saved progress');
  t.diagnostic(JSON.stringify(result));
});

test('the AI benchmark bounds the number of matched samples', async () => {
  for (const samples of [0, 2.5, 101]) await assert.rejects(measureAiWrites({ samples }), /samples/);
});
