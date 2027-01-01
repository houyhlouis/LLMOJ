// Production collector, workflow case binding, file service and manifest, with a small SQL double.
// Pass the disposable MinIO fixture and its form poster to exercise the actual object transport.
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { Readable } = require("node:stream");
const { hash, judgeTypes } = require("../problem/archive-plan-harness.cjs");
const { AiVerificationReceiptEntity: Receipt }=require("./ai-verification-receipt.entity.ts");
const { AiExecutionEntity: Execution } = require("./ai-execution.entity.ts");
const { AiExecutionService } = require("./ai-execution.service.ts");
const { AiTestdataManifestService } = require("./ai-testdata-manifest.service.ts");
const {
  AiManifestFileEntity: Owned,
  AiTestdataManifestEntity: Manifest,
  AiCandidateScoreEntity: Score
} = require("./ai-testdata-manifest.entity.ts");
const { caseSources } = require("./ai-promotion.ts");
const { verifiedCorpus } = require("./ai-operation.ts");
const { ProblemEntity: Problem } = require("../problem/problem.entity.ts");
const { ProblemJudgeInfoEntity: Settings } = require("../problem/problem-judge-info.entity.ts");
const { ProblemFileEntity: Link } = require("../problem/problem-file.entity.ts");
const { FileEntity: File } = require("../file/file.entity.ts");
const { FileService } = require("../file/file.service.ts");

async function transferFixture({ pairs = 5, bytes = 32, remote = true, minio, post, transport=false, large=false } = {}) {
  const { config, types } = judgeTypes();
  const problem = { id: 1, type: "Traditional" },
    user = { id: 3 };
  const job = {
    id: randomUUID(),
    ownerId: user.id,
    problemId: problem.id,
    runToken: randomUUID(),
    input: { count: pairs, features: { dispatch: 1 } },
    state: { ioProfile: {} }
  };
  const initial = { ...types.type("Traditional").getDefaultJudgeInfo(), runSamples: false };
  const prefix = "ai-managed-" + randomUUID() + "-";
  const testcases = Array.from({ length: pairs }, (_, i) => ({
    inputFile: prefix + (i + 1) + ".in",
    outputFile: prefix + (i + 1) + ".out"
  }));
  const info = { ...initial, checker: { type: "binary" }, subtasks: [{ points: 100, scoringType: "Sum", testcases }] };
  const files = [],
    contents = new Map(),
    corpus = [];
  for (let index = 1; index <= pairs; index++) {
    const testcase = { index, subtask: 1, scenarioIndex: index, origin: "generated" };
    for (const [side, extension] of [
      ["input", "in"],
      ["output", "out"]
    ]) {
      const name = index + "." + extension;
      const data = Buffer.isBuffer(large) && name==="1.in" ? large : Buffer.alloc(large && name==="1.in" ? 1048577 : bytes, (2 * index + (side === "output" ? 1 : 0)) % 251);
      const metadata = { size: data.length, sha256: hash(data) };
      contents.set(name, data);
      files.push({ name, ...metadata });
      testcase[side] = metadata;
    }
    corpus.push(testcase);
  }
  const execution = {
    jobId: job.id,
    taskId: randomUUID(),
    operation: "generate",
    operationKey: hash(job.id),
    state: "Complete",
    result: { status: "Complete", finished: true, files, result: { corpus } },
    uploads: files.map(({ name, size }) => ({ name, size }))
  };
  const request = { jobId: job.id, operation: "generate", operationKey: execution.operationKey };
  const tables = new Map([
    [Receipt, []],
    [Problem, [problem]],
    [Settings, [{ problemId: 1, judgeInfo: initial, submittable: false }]],
    [File, []],
    [Owned, []],
    [require("./ai-generated-file.entity.ts").AiGeneratedFileEntity, []],
    [Link, []],
    [Manifest, []],
    [Score, []],
    [Execution, [execution]]
  ]);
  const matches = (record, where) =>
    Object.entries(where || {}).every(([key, value]) =>
      value?.type === "in"
        ? value.value.includes(record[key])
        : value?.type === "isNull"
          ? record[key] == null
          : value === record[key]
    );
  const manager = {
    async findBy(table, where) {
      return tables.get(table).filter(row => matches(row, where));
    },
    async find(table, { where }) {
      return this.findBy(table, where);
    },
    async findOne(table, { where }) {
      return (await this.findBy(table, where))[0] || null;
    },
    async existsBy(table, where) {
      return (await this.findBy(table, where)).length > 0;
    },
    async upsert(table,rows,keys) {
      assert.deepEqual(keys,["problemId","sha256"]);
      const target=tables.get(table);
      for(const item of rows) if(!target.some(row=>matches(row,item))) target.push(structuredClone(item));
    },
    async insert(table, rows) {
      tables.get(table).push(...[].concat(rows).map(row => structuredClone(row)));
    },
    async update(table, criteria, patch) {
      const rows = await this.findBy(table, typeof criteria === "string" ? { id: criteria } : criteria);
      for (const row of rows) Object.assign(row, patch);
      return { affected: rows.length };
    },
    async delete(table, where) {
      const tableRows = tables.get(table);
      for (let i = tableRows.length - 1; i >= 0; i--) if (matches(tableRows[i], where)) tableRows.splice(i, 1);
    },
    async query(sql, [id, uuids]) {
      assert.match(sql, /problem_data_version/);
      assert.equal(id, problem.id);
      assert.equal(uuids.length, files.length);
      return [];
    }
  };
  const db = {
    manager,
    transaction: async (_isolation, fn) => fn(manager),
    getRepository: table => ({
      update: (where, patch) => manager.update(table, where, patch),
      countBy: async where => (await manager.findBy(table, where)).length,
      find: options => manager.find(table, options)
    })
  };
  const objects = new Map(),
    forms = new Map(),
    written = new Set();
  const mock = {
    async statObject(_bucket, id) {
      const data = objects.get(id);
      if (!data) throw Object.assign(new Error("missing object"), { code: "NoSuchKey" });
      return { etag: hash(data), size: data.length };
    },
    async getObject(_bucket, id) {
      if (!objects.has(id)) throw Object.assign(Error("missing object"), { code: "NoSuchKey" });
      return Readable.from([objects.get(id)]);
    },
    async composeObject(destination, [source]) {
      const data = objects.get(source.Object);
      if (hash(data) !== source.MatchETag) throw Object.assign(Error("changed"), { code: "PreconditionFailed" });
      objects.set(destination.Object, Buffer.from(data));
    },
    async putObject(_bucket, id, data) {
      objects.set(id, Buffer.from(data));
    },
    async fPutObject(_bucket, id, filename) {
      objects.set(id, await fs.readFile(filename));
    },
    async removeObject(_bucket, id) {
      objects.delete(id);
    },
    async removeObjects(_bucket, ids) {
      for (const id of ids) objects.delete(id);
      return [];
    }
  };
  const store = Object.assign(Object.create(minio?.service || FileService.prototype), {
    fileRepository: db.getRepository(File),
    bucket: minio?.service.bucket || "private",
    minioClient: minio?.client || mock
  });
  const traffic = { judgeUpload: 0, collection: 0, backendUpload: 0, readback: 0, copy: 0 };
  for (const [method, leg] of [
    ["uploadFile", "backendUpload"],
    ["downloadFileToPath", "collection"],
    ["hashStoredObject", "readback"],
    ["sealAiGeneration", "copy"]
  ]) {
    store[method] = async (...args) => {
      if (method === "uploadFile") written.add(args[0]);
      if (method === "sealAiGeneration") written.add(args[2]);
      const result = await FileService.prototype[method].apply(store, args);
      traffic[leg] += method === "uploadFile" ? bytes : method === "downloadFileToPath" ? result : result.size;
      return result;
    };
  }
  const ownerToken = job.runToken;
  const coordinator = {
    async assertJob(current) {
      if (current.runToken !== ownerToken) throw Error("JOB_LEASE_LOST");
      return user;
    }
  };
  const snapshot = () => ({
    id: problem.id,
    type: problem.type,
    judgeInfo: tables.get(Settings)[0].judgeInfo,
    statements: [],
    samples: [],
    submittable: tables.get(Settings)[0].submittable
  });
  const makeService = () =>
    new AiTestdataManifestService(
      db,
      store,
      { snapshot, authorizeTestdataCommit: async () => {} },
      coordinator,
      { userHasPrivilege: async () => false },
      types,
      { generationCache: { invalidate: async () => {} } },
      config,
      {}
    );
  const api = makeService();
  const collector = new AiExecutionService(db, store, { registerTaskType() {} });
  const work = await fs.mkdtemp(path.join(os.tmpdir(), "llmoj-transfer-"));
  const directory = path.join(work, "generated");
  collector.outputDirectory = () => directory;
  const object = name => "temporary/ai-execution/" + execution.taskId + "/files/" + name;
  const baseline = snapshot();
  const base = await api.baseline(problem, baseline);
  const f = {
    config,
    job,
    execution,
    request,
    traffic,
    contents,
    directory,
    object,
    store,
    manager,
    collector,
    receipts:tables.get(Receipt),
    api,
    forms,
    mock,
    objects,
    manifests: tables.get(Manifest),
    registry: tables.get(File),
    links: tables.get(Link),
    owned: tables.get(Owned),
    async collect() {
      const result = remote
        ? await collector.collect(job, request, execution, "new")
        : { files: [...contents.keys()], corpus };
      const { sources, hashes } = await caseSources(result, directory, pairs, prefix);
      assert(verifiedCorpus(result.corpus, pairs, hashes));
      f.sources = sources;
      return result;
    },
    async stage() {
      f.id = await api.stage(job, problem, baseline, base, info, f.sources, {
        referenceAgreement: { agreed: pairs, total: pairs },
        rejectedPrograms: []
      });
      return f.id;
    },
    async finish() {
      await makeService().finish(job, f.id, baseline);
    },
    async read(id) {
      return Buffer.concat(await (await store.minioClient.getObject(store.bucket, id)).toArray());
    },
    async replace(name, data) {
      if (minio) {
        if (!forms.has(name)) forms.set(name, await store.signJudgeUpload(object(name), data.length));
        assert((await post(forms.get(name), data)).ok);
      } else objects.set(object(name), Buffer.from(data));
    },
    async dispose() {
      await fs.rm(work, { recursive: true, force: true });
      if (minio && written.size) await minio.client.removeObjects(store.bucket, [...written]);
    }
  };
  try {
    if(transport && remote) return f;
    if (!remote) await fs.mkdir(directory);
    for (const [name, data] of contents) {
      if (remote) {
        written.add(object(name));
        await f.replace(name, data);
        traffic.judgeUpload += data.length;
      } else await fs.writeFile(path.join(directory, name), data);
    }
    return f;
  } catch (error) {
    await f.dispose();
    throw error;
  }
}

module.exports = { transferFixture };

// The same contract runs offline and in the repository's isolated MinIO fixture.
module.exports.exercisePromotion = async (t, transport = {}) => {
  const saved = process.env.LLMOJ_AI_REMOTE_PROMOTION;
  t.after(() => {
    if (saved === undefined) delete process.env.LLMOJ_AI_REMOTE_PROMOTION;
    else process.env.LLMOJ_AI_REMOTE_PROMOTION = saved;
  });
  async function fixture(child, flag = "1") {
    if (flag === null) delete process.env.LLMOJ_AI_REMOTE_PROMOTION;
    else process.env.LLMOJ_AI_REMOTE_PROMOTION = flag;
    const f = await transferFixture(transport);
    child.after(() => f.dispose());
    return f;
  }
  await t.test(
    "one conditional copy and one sealed read per case side survive a lost activation acknowledgement",
    async child => {
      const f = await fixture(child);
      await f.collect();
      await assert.rejects(fs.stat(f.directory), { code: "ENOENT" });
      await f.stage();
      assert.deepEqual(f.traffic, { judgeUpload: 320, collection: 0, backendUpload: 0, readback: 320, copy: 320 });
      assert.equal(f.registry.length, 0);
      assert.equal(f.links.length, 0);
      assert.equal(f.owned.length, 10);
      assert.equal(f.manifests[0].state, "sealed");
      // An old form can still rewrite the judge's upload. The manifest's own UUID is already sealed.
      await f.replace("1.in", Buffer.alloc(32, 98));
      const uuid = f.owned.find(row => row.filename.endsWith("-1.in")).uuid;
      assert.deepEqual(await f.read(uuid), f.contents.get("1.in"));
      // Simulate restart after sealing and once more after the transaction commits.
      process.env.LLMOJ_AI_REMOTE_PROMOTION = "0";
      await f.finish();
      await f.finish();
      await f.api.abandon(f.id);
      assert.equal(f.manifests[0].state, "approved");
      assert.equal(f.links.length, 10);
      assert.equal(f.registry.length, 10);
      assert.equal(f.owned.length, 10);
      for (const row of f.registry) assert.equal(hash(await f.read(row.uuid)), row.sha256);
    }
  );

  await t.test("a changed same-size source fails its sealed SHA-256 and every private copy is removed", async child => {
    const f = await fixture(child);
    await f.collect();
    await f.replace("1.in", Buffer.alloc(32, 91));
    const ids = [];
    const seal = f.store.sealAiGeneration;
    f.store.sealAiGeneration = async (...args) => {
      ids.push(args[2]);
      return await seal(...args);
    };
    await assert.rejects(f.stage(), /FILE_HASH_MISMATCH/);
    assert.equal(ids.length, 4, "the bounded group settles before cleanup");
    for (const id of ids) await assert.rejects(f.read(id));
    assert.equal(f.manifests[0].state, "discarded");
    assert.equal(f.registry.length, 0);
    assert.equal(f.links.length, 0);
    assert.equal(f.owned.length, 0);
    assert.deepEqual(await f.read(f.object("1.in")), Buffer.alloc(32, 91), "the live execution still owns the source");
  });

  await t.test(
    "quota, task ownership, upload scope, lease and prior-version conflicts refuse before copying",
    async child => {
      const f = await fixture(child);
      await f.collect();
      const set = async (owner, key, value, pattern) => {
        const old = owner[key];
        owner[key] = value;
        try {
          await assert.rejects(f.stage(), pattern);
          assert.equal(f.manifests.length, 0);
          assert.equal(f.registry.length, 0);
          assert.equal(f.owned.length, 0);
          assert.equal(f.traffic.copy, 0);
        } finally {
          owner[key] = old;
        }
      };
      const limit = f.config.config.resourceLimit;
      await set(limit, "problemTestdataSize", 319, /TOTAL_SIZE_TOO_LARGE/);
      await set(limit, "problemTestdataFiles", 9, /TOO_MANY_FILES/);
      await set(f.job, "ownerId", 9, /PERMISSION_DENIED/);
      await set(f.job, "problemId", 8, /PERMISSION_DENIED/);
      await set(f.job, "runToken", randomUUID(), /JOB_LEASE_LOST/);
      await set(f.execution, "jobId", randomUUID(), /INVALID_SANDBOX_RESPONSE/);
      await set(f.execution, "operationKey", hash("another operation"), /INVALID_SANDBOX_RESPONSE/);
      await set(f.execution, "state", "Running", /INVALID_SANDBOX_RESPONSE/);
      await set(f.execution, "uploads", f.execution.uploads.slice(1), /INVALID_SANDBOX_RESPONSE/);
      await set(f.sources[0].data, "name", "../request.json", /INVALID_SANDBOX_RESPONSE/);
      await set(
        f.manager,
        "query",
        async (_sql, [, ids]) => [{ uuid: ids[0], sha256: hash("historical") }],
        /FILE_HASH_MISMATCH/
      );
      await assert.rejects(
        f.store.sealAiGeneration(f.execution.taskId, "../request.json", randomUUID(), 32),
        /INVALID_SANDBOX_FILE/
      );
      assert.equal(f.traffic.copy, 0);
      assert.deepEqual(await f.read(f.object("1.in")), f.contents.get("1.in"));
    }
  );

  await t.test("an interrupted uncheckpointed attempt releases only unregistered UUIDs", async child => {
    const f = await fixture(child);
    await f.collect();
    await f.stage();
    const [keep, ...unused] = f.owned;
    f.registry.push({ uuid: keep.uuid, sha256: keep.sha256 });
    await f.api.abandon(f.id);
    await f.api.abandon(f.id);
    assert.equal(f.owned.length, 0);
    assert.equal(f.manifests[0].state, "discarded");
    assert.equal(f.links.length, 0);
    assert.equal(f.registry.length, 1);
    assert.equal(hash(await f.read(keep.uuid)), keep.sha256);
    for (const row of unused) await assert.rejects(f.read(row.uuid));
    assert.deepEqual(await f.read(f.object("1.in")), f.contents.get("1.in"));
  });

  await t.test("default promotion and explicit rollback both verify the stored destination", async child => {
    const f = await fixture(child, null);
    f.execution.result.result.promotions = [{ name: "1.in", taskId: randomUUID() }];
    await f.collect();
    assert.equal(f.traffic.collection, 0);
    assert.ok(f.sources.every(row => row.data.taskId === f.execution.taskId));
    process.env.LLMOJ_AI_REMOTE_PROMOTION = "0";
    await f.collect();
    assert.deepEqual(await fs.readFile(path.join(f.directory, "1.in")), f.contents.get("1.in"));
    await f.collect();
    await f.stage();
    await f.finish();
    assert.deepEqual(f.traffic, { judgeUpload: 320, collection: 640, backendUpload: 320, readback: 320, copy: 0 });
    assert.equal(f.links.length, 10);
    for (const row of f.registry) assert.equal(hash(await f.read(row.uuid)), row.sha256);
    await f.replace("1.in", Buffer.alloc(32, 55));
    await assert.rejects(f.collect(), /INVALID_SANDBOX_FILE/);
  });
};

// Feed real task uploads through the collector and the manifest publisher.
// Only the program outputs, SQL and the object store are synthetic.
module.exports.deliveryFixture=async({mode="remote",updated=true,large=false}={})=>{
  const protocol=require("@libreoj/judge-protocol");
  const {withTransfers}=require("./ai-storage.ts");
  const {startTransfer}=require("../../../judge/src/aiStorage.ts");
  const telemetry=require("../../../judge/src/aiTelemetry.ts");
  const load=require("../../../judge/src/task/ai-execution/ai-execution-worker.fixture.cjs");
  const saved=process.env.LLMOJ_AI_REMOTE_PROMOTION;
  process.env.LLMOJ_AI_REMOTE_PROMOTION=updated?"1":"0";
  const f=await transferFixture({remote:mode!=="local",transport:true,large});
  const dispose=f.dispose;
  f.dispose=async()=>{
    if(saved===undefined)delete process.env.LLMOJ_AI_REMOTE_PROMOTION;
    else process.env.LLMOJ_AI_REMOTE_PROMOTION=saved;
    await dispose();
  };
  const {execution,manager,collector}=f;
  const base=path.dirname(f.directory);
  const key="temporary/ai-execution/"+execution.taskId+"/request.json";
  const record=(phase,work)=>withTransfers(manager,execution,phase,work);
  const esm=value=>({__esModule:true,default:value});
  const task=load({
    winston:esm({error(){},warn(){}}),
    "../../config":esm({dataStore:base}),
    "../../rpc":esm({
      ensureNotCanceled(){},isCanceled:()=>false,onCancel:()=>()=>{},
      async requestUploads({files}){
        execution.uploads=structuredClone(files);
        return files.map(({name,size})=>({name,size}));
      }
    }),
    "../../aiStorage":require("../../../judge/src/aiStorage.ts"),
    "../../aiTelemetry":telemetry,
    "../../error":{CanceledError:class extends Error{}},
    "../../file":{
      ensureFiles:async()=>{},
      hashFileAtPath:async file=>hash(await fs.readFile(file))
    },
    "../../aiRunner":{
      validate(){},
      async runGeneration(_request,emit,_scope,layout){
        for(const [name,data] of f.contents)await fs.writeFile(path.join(layout.outputRoot,name),data);
        const stamp=new Date().toISOString();
        emit({type:"complete",directory:layout.outputRoot,files:[...f.contents.keys()],
          corpus:execution.result.result.corpus,
          execution:{
            attemptId:telemetry.invocationId(),contract:protocol.AI_EXECUTION_PROTOCOL_VERSION,
            qualityPolicy:protocol.AI_QUALITY_POLICY_VERSION,receiptVersion:protocol.AI_RECEIPT_VERSION,
            runtime:{judgeProgram:hash("judge"),sandboxImage:"local",arch:"x64"},
            startedAt:stamp,finishedAt:stamp,reuse:{builds:0,inputs:0}
          }
        });
      }
    },
    "../../utils":{
      safelyJoinPath:path.join,
      async uploadWithForm(form,data){
        assert.equal(data.length,form.size);
        const sent=startTransfer("upload");
        await f.replace(form.name,data);
        sent(data.length);
      }
    }
  });
  f.send=async()=>{
    if(mode==="local")return;
    await record("backend",()=>f.store.putTemporaryObject(key,Buffer.from(JSON.stringify(f.request))));
    for(const failed of mode==="failover"?[true,false]:[false]){
      const request=JSON.parse((await record("delivery",()=>f.store.readObject(key,1024))).toString());
      const frames=[];
      await task({taskId:execution.taskId,type:"AiExecution",extraInfo:{request,...(updated&&{resultBundle:1})},
        reportProgressRaw:report=>frames.push(report)});
      const complete=frames.at(-1);
      assert.equal(complete.status,"Complete");
      assert.equal(!!complete.bundle,updated);
      const update={...complete,finished:false};
      const progress=await collector.workerTransfers(manager,execution,update);
      execution.progress={transfer:progress};
      // A repeated observation for one attempt contributes zero.
      await collector.workerTransfers(manager,execution,failed?update:complete);
      if(!failed)execution.result=complete;
    }
  };
  f.receive=()=>record(mode==="local"?"local":"backend",()=>f.collect());
  f.publish=()=>record("publication",()=>f.stage());
  f.totals=()=>{
    const totals=protocol.storageCounts();
    for(const {kind,summary} of f.receipts) {
      assert.equal(kind,"storage");
      assert.equal(summary.operationKey,execution.operationKey);
      for(const leg of protocol.STORAGE_LEGS){
        totals[leg].requests+=summary.counts[leg].requests;
        totals[leg].bytes+=summary.counts[leg].bytes;
      }
    }
    return totals;
  };
  return f;
};
