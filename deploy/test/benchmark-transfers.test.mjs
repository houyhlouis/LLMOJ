import assert from 'node:assert/strict';
import test from 'node:test';
import { measureTransfers } from '../benchmark/transfers.mjs';

test('four qualifications and the final activation share one transfer, also during contestant scoring', async () => {
  const old = process.env.HYHOJ_AI_SAMPLE_INPUTS_DIR;
  const { rows } = await measureTransfers({ trials: 1, pairs: 5, sideBytes: 1024 });
  assert.equal(process.env.HYHOJ_AI_SAMPLE_INPUTS_DIR, old);
  assert.equal(rows.length, 20);
  for (const row of rows) {
    const bytes = row.bytes;
    assert.equal(row.contestantPasses > 0, row.loaded);
    assert.equal(bytes.sampleToJudge + bytes.sampleToBackend, row.strategy === 'refetch' ? 10240 : row.warm ? 0 : 2048);
    assert.equal(bytes.readback, 10240);
    assert.equal(bytes.collection + bytes.backendUpload,
      row.strategy === 'promote' ? 0 : row.runner === 'remote' ? 20480 : 10240);
    assert.ok(row.time.p95Ms >= row.publication.p50Ms);
  }
});
