// Actual D3 session claims, D2 plan rows, private draft creation, registration, audit and re-export.
// Object bytes stay in memory. The separate file-sealing suite exercises MinIO itself.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { randomBytes, randomUUID } = require("node:crypto");
const { Readable } = require("node:stream");

const configPath = process.env.LLMOJ_PROBLEM_PACKAGE_TEST_DB_CONFIG;
test("native package review, transfer, semantic readback and transactional rollback", {
  skip: !configPath && "needs LLMOJ_PROBLEM_PACKAGE_TEST_DB_CONFIG", timeout: 150000
}, async t => {
  const {judgeTypes, hash} = require("./archive-plan-harness.cjs");
  String.prototype.format ||= function (...args) { return require("node:util").format(String(this), ...args); };
  const {DataSource} = require("typeorm");
  const {ProblemPackageService} = require("./problem-package.service.ts");
  const {ProblemPackageController} = require("./problem-package.controller.ts");
  const {ProblemAccessService} = require("./problem-access.service.ts");
  const {ProblemArchiveUploadService} = require("./problem-archive-upload.service.ts");
  const {ProblemArchiveUploadEntity: Upload} = require("./problem-archive-upload.entity.ts");
  const {ProblemArchivePlanEntity: Plan} = require("./problem-archive-plan.entity.ts");
  const {ProblemEntity: Problem} = require("./problem.entity.ts");
  const {ProblemJudgeInfoEntity: Settings} = require("./problem-judge-info.entity.ts");
  const {ProblemSampleEntity: Sample} = require("./problem-sample.entity.ts");
  const {ProblemFileEntity: Mapping} = require("./problem-file.entity.ts");
  const {ProblemTagEntity: Tag} = require("./problem-tag.entity.ts");
  const {ProblemTagMapEntity: TagMap} = require("./problem-tag-map.entity.ts");
  const {LocalizedContentEntity: Localized} = require("../localized-content/localized-content.entity.ts");
  const {LocalizedContentService} = require("../localized-content/localized-content.service.ts");
  const {UserEntity: User} = require("../user/user.entity.ts");
  const {UserPrivilegeEntity: Grant} = require("../user/user-privilege.entity.ts");
  const {UserPrivilegeService} = require("../user/user-privilege.service.ts");
  const {UserPermissionRuleEntity: Rule} = require("../access/user-permission-rule.entity.ts");
  const {UserAuthEntity: Auth} = require("../auth/user-auth.entity.ts");
  const {AuditLogEntity: Audit} = require("../audit/audit-log.entity.ts");
  const {AuditService} = require("../audit/audit.service.ts");
  const {FileEntity: File} = require("../file/file.entity.ts");
  const {FileService} = require("../file/file.service.ts");
  const {bareProblemServices} = require("./problem-test-services.cjs");
  const {readPackageZip, packageDigest} = require("./problem-package.ts");

  const {ProblemStatementRevisionEntity: Revision}=require("./problem-statement-revision.entity.ts");
  const {AiGeneratedFileEntity: Protected} = require("../ai/ai-generated-file.entity.ts");
  const {AiManifestFileEntity: Owned} = require("../ai/ai-testdata-manifest.entity.ts");
  const {ProblemActiveDataEntity: Active} = require("./problem-active-data.entity.ts");
  const {ProblemDataVersionEntity: Version} = require("./problem-data-version.entity.ts");
  const entities = [User, Auth, Grant, Rule, File, Problem, Revision, Sample, Settings, Tag, TagMap, Localized, Mapping, Upload, Plan, Audit, Protected, Owned, Active, Version];
  const options = require("js-yaml").load(await fs.readFile(configPath, "utf8")).services.database;
  assert.equal(options.database, "llmoj_test_problem_package");
  const prefix = "pkg_" + randomBytes(6).toString("hex") + "_";
  const db = new DataSource({...options, entities, entityPrefix:prefix, migrationsRun:false, synchronize:false});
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
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "package-mariadb-"));
  const beforeDir = process.env.HYHOJ_ARCHIVE_WORK_DIRECTORY;
  process.env.HYHOJ_ARCHIVE_WORK_DIRECTORY = path.join(root,"work");
  t.after(async () => {
    if (beforeDir == null) delete process.env.HYHOJ_ARCHIVE_WORK_DIRECTORY;
    else process.env.HYHOJ_ARCHIVE_WORK_DIRECTORY = beforeDir;
    await fs.rm(root,{recursive:true,force:true});
  });
  const repo = entity => db.getRepository(entity);
  async function user(username) {
    return await repo(User).save({username, email:username+"@example.test", nickname:"", bio:"", avatarInfo:"",
      isAdmin:false, acceptedProblemCount:0, submissionCount:0, rating:0, publicEmail:false});
  }
  const setter = await user("firstsetter"), importer = await user("newsetter");
  const objects = new Map(), waiting = new Map();
  let allowModify = true, afterUpload, corrupt = false;
  const privileges = new UserPrivilegeService(db,repo(Grant),null);
  const access = new ProblemAccessService(db,privileges,null,{config:{preference:{security:{allowEveryoneCreateProblem:true}}}});
  access.userHasPermission=async (actor,problem,action)=>allowModify && actor.id === problem.ownerId && action === "Modify";
  const delegation = {userId:setter.id, privilegeType:"CreateProblem"};
  await repo(Grant).insert(delegation);
  await repo(Grant).insert({userId:importer.id, privilegeType:"ManageProblem"});
  const deny = permission=>repo(Rule).save({userId:setter.id, permission, allowed:false});
  const clearDeny = ()=>repo(Rule).delete({userId:setter.id});
  const locks = {async lock(key, action) {
    const tail = (waiting.get(key) || Promise.resolve()).catch(()=>{}).then(action);
    waiting.set(key,tail);
    try {return await tail;} finally {if (waiting.get(key) === tail) waiting.delete(key);}
  }};
  const store = Object.assign(Object.create(FileService.prototype), {
    bucket:"fixture", fileRepository:repo(File),
    minioClient:{
      async statObject(_bucket, uuid) {return {size:objects.get(uuid).length};},
      async getObject(_bucket, uuid) {return Readable.from([objects.get(uuid)]);},
      async fPutObject(_bucket, uuid, filename) {
        const bytes = await fs.readFile(filename);
        objects.set(uuid, corrupt ? Buffer.alloc(bytes.length) : bytes);
        if (afterUpload) await afterUpload();
      },
      async removeObject(_bucket, uuid) {objects.delete(uuid);}
    },
    signDownloadLink:async ({uuid, expiresSeconds}) => {assert.equal(expiresSeconds,600);return "fixture:"+uuid;}
  });
  const {types, config} = judgeTypes();
  Object.assign(config.config.resourceLimit, {problemAdditionalFileFiles:100, problemAdditionalFileSize:10**6});
  const versions=await require("./problem-test-services.cjs").trackJudgingData(db);
  const problems = bareProblemServices();
  problems.connection=db;
  problems.problemRepository=repo(Problem);
  problems.problemFileRepository=repo(Mapping);
  problems.submissionService={setSubmissionsPublic:async()=>{}};
  problems.problemTypeFactoryService=types;
  problems.localizedContentService = new LocalizedContentService(repo(Localized), {cacheDelete:async()=>{}});
  const uploads = new ProblemArchiveUploadService(db,access,privileges,store,locks);
  const audit = new AuditService(repo(Audit));
  const service = () => new ProblemPackageService(db,uploads,store,access,privileges,types,problems,locks,config,audit);
  const api = () => new ProblemPackageController(service());
  const fixtures = path.join(__dirname,"../../test/fixtures/problem-package");

  async function sealed(owner, bytes) {
    const uuid = randomUUID(), sealedUuid = randomUUID(), size=bytes.length, sha256=hash(bytes);
    objects.set(sealedUuid,Buffer.from(bytes));
    await repo(File).insert({uuid:sealedUuid, uploadUuid:uuid, uploadTime:new Date(), size, sha256});
    await repo(Upload).insert({uuid, ownerId:owner.id, problemId:0, size, expectedSha256:sha256, sealedUuid,
      state:"sealed", createdAt:new Date(), expiresAt:new Date(Date.now()+7200_000)});
    return uuid;
  }
  async function state() {
    return {
      objects:[...objects].map(([k,b])=>[k,hash(b)]).sort(),
      counts:await Promise.all([File, Problem, Settings, Sample, Mapping, Localized, Audit, Protected].map(e=>repo(e).count())),
    };
  }
  async function inspect(owner, id) {
    return (await api().inspect(owner,{uploadSessionId:id})).plan;
  }
  const apply = (actor, plan) => api().import(actor,{planId:plan.id,digest:plan.report.digest});
  await t.test("ordinary creation can be open while package storage is manager/delegated-setter only",async ()=>{
    const ordinary=await user("ordinary");
    assert.equal(await access.userHasCreateProblemPermission(ordinary),true);
    const count=await repo(Upload).count();
    // A multipart reservation exercises admission and the durable scope without requiring a signed form.
    const reserve=actor=>uploads.prepare(actor,0,32*1024**2 + 1);
    await assert.rejects(reserve(ordinary),{code:"PERMISSION_DENIED"});
    assert.equal(await repo(Upload).count(),count);
    assert((await reserve(setter)).uploadSession);
    assert((await reserve(importer)).uploadSession);
    assert.equal(await repo(Upload).count(),count + 2);
  });
  let traditional;
  for (const name of ["traditional","interaction","communication","submit-answer"]) {
    await t.test(name + " imports privately; re-export to a second owner preserves the semantic digest", async () => {
      const fixture = Buffer.from(await fs.readFile(path.join(fixtures,name+".zip.b64"),"ascii"),"base64");
      const session = await sealed(setter,fixture);
      const before = await state();
      assert.deepEqual(await api().inspect(importer,{uploadSessionId:session}), {error:"PERMISSION_DENIED"});
      const plan = await inspect(setter,session);
      assert.deepEqual(await state(), before);
      assert.equal(plan.report.totalPoints,100);
      assert.deepEqual(plan.report.subtasks.map(s => [s.points,s.testcaseCount]),[[25,1],[75,1]]);
      assert.deepEqual(plan.report.package.locales,["en_US","zh_CN"]);
      assert.deepEqual(await api().import(setter,{planId:plan.id,digest:hash("bad")}),{error:"PLAN_MISMATCH"});
      assert.deepEqual(await apply(importer,plan),{error:"PLAN_EXPIRED"});
      const [created, replay] = await Promise.all([apply(setter,plan),apply(setter,plan)]);
      assert.deepEqual(created,replay);
      assert.equal((await repo(Plan).findOneByOrFail({id:plan.id})).receipt.problemId,created.problemId);
      const first = await repo(Problem).findOneByOrFail({id:created.problemId});
      const pointer=await repo(Active).findOneByOrFail({problemId:first.id});
      assert.equal(Number(pointer.generation),1);
      assert.equal(pointer.digest,(await versions.current(first)).digest);
      assert.equal(first.isPublic,false);
      assert.equal(first.privateTestData,true, "old archives lack a classification");
      assert.equal(first.ownerId,setter.id);
      assert.equal(String((await repo(Revision).findOneByOrFail({problemId:first.id})).revision),"1");
      assert.equal(first.displayId,null);
      assert.deepEqual((await repo(Sample).findOneByOrFail({problemId:first.id})).data,[{inputData:"5\n",outputData:"5\n"}]);
      const exported = await api().export(setter,{problemId:first.id});
      assert.equal(exported.digest, plan.report.digest);
      assert(exported.download.expiresAt > new Date());
      const transferred = objects.get(exported.download.url.slice(8));
      const next = await inspect(importer,await sealed(importer,transferred));
      assert.equal(next.report.digest,plan.report.digest);
      const second = await apply(importer,next);
      assert.notEqual(second.problemId,first.id);
      assert.equal((await repo(Problem).findOneByOrFail({id:second.problemId})).ownerId,importer.id);
      assert.equal((await api().export(importer,second)).digest, exported.digest);
      if (name === "traditional") traditional={problemId:first.id,session,fixture,copy:second.problemId};
    });
  }

  await t.test("the imported history governs validation failures and survives private re-export",async()=>{
    const {seedValidation,checkTransferredValidation}=require("../ai/ai-transfer-validation.fixture.cjs");
    const source=await apply(setter,await inspect(setter,await sealed(setter,traditional.fixture)));
    const old=await repo(Mapping).findBy({...source,type:"TestData"});
    const oldHashes=new Set(old.map(row=>hash(objects.get(row.uuid))));
    assert.deepEqual(new Set((await repo(Protected).findBy(source)).map(row=>row.sha256)),oldHashes);
    const [removed,held]=await seedValidation(db,source.problemId,objects);
    const outgoing=await api().export(setter,source);
    assert.equal(outgoing.package.version,2);
    const plan=await inspect(importer,await sealed(importer,objects.get(outgoing.download.url.slice(8))));
    assert.equal(plan.report.digest,outgoing.digest);
    const copy=await apply(importer,plan);
    const hashes=new Set((await repo(Protected).findBy(copy)).map(row=>row.sha256));
    assert(!hashes.has(removed));
    assert.deepEqual(hashes,new Set([...oldHashes,held]));
    await checkTransferredValidation(db,copy.problemId,objects);
  });

  await t.test("publishing a transferred problem preserves the data boundary even without an originating job", async () => {
    const {ProblemController} = require("./problem.controller.ts");
    const viewer = await user("viewer");
    const downloads = Object.assign(Object.create(ProblemController.prototype), {
      problemService:problems, problemFiles:problems,
      problemAccess:Object.assign(Object.create(access), {
        userHasPermission:async (_, problem, right) => right === "View" && problem.isPublic
      }),
      fileService:{signDownloadLink:async ({uuid})=>objects.get(uuid).toString("hex")}
    });
    const transfer = async (privateTestData, filename) => {
      const source = await apply(setter, await inspect(setter,await sealed(setter,traditional.fixture)));
      await repo(Problem).update(source.problemId,{privateTestData});
      const bytes = Buffer.from("private archive");
      const uuid = randomUUID();
      objects.set(uuid,bytes);
      await repo(File).insert({uuid,uploadTime:new Date(),size:bytes.length,sha256:hash(bytes)});
      await repo(Mapping).insert({...source,filename,type:"TestData",uuid});
      const exported = await api().export(setter,source);
      const zip = objects.get(exported.download.url.slice(8));
      const plan = await inspect(importer,await sealed(importer,zip));
      assert.equal(plan.report.digest,exported.digest);
      const {problemId} = await apply(importer,plan);
      const copy = await problems.findProblemById(problemId);
      await problems.setProblemPublic(copy,true);
      const stored = await repo(Mapping).findOneByOrFail({problemId,filename});
      assert.deepEqual(objects.get(stored.uuid),bytes);
      return downloads.downloadProblemFiles(viewer,{problemId,type:"TestData",filenameList:[filename]});
    };
    assert.deepEqual(await transfer(true,"renamed.zip"),{error:"PERMISSION_DENIED"});
    assert.deepEqual(await transfer(false,"sample-managed-"+randomUUID()+"-original.zip"),{error:"PERMISSION_DENIED"});
    assert.deepEqual(await transfer(false,"ordinary.zip"),{downloadInfo:[
      {filename:"ordinary.zip",downloadUrl:Buffer.from("private archive").toString("hex")}
    ]});
  });

  await t.test("decimal weights survive export, review and storage by the next owner", async () => {
    const problemId = traditional.copy;
    const {judgeInfo} = await repo(Settings).findOneByOrFail({problemId});
    const [first, second] = judgeInfo.subtasks;
    first.points = 14.5;
    second.points = 85.5;
    first.scoringType = "Sum";
    first.testcases = [4.25,95.75].map(points => ({...first.testcases[0], points}));
    await repo(Settings).update({problemId}, {judgeInfo});
    const exported = await api().export(importer,{problemId});
    const bytes = objects.get(exported.download.url.slice(8));
    const plan = await inspect(setter,await sealed(setter,bytes));
    assert.deepEqual(plan.report.subtasks.map(group => group.points), [14.5,85.5]);
    assert.deepEqual(plan.report.subtasks[0].testcases.map(c => c.points), [4.25,95.75]);
    const received = await apply(setter,plan);
    const stored = await repo(Settings).findOneByOrFail({problemId:received.problemId});
    assert.deepEqual(stored.judgeInfo.subtasks, judgeInfo.subtasks);
    assert.equal((await api().export(setter,received)).digest, exported.digest);
  });

  await t.test("a rolled-back history write retries the same sealed files once with a fresh draft and receipt",async()=>{
    const plan=await inspect(setter,traditional.session);
    const before=await repo(Problem).count(), audits=await repo(Audit).count();
    const create=problems.createProblem;
    const attempts=[];
    problems.createProblem=(owner,type,statement,tags,save,authorize)=>
      create(owner,type,statement,tags,async(draft,manager,saved)=>{
        await save(draft,manager,saved);
        attempts.push({problemId:draft.id,files:(await manager.findBy(Mapping,{problemId:draft.id})).map(f=>f.uuid).sort()});
        assert(await manager.countBy(Protected,{problemId:draft.id}));
        if(attempts.length===1) throw Object.assign(new Error("snapshot changed"),{driverError:{errno:1020}});
      },authorize);
    let result;
    try {result=await apply(setter,plan);}
    finally {problems.createProblem=create;}
    assert.equal(attempts.length,2);
    assert.notEqual(attempts[0].problemId,attempts[1].problemId);
    assert.deepEqual(attempts[0].files,attempts[1].files);
    assert.equal(await repo(Protected).countBy({problemId:attempts[0].problemId}),0);
    assert.equal(result.problemId,attempts[1].problemId);
    assert.deepEqual(await apply(setter,plan),result);
    assert.equal(await repo(Problem).count(),before+1);
    assert.equal(await repo(Audit).count(),audits+1);
  });

  await t.test("after a lost commit acknowledgement every registered object survives and the receipt works without the upload",async () => {
    const session=await sealed(setter,traditional.fixture), plan=await inspect(setter,session);
    const before=await repo(Problem).count();
    const oldCreate=problems.createProblem;
    problems.createProblem=async (...args)=>{
      await oldCreate(...args);
      throw Error("commit acknowledgement lost");
    };
    try {await assert.rejects(apply(setter,plan),/acknowledgement lost/);}
    finally {problems.createProblem=oldCreate;}
    assert.equal(await repo(Problem).count(),before + 1);
    const receipt=(await repo(Plan).findOneByOrFail({id:plan.id})).receipt;
    const registered=await repo(Mapping).findBy({problemId:receipt.problemId});
    assert(registered.length > 0);
    for (const {uuid} of registered) assert.equal(hash(objects.get(uuid)),(await repo(File).findOneByOrFail({uuid})).sha256);
    await repo(Upload).update(session,{expiresAt:new Date(Date.now()-1000)});
    assert.deepEqual(await apply(setter,plan),receipt);
    assert.equal(await repo(Problem).count(),before + 1);
  });

  await t.test("attachment and data grants are independent; auth changes while building a ZIP release no URL",async () => {
    const req={problemId:traditional.problemId};
    const bytes=require("../archive/zip.fixture.cjs").zip([{name:"PRIVATE_HELPER.cpp",data:"PRIVATE_ARCHIVE_CONTROL"}]);
    const uuid=randomUUID(), filename="sample-managed-"+randomUUID()+"-original.zip";
    objects.set(uuid,bytes);
    await repo(File).insert({uuid,uploadTime:new Date(),size:bytes.length,sha256:hash(bytes)});
    await repo(Mapping).insert({...req,type:"TestData",filename,uuid});
    await deny("DownloadProblemAttachments");
    // A killed exporter left its work tree on disk. The next owner reclaims only abandoned native-package trees.
    const abandoned=path.join(process.env.HYHOJ_ARCHIVE_WORK_DIRECTORY,"llmoj-package-v1-Aabc11");
    await fs.mkdir(abandoned);
    await fs.writeFile(path.join(abandoned,"private"),"interrupted");
    await fs.utimes(abandoned,new Date(0),new Date(0));
    const omitted=await api().export(setter,req);
    await assert.rejects(fs.stat(abandoned),{code:"ENOENT"});
    assert(omitted.package.omissions.some(o=>o.path==="attachments/*"));
    const file=path.join(root,"omitted.zip");
    await fs.writeFile(file,objects.get(omitted.download.url.slice(8)));
    const parsed=await readPackageZip(file,path.join(root,"view"),types,true);
    assert(parsed.data.files.every(f=>f.type==="TestData"));
    const original=parsed.data.files.findIndex(f=>f.filename===filename);
    assert(original>=0);
    assert.deepEqual(await fs.readFile(parsed.paths[original]),bytes);
    assert(!JSON.stringify(parsed.data.statement).includes("PRIVATE_ARCHIVE_CONTROL"));
    assert(!JSON.stringify(parsed).includes("题意.txt"));
    assert.equal(packageDigest(parsed.data),omitted.digest);
    await clearDeny();
    const before=await state();
    afterUpload=()=>deny("DownloadProblemAttachments");
    assert.deepEqual(await api().export(setter,req),{error:"PERMISSION_DENIED"});
    assert.deepEqual(await state(),before);
    afterUpload=null;
    await clearDeny();
    await deny("ReadProblemData");
    assert.deepEqual(await api().export(setter,req),{error:"PERMISSION_DENIED"});
    await clearDeny();
    allowModify=false;
    assert.deepEqual(await api().export(setter,req),{error:"PERMISSION_DENIED"});
    allowModify=true;
    assert.deepEqual(await state(),before);
  });

  await t.test("quota, permission, storage and readback failures leave zero new rows and objects",async () => {
    for (const fault of ["quota","grant","bytes","semantic"]) {
      const plan=await inspect(setter,traditional.session), before=await state();
      const originalRead = problems.createProblem;
      if (fault==="quota") afterUpload=async()=>{config.config.resourceLimit.problemAdditionalFileFiles=0;};
      if (fault==="grant") afterUpload=()=>repo(Grant).delete(delegation);
      if (fault==="bytes") corrupt=true;
      if (fault==="semantic") problems.createProblem=(owner,type,statement,tags,onCreated,authorize) =>
        originalRead(owner,type,statement,tags,async (p,manager,saved)=>{
          await manager.update(Sample,{problemId:p.id},{data:[]});
          await onCreated(p,manager,saved);
        },authorize);
      try {
        const codes={quota:"TOO_MANY_FILES",grant:"PERMISSION_DENIED",bytes:"ZIP_INTEGRITY_ERROR",semantic:"PLAN_MISMATCH"};
        assert.deepEqual(await apply(setter,plan),{error:codes[fault]});
        assert.equal((await repo(Plan).findOneByOrFail({id:plan.id})).receipt,null);
        assert.deepEqual(await state(),before);
      } finally {
        problems.createProblem=originalRead; afterUpload=null; corrupt=false;
        if (fault==="grant") await repo(Grant).insert(delegation);
        config.config.resourceLimit.problemAdditionalFileFiles=100;
      }
    }
    const plan=await inspect(setter,traditional.session);
    const before=await state();
    await api().discard(setter,{planId:plan.id});
    assert.deepEqual(await apply(setter,plan),{error:"PLAN_EXPIRED"});
    const expired=await inspect(setter,traditional.session);
    await repo(Plan).update(expired.id,{expiresAt:new Date(Date.now()-1000)});
    assert.deepEqual(await apply(setter,expired),{error:"PLAN_EXPIRED"});
    assert.deepEqual(await state(),before);
    assert.deepEqual(await fs.readdir(process.env.HYHOJ_ARCHIVE_WORK_DIRECTORY),[]);
  });
});
