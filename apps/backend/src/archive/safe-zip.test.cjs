// Test data archives are read with the same rules as the judge's answer archives (@libreoj/judge-protocol/archive):
// real ZIP files whose names, sizes, checksums or data are wrong are refused, and nothing of them stays behind.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");
const ts = require("typescript");
require("reflect-metadata");
require.extensions[".ts"] = (module, filename) =>
  module._compile(
    ts.transpileModule(fs.readFileSync(filename, "utf8"), {
      compilerOptions: { target: ts.ScriptTarget.ES2020, experimentalDecorators:true, emitDecoratorMetadata:true, module: ts.ModuleKind.CommonJS, esModuleInterop: true }
    }).outputText,
    filename
  );
const { extractSafeZip, detectArchivePairs, ArchiveError } = require("./safe-zip.ts");
const { autoMatchInputToOutput, autoMatchOutputToInput } = require("../problem-type/common/auto-match-input-output.ts");
const { pairTestcaseFiles, resolvePairing } = require("@libreoj/judge-protocol/testcase-pairing");
const { automaticAllocationSnapshot } = require("../ai/ai-allocation-review.ts");
const examples = require("../../../../packages/judge-protocol/test/testcase-pairing.json");

// The extraction keeps 2 GiB free beside its files; a test's temporary directory may be smaller
const statfs = fs.promises.statfs;
fs.promises.statfs = async () => ({ bavail: 1024 ** 2, bsize: 1024 ** 2 });
test.after(() => (fs.promises.statfs = statfs));

const root = fs.mkdtempSync(path.join(os.tmpdir(), "llmoj-safe-zip-"));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

/** A ZIP archive written byte by byte: entries of name, data, and optionally method 8, descriptor, size, crc, mode. */
function zip(entries) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name);
    const data = Buffer.from(entry.data ?? "");
    const method = entry.method ?? 0;
    const compressed = entry.compressed ?? (method === 8 ? zlib.deflateRawSync(data) : data);
    const crc = entry.crc ?? zlib.crc32(data);
    const size = entry.size ?? data.length;
    const flags = 0x800 | (entry.descriptor ? 0x08 : 0);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    if (!entry.descriptor) {
      local.writeUInt32LE(crc, 14);
      local.writeUInt32LE(compressed.length, 18);
      local.writeUInt32LE(size, 22);
    }
    local.writeUInt16LE(name.length, 26);
    const parts = [local, name, compressed];
    if (entry.descriptor) {
      const descriptor = Buffer.alloc(16);
      descriptor.writeUInt32LE(0x08074b50, 0);
      descriptor.writeUInt32LE(crc, 4);
      descriptor.writeUInt32LE(compressed.length, 8);
      descriptor.writeUInt32LE(size, 12);
      parts.push(descriptor);
    }
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(0x031e, 4);
    header.writeUInt16LE(20, 6);
    header.writeUInt16LE(flags, 8);
    header.writeUInt16LE(method, 10);
    header.writeUInt32LE(crc, 16);
    header.writeUInt32LE(compressed.length, 20);
    header.writeUInt32LE(size, 24);
    header.writeUInt16LE(name.length, 28);
    header.writeUInt32LE((entry.mode ?? 0o100644) * 0x10000, 38);
    header.writeUInt32LE(offset, 42);
    central.push(header, name);
    locals.push(...parts);
    offset += parts.reduce((sum, part) => sum + part.length, 0);
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

let count = 0;
async function extract(content) {
  const directory = path.join(root, String(count++));
  fs.mkdirSync(directory);
  fs.writeFileSync(path.join(directory, "archive.zip"), content);
  const destination = path.join(directory, "files");
  try {
    return { result: await extractSafeZip(path.join(directory, "archive.zip"), destination), destination };
  } catch (error) {
    // Nothing of a refused archive stays
    assert.deepEqual(fs.existsSync(destination) ? fs.readdirSync(destination) : [], []);
    throw error;
  }
}
const refused = (content, code) =>
  assert.rejects(extract(content), error => error instanceof ArchiveError && error.code === code);

test("reversing x.in and x2.in keeps the discovered testcase order", () => {
  const files = ["x.in", "x.out", "x2.in", "x2.out"].map(filename => ({ filename }));
  const pairs = [
    { inputFile: "x.in", outputFile: "x.out" },
    { inputFile: "x2.in", outputFile: "x2.out" }
  ];
  for (const order of [files, files.toReversed()]) {
    assert.deepEqual(autoMatchInputToOutput(order)[0].testcases, pairs);
    assert.deepEqual(pairTestcaseFiles(order.map(f => f.filename), { direction: "inputToOutput" }).pairs, pairs);
  }
});

test("automatic discovery reports both answers and ZIP preview refuses either order", async () => {
  const files = ["x.in", "x.ans", "x.out"].map(filename => ({ filename }));
  for (const order of [files, files.toReversed()]) {
    await refused(zip(order.map(({ filename }) => ({ name: filename }))), "AMBIGUOUS_ZIP_PAIR");
    assert.deepEqual(autoMatchInputToOutput(order), [{
      scoringType: "Sum", testcases: [], automaticPairingError: {file: "x.in", candidates: ["x.ans","x.out"]}
    }]);
  }
});

function* permutations(items) {
  if (!items.length) yield [];
  for (const [i, item] of items.entries()) {
    for (const rest of permutations(items.toSpliced(i, 1))) yield [item, ...rest];
  }
}
for (const {name, files, options, expected, choices, resolved} of examples) {
  test(`shared pairing, judge preprocessing and import preflight agree: ${name}`, () => {
    for (const order of permutations(files)) {
      const input = order.map(filename => ({ filename, uuid: filename }));
      const pairing = pairTestcaseFiles(order, options);
      assert.deepEqual(pairing, expected);
      if (choices) assert.deepEqual(resolvePairing(pairing, choices, options), resolved);
      const inputsLead = options.direction === "inputToOutput";
      const match = inputsLead ? autoMatchInputToOutput : autoMatchOutputToInput;
      const [subtask] = match(input, options.counterpartOptional);
      if (expected.ambiguous.length) {
        const {file, candidates} = expected.ambiguous[0];
        assert.deepEqual(subtask.automaticPairingError, {file, candidates});
        assert.deepEqual(subtask.testcases, []);
        assert.throws(() => detectArchivePairs(input, options), {code: "AMBIGUOUS_ZIP_PAIR"});
        if (inputsLead) assert.throws(() => automaticAllocationSnapshot({}, input, !!options.counterpartOptional),
          {code: "AMBIGUOUS_TESTCASE_FILES"});
      } else {
        assert.deepEqual(JSON.parse(JSON.stringify(subtask.testcases)), expected.pairs);
        assert.deepEqual(detectArchivePairs(input, options), expected.pairs);
        if (inputsLead) assert.deepEqual(JSON.parse(JSON.stringify(
          automaticAllocationSnapshot({}, input, !!options.counterpartOptional).judgeInfo.subtasks[0].testcases
        )), expected.pairs);
      }
    }
  });
}

test("an archive's files are extracted under flattened names, stored, deflated or with sizes after the data", async () => {
  const { result, destination } = await extract(
    zip([
      { name: "data/1.in", data: "1 2\n" },
      { name: "data/1.out", data: "3\n", method: 8 },
      { name: "data/sub/2.in", data: "x".repeat(5000), method: 8, descriptor: true },
      { name: "data/__MACOSX/._1.in", data: "skipped" }
    ])
  );
  assert.deepEqual(
    result.files.map(file => [file.filename, file.size]),
    [
      ["1.in", 4],
      ["1.out", 2],
      ["sub__2.in", 5000]
    ]
  );
  assert.deepEqual(result.pairs, [{ inputFile: "1.in", outputFile: "1.out" }]);
  assert.deepEqual(result.skippedFiles, ["data/__MACOSX/._1.in"]);
  assert.equal(fs.readFileSync(path.join(destination, "sub__2.in"), "utf8"), "x".repeat(5000));
});

test("nested managed ZIP files stay explicit-only after their paths are flattened and stored", async () => {
  const { ProblemTypeTraditionalService } = require("../problem-type/types/traditional/problem-type.service.ts");
  const uuid = "7426ba21-95a0-4432-94a1-3e26849fced2";
  const inputs = ["ordinary", "nested/real", `nested/ai-managed-${uuid}-1`, `nested/sample-managed-${uuid}-2`];
  const names = inputs.flatMap(name => [name+".in",name+".out"]);
  const {result, destination} = await extract(zip(names.map(name => ({name:"data/"+name,data:name}))));
  const expected = ["nested__real","ordinary"].map(stem => ({inputFile:stem+".in",outputFile:stem+".out"}));
  assert.deepEqual(result.pairs, expected);
  const saved = result.files.map(({filename}) => ({filename}));
  assert.deepEqual(autoMatchInputToOutput(saved)[0].testcases, expected);
  assert.deepEqual(autoMatchOutputToInput(saved)[0].testcases, expected);
  assert.deepEqual(automaticAllocationSnapshot({},saved,false).judgeInfo.subtasks[0].testcases,expected);
  const service = new ProblemTypeTraditionalService({config:{resourceLimit:{problemTimeLimit:1000, problemMemoryLimit:256}}});
  const info = service.getDefaultJudgeInfo();
  info.subtasks = [{scoringType:"Sum",testcases:inputs.slice(2).map(name=>{
    const flat = name.replaceAll("/", "__");
    assert.equal(fs.readFileSync(path.join(destination, flat+".in"), "utf8"),name+".in");
    return {inputFile:flat+".in",outputFile:flat+".out"};
  })}];
  service.validateAndFilterJudgeInfo(info,saved,false);
  assert.deepEqual(service.preprocessJudgeInfo(info,saved),info);
});

test("names that could leave the destination, links, and names given twice are refused", async () => {
  await refused(zip([{ name: "../1.in", data: "1" }]), "UNSAFE_ZIP_PATH");
  await refused(zip([{ name: "/etc/passwd", data: "1" }]), "UNSAFE_ZIP_PATH");
  await refused(zip([{ name: "link", data: "/etc/passwd", mode: 0o120777 }]), "UNSAFE_ZIP_ENTRY");
  await refused(
    zip([
      { name: "1.in", data: "1" },
      { name: "1.IN", data: "2" }
    ]),
    "DUPLICATE_ZIP_PATH"
  );
});

test("a file larger than it declares, or whose checksum or data is wrong, is refused with nothing left", async () => {
  await refused(
    zip([
      { name: "1.in", data: "fine" },
      { name: "2.in", data: "y".repeat(100000), method: 8, size: 10 }
    ]),
    "ZIP_EXPANSION_LIMIT"
  );
  await refused(
    zip([
      { name: "1.in", data: "fine" },
      { name: "2.in", data: "checksum", crc: 1 }
    ]),
    "ZIP_INTEGRITY_ERROR"
  );
  await refused(
    zip([{ name: "1.in", data: "damaged", method: 8, compressed: Buffer.from([0xff, 0xff]) }]),
    "ZIP_INTEGRITY_ERROR"
  );
  await refused(zip([{ name: "1.in", data: "short", size: 100 }]), "ZIP_INTEGRITY_ERROR");
});

test("what isn't a ZIP archive is refused", async () => {
  await refused(Buffer.from("not a zip archive, though long enough to be one"), "INVALID_ZIP");
  await refused(Buffer.from("tiny"), "ZIP_SIZE_LIMIT");
  const valid = zip([{ name: "1.in", data: "1" }]);
  await refused(valid.subarray(0, valid.length - 5), "INVALID_ZIP");
});

test("test-data ZIP validates merged automatic pairs and stored allocations before committing any file", async t => {
  const { ProblemArchiveService } = require("../problem/problem-archive.service.ts");
  const { FileEntity } = require("../file/file.entity.ts");
  const previous = process.env.HYHOJ_ARCHIVE_WORK_DIRECTORY;
  process.env.HYHOJ_ARCHIVE_WORK_DIRECTORY = root;
  t.after(() => {
    if (previous === undefined) delete process.env.HYHOJ_ARCHIVE_WORK_DIRECTORY;
    else process.env.HYHOJ_ARCHIVE_WORK_DIRECTORY = previous;
  });
  async function put(type, subtasks, existing, names, expectedError) {
    const files = existing.map(filename => ({filename}));
    const source = zip(names.map(name=>({name})));
    const problem = {id:1,type};
    let lease;
    let copies = 0;
    const service = Object.assign(Object.create(ProblemArchiveService.prototype), {
      problemService: {findProblemById:async () => problem, getProblemJudgeInfo:async () => [{subtasks},true]},
      problemAccess: {userHasPermission:async () => true},
      userPrivilegeService: {userHasPrivilege:async () => true,permissionDecision:async () => true},
      userService: {findUserById:async id => ({id})}, auditService:{log:async () => {}},
      lockService: {lock:(_key,fn) => fn()}, connection:{transaction:fn => fn({})},
      redisService: {getClient:() => ({setex: async (_key,_ttl,v) => {lease=v;}, quit: async () => {}}),
        cacheGet: async () => lease, cacheDelete: async () => {lease=null;}},
      fileService: {prepareUploadRequest:async () => ({uuid:"upload"}),
        processUploadRequest:async () => {copies++;return Object.assign(new FileEntity(), {uuid:"sealed"});},
        downloadFileToPath:async (_id,dest) => {await fs.promises.writeFile(dest,source); return source.length;},
        deleteFile:async () => () => {copies--;}
      },
      problemFiles:{getProblemFiles:async () => files, addProblemFilesFromDisk:async (_p,_type,added,options) => {
        await options.authorizeCommit({}, problem);
        files.push(...added);
        return added;
      }}
    });
    const user = {id:2};
    const request = {filename:"data.zip",problemId:1,uploadInfo:{size:source.length}};
    const signed = await service.importTestDataZip(user,request);
    request.uploadInfo.uuid = signed.signedUploadRequest.uuid;
    const response = await service.importTestDataZip(user,request);
    assert.equal(copies,0);
    assert.equal(lease,null);
    if (expectedError) {
      assert.deepEqual(response,expectedError);
      assert.deepEqual(files.map(f=>f.filename),existing);
    } else {
      assert.equal(response.error,undefined);
      assert.deepEqual(files.map(f=>f.filename),[...existing,...names]);
    }
    return response;
  }
  await put("Traditional",null,["x.in","x.ans"],["x.out"],{error:"AMBIGUOUS_ZIP_PAIR"});
  await put("Traditional",[{points:80,testcases:[{}]}],[],["x.in"],{
    error:"INVALID_JUDGE_INFO",judgeInfoError:["POINTS_SUM_UP_TO_LESS_THAN_100_SUBTASKS",80]
  });
  await put("Traditional",[{points:100,testcases:[{points:80}]}],[],["x.in"],{
    error:"INVALID_JUDGE_INFO",judgeInfoError:["POINTS_SUM_UP_TO_LESS_THAN_100_TESTCASES",1,80]
  });
  const accepted = await put("Interaction",null,[],["x.in","x.ans","x.out"]);
  assert.deepEqual(accepted.detectedTestcases,[{inputFile:"x.in"}]);
});

test("legacy ZIP import can claim a sealed session after another extraction, checking current quota, archive limits and claim deadline", async t => {
  const crypto = require("node:crypto");
  const { ProblemArchiveService } = require("../problem/problem-archive.service.ts");
  const { ProblemFileService } = require("../problem/problem-file.service.ts");
  const { ProblemFileEntity } = require("../problem/problem-file.entity.ts");
  const { ProblemEntity } = require("../problem/problem.entity.ts");
  const { UserEntity } = require("../user/user.entity.ts");
  const { FileEntity } = require("../file/file.entity.ts");
  const { archiveFixture } = require("../../test/archive-upload-fixture.cjs");
  const previous = process.env.HYHOJ_ARCHIVE_WORK_DIRECTORY;
  process.env.HYHOJ_ARCHIVE_WORK_DIRECTORY = root;
  t.after(() => {
    if (previous === undefined) delete process.env.HYHOJ_ARCHIVE_WORK_DIRECTORY;
    else process.env.HYHOJ_ARCHIVE_WORK_DIRECTORY = previous;
  });
  const objects = new Map(), visible = [], audit = [];
  const digest = bytes => crypto.createHash("sha256").update(bytes).digest("hex");
  const files = {
    signUploadPart: async (_id,_size,_expiry,key) => ({key}),
    async sealArchiveUpload(uuid,size,target) {
      const src = objects.get("staging/archive/"+uuid+"/1");
      objects.set(target, Buffer.from(src));
      return {uuid:target,uploadUuid:uuid,size,sha256:digest(src)};
    },
    async registerSealedUpload(sealed,manager) { await manager.insert(FileEntity,sealed); return sealed; },
    discardArchiveParts:async uuid=>objects.delete("staging/archive/"+uuid+"/1"),
    archiveObjectSize:async id=>objects.get(id)?.length,
    async downloadFileToPath(id,destination) {const bytes=objects.get(id); await fs.promises.writeFile(destination,bytes); return bytes.length;},
    async uploadFile(id,source) {
      const bytes=Buffer.concat(await source.toArray());
      objects.set(id,bytes);
      return digest(bytes);
    },
    getFileSizes:async ids=>ids.map(id=>objects.get(id).length),
    deleteUnfinishedUploadedFile:id=>objects.delete(id)
  };
  const {owner,problem,service:uploads,api} = archiveFixture(files);
  const config = {resourceLimit:{problemTestdataSize:1000,problemTestdataFiles:100}};
  const manager = {
    findOne:async entity=>entity === ProblemEntity ? problem : entity === UserEntity ? owner : {},
    findBy:async () => visible,
    save:async (entity,row) => {if (entity === ProblemFileEntity) visible.push({...row});}
  };
  const problemFiles = Object.assign(Object.create(ProblemFileService.prototype), {
    lockManageProblemFile:(_id,_type,work)=>work(problem),
    redisService:{generationCache:{invalidate:async()=>{}}},
    configService:{config}, connection:{transaction:(_isolation,work)=>work(manager)}, fileService:files
  });
  let clock=Date.now(), wait=0;
  t.mock.method(Date,"now",()=>clock);
  const service = Object.assign(Object.create(ProblemArchiveService.prototype), {
    archiveUploads:uploads, redisService:{cacheGet:async()=>null},
    lockService:{lock:async (_key,work)=>{clock+=wait;return await work();}},
    problemService:{findProblemById:async ()=>problem,getProblemJudgeInfo:async()=>[{},true]},
    userService:{findUserById:async ()=>owner}, problemAccess:{userHasPermission:async ()=>true},
    userPrivilegeService:{userHasPrivilege:async()=>false,permissionDecision:async()=>true},
    auditService:{log:async (...args)=>audit.push(args)}, fileService:files, problemFiles
  });
  async function seal(bytes) {
    const req={problemId:problem.id,size:bytes.length};
    const prepared=await api.prepare(owner,req);
    objects.set(prepared.signedUploadRequest.key,bytes);
    const uuid=prepared.uploadSession.uuid;
    assert.deepEqual(await api.complete(owner,{problemId:problem.id,uuid}),{state:"sealed"});
    return {problemId:problem.id,filename:"data.zip",uploadInfo:{uuid,size:bytes.length}};
  }
  const req=await seal(zip([{name:"1.in",data:"1 2"},{name:"1.ans",data:"3"}]));
  const sealedKeys=[...objects.keys()];
  wait=11*60000;
  config.resourceLimit.problemTestdataSize=2;
  assert.deepEqual(await service.importTestDataZip(owner,req),{error:"TOTAL_SIZE_TOO_LARGE"});
  assert.deepEqual(visible,[]);
  assert.deepEqual([...objects.keys()],sealedKeys);
  wait=0;
  config.resourceLimit.problemTestdataSize=8;
  const result=await service.importTestDataZip(owner,req);
  assert.deepEqual(result.detectedTestcases,[{inputFile:"1.in",outputFile:"1.ans"}]);
  assert.deepEqual(visible.map(f=>[f.filename,objects.get(f.uuid).toString()]),[["1.in","1 2"],["1.ans","3"]]);
  const oversized=await seal(zip([{name:"2.in",data:"x",size:256*1024**2+1}]));
  assert.deepEqual(await service.importTestDataZip(owner,oversized),{error:"ZIP_FILE_SIZE_LIMIT"});
  wait=48*3600000+1;
  assert.deepEqual(await service.importTestDataZip(owner,req),{error:"UPLOAD_SESSION_EXPIRED"});
  assert.equal(audit.length,1);
  assert.equal(visible.length,2);
});
