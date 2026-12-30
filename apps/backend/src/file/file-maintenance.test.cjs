// Maintenance deletes stored objects no file refers to. It checks them in batches, one batch at a time, so a large
// bucket can't start thousands of concurrent queries (it used to start one per object, all at once).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { Readable } = require("node:stream");
const ts = require("typescript");
require("reflect-metadata");
require.extensions[".ts"] = (module, filename) =>
  module._compile(
    ts.transpileModule(fs.readFileSync(filename, "utf8"), {
      compilerOptions: {
        target: ts.ScriptTarget.ES2020,
        module: ts.ModuleKind.CommonJS,
        esModuleInterop: true,
        experimentalDecorators: true,
        emitDecoratorMetadata: true
      }
    }).outputText,
    filename
  );
const { FileService } = require("./file.service.ts");

// Older than the hour an unregistered sealed copy is kept
const old = new Date(Date.now() - 2 * 3600 * 1000);

function fixture({ objects, files, uploads = [] }) {
  const calls = { queries: [], removed: [], inFlight: 0, maxInFlight: 0 };
  const service = Object.create(FileService.prototype);
  Object.assign(service, {
    bucket: "test",
    minioClient: {
      listObjectsV2: bucket => {
        assert.equal(bucket, "test");
        return Readable.from(objects, { objectMode: true });
      },
      removeObjects: async (bucket, names) => {
        calls.removed.push(...names);
        return [];
      }
    },
    fileRepository: {
      manager: { findBy: async () => uploads },
      find: async ({ where }) => {
        calls.inFlight++;
        calls.maxInFlight = Math.max(calls.maxInFlight, calls.inFlight);
        // The operator TypeORM's In() builds
        const names = where.uuid.value;
        calls.queries.push(names.length);
        await new Promise(resolve => setTimeout(resolve, 1));
        calls.inFlight--;
        return names.filter(name => files.has(name)).map(uuid => ({ uuid }));
      }
    }
  });
  return { service, calls, ...require("./deletion-fixture.cjs").deletionFixture(service, files) };
}

test("unused objects are deleted, in batches checked one at a time", async () => {
  const objects = Array.from({ length: 1234 }, (_, i) => ({ name: `object-${i}`, lastModified: old }));
  const files = new Set(objects.filter((_, i) => i % 3 === 0).map(object => object.name));
  const { service, calls } = fixture({ objects, files });
  assert.deepEqual(await service.runMaintainceTasks(100), { checked: 1234, requested: 1234 - files.size, deleted: 1234 - files.size });
  assert.equal(calls.maxInFlight, 1);
  assert(calls.queries.every(size => size <= 100));
  assert.equal(calls.queries.length, 13);
  assert.equal(calls.removed.length, 1234 - files.size);
  assert(calls.removed.every(name => !files.has(name)));
});

test("recent uploads and the parts of active team uploads are kept", async () => {
  const objects = [
    { name: "recent", lastModified: new Date() },
    { name: "team-upload", lastModified: old },
    { name: "team-part", lastModified: old },
    { name: "registered", lastModified: old },
    { name: "orphan", lastModified: old },
    // A directory entry of the listing has no name
    { prefix: "folder/", lastModified: old }
  ];
  const { service, calls } = fixture({
    objects,
    files: new Set(["registered"]),
    uploads: [{ uuid: "team-upload", parts: ["team-part"] }]
  });
  assert.deepEqual(await service.runMaintainceTasks(), { checked: 5, requested: 1, deleted: 1 });
  assert.deepEqual(calls.removed, ["orphan"]);
  assert.deepEqual(calls.queries, [2]);
});

test("an empty bucket needs no query", async () => {
  const { service, calls } = fixture({ objects: [], files: new Set() });
  assert.deepEqual(await service.runMaintainceTasks(), { checked: 0, requested: 0, deleted: 0 });
  assert.deepEqual(calls.queries, []);
});

test("bucket maintenance rechecks old archive parts and in-flight seal destinations before deleting an orphan", async () => {
  const { randomUUID } = require("node:crypto");
  const live = randomUUID(), abandoned = randomUUID(), candidate = randomUUID(), stray = randomUUID();
  const prefix = key => "staging/archive/" + key + "/1";
  const objects = [prefix(live), prefix(abandoned), candidate, stray].map(name => ({name,lastModified:old}));
  const { service, calls } = fixture({ objects, files:new Set() });
  const seen = [];
  service.fileRepository.manager.find = async (entity, options) => {
    assert.equal(entity.name,"ProblemArchiveUploadEntity");
    for (const branch of options.where) {
      if (branch.uuid) {
        assert.equal(branch.state,"uploading");
        assert.equal(branch.expiresAt.type,"moreThan");
      } else {
        assert(!branch.state, "a compose registered between the file and reservation queries is also protected");
      }
      seen.push(...(branch.uuid ?? branch.sealedUuid).value);
    }
    return [{uuid:live,sealedUuid:candidate}];
  };
  assert.deepEqual(await service.runMaintainceTasks(),{checked:4,requested:2,deleted:2});
  assert.deepEqual(new Set(seen),new Set([live,abandoned,candidate,stray]));
  assert.deepEqual(calls.removed,[prefix(abandoned),stray]);
});

test("bucket maintenance keeps staged AI and raced registrations, collects abandoned bytes and freezes them when disabled", async () => {
  const { aiManifestObjectUuid } = require("./ai-manifest-object.ts");
  const pending = aiManifestObjectUuid(), committed = aiManifestObjectUuid(), stray = aiManifestObjectUuid();
  const stored = new Set();
  const objects = [pending, committed, stray].map(name => ({ name, lastModified: old }));
  const { service, calls } = fixture({ objects, files: stored });
  let checks = 0;
  service.fileRepository.manager.find = async entity => {
    if (entity.name === "ProblemArchiveUploadEntity") return [];
    assert.equal(entity.name, "AiManifestFileEntity");
    checks++;
    stored.add(committed);
    return [{uuid: pending}];
  };
  const original = process.env.LLMOJ_AI_TESTDATA_MANIFEST;
  try {
    process.env.LLMOJ_AI_TESTDATA_MANIFEST="1";
    assert.deepEqual(await service.runMaintainceTasks(),{checked:3,requested:1,deleted:1});
    assert.deepEqual(calls.removed,[stray]);
    assert.equal(checks,1);
    process.env.LLMOJ_AI_TESTDATA_MANIFEST="0";
    assert.deepEqual(await service.runMaintainceTasks(),{checked:3,requested:0,deleted:0});
    assert.equal(checks,1,"the disabled store never consults the manifest tables");
    assert.equal(await service.findUpload(pending,true),null);
    await service.discardUploads([pending]);
    assert.deepEqual(calls.removed,[stray]);
  } finally {
    if(original===undefined) delete process.env.LLMOJ_AI_TESTDATA_MANIFEST;
    else process.env.LLMOJ_AI_TESTDATA_MANIFEST=original;
  }
});

test("a committed deletion survives process loss, a live pin, a partial failure and a lost acknowledgement", async () => {
  const {randomUUID} = require("node:crypto");
  const [ok,busy,live,held] = Array.from({length:4}, () => randomUUID());
  const stored = new Set([ok,busy,live,held]), files = new Set(stored);
  const {service,queue,pins,runner} = fixture({objects:[],files});
  await service.deleteFile([...files], runner); // The post-commit hook never ran.
  assert.deepEqual([...files], []);
  assert.equal(queue.size, 4);
  files.add(live);
  pins.add(held);
  const worker = Object.assign(Object.create(FileService.prototype),service);
  worker.minioClient.removeObjects = async (_bucket, names) => {
    assert.deepEqual(names,[ok,busy]);
    stored.delete(ok);
    return [{Key:busy,Code:"AccessDenied",Message:"private storage detail"}];
  };
  assert.deepEqual(await worker.drainDeletions(), {requested:2,deleted:1});
  assert.ok(queue.get(ok).completedAt);
  assert.equal(queue.get(busy).errorCode,"AccessDenied");
  assert.equal(queue.get(live).errorCode,"Retained");
  assert.equal(queue.get(held).errorCode,"Retained");
  assert.equal(JSON.stringify([...queue.values()]).includes("private storage detail"),false);
  assert.deepEqual(await worker.drainDeletions(), {requested:0,deleted:0});
  worker.minioClient.removeObjects = async (_bucket,names) => {
    assert.deepEqual(names,[busy]);
    stored.delete(busy);
    throw Object.assign(new Error("reply lost"),{code:"ETIMEDOUT"});
  };
  const later = n => new Date(Date.now() + 60000*n);
  assert.deepEqual(await worker.drainDeletions(later(1)),{requested:1,deleted:0});
  assert.equal(queue.get(busy).errorCode,"Timeout");
  worker.minioClient.removeObjects = async (_bucket,names) => {
    assert.deepEqual(names,[busy]);
    return [];
  };
  assert.deepEqual(await worker.drainDeletions(later(2)),{requested:1,deleted:1});
  assert.equal(Number(queue.get(busy).attempt),3);
  assert.deepEqual([...stored],[live,held]);
  await worker.drainDeletions(later(31*1440));
  assert.deepEqual([...queue.keys()],[live,held]);
});

test("a listed object is checked again under the deletion lease and errors are counted per key", async () => {
  const files = new Set();
  const objects = ["unused","denied","raced"].map(name => ({name,lastModified:old}));
  const {service,queue} = fixture({objects,files});
  const read = service.fileRepository.find;
  service.fileRepository.find = async options => {
    const rows = await read(options);
    files.add("raced");
    return rows;
  };
  const removed = [];
  service.minioClient.removeObjects = async (_bucket, names) => {
    removed.push(...names);
    return [{Key:"denied",Code:"AccessDenied"}];
  };
  assert.deepEqual(await service.runMaintainceTasks(),{checked:3,requested:2,deleted:1});
  assert.deepEqual(removed,["unused","denied"]);
  const results = new Map([...queue.values()].map(row => [row.objectName,row]));
  assert.equal(results.get("raced").errorCode,"Retained");
  assert.equal(results.get("denied").errorCode,"AccessDenied");
  assert.ok(results.get("unused").completedAt);
});

test("a lost lease is reclaimed once and unknown responses never confirm a batch", async () => {
  const name = require("node:crypto").randomUUID();
  const files = new Set([name]);
  const {service,queue,runner} = fixture({objects:[],files});
  await service.deleteFile(name,runner);
  const claims = await service.deletions.claim([name],new Date());
  assert.equal(claims.size,1);
  assert.deepEqual(await service.drainDeletions(), {requested:0,deleted:0});
  service.minioClient.removeObjects=async()=>[{Key:"another",Code:"AccessDenied"}];
  assert.deepEqual(await service.drainDeletions(new Date(Date.now()+180000)), {requested:1,deleted:0});
  assert.equal(queue.get(name).errorCode,"StorageError");
  assert.equal(queue.get(name).completedAt,null);
  assert.equal(Number(queue.get(name).fence),2);
  service.minioClient.removeObjects=async()=>[];
  assert.deepEqual(await service.drainDeletions(new Date(Date.now()+360000)), {requested:1,deleted:1});
});

test("the registration fence checks an entire archive once and refuses already removed objects", async () => {
  const {randomUUID} = require("node:crypto");
  const ids = Array.from({length:1000},() => randomUUID());
  const {service} = fixture({objects:[],files:new Set()});
  service.registrations = new WeakMap();
  const queryRunner = {isTransactionActive:true,transactionDepth:1};
  let checked = 0;
  const manager = {queryRunner,find:async (_entity,{where,lock}) => {
    checked++;
    assert.deepEqual(where.uuid.value,ids);
    assert.equal(lock.mode,"pessimistic_read");
    return [{completedAt: checked === 1 ? new Date() : null, attempt: 1, errorCode:"Timeout"}];
  }};
  for(const uuid of ids) service.afterInsert({manager,entity:{uuid}});
  await assert.rejects(service.beforeTransactionCommit({manager,queryRunner}),/already removed/);
  assert.equal(checked,1);
  for(const uuid of ids) service.afterInsert({manager,entity:{uuid}});
  await assert.rejects(service.beforeTransactionCommit({manager,queryRunner}),/unconfirmed/);
  assert.equal(checked,2);
});

test("a review hold protects the staging path and sealed copy while registration is pending", async()=>{
  const uuid=require("crypto").randomUUID();
  const files=new Set(), objects=[];
  const {service,calls,pins}=fixture({files,objects});
  const manager=service.fileRepository.manager;
  manager.insert=async(_,rows)=>rows.forEach(row=>pins.add(row.uuid));
  manager.delete=async()=>pins.clear();
  const hold=await service.holdAiUpload(uuid);
  objects.push({name:"staging/"+uuid,lastModified:old},{name:hold.archive,lastModified:old});
  await service.runMaintainceTasks(10);
  assert.deepEqual(calls.removed,[]);
  const transfer={find:async(_,options)=>{
    assert.equal(options.lock.mode,"pessimistic_write");
    return [...pins].map(uuid=>({uuid,expiresAt:new Date(Date.now()+1000)}));
  },delete:manager.delete};
  files.add(hold.archive);
  await hold.transfer(transfer);
  await service.deletions.drain(undefined,new Date(Date.now()+60000));
  assert.deepEqual(calls.removed,["staging/"+uuid]);
  const roots=Array.from({length:5},()=>require("crypto").randomUUID());
  const batch=await service.holdAiUpload(roots);
  assert.deepEqual([...pins],roots);
  pins.delete(roots[0]);
  await assert.rejects(batch.transfer(transfer),/hold expired/);
  pins.add(roots[0]);
  await batch.transfer(transfer);
  assert.equal(pins.size,0);
});
