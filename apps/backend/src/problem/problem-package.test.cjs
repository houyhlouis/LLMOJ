const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { judgeTypes, hash, exportZip } = require("./archive-plan-harness.cjs");
const { readPackageZip, packageDigest, writePackageZip, packageManifest } = require("./problem-package.ts");

const {types} = judgeTypes();
const fixtures = path.join(__dirname, "../../test/fixtures/problem-package");

async function workspace(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "native-package-test-"));
  t.after(() => fs.rm(dir, {recursive:true,force:true}));
  return dir;
}

async function golden(name, dir) {
  const zip = path.join(dir, "golden.zip");
  await fs.writeFile(zip, Buffer.from(await fs.readFile(path.join(fixtures, name + ".zip.b64"), "ascii"), "base64"));
  return await readPackageZip(zip, path.join(dir, "first"), types, false);
}

test("portable privacy survives export, defaults closed and cannot downgrade managed test files", async t => {
  const dir = await workspace(t);
  const {data, paths, info} = await golden("traditional", dir);
  assert.equal(data.privateTestData, true, "a legacy package has no public classification");
  const files = await Promise.all(paths.map(async (p, i) => ["assets/" + i, await fs.readFile(p)]));
  const transfer = async (id, manifest) => {
    const zip = path.join(dir, id + ".zip");
    await fs.writeFile(zip, await exportZip([["manifest.json", JSON.stringify(manifest)], ...files]));
    return (await readPackageZip(zip, path.join(dir, id), types, false)).data;
  };
  const closed = packageManifest(data, info.omissions);
  assert.equal(closed.privateTestData, true);
  assert.equal(info.version, 1);
  assert.equal(closed.version, 2);
  assert.deepEqual(closed.protectedFileHashes,
    [...new Set(data.files.filter(f => f.type === "TestData").map(f => f.sha256))].sort());
  const classified = {...closed, protectedFileHashes:[closed.protectedFileHashes[0]]};
  const reviewed = await transfer("classified", classified);
  assert.deepEqual(reviewed.protectedFileHashes, classified.protectedFileHashes);
  assert.notEqual(packageDigest(data), packageDigest(reviewed), "approval binds file provenance");
  const open = packageManifest({...data, privateTestData:false}, info.omissions);
  assert.equal((await transfer("public", open)).privateTestData, false);
  assert.notEqual(packageDigest(data), packageDigest(await transfer("again", open)));
  for (const [i, filename] of ["sample-managed-origin-original.zip", "folder__AI-managed-old-1.in",
    "original-" + require("node:crypto").randomUUID() + ".zip"].entries()) {
    const managed = structuredClone(open);
    const bytes = Buffer.from("private");
    managed.files.push({type:"TestData", filename, size:bytes.length, sha256:hash(bytes)});
    files.push(["assets/" + files.length, bytes]);
    assert.equal((await transfer("managed" + i, managed)).privateTestData, true);
    files.pop();
  }
});

test("package round trip keeps a generated failure out of evidence and repair and preserves author validation", async t => {
  const {checkValidation} = require("../ai/ai-transfer-validation.fixture.cjs");
  const {ProblemPackageService} = require("./problem-package.service.ts");
  const {rememberProtectedFiles} = require("../ai/ai-sample-provenance.ts");
  const {randomUUID} = require("node:crypto");
  const dir = await workspace(t);
  const {data, paths} = await golden("traditional", dir);
  const files = await Promise.all(paths.map(async p=>await fs.readFile(p)));
  data.judgeInfo.hiddenSamples = ["tiny","big"].map(name=>({inputFile:name+".in",outputFile:name+".out"}));
  for (const [i,f] of data.files.entries()) {
    if (!/\.(in|out)$/.test(f.filename)) continue;
    files[i] = Buffer.from(randomUUID());
    f.sha256 = hash(files[i]); f.size = files[i].length;
  }
  const held = data.files.find(f=>f.filename==="tiny.out").sha256;
  const rows = [];
  const manager = {
    upsert:async (_entity,values)=>rows.push(...values),
    findBy:async (entity,where)=>entity.name==="AiManifestFileEntity" ? [] :
      rows.filter(row=>row.problemId===where.problemId && where.sha256.value.includes(row.sha256))
  };
  await rememberProtectedFiles(manager,1,[held,hash("no longer present")]);
  const outgoing = await ProblemPackageService.prototype.withProvenance(manager,1,{data,uuids:files.map(()=>randomUUID())});
  assert.deepEqual(outgoing.protectedFileHashes,[held]);
  for (const version of [2,1]) {
    const manifest = packageManifest(outgoing,[]);
    if (version===1) {manifest.version=1;delete manifest.protectedFileHashes;}
    const zip = path.join(dir,"transfer-"+version+".zip");
    await fs.writeFile(zip,await exportZip([["manifest.json",JSON.stringify(manifest)],...files.map((bytes,i)=>["assets/"+i,bytes])]));
    const incoming = await readPackageZip(zip,path.join(dir,"import-"+version),types,false);
    const problemId = 10+version;
    await rememberProtectedFiles(manager,problemId,incoming.data.protectedFileHashes);
    const objects = new Map();
    const registered = incoming.data.files.map(f=>({...f,uuid:randomUUID()}));
    for (const [i,file] of registered.entries()) objects.set(file.uuid,await fs.readFile(incoming.paths[i]));
    await checkValidation(manager,problemId,incoming.data.judgeInfo,registered,objects,[true,version===1]);
  }
});

test("an offline migration protects legacy cases, including a resumed transfer without a stored digest",async t=>{
  const {migrationProblem} = require("../migration/migrations/problem.ts");
  const {checkValidation} = require("../ai/ai-transfer-validation.fixture.cjs");
  const {randomUUID} = require("node:crypto");
  const uploads=await workspace(t);
  const dir=path.join(uploads,"testdata","12");
  await fs.mkdir(dir,{recursive:true});
  const pair={inputFile:"in.txt",outputFile:"out.txt"};
  for(const name of Object.values(pair)) await fs.writeFile(path.join(dir,name),randomUUID());
  const files=new Map(),objects=new Map(),registered=[],history=new Set();
  let uploadsMade=0, resumed=0;
  const manager={
    findOneBy:async(entity,where)=>entity.name==="FileEntity"?files.get(where.uuid):null,
    findOne:async () => null,
    save:async (entity, values)=>{
      const row=Object.assign(new entity(), values);
      if(row.constructor.name==="FileEntity") files.set(row.uuid,row);
      if(row.constructor.name==="ProblemFileEntity") registered.push(row);
    },
    upsert:async (entity,rows)=>{
      assert.equal(entity.name,"AiGeneratedFileEntity");
      for(const row of rows) {assert.equal(row.problemId,12);history.add(row.sha256);}
    },
    findBy:async entity=>entity.name==="AiGeneratedFileEntity"?[...history].map(sha256=>({sha256})):[],
    transaction:async (_level,run)=>run(manager)
  };
  const store={
    fileExistsInMinio:async uuid=>objects.has(uuid),
    uploadFile:async (uuid,input)=>{
      const chunks=[];
      for await (const chunk of require("node:fs").createReadStream(input)) chunks.push(chunk);
      objects.set(uuid,Buffer.concat(chunks));
      uploadsMade++;
      return hash(objects.get(uuid));
    },
    hashStoredObject:async uuid=>{resumed++;return {sha256:hash(objects.get(uuid))};}
  };
  let publications=0;
  const app={get:entity=>({FileService:store,ProblemTypeFactoryService:types,
    ProblemDataVersionService:{publish:async(tx,id)=>{
      assert.equal(tx,manager);
      assert.equal(id,12);
      assert.equal(registered.length,2);
      publications++;
    }},
    LocalizedContentService:{createOrUpdate:async()=>{}}})[entity.name]};
  for(const attempt of [1,2]) {
    history.clear();registered.length=0;
    for(const file of files.values())file.sha256=null;
    await migrationProblem.migrate(manager,{uploads},{},async (table,_key,read)=>{
      if(table==="problem") await read({id:12,title:"Legacy",type:"traditional",time_limit:1000,memory_limit:128});
    },app);
    assert.equal(uploadsMade,2);
    assert.equal(publications,attempt);
    assert.equal(resumed,attempt===1?0:2);
    assert.equal(registered.length,2);
    assert.deepEqual(history,new Set([...objects.values()].map(hash)));
    await checkValidation(manager,12,{hiddenSamples:[pair]},registered,objects,[true]);
  }
});

test("decimal subtask and testcase weights survive export and import", async t => {
  const dir = await workspace(t);
  const {data, paths, info} = await golden("traditional", dir);
  const [a, b] = data.judgeInfo.subtasks;
  a.points = 14.5;
  b.points = 85.5;
  a.scoringType = "Sum";
  const testcase = a.testcases[0];
  a.testcases = [{ ...testcase, points: 4.25 }, { ...testcase, points: 95.75 }];
  await fs.mkdir(path.join(dir, "assets"));
  for (const [i, file] of paths.entries()) await fs.copyFile(file, path.join(dir, "assets", String(i)));
  const exported = await writePackageZip(dir, data, info.omissions);
  const imported = await readPackageZip(exported, path.join(dir, "second"), types, false);
  const subtasks = imported.data.judgeInfo.subtasks;
  assert.deepEqual(subtasks.map(s => s.points), [14.5, 85.5]);
  assert.deepEqual(subtasks[0].testcases.map(c => c.points), [4.25, 95.75]);
  assert.equal(packageDigest(imported.data), packageDigest(data));
});

for (const [name, type, program] of [
  ["traditional", "Traditional", "checker"], ["interaction", "Interaction", "interactor"],
  ["communication", "Communication", "manager"], ["submit-answer", "SubmitAnswer", null]
]) test(type + " golden ZIP preserves statements, samples, units, score weights and immutable assets", async t => {
  const dir = await workspace(t);
  const {data, paths, info} = await golden(name, dir);
  assert.equal(info.version, 1);
  assert.equal(info.type, type);
  assert.equal(info.title, "Identity");
  assert.deepEqual(info.locales, ["en_US","zh_CN"]);
  assert.deepEqual(data.statement.localizedContents.map(s=>s.title), ["Identity","恒等"]);
  assert.deepEqual(data.statement.samples, [{inputData:"5\n",outputData:"5\n"}]);
  assert.equal(data.statement.localizedContents[1].contentSections[1].sampleId,0);
  assert.ok(info.omissions.some(o=>o.path === "site"));
  assert.deepEqual(data.judgeInfo.subtasks.map(s=>s.points), [25,75]);
  if (program) {
    assert.equal(data.judgeInfo.memoryLimit, 64);
    assert.equal(data.judgeInfo.timeLimit, 1200);
    assert.equal(data.judgeInfo.subtasks[0].testcases[0].memoryLimit, 32);
    assert.equal(data.judgeInfo[program].memoryLimit, 32);
    assert(data.files.some(f => f.filename === data.judgeInfo[program].filename));
  }
  if (type === "Communication") assert(data.files.some(f => f.filename === data.judgeInfo.grader.filename));
  assert(data.files.some(f=>f.type === "AdditionalFile" && f.filename === "题意.txt"));
  const bytes = await Promise.all(paths.map(p => fs.readFile(p)));
  assert.deepEqual(bytes.map(hash), data.files.map(f=>f.sha256));
  await fs.mkdir(path.join(dir, "assets"));
  for (const [i, content] of bytes.entries()) await fs.writeFile(path.join(dir, "assets", String(i)), content);
  const exported = await writePackageZip(dir, data, info.omissions);
  const unpacked = await readPackageZip(exported, path.join(dir, "second"), types, false);
  assert.deepEqual(unpacked.data, data);
  assert.equal(packageDigest(unpacked.data), packageDigest(data));
  // The D2 digest covers just judge data. Approval additionally binds statements, samples and attachments.
  for (const edit of [
    d => d.statement.localizedContents[1].title += "!",
    d => d.statement.samples[0].inputData += "!",
    d => d.files.find(f => f.type === "AdditionalFile").sha256 = hash("other")
  ]) {
    const changed = structuredClone(data);
    edit(changed);
    assert.notEqual(packageDigest(changed), packageDigest(data));
  }
});

test("unrecognized manifests, unsafe names, undeclared bytes, wrong units and mismatched hashes fail before registration", async t => {
  const dir = await workspace(t);
  const {data, paths, info} = await golden("traditional", dir);
  const original = packageManifest(data, info.omissions);
  const files = await Promise.all(paths.map(async (p, i) => ["assets/" + i, await fs.readFile(p)]));
  const variants = [
    ["PACKAGE_VERSION_UNSUPPORTED", m => {m.version++;}],
    ["INVALID_PACKAGE", m => {m.privateTestData = "false";}],
    ["INVALID_PACKAGE", m => {delete m.protectedFileHashes;}],
    ["INVALID_PACKAGE", m => {m.protectedFileHashes = "none";}],
    ["INVALID_PACKAGE", m => {m.version = 1;}],
    ["INVALID_PACKAGE", m => {m.protectedFileHashes = [hash("unrelated")];}],
    ["INVALID_PACKAGE", m => {m.protectedFileHashes = Array(m.files.length+1).fill(m.files[0].sha256);}],
    ["INVALID_PACKAGE", m => {m.protectedFileHashes = [m.files[0].sha256,m.files[0].sha256];}],
    ["INVALID_PACKAGE", m => {m.protectedFileHashes.reverse();}],
    ["INVALID_PACKAGE", m => {m.files[0].sha256 = hash("wrong");}],
    ["INVALID_PACKAGE", m => {m.files[0].filename = "../file";}],
    ["INVALID_PACKAGE", m => {m.judgeInfo.memoryLimit = 42;}],
    ["INVALID_PACKAGE", m => {m.units.time = "s";}],
    ["INVALID_PACKAGE", m => {m.judgeInfo.apiKey = "unexpected";}],
    ["INVALID_PACKAGE", m => {m.statement.localizedContents[0].contentSections[1].sampleId = 999;}],
    ["INVALID_PACKAGE", m => {m.statement.ownerId = 17;}],
    ["INVALID_PACKAGE", m => {m.files.pop();}],
    ["ZIP_FILENAME_CONFLICT", m => {m.files[2].filename = m.files[1].filename.toUpperCase();}],
    ["UNSAFE_ZIP_PATH", () => {}, "../illegal"]
  ];
  for (const [i,[error, mutate, extra]] of variants.entries()) {
    const manifest = structuredClone(original);
    mutate(manifest);
    const zip = path.join(dir, "bad.zip");
    await fs.writeFile(zip, await exportZip([["manifest.json", JSON.stringify(manifest)], ...files, ...(extra ? [[extra,""]] : [])]));
    await assert.rejects(readPackageZip(zip, path.join(dir,"bad" + i),types,false), {code:error});
  }
});
