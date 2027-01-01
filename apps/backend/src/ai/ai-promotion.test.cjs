const { test } = require("node:test");
const assert = require("node:assert/strict");
const { exercisePromotion, transferFixture } = require("./ai-transfer.fixture.cjs");

test("a 30,000,001 digit input survives signed transfer, promotion and installation while output limits stay unchanged",async t=>{
  const {deliveryFixture}=require("./ai-transfer.fixture.cjs");
  const {parseAiCorpus,generatedFileLimit,AI_INPUT_BYTES}=require("@libreoj/judge-protocol");
  const input=Buffer.alloc(30000002,48);
  input[0]=49;
  input[input.length-1]=10;
  const f=await deliveryFixture({large:input});
  t.after(()=>f.dispose());
  await f.send();
  assert.equal(f.execution.uploads.length,2);
  const result=await f.receive();
  const cases=parseAiCorpus(result.corpus,5);
  assert.equal(cases[0].input.size,30000002);
  assert.equal(generatedFileLimit("1.out"),16*1024*1024);
  assert.equal(generatedFileLimit("make.cpp"),16*1024*1024);
  const bad=structuredClone(cases);
  bad[0].input.size=AI_INPUT_BYTES+1;
  assert.equal(parseAiCorpus(bad,5),null);
  bad[0].input.size=input.length;
  bad[0].output.size=input.length;
  assert.equal(parseAiCorpus(bad,5),null);
  await f.publish();
  await f.finish();
  assert.equal(f.registry.length,10);
  assert.equal(f.totals().copy.bytes,input.length);
});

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

test("a single bound bundle authenticates all files before collection and rejects pollution, truncation and foreign attempts",async t=>{
  const {deliveryFixture}=require("./ai-transfer.fixture.cjs");
  const {AI_BUNDLE}=require("@libreoj/judge-protocol");
  const f=await deliveryFixture();
  t.after(()=>f.dispose());
  await f.send();
  const buffer=await f.read(f.object(AI_BUNDLE));
  assert.equal(f.execution.uploads.length,1);
  const manifest=JSON.parse(buffer.subarray(320));
  assert.equal(manifest.jobId,f.job.id);
  assert.equal(manifest.taskId,f.execution.taskId);
  assert.equal(manifest.operationKey,f.execution.operationKey);
  assert.equal(manifest.attemptId,f.execution.result.result.execution.attemptId);
  assert.deepEqual(manifest.members.map(row=>row.role), Array.from({length:5},()=>["input","output"]).flat());
  const changed=Buffer.from(buffer);changed[319]^=1;
  const altered=Buffer.from(buffer);altered[330]^=1;
  for(const bad of [changed,altered,buffer.subarray(0,buffer.length-1),Buffer.concat([buffer,Buffer.alloc(1)])]){
    await f.replace(AI_BUNDLE,bad);
    await assert.rejects(f.receive(),/INVALID_SANDBOX_FILE|FILE_SIZE_LIMIT/);
    assert.equal(f.registry.length,0);
    assert.equal(f.owned.length,0);
    assert.equal(require("node:fs").existsSync(f.directory),false);
  }
  await f.replace(AI_BUNDLE,buffer);
  const descriptor=f.execution.result.bundle;
  for (const field of ["jobId","operationKey","taskId","attemptId"]){
    f.execution.result.bundle={...descriptor,[field]:require("node:crypto").randomUUID()};
    await assert.rejects(f.receive(),field==="attemptId"?/INVALID_SANDBOX_RESPONSE/:/INVALID_SANDBOX_FILE/);
  }
  f.execution.result.bundle=descriptor;
  const result=await f.receive();
  assert.deepEqual(result.files,[...f.contents.keys()]);
  await f.publish();
  await f.finish();
  assert.equal(f.registry.length,10);
});

test("separate large members copy by default, unsupported copy falls back and every failed destination can be retried",async t=>{
  const {deliveryFixture}=require("./ai-transfer.fixture.cjs");
  const f=await deliveryFixture({large:true});
  t.after(()=>f.dispose());
  await f.send();
  assert.equal(f.execution.uploads.length,2);
  await f.receive();
  assert.equal(f.sources.filter(source=>typeof source.data!=="string").length,1);
  const compose=f.mock.composeObject;
  f.mock.composeObject=async(...args)=>{
    await compose(...args);
    throw Object.assign(new Error("interrupted"),{code:"Interrupted"});
  };
  await assert.rejects(f.publish(),/interrupted/);
  assert.equal(f.registry.length,0);
  assert.equal(f.owned.length,0);
  assert.deepEqual([...f.objects.keys()].filter(name=>!name.startsWith("temporary/")),[]);
  f.mock.composeObject=async()=>{throw Object.assign(new Error("unavailable"),{code:"NotImplemented"});};
  await f.publish();
  await f.finish();
  assert.equal(f.registry.length,10);
  assert.equal(f.totals().copy.requests,2);
  assert.equal(f.totals().copy.bytes,0);
  assert.ok(f.totals().readback.bytes>=1048577+9*32);
});

test("storage receipts group physical delivery attempts, repeated snapshots and publication under one operation",async t=>{
  const {deliveryFixture}=require("./ai-transfer.fixture.cjs");
  const f=await deliveryFixture({large:true,mode:"failover"});
  t.after(()=>f.dispose());
  await f.send();
  await f.receive();
  await f.publish();
  await f.finish();
  const totals=f.totals();
  const payload=Buffer.byteLength(JSON.stringify(f.request));
  const bundle=f.execution.result.bundle.size;
  const large=1048577;
  assert.deepEqual(totals,{
    upload:{requests:1+4+9,bytes:payload+2*(large+bundle)+9*32},
    download:{requests:3,bytes:2*payload+bundle},
    copy:{requests:1,bytes:large},
    readback:{requests:10,bytes:large+9*32}
  });
  assert.equal(new Set(f.receipts.map(row=>row.operationId)).size,1);
  const worker=f.receipts.filter(row=>row.summary.phase==="worker");
  assert.equal(worker.length,2);
  assert.notEqual(worker[0].attemptId,worker[1].attemptId);
});
