const { test } = require("node:test");
const assert = require("node:assert/strict");
const { exercisePromotion, transferFixture } = require("./ai-transfer.fixture.cjs");

test("remote case promotion and rollback preserve the G publication contract", async t => {
  await exercisePromotion(t);
});

test("an upload changed between stat and copy trips the ETag precondition", async t => {
  const saved = process.env.LLMOJ_AI_REMOTE_PROMOTION;
  t.after(() => {
    if (saved === undefined) delete process.env.LLMOJ_AI_REMOTE_PROMOTION;
    else process.env.LLMOJ_AI_REMOTE_PROMOTION = saved;
  });
  process.env.LLMOJ_AI_REMOTE_PROMOTION = "1";
  const f = await transferFixture();
  t.after(() => f.dispose());
  await f.collect();
  const compose = f.mock.composeObject;
  f.mock.composeObject = async (destination, sources) => {
    if (sources[0].Object === f.object("1.in")) await f.replace("1.in", Buffer.alloc(32, 44));
    return await compose(destination, sources);
  };
  await assert.rejects(f.stage(), /FILE_CHANGED_DURING_UPLOAD/);
  assert.equal(f.owned.length, 0);
  assert.equal(f.registry.length, 0);
  assert.equal(f.links.length, 0);
  assert.equal(f.objects.size, 10, "the ten original uploads remain owned by their execution");
  for (const name of f.objects.keys()) assert(name.startsWith("temporary/ai-execution/"));
});

test("local generation uses the original file path even with promotion enabled", async t => {
  const saved = process.env.LLMOJ_AI_REMOTE_PROMOTION;
  process.env.LLMOJ_AI_REMOTE_PROMOTION = "1";
  t.after(() => {
    if (saved === undefined) delete process.env.LLMOJ_AI_REMOTE_PROMOTION;
    else process.env.LLMOJ_AI_REMOTE_PROMOTION = saved;
  });
  const f = await transferFixture({ remote: false });
  t.after(() => f.dispose());
  await f.collect();
  await f.stage();
  await f.finish();
  assert.equal(f.links.length, 10);
  assert.deepEqual(f.traffic, { judgeUpload: 0, collection: 0, backendUpload: 320, readback: 320, copy: 0 });
});
