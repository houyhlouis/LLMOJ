// Transactional review and activation. Uses actual problem services and SQL, private object bytes in memory.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { randomUUID, randomBytes } = require("node:crypto");
const { Readable } = require("node:stream");
const configPath = process.env.LLMOJ_PROBLEM_ARCHIVE_PLAN_TEST_DB_CONFIG;

test("reviewed ZIP activates atomically in MariaDB and a lost reply is replayed", {
  skip: !configPath && "needs LLMOJ_PROBLEM_ARCHIVE_PLAN_TEST_DB_CONFIG", timeout: 120000
}, async t => {
  const { judgeTypes, hash, exportZip } = require("./archive-plan-harness.cjs");
  const { DataSource } = require("typeorm");
  const { ProblemArchivePlanService } = require("./problem-archive-plan.service.ts");
  const { ProblemArchivePlanEntity } = require("./problem-archive-plan.entity.ts");
  const { ProblemFileService } = require("./problem-file.service.ts");
  const { ProblemEntity } = require("./problem.entity.ts");
  const { ProblemJudgeInfoEntity } = require("./problem-judge-info.entity.ts");
  const { ProblemFileEntity } = require("./problem-file.entity.ts");
  const { ProblemSampleEntity } = require("./problem-sample.entity.ts");
  const { DeferredFileDeletionEntity } = require("./deferred-file-deletion.entity.ts");
  const { UserEntity } = require("../user/user.entity.ts");
  const { UserAuthEntity } = require("../auth/user-auth.entity.ts");
  const { FileService } = require("../file/file.service.ts");
  const { FileEntity } = require("../file/file.entity.ts");
  const { ArchiveError } = require("../archive/safe-zip.ts");

  const {ProblemActiveDataEntity: Active} = require("./problem-active-data.entity.ts");
  const {ProblemDataVersionEntity: Version} = require("./problem-data-version.entity.ts");
  const {ProblemDataVersionService: Versions} = require("./problem-data-version.service.ts");
  const {readJudgingInputs} = require("./problem.service.ts");
  const entities = [UserEntity, UserAuthEntity, FileEntity, ProblemEntity, ProblemSampleEntity, ProblemJudgeInfoEntity,
    ProblemFileEntity, DeferredFileDeletionEntity, ProblemArchivePlanEntity, Active, Version];
  const prefix = "plan_" + randomBytes(6).toString("hex") + "_";
  const options = require("js-yaml").load(await fs.readFile(configPath, "utf8")).services.database;
  assert.equal(options.database, "llmoj_test_problem_archive_plan");
  const db = new DataSource({ ...options, entities, entityPrefix: prefix, migrationsRun: false, synchronize: false });
  await db.initialize();
  t.after(async () => {
    try {
      for (const entity of [...entities].reverse()) {
        const name = db.getMetadata(entity).tableName;
        assert(name.startsWith(prefix));
        await db.query("DROP TABLE IF EXISTS `" + name + "`");
      }
    } finally { await db.destroy(); }
  });
  await db.synchronize();

  const work = await fs.mkdtemp(path.join(os.tmpdir(), "archive-plan-sql-"));
  const prior = process.env.HYHOJ_ARCHIVE_WORK_DIRECTORY;
  process.env.HYHOJ_ARCHIVE_WORK_DIRECTORY = work;
  t.after(async () => {
    if (prior === undefined) delete process.env.HYHOJ_ARCHIVE_WORK_DIRECTORY;
    else process.env.HYHOJ_ARCHIVE_WORK_DIRECTORY = prior;
    await fs.rm(work, { recursive: true, force: true });
  });
  const repo = entity => db.getRepository(entity);
  const createUser = username => repo(UserEntity).save({ username, email: username + "@example.test", nickname: "",
    bio: "", avatarInfo: "", isAdmin: false, acceptedProblemCount: 0, submissionCount: 0, rating: 0, publicEmail: false });
  const actor = await createUser("setter");
  const other = await createUser("other");
  const { config, types } = judgeTypes();
  const raw = types.type("Traditional").getDefaultJudgeInfo();
  const problem = await repo(ProblemEntity).save({ ownerId: actor.id, privateTestData: false, type: "Traditional", isPublic: false,
    locales: ["en_US"], submissionCount: 0, acceptedSubmissionCount: 0 });
  const problemId = problem.id;
  await repo(ProblemJudgeInfoEntity).insert({ problemId, judgeInfo: raw, submittable: true });

  let mayEdit = true;
  const access = { userHasPermission: async () => mayEdit, authorizeProblemMutation: async () => {} };
  const privileges = { userHasPrivilege: async (_actor, permission) => permission === "ViewSite", permissionDecision: async () => mayEdit };
  const sessions = new Map(), objects = new Map(), locksInUse = new Map(), events = [];
  const locks = { async lock(key, task) {
    const previous = locksInUse.get(key) || Promise.resolve();
    const next = Promise.withResolvers();
    locksInUse.set(key, next.promise);
    await previous;
    try { return await task(); } finally { next.resolve(); if (locksInUse.get(key) === next.promise) locksInUse.delete(key); }
  } };
  const uploads = { async withSealedArchive(user, id, sessionId, read) {
    assert.equal(id, problemId);
    assert.equal(user.id, actor.id);
    const archive = sessions.get(sessionId);
    if (!archive) throw new ArchiveError("UPLOAD_SESSION_EXPIRED");
    return await read(archive);
  } };
  const store = Object.assign(Object.create(FileService.prototype), {
    fileRepository: repo(FileEntity), bucket: "zip-plan",
    minioClient: {
      statObject: async (_bucket, uuid) => ({ size: objects.get(uuid).length }),
      getObject: async (_bucket, uuid) => Readable.from([objects.get(uuid)]),
      async putObject(_bucket, uuid, stream) {
        const parts = [];
        for await (const part of stream) parts.push(part);
        objects.set(uuid, Buffer.concat(parts));
      }
    },
    // Model an immutable, server-generated copy; FileService still performs its ordinary checks and registration.
    async findUpload(uuid) { return objects.has(uuid) ? { name: uuid, etag: hash(objects.get(uuid)), size: objects.get(uuid).length } : null; },
    async sealObjects(uploadUuid, size, sources) {
      const uuid = randomUUID(), bytes = Buffer.from(objects.get(sources[0].name));
      objects.set(uuid, bytes);
      return { uuid, uploadUuid, size, sha256: hash(bytes) };
    },
    async discardUploads(uuids) { for (const id of uuids) objects.delete(id); },
    deleteUnfinishedUploadedFile(uuid) { objects.delete(uuid); }
  });
  await repo(ProblemSampleEntity).insert({problemId,data:[]});
  const versions = new Versions(repo(Version),{readJudgingInputs:(id,tx)=>readJudgingInputs(id,tx,types)},store,config);
  await versions.onModuleInit();
  const active = async () => {
    const row=await repo(Active).findOneByOrFail({problemId});
    assert.equal(row.digest,(await versions.current(problem)).digest);
    return row;
  };
  const files = new ProblemFileService(db, repo(ProblemFileEntity), types, store, config,
    { generationCache: { invalidate: async () => {} } }, locks, access,
    { lockProblemById: async (id, _mode, task) => await task(await repo(ProblemEntity).findOneBy({ id })) });
  const service = () => new ProblemArchivePlanService(db, uploads, store, files, access, privileges, types, locks, config,
    { log: async (...args) => events.push(args) });
  const plans = service();

  async function archive(entries) {
    const bytes = await exportZip(entries), uploadSessionId = randomUUID(), uuid = randomUUID();
    objects.set(uuid, bytes);
    sessions.set(uploadSessionId, { uuid, size: bytes.length, sha256: hash(bytes), expiresAt: new Date(Date.now() + 7200000) });
    return uploadSessionId;
  }
  const inspect = (id, replaceExisting = false) => plans.inspect(actor, { problemId, uploadSessionId: id, replaceExisting });
  const validate = judgeInfo => plans.validate(actor, { problemId, judgeInfo });
  const request = (plan, choices = []) => ({ problemId, planId: plan.id, digest: plan.report.digest, choices });
  async function visible() {
    return {
      problem: await repo(ProblemEntity).findBy({ id: problemId }),
      settings: await repo(ProblemJudgeInfoEntity).findBy({ problemId }),
      files: await repo(ProblemFileEntity).find({ where: { problemId }, order: { filename: "ASC" } }),
      registry: await repo(FileEntity).find({ order: { id: "ASC" } }),
      deferred: await repo(DeferredFileDeletionEntity).find({ order: { uuid: "ASC" } }),
      objects: [...objects].map(([id, b]) => [id, hash(b)]).sort(),
      events: [...events]
    };
  }
  const rawUpload = randomUUID();
  objects.set(rawUpload, Buffer.from("a"));
  assert.equal(await files.addProblemFile(problem, "TestData", { size: 1, uuid: rawUpload }, "1.in", false, actor), null);
  const originalFile = await repo(ProblemFileEntity).findOneByOrFail({ problemId, filename: "1.in" });
  // A pre-hash file participates by content; validation must leave the old null hash untouched.
  await repo(FileEntity).update({ uuid: originalFile.uuid }, { sha256: null });
  const upload = await archive([["set/1.in", "new"], ["set/1.ans", "ans"], ["__MACOSX/._set", "metadata"]]);

  await t.test("legacy raw upload, read-only validate/inspect, skipped/renamed files, exact apply and durable replay", async () => {
    const before = await visible(), pin=await active();
    const validated = await validate({ ...raw, timeLimit: 160 });
    assert.notEqual(validated.report.digest, (await validate()).report.digest);
    assert.deepEqual(await inspect(upload, false), {error:"FILE_ALREADY_EXISTS"});
    const { plan } = await inspect(upload, true);
    assert.deepEqual(await visible(), before);
    assert.equal((await repo(FileEntity).findOneBy({ uuid: originalFile.uuid })).sha256, null);
    assert.deepEqual(plan.report.files.replaced, [{filename:"1.in",oldSize:1,size:3}]);
    assert.deepEqual(plan.report.files.added, [{filename:"1.ans",size:3}]);
    assert.deepEqual(plan.report.files.skipped, [{filename:"__MACOSX/._set",reason:"ARCHIVE_METADATA"}]);
    assert.deepEqual(plan.report.files.renamed, [{from:"set/1.in",to:"1.in"},{from:"set/1.ans",to:"1.ans"}]);
    assert.deepEqual(await plans.apply(other, request(plan)), {error:"PLAN_EXPIRED"});
    assert.deepEqual(await plans.apply(actor, {...request(plan),digest:hash("other")}), {error:"PLAN_MISMATCH"});
    mayEdit = false;
    assert.deepEqual(await plans.apply(actor, request(plan)), {error:"PERMISSION_DENIED"});
    mayEdit = true;
    assert.deepEqual(await visible(), before);
    const [first, duplicate] = await Promise.all([plans.apply(actor, request(plan)), service().apply(actor, request(plan))]);
    assert.deepEqual(first, duplicate);
    assert.equal(first.digest, plan.report.digest);
    assert.equal(first.importedFiles.length, 2);
    const published=await active();
    assert.equal(Number(published.generation),Number(pin.generation)+1);
    assert.notEqual(published.versionId,pin.versionId);
    const version=await versions.findById(published.versionId);
    assert.deepEqual(version.judgeInfo.subtasks[0].testcases, [{inputFile:"1.in",outputFile:"1.ans"}]);
    assert.equal(events.length, 1);
    assert.deepEqual(first.detectedTestcases, [{inputFile:"1.in",outputFile:"1.ans"}]);
    assert.deepEqual((await validate()).report.digest, plan.report.digest);
    assert.equal((await validate()).report.baseRevision, first.judgeInfoRevision);
    assert.equal((await repo(DeferredFileDeletionEntity).findOneBy({uuid:originalFile.uuid})).uuid,originalFile.uuid);
    assert.equal((await repo(ProblemJudgeInfoEntity).findOneBy({problemId})).judgeInfo.subtasks,null);
    const after = await visible();
    const sealed = sessions.get(upload);
    sessions.delete(upload);
    assert.deepEqual(await service().apply(actor, request(plan)), first);
    sessions.set(upload,sealed);
    assert.deepEqual(await visible(), after);
  });

  for (const change of ["settings","submittable","type","file"]) await t.test("conflict after " + change + " change installs nothing", async () => {
    const { plan } = await inspect(upload, true);
    if (change === "settings") await repo(ProblemJudgeInfoEntity).update({problemId}, {judgeInfo:{...raw,timeLimit:200}});
    if (change === "submittable") await repo(ProblemJudgeInfoEntity).update({problemId}, {submittable:false});
    if (change === "type") await repo(ProblemEntity).update(problemId, {type:"SubmitAnswer"});
    if (change === "file") {
      const uuid = randomUUID();
      objects.set(uuid,Buffer.from("xyz"));
      await files.addProblemFile(problem, "TestData", {size:3,uuid}, "1.in", false, actor);
    }
    const before = await visible();
    assert.deepEqual(await plans.apply(actor, request(plan)), {error:"PLAN_CONFLICT",currentRevision:(await validate()).report.baseRevision});
    assert.deepEqual(await visible(), before);
    await repo(ProblemEntity).update(problemId,{type:"Traditional"});
    await repo(ProblemJudgeInfoEntity).update({problemId}, {judgeInfo:raw,submittable:true});
  });

  await t.test("changes during staging are fenced at file activation and its staged copies are removed", async () => {
    const { plan } = await inspect(upload,true), original = files.addProblemFilesFromDisk.bind(files);
    let before;
    files.addProblemFilesFromDisk = (p, type, disk, opts) => original(p,type,disk,{
      ...opts, authorize: async () => {
        if (!before) {
          await repo(ProblemJudgeInfoEntity).update({problemId}, {submittable:false});
          before = await visible();
        }
        await opts.authorize();
      }
    });
    try {
      const response = await plans.apply(actor, request(plan));
      assert.deepEqual(response,{error:"PLAN_CONFLICT",currentRevision:(await validate()).report.baseRevision});
      assert.deepEqual(await visible(),before);
    } finally {
      files.addProblemFilesFromDisk = original;
      await repo(ProblemJudgeInfoEntity).update({problemId}, {submittable:true});
    }
  });

  await t.test("complete scoped ambiguity choices, expiry and discard", async () => {
    const session = await archive([["x.in","x"],["x.ans","yes"],["x.out","no"]]);
    const choice = [{input:"x.in",output:"x.ans"}];
    const { plan } = await inspect(session);
    const before = await visible();
    assert.deepEqual(plan.report.ambiguous,[{input:"x.in",candidates:["x.ans","x.out"]}]);
    assert(plan.report.problems.some(p => p.code === "EXPLICIT_TESTCASES_REQUIRED"));
    assert.deepEqual(await plans.apply(actor,request(plan)),{error:"AMBIGUOUS_TESTCASES"});
    assert.deepEqual(await plans.apply(actor,request(plan,[{input:"x.in",output:"1.ans"}])),{error:"PLAN_MISMATCH"});
    assert.deepEqual(await plans.apply(actor,request(plan,[...choice,...choice])),{error:"PLAN_MISMATCH"});
    assert.deepEqual(await plans.apply(actor,request(plan,choice)),{error:"EXPLICIT_TESTCASES_REQUIRED"});
    assert.deepEqual(await visible(),before);
    await repo(ProblemJudgeInfoEntity).update({problemId},{judgeInfo:{...raw,
      subtasks:[{scoringType:"Sum",testcases:[{inputFile:"1.in",outputFile:"1.ans"}]}]}});
    const explicit = (await inspect(session)).plan;
    assert.equal(explicit.report.subtasks[0].testcases[0].source,"explicit");
    const result = await plans.apply(actor,request(explicit, choice));
    assert.deepEqual(result.detectedTestcases,[{inputFile:"x.in",outputFile:"x.ans"}]);
    assert.equal(result.digest,(await validate()).report.digest);
    assert.deepEqual(await plans.apply(actor,request(explicit,[{input:"x.in",output:"x.out"}])),{error:"PLAN_MISMATCH"});
    const discarded = (await inspect(session,true)).plan;
    await plans.discard(actor,{problemId,planId:discarded.id});
    assert.deepEqual(await plans.apply(actor,request(discarded,choice)),{error:"PLAN_EXPIRED"});
    const expired = (await inspect(session,true)).plan;
    await repo(ProblemArchivePlanEntity).update(expired.id,{expiresAt:new Date(Date.now()-1000)});
    assert.deepEqual(await plans.apply(actor,request(expired,choice)),{error:"PLAN_EXPIRED"});
    await plans.expirePlans();
    assert.equal(await repo(ProblemArchivePlanEntity).countBy({id:expired.id}),0);
    assert.equal(await repo(ProblemArchivePlanEntity).countBy({id:explicit.id}),1);
  });

  await t.test("distinct ZIP names that collide under the MariaDB filename collation never partially install", async () => {
    const session = await archive([["e.txt","one"],["é.txt","two"]]);
    const { plan } = await inspect(session);
    const before = await visible();
    assert.deepEqual(await plans.apply(actor,request(plan)), {error:"ZIP_FILENAME_CONFLICT"});
    assert.deepEqual(await visible(),before);
    assert.equal((await repo(ProblemArchivePlanEntity).findOneBy({id:plan.id})).receipt, null);
  });

  await t.test("quota is checked again on claim; the plan and the immutable bytes stay intact", async () => {
    const { plan } = await inspect(upload,true), before = await visible();
    config.config.resourceLimit.problemTestdataSize = 1;
    try { assert.deepEqual(await plans.apply(actor,request(plan)),{error:"TOTAL_SIZE_TOO_LARGE"}); }
    finally { config.config.resourceLimit.problemTestdataSize = 8 * 1024 ** 3; }
    assert.deepEqual(await visible(),before);
    assert.deepEqual(await fs.readdir(work),[]);
  });

  await t.test("moving managed files through ZIP, direct upload and rename protects the destination", async () => {
    const classification = async () => (await repo(ProblemEntity).findOneByOrFail({id:problemId})).privateTestData;
    assert.equal(await classification(),false);
    const name = "sample-managed-" + randomUUID() + "-original.zip";
    const session = await archive([["case/" + name,"archive"],["other/readme.txt","note"]]);
    const { plan } = await inspect(session);
    const applied = await plans.apply(actor,request(plan));
    assert.ok(applied.importedFiles.some(file=>file.filename === "case__" + name));
    assert.equal(await classification(),true);
    await repo(ProblemEntity).update(problemId,{privateTestData:false});
    const uploadId = randomUUID();
    objects.set(uploadId, Buffer.from("a"));
    assert.equal(await files.addProblemFile(problem,"TestData",{size:1,uuid:uploadId},name,false,actor),null);
    assert.equal(await classification(),true);
    await repo(ProblemEntity).update(problemId,{privateTestData:false});
    const beforeRename = await active();
    assert.equal(await files.renameProblemFile(problem,"TestData","1.in","ai-managed-case-1.in",actor),true);
    assert.equal(await classification(),true);
    assert.notEqual((await active()).versionId,beforeRename.versionId);
    assert.equal(await files.renameProblemFile(problem,"TestData","ai-managed-case-1.in","1.in",actor),true);
    assert.equal((await active()).versionId,beforeRename.versionId);
    await files.removeProblemFiles(problem,"TestData",["1.in"],actor);
    assert.notEqual((await active()).versionId,beforeRename.versionId);
    assert.equal(await classification(),true);
  });
});
