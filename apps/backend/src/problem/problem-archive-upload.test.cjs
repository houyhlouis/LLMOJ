const assert = require("node:assert/strict");
const test = require("node:test");
const crypto = require("node:crypto");
const fs = require("node:fs");
const ts = require("typescript");
require("reflect-metadata");
require.extensions[".ts"] = (module, filename) => module._compile(ts.transpileModule(fs.readFileSync(filename,"utf8"), {
  compilerOptions:{ target:ts.ScriptTarget.ES2020, module:ts.ModuleKind.CommonJS, esModuleInterop:true,
    experimentalDecorators:true, emitDecoratorMetadata:true }
}).outputText, filename);

const { FileService } = require("../file/file.service.ts");
const { archiveUploadPartName, UPLOAD_PART_SIZE } = require("../file/multipart-upload.ts");
const { ZIP_LIMITS } = require("../archive/safe-zip.ts");
const { archiveFixture } = require("../../test/archive-upload-fixture.cjs");

const hour = 3600000;
function storage(t) {
  const objects = new Map(), incomplete = new Map(), registered = [], forms = [];
  const digest = crypto.createHash("sha256").update("assembled bytes").digest("hex");
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const files = Object.assign(Object.create(FileService.prototype), {
    bucket: "archive-test",
    fileRepository: {countBy:async ({uuid}) => Number(registered.some(f=>f.uuid === uuid))},
    minioClient: {
      listObjectsV2(_bucket, prefix) {
        return [...objects.entries()].filter(([name]) => name.startsWith(prefix)).map(([name,size]) => ({name,size,etag:"identity"})).reverse();
      },
      async composeObject(destination, sources) {
        const size = sources.reduce((n,s) => n + objects.get(s.Object),0);
        objects.set(destination.Object,size);
      },
      async statObject(_bucket, name) {
        if (!objects.has(name)) throw Object.assign(Error("Not Found"), {code:"NoSuchKey"});
        return {size:objects.get(name)};
      },
      removeObjects:async (_bucket,names)=>names.forEach(n=>objects.delete(n)),
      removeObject:async (_bucket,n)=>objects.delete(n),
      findUploadId:async (_bucket,n)=>incomplete.get(n),
      abortMultipartUpload:async (_bucket,n)=>incomplete.delete(n)
    },
    hashStoredObject:async uuid=>({size:objects.get(uuid), sha256:digest}),
    signUploadRequest:async (min,max,uuid,expiresAt,_for,key) => {
      assert.equal(min,max);
      const signed = {uuid, key, size:max, expiresAt};
      forms.push(signed);
      return signed;
    }
  });
  const fixture = archiveFixture(files,registered);
  return { ...fixture, objects, files, incomplete, digest, forms, advance:ms=>now+=ms,
    write:signed => {assert(+signed.expiresAt > now); objects.set(signed.key,signed.size);},
    begin:async (size=22,extra={}) => fixture.api.prepare(fixture.owner,{problemId:fixture.problem.id,size,...extra}),
    key:uuid => ({problemId:fixture.problem.id, uuid})
  };
}

test("32-MiB renewable parts survive a slow upload, resume by part number, finalize once and stay immutable", async t => {
  const f = storage(t), {api,owner} = f;
  const size = UPLOAD_PART_SIZE + 22;
  const {uploadSession:s} = await f.begin(size,{sha256:f.digest});
  assert.equal(s.partCount,2);
  const req = f.key(s.uuid);
  assert.deepEqual(await api.part(owner,{...req,part:3}),{error:"INVALID_UPLOAD_PART"});
  const p1 = (await api.part(owner,{...req,part:1})).signedUploadRequest;
  f.write(p1);
  f.advance(12*60*1000);
  assert(+p1.expiresAt < Date.now());
  const renew = (await api.part(owner,{...req,part:1})).signedUploadRequest;
  assert(+renew.expiresAt > +p1.expiresAt);
  assert.equal(renew.key,p1.key);
  assert.deepEqual(await api.status(owner,req),{state:"uploading",uploadedParts:[1]});
  assert.deepEqual(await api.complete(owner,req),{error:"FILE_NOT_UPLOADED"});
  assert.equal(f.registered.length,0);
  // Simulate an interrupted server-side S3 compose before the second attempt.
  const abandoned = f.sessions.get(s.uuid).sealedUuid;
  f.incomplete.set(abandoned,"unfinished");
  f.write((await api.part(owner,{...req,part:2})).signedUploadRequest);
  assert.deepEqual(await api.status(owner,req),{state:"uploading",uploadedParts:[1,2]});
  f.control.lostCommit = true;
  await assert.rejects(api.complete(owner,req),/acknowledgement lost/);
  const completed = await Promise.all([api.complete(owner,req),api.complete(owner,req)]);
  assert.deepEqual(completed,[{state:"sealed"},{state:"sealed"}]);
  assert.equal(f.registered.length,1);
  assert.equal(f.incomplete.size,0);
  const sealed = f.sessions.get(s.uuid).sealedUuid;
  assert.notEqual(sealed,s.uuid);
  f.advance(15*60*1000);
  await f.service.withSealedArchive(owner, req.problemId, req.uuid, async file => {
    assert.equal(file.uuid,sealed);
    assert.equal(file.sha256,f.digest);
    assert.equal(file.size,size);
  });
  f.objects.set(sealed,size-1);
  await assert.rejects(f.service.withSealedArchive(owner,req.problemId,req.uuid,async()=>assert.fail()),{code:"ZIP_INTEGRITY_ERROR"});
});

test("owner, current editor and problem binding cover every session action; losing permission ends it", async t => {
  const f=storage(t), {api,owner}=f;
  assert.deepEqual(await f.begin(21),{error:"ZIP_SIZE_LIMIT"});
  assert.deepEqual(await f.begin(ZIP_LIMITS.archiveBytes+1),{error:"ZIP_SIZE_LIMIT"});
  assert.deepEqual(await f.begin(22,{sha256:"invalid"}),{error:"INVALID_SHA256"});
  const {uploadSession:s,signedUploadRequest} = await f.begin(32);
  assert.equal(s.partCount,0);
  f.write(signedUploadRequest);
  const req=f.key(s.uuid);
  for (const action of ["status","complete","part","cancel"]) {
    assert.deepEqual(await api[action]({id:owner.id+1}, {...req,part:1}),{error:"PERMISSION_DENIED"});
    assert.deepEqual(await api[action](owner, {...req,part:1,problemId:req.problemId+1}),{error:"PERMISSION_DENIED"});
  }
  assert.equal(f.sessions.get(req.uuid).state,"uploading");
  assert.deepEqual(await api.complete(owner,req),{state:"sealed"});
  await assert.rejects(f.service.withSealedArchive({id:owner.id+1},req.problemId,req.uuid,async()=>assert.fail()),{code:"PERMISSION_DENIED"});
  f.control.allowed=false;
  assert.deepEqual(await api.status(owner,req),{error:"PERMISSION_DENIED"});
  assert.equal(f.sessions.get(req.uuid).state,"cancelled");
  f.control.allowed=true;
  await assert.rejects(f.service.withSealedArchive(owner,req.problemId,req.uuid,async()=>assert.fail()),{code:"UPLOAD_NOT_SEALED"});
  assert.equal((await api.status(owner,req)).state,"cancelled");
  assert.deepEqual(await api.cancel(owner,req),{});
});

test("package sessions bind the uploader with no problem and cannot be claimed by a problem archive", async t => {
  const f = storage(t), {api, owner} = f;
  f.control.delegated=false;
  assert.deepEqual(await api.prepare(owner, {purpose:"package", size:22}), {error:"PERMISSION_DENIED"});
  assert.equal(f.sessions.size, 0);
  assert.equal(f.forms.length, 0);
  f.control.manager=true;
  assert((await api.prepare(owner, {purpose:"package", size:22})).uploadSession);
  f.control.manager=false;
  f.control.delegated=true;
  assert.deepEqual(await api.prepare(owner, {size:22}), {error:"INVALID_UPLOAD_SCOPE"});
  assert.deepEqual(await f.begin(22, {purpose:"package"}), {error:"INVALID_UPLOAD_SCOPE"});
  const {uploadSession, signedUploadRequest} = await api.prepare(owner, {purpose:"package", size:22});
  const req = {uuid:uploadSession.uuid};
  f.write(signedUploadRequest);
  assert.deepEqual(await api.complete({id:owner.id + 1}, req), {error:"PERMISSION_DENIED"});
  assert.deepEqual(await api.complete(owner, {...req, problemId:f.problem.id}), {error:"PERMISSION_DENIED"});
  assert.deepEqual(await api.complete(owner, req), {state:"sealed"});
  await assert.rejects(f.service.withSealedArchive(owner, f.problem.id, req.uuid, assert.fail), {code:"PERMISSION_DENIED"});
  assert.deepEqual(await api.status(owner, req), {state:"sealed", uploadedParts:[]});
  f.control.delegated=false;
  assert.deepEqual(await api.status(owner, req), {error:"PERMISSION_DENIED"});
  assert.equal(f.sessions.get(req.uuid).state,"cancelled");
  f.control.delegated=true;
  await assert.rejects(f.service.withSealedArchive(owner,0,req.uuid,assert.fail), {code:"UPLOAD_NOT_SEALED"});
});

test("sealed claim waits beyond form expiry, refuses after its own deadline, cleanup respects plans and file ownership", async t => {
  const f=storage(t), {api,owner}=f;
  const prepared = await f.begin(), req = f.key(prepared.uploadSession.uuid);
  f.write(prepared.signedUploadRequest);
  await api.complete(owner,req);
  const sealed = f.sessions.get(req.uuid).sealedUuid;
  f.plans.add(req.uuid);
  assert.deepEqual(await api.cancel(owner,req),{error:"UPLOAD_IN_USE"});
  f.advance(47*hour);
  let accessed=false;
  const claimant=() => f.service.withSealedArchive(owner,req.problemId,req.uuid,async()=>{accessed=true;});
  await claimant();
  assert(accessed);
  // This represents the wait for the extraction lease. Admission is evaluated only when the lock is acquired.
  accessed=false;
  f.advance(hour+1);
  await assert.rejects(claimant(),{code:"UPLOAD_SESSION_EXPIRED"});
  assert.equal(accessed,false);
  assert.deepEqual(await api.status(owner,req),{error:"UPLOAD_SESSION_EXPIRED",state:"expired",uploadedParts:[]});
  await f.service.sweep();
  assert(f.objects.has(sealed));
  f.plans.delete(req.uuid);
  f.registered.find(r=>r.uuid===sealed).uploadUuid = crypto.randomUUID();
  await f.service.sweep();
  assert(f.objects.has(sealed),"registration owned by another upload survives cleanup");
  assert.equal(f.sessions.size,0);
  assert.equal(f.registered.length,1);
});

test("abandoned chunks, interrupted compositions and unclaimed sealed files are reclaimed; hash mismatch and idle/absolute bounds", async t => {
  const f=storage(t), {api,owner}=f;
  const open=await f.begin(ZIP_LIMITS.archiveBytes), req=f.key(open.uploadSession.uuid);
  assert.equal(open.uploadSession.partCount,256);
  const short=await f.begin(32), single=f.key(short.uploadSession.uuid);
  f.write(short.signedUploadRequest);
  await api.complete(owner,single);
  const rejected=await f.begin(32,{sha256:"0".repeat(64)}), bad=f.key(rejected.uploadSession.uuid);
  f.write(rejected.signedUploadRequest);
  assert.deepEqual(await api.complete(owner,bad),{error:"FILE_HASH_MISMATCH"});
  const candidate=f.sessions.get(bad.uuid).sealedUuid;
  f.incomplete.set(candidate,"upload");
  f.write((await api.part(owner,{...req,part:2})).signedUploadRequest);
  for(let elapsed=0;elapsed<7*24-1;elapsed+=12) {
    f.advance(12*hour);
    if(elapsed+12 < 7*24) assert.equal((await api.status(owner,req)).state,"uploading");
  }
  assert.deepEqual(await api.status(owner,req),{error:"UPLOAD_SESSION_EXPIRED",state:"expired",uploadedParts:[]});
  await f.service.sweep();
  assert.equal(f.sessions.size,0);
  assert.equal(f.registered.length,0);
  assert.equal(f.objects.size,0);
  assert.equal(f.incomplete.size,0);
  assert.deepEqual(await api.status(owner,f.key(crypto.randomUUID())),{error:"UPLOAD_SESSION_EXPIRED",state:"expired",uploadedParts:[]});
});

test("post-seal signed forms can write staging only and cancellation allows replay collection", async t => {
  const f=storage(t), {api,owner}=f;
  const prepared=await f.begin(22), req=f.key(prepared.uploadSession.uuid);
  f.write(prepared.signedUploadRequest);
  await api.complete(owner,req);
  assert.deepEqual(await api.cancel(owner,req),{});
  f.write(prepared.signedUploadRequest);
  assert(f.objects.has(archiveUploadPartName(req.uuid,1)));
  f.advance(11*60*1000);
  await f.service.sweep();
  assert.equal(f.objects.size,0);
  assert.equal(f.registered.length,0);
  assert.equal(f.sessions.size,0);
});

test("permission denied during sealing is committed before the private copy and admission are discarded", async t => {
  const f=storage(t), {api,owner}=f;
  const prepared=await f.begin(22), req=f.key(prepared.uploadSession.uuid);
  f.write(prepared.signedUploadRequest);
  const seal=f.files.sealArchiveUpload.bind(f.files);
  f.files.sealArchiveUpload=async (...args) => {
    const copy=await seal(...args);
    f.control.allowed=false;
    return copy;
  };
  assert.deepEqual(await api.complete(owner,req),{error:"PERMISSION_DENIED"});
  assert.equal(f.sessions.get(req.uuid).state,"cancelled");
  assert.equal(f.registered.length,0);
  assert.deepEqual([...f.objects.keys()],[archiveUploadPartName(req.uuid,1)]);
  f.advance(11*60000);
  await f.service.sweep();
  assert.equal(f.objects.size,0);
});
