// Isolated DTO and service persistence tests; no database, Redis, files, or live OJ calls.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const ts = require("typescript");
require("reflect-metadata");
require.extensions[".ts"] = (module, filename) =>
  module._compile(
    ts.transpileModule(fs.readFileSync(filename, "utf8"), {
      compilerOptions: {
        target: ts.ScriptTarget.ES2019,
        module: ts.ModuleKind.CommonJS,
        esModuleInterop: true,
        experimentalDecorators: true,
        emitDecoratorMetadata: true
      }
    }).outputText,
    filename
  );
const { plainToInstance } = require("class-transformer");
const { validateSync } = require("class-validator");
const { CreateProblemRequestDto } = require("./dto/create-problem-request.dto.ts");
const { UpdateProblemStatementRequestDto } = require("./dto/update-problem-statement-request.dto.ts");
const { mergeStatement, statementData, statementDigest, statementSnapshot, advanceStatement } = require("./problem-statement.ts");
const {ProblemStatementRevisionEntity} = require("./problem-statement-revision.entity.ts");
const {AccessGuard}=require("../access/access.guard.ts");
const {randomUUID}=require("node:crypto");
const { bareProblemServices } = require("./problem-test-services.cjs");
const { ProblemEntity, ProblemType } = require("./problem.entity.ts");
const { ProblemSampleEntity } = require("./problem-sample.entity.ts");
const { LocalizedContentType } = require("../localized-content/localized-content.entity.ts");
const { Locale } = require("../common/locale.type.ts");
const localized = (title = "Only a title", contentSections = []) => ({ locale: Locale.en_US, title, contentSections });
const statement = (contents = [localized()]) => ({
  localizedContents: contents,
  samples: [],
  problemTagIds: [],
  difficulty: null,
  originalProblem: ""
});
const errors = (type, value) =>
  validateSync(plainToInstance(type, value), { whitelist: true, forbidNonWhitelisted: true });
function fakeService() {
  const service = bareProblemServices(),
    saved = [],
    localizedWrites = [],
    deleted = [];
  const sample = { problemId: 42, data: [{ inputData: "1", outputData: "2" }] };
  const manager = {
    save: async entity => {
      if (entity instanceof ProblemEntity && entity.id == null) entity.id = 42;
      saved.push(entity);
      return entity;
    },
    insert: async (entity,row)=>{assert.equal(entity,ProblemStatementRevisionEntity);saved.push(row);},
    findOneBy: async entity => entity===ProblemSampleEntity?sample:null,
    findOne: async () => ({ id: 42, locales: [Locale.en_US], originalProblem: "old source" }),
    update: async (type, id, changes) => saved.push({ type, id, changes })
  };
  let transactions = 0;
  service.connection = {
    transaction: async (_level, callback) => {
      transactions++;
      return callback(manager);
    }
  };
  service.problemTypeFactoryService = { type: () => ({ getDefaultJudgeInfo: () => ({}) }) };
  service.localizedContentService = {
    createOrUpdate: async (id, type, locale, content) => localizedWrites.push({ id, type, locale, content }),
    invalidateCache:async()=>{},
    delete: async (...args) => deleted.push(args)
  };
  service.setProblemTags = async () => {};
  service.lockAndCheckPermission=async()=>true;
  service.getProblemTagIdsByProblem=async()=>[];
  const audits=[];
  service.auditService={logInTransaction:async(tx,actor,action,data)=>{assert.equal(tx,manager);audits.push({actor,action,data});}};
  service.getProblemAllLocalizedContents = async () => [
    localized("Existing title", [{ type: "Text", sectionTitle: "Description", text: "Previous body" }])
  ];
  return { service, saved, audits, localizedWrites, deleted, sample, transactions: () => transactions };
}
test("create and update DTOs accept title-only and explicitly empty statement/sample fields", () => {
  for (const contents of [[localized()], [localized("Only a title", [{ type: "Text", sectionTitle: "", text: "" }])]]) {
    assert.equal(
      errors(CreateProblemRequestDto, { type: ProblemType.Traditional, statement: statement(contents) }).length,
      0
    );
    assert.equal(errors(UpdateProblemStatementRequestDto, { problemId: 42, ...statement(contents) }).length, 0);
  }
  const withBlankSample = statement([
    localized("Title", [{ type: "Sample", sectionTitle: "", sampleId: 0, text: "" }])
  ]);
  withBlankSample.samples = [{ inputData: "", outputData: "" }];
  assert.equal(
    errors(CreateProblemRequestDto, { type: ProblemType.Traditional, statement: withBlankSample }).length,
    0
  );
});
test("a second language can remain an incomplete draft", () => {
  const contents = [
    localized("Title"),
    { locale: Locale.zh_CN, title: "", contentSections: [{ type: "Text", sectionTitle: "", text: "草稿" }] }
  ];
  assert.equal(
    errors(CreateProblemRequestDto, { type: ProblemType.Traditional, statement: statement(contents) }).length,
    0
  );
});
test("creation rejects missing, empty and whitespace-only titles", () => {
  for (const contents of [[], [localized("")], [localized(" \t\n")], [{ locale: Locale.en_US, contentSections: [] }]])
    assert.ok(
      errors(CreateProblemRequestDto, { type: ProblemType.Traditional, statement: statement(contents) }).length > 0
    );
});
test("real type, locale uniqueness and length restrictions remain", () => {
  for (const contents of [
    [localized("x".repeat(121))],
    [localized("Title", [{ type: "Text", sectionTitle: "x".repeat(121), text: "" }])],
    [localized("Title", [{ type: "Text", sectionTitle: "", text: 3 }])],
    [localized("First"), localized("Second")]
  ])
    assert.ok(
      errors(CreateProblemRequestDto, { type: ProblemType.Traditional, statement: statement(contents) }).length > 0
    );
  for (const value of [null, {}, "invalid"])
    assert.ok(
      errors(CreateProblemRequestDto, {
        type: ProblemType.Traditional,
        statement: { ...statement(), localizedContents: value }
      }).length > 0
    );
  for (const difficulty of [-1, 4001, 1.5, "800"])
    assert.ok(errors(UpdateProblemStatementRequestDto, { problemId: 42, ...statement(), difficulty }).length > 0);
});
test("service creates a title-only problem without invented body, samples, difficulty or source", async () => {
  const f = fakeService();
  const problem = await f.service.createProblem({ id: 7 }, ProblemType.Traditional, statement(), []);
  assert.equal(problem.difficulty, null);
  assert.equal(problem.originalProblem, "");
  assert.deepEqual(f.saved.find(x => x instanceof ProblemSampleEntity).data, []);
  assert.equal(f.localizedWrites.find(x => x.type === LocalizedContentType.ProblemContent).content, "[]");
});
test("editing can delete every section, sample, source and difficulty", async () => {
  const f = fakeService(),
    problem = { id: 42, locales: [Locale.en_US], difficulty: 1200, originalProblem: "old source" };
  const result=await f.service.updateProblemStatement(problem,{problemId:42,...statement()},{id:7});
  assert.match(result.revision,/^1\./);
  assert.deepEqual(f.saved.find(x=>x instanceof ProblemSampleEntity).data,[]);
  assert.equal(f.audits[0].data.oldStatement.originalProblem,"old source");
  assert.equal(f.audits[0].data.newStatement.revision,result.revision);
  assert.equal(problem.difficulty, null);
  assert.equal(problem.originalProblem, "");
  assert.equal(f.localizedWrites.find(x => x.type === LocalizedContentType.ProblemContent).content, "[]");
});
test("partial updates preserve omitted existing title, statement and samples", async () => {
  const f = fakeService(),
    problem = { id: 42, locales: [Locale.en_US] };
  await f.service.updateProblemStatement(
    problem,
    { problemId: 42, localizedContents: [{ locale: Locale.en_US }], problemTagIds: [],difficulty:100 },
    {id:7}
  );
  assert.equal(f.audits[0].data.newStatement.localizedContents[0].title,"Existing title");
  assert.match(f.audits[0].data.newStatement.localizedContents[0].contentSections[0].text,/Previous body/);
  assert.deepEqual(f.sample.data, [{ inputData: "1", outputData: "2" }]);
});
test("service rejects clearing the last title before any persistence", async () => {
  for (const title of ["", " \n\t"]) {
    const f = fakeService();
    await assert.rejects(
      f.service.updateProblemStatement(
        { id: 42, locales: [Locale.en_US] },
        { problemId: 42, ...statement([localized(title)]) },
        {id:7}
      ),
      e => e.getStatus() === 400
    );
    assert.equal(f.transactions(),1);
    assert.equal(f.saved.length,0);
    await assert.rejects(
      f.service.createProblem({ id: 7 }, ProblemType.Traditional, statement([localized(title)]), []),
      e => e.getStatus() === 400
    );
    assert.equal(f.transactions(),1);
    assert.equal(f.saved.length,0);
  }
});

const link = (id, text="Explanation") => ({type:"Sample",sectionTitle:"Example",sampleId:id,text});
const datum = inputData=>({inputData,outputData:"\t0\r\n"});
function bilingual(){
  return statementData({
    localizedContents: [
      localized("Title",[{type:"Text",sectionTitle:"Custom",text:"  bytes\r\n"},link(0)]),
      {locale:"zh_CN",title:"",contentSections:[link(1,"  说明\n")]}
    ],
    samples:[datum("1"),datum("2")],difficulty:800,originalProblem:" source ",problemTagIds:[8,3,8]
  });
}

test("statement revision tracks ordered text, sample bytes and links, metadata and set membership",async()=>{
  const data=bilingual();
  const digest=statementDigest(data);
  assert.equal(statementDigest({...data,originalProblem:" source",problemTagIds:[8,3],isPublic:true,judgeInfo:{},originalProblemTitle:"cached"}),digest);
  for(const edit of [
    x=>x.localizedContents.reverse(),x=>x.localizedContents.pop(),x=>x.localizedContents[0].title+=" ",
    x=>x.localizedContents[0].contentSections.reverse(),x=>x.localizedContents[0].contentSections[0].text+="\n",
    x=>x.localizedContents[0].contentSections[0].sectionTitle+="!",x=>x.localizedContents[1].contentSections[0].text+=" ",
    x=>x.localizedContents[1].contentSections[0].sampleId=0,x=>x.samples.reverse(),
    x=>x.samples[0].inputData+=" ",x=>x.samples[1].outputData+="\n",x=>x.difficulty=null,
    x=>x.originalProblem="",x=>x.problemTagIds.pop()
  ]){
    const value=structuredClone(data);
    edit(value);
    assert.notEqual(statementDigest(value),digest);
  }
  const row={revision:"9007199254740993",digest:"old"};
  assert.equal(statementSnapshot(data,row).revision,row.revision+"."+digest);
  const advanced=await advanceStatement({update:async(entity,id,next)=>{
    assert.equal(entity,ProblemStatementRevisionEntity); assert.equal(id,9); assert.equal(next.digest,digest);
  }},9,data,row);
  assert.equal(advanced.revision,"9007199254740994."+digest);
  assert.equal(statementSnapshot(data).revision,"0."+digest);
});

test("older requests retain omitted languages, order and fields, and only explicit deletions remove a language",()=>{
  const old=bilingual(), before=structuredClone(old);
  const patch={localizedContents:[{locale:"zh_CN"}],problemTagIds:[3,8]};
  const flipped=mergeStatement(old,patch);
  assert.deepEqual(flipped,{...old,localizedContents:[...old.localizedContents].reverse()});
  assert.deepEqual(mergeStatement(flipped,{...patch,localizedContents:[{locale:"en_US"}]}),old);
  const keep={localizedContents:[{locale:"en_US"}],problemTagIds:[3]};
  const single=mergeStatement(old,{...keep,removedLocales:["zh_CN"]});
  assert.deepEqual(single.localizedContents,[old.localizedContents[0]]);
  assert.deepEqual(mergeStatement(single,{...keep,removedLocales:["zh_CN"]}),single);
  for (const diff of [{removedLocales:["en_US"]},{removedLocales:["zh_CN","zh_CN"]},
    {localizedContents:[localized(),localized()]},{localizedContents:[]},{localizedContents:[localized(" ")]},
    {...patch,removedLocales:["en_US"]}])
    assert.throws(()=>mergeStatement(old,{...keep,...diff}),error=>error.getStatus()===400);
  assert.deepEqual(old,before);
});

test("retained explanations follow unambiguous moves or insertion, never a deleted sample",()=>{
  const old=bilingual();
  const edit={localizedContents:[{locale:"en_US"}],problemTagIds:[]};
  const moved=mergeStatement(old,{...edit,samples:[datum("2"),datum("3"),datum("1")]});
  assert.equal(moved.localizedContents[0].contentSections[1].sampleId,2);
  assert.deepEqual(moved.localizedContents[1].contentSections,[link(0,"  说明\n")]);
  assert.throws(()=>mergeStatement(old,{...edit,samples:[datum("1")]}),/all languages/);
  assert.throws(()=>mergeStatement(old,{...edit,samples:[datum("2"),datum("1"),datum("2")]}),/all languages/);
  assert.equal(mergeStatement(old,{...edit,samples:[datum("1")],removedLocales:["zh_CN"]}).samples.length,1);
  const fixed=mergeStatement(old,{...edit,samples:[datum("2")],localizedContents:[localized("Title",[])]});
  assert.equal(fixed.localizedContents[1].contentSections[0].sampleId,0);
  for(const id of [-1,0.5,2,null,undefined])
    assert.throws(()=>mergeStatement(old,{...edit,localizedContents:[localized("Title",[link(id)])]}),/existing sample/);
});

test("the locked conflict contains the whole current statement and discloses nothing without current rights",async()=>{
  const f=fakeService(), problem={id:42}, actor={id:9};
  const request={problemId:42,revision:"expired",...statement(),problemTagIds:[9999]};
  const result=await f.service.updateProblemStatement(problem,request,actor);
  assert.equal(result.error,"STATEMENT_CHANGED");
  assert.deepEqual(result.current,statementSnapshot({...statement([localized("Existing title",[{type:"Text",sectionTitle:"Description",text:"Previous body"}])]),originalProblem:"old source",samples:f.sample.data}));
  assert.deepEqual(await f.service.updateProblemStatement(problem,{...result.current,revision:"expired",problemId:42},actor),{revision:result.current.revision});
  f.service.lockAndCheckPermission=async()=>false;
  assert.deepEqual(await f.service.updateProblemStatement(problem,request,actor),{error:"PERMISSION_DENIED"});
  assert.equal(f.audits.length+f.saved.length+f.localizedWrites.length,0);
});

test("save retries a rolled back snapshot conflict with a fresh lock and a single audit",async()=>{
  const f=fakeService(), run=f.service.connection.transaction;
  let calls=0;
  f.service.connection.transaction=async(...args)=>{
    if(++calls===1) throw Object.assign(new Error("record changed"),{driverError:{errno:1020}});
    return run(...args);
  };
  const result=await f.service.updateProblemStatement({id:42},{problemId:42,...statement()},{id:1});
  assert.match(result.revision,/^1\./);
  assert.equal(calls,2);
  assert.equal(f.audits.length,1);
});

test("problem creation validates optional identity and checks stale tabs before site privileges",async()=>{
  const value={statement:statement(),type:"Traditional",operationId:randomUUID(),expectedOwnerId:7};
  assert.equal(errors(CreateProblemRequestDto,value).length,0);
  assert.ok(errors(CreateProblemRequestDto,{...value,operationId:"invalid"}).length);
  assert.ok(errors(CreateProblemRequestDto,{...value,expectedOwnerId:0}).length);
  assert.equal(errors(UpdateProblemStatementRequestDto,{problemId:42,localizedContents:[{locale:"en_US"}],problemTagIds:[],removedLocales:["zh_CN"],revision:"r2"}).length,0);
  const guard=new AccessGuard({userHasPrivilege:()=>assert.fail("site lookup before the owner check")});
  for(const user of [null,{id:8}])
    await assert.rejects(guard.canActivate({getType:()=>"http",switchToHttp:()=>({getRequest:()=>({session:{user},route:{path:"/api/Problem/createProblem/"},body:value})})}),
      error=>error.getStatus()===200 && error.getResponse().error==="OPERATION_OWNER_CHANGED");
});

test("problem create recovers a lost reply before proof consumption and checks live access on every replay",async()=>{
  const {ProblemController}=require("./problem.controller.ts");
  const {SubmissionOperationEntity}=require("../submission/submission-operation.entity.ts");
  const receipts=[], events=[];
  const actor={id:7},req={socket:{destroyed:false}};
  let visible=true, loseReply=true;
  const manager={
    findOne:async()=>actor,
    insert:async(type,value)=>{
      assert.equal(type,SubmissionOperationEntity);
      receipts.push(value);
    }
  };
  const db={
    transaction:async(level,run)=>run(manager),
    getRepository:type=>{
      assert.equal(type,SubmissionOperationEntity);
      return {findOneBy:async key=>receipts.find(row=>Object.entries(key).every(([name,value])=>row[name]===value))};
    }
  };
  const controller=Object.assign(Object.create(ProblemController.prototype),{
    db,locks:{lock:async(key,run)=>run()},
    proof:{verify:async()=>{events.push("proof");return true;}},
    problemAccess:{
      userHasCreateProblemPermission:async()=>true,
      lockAndCheckPermission:async(tx,id,userId)=>{
        assert.equal(tx,manager);assert.equal(id,99);assert.equal(userId,actor.id);
        return visible;
      }
    },
    userPrivilegeService:{userHasPrivilege:async()=>true},
    auditService:{logInTransaction:async(tx,userId,action,details)=>{
      assert.equal(tx,manager);assert.equal(userId,actor.id);
      assert.equal(details.statement.revision,"saved");events.push(action);
    }},
    problemService:{createProblem:async(owner,type,data,tags,onCreated,authorize)=>{
      await authorize(manager);
      events.push("create");
      const created={id:99};
      await onCreated(created,manager,{...data,revision:"saved"},publish=>publish());
      if(loseReply){loseReply=false;throw new Error("reply lost");}
      return created;
    }}
  });
  const operationId=randomUUID(),body={type:"Traditional",statement:statement(),expectedOwnerId:7,operationId};
  const send=value=>controller.createProblem(actor,value,req);
  const response=await send(body);
  assert.deepEqual(response,{operationId,id:99,acceptedAt:receipts[0].acceptedAt,replayed:true});
  assert.equal(receipts[0].resource,"problem-create");
  assert.deepEqual(await send({...body,operationId:operationId.toUpperCase()}),response);
  assert.deepEqual(await send({...body,type:"Interaction"}),{error:"OPERATION_CONFLICT"});
  visible=false;
  await assert.rejects(send(body),error=>error.getStatus()===403);
  assert.equal(receipts.length,1);
  assert.deepEqual(events,["proof","create","problem.create"]);
  assert.deepEqual(await send({type:body.type,statement:body.statement}),{id:99});
  assert.equal(receipts.length,1);
  assert.equal(events.length,6);
});

test("tag deletion checks the current account, route and effective grants after locking every member and the tag", async () => {
  const {ProblemController} = require("./problem.controller.ts");
  const {ProblemTagEntity} = require("./problem-tag.entity.ts");
  const {UserEntity} = require("../user/user.entity.ts");
  const {UserPrivilegeService} = require("../user/user-privilege.service.ts");
  const {UserPermissionRuleEntity} = require("../access/user-permission-rule.entity.ts");
  const {UserPrivilegeEntity} = require("../user/user-privilege.entity.ts");
  for (const scenario of ["deleted","demoted","ViewSite","ViewProblem","ManageProblemTags","delegated","manager"]) {
    const actor = {id:1,isAdmin:true}, tag = {id:9}, members = [{problemId:3},{problemId:2}];
    const events = [];
    const databaseUser = {id:actor.id,isAdmin:false};
    const tx = {
      async findOne(type,{where,lock}) {
        if (type===ProblemEntity) { events.push(where.id); return {id:where.id,locales:["en_US"]}; }
        if (type===ProblemTagEntity) { events.push("tag"); return tag; }
        assert.equal(lock.mode,"pessimistic_read");
        if (type===UserEntity) {
          events.push("account");
          assert.equal(where.id,actor.id);
          return scenario==="deleted" ? null : databaseUser;
        }
        if (type===UserPermissionRuleEntity)
          return where.permission===scenario ? {allowed:false} : null;
        assert.equal(type,UserPrivilegeEntity);
        if (scenario==="demoted") return null;
        return where.privilegeType===(scenario==="delegated"?"ManageProblemTags":"ManageProblem") ? {} : null;
      },
      findBy:async()=>members
    };
    const db={manager:{findBy:async()=>members},transaction:async(_,write)=>write(tx)};
    const service = bareProblemServices();
    const privileges = new UserPrivilegeService(db);
    Object.assign(service,{connection:db,userPrivilegeService:privileges,findProblemTagById:async()=>tag,
      getProblemTagIdsByProblem:async()=>[tag.id],
      applyStatement:async(_tx,problem)=>events.push("edit-"+problem.id),deleteProblemTag:async()=>events.push("delete")});
    const controller = Object.assign(Object.create(ProblemController.prototype),{
      problemTags:service,problemService:service,problemAccess:service,userPrivilegeService:privileges
    });
    const allowed=["delegated","manager"].includes(scenario);
    assert.deepEqual(await controller.deleteProblemTag(actor,{id:tag.id}),allowed?{}:{error:"PERMISSION_DENIED"},scenario);
    assert.deepEqual(events,[2,3,"tag","account",...(allowed?["edit-3","edit-2","delete"]:[])],scenario);
  }
});

test("tag deletion retries only serialization failures, relocks every member and observes revocation",async()=>{
  const {ProblemController}=require("./problem.controller.ts");
  const service=bareProblemServices();
  const tag={id:22}, member={problemId:3}, attempts=[];
  const db={
    manager:{findBy:async()=>[member]},
    transaction:async(level,work)=>{
      assert.equal(level,"SERIALIZABLE");
      const locked=[];
      const manager={
        findOne:async(type,query)=>{
          assert.equal(query.lock.mode,"pessimistic_write");
          locked.push(query.where.id);
          return type===ProblemEntity ? {id:member.problemId,locales:[]} : tag;
        },
        findBy:async()=>[member]
      };
      attempts.push({manager,locked});
      return work(manager);
    }
  };
  let errors=[{driverError:{errno:1020}},{code:"ER_LOCK_DEADLOCK"}];
  Object.assign(service,{
    connection:db,
    findProblemTagById:async()=>tag,
    canManageTags:async()=>true,
    lockAndCheckTagManagement:async manager=>{
      assert.equal(manager,attempts.at(-1).manager);
      if(errors.length)throw errors.shift();
      return false;
    },
    applyStatement:async()=>assert.fail("permission was revoked"),
    deleteProblemTag:async()=>assert.fail("permission was revoked")
  });
  const controller=Object.assign(Object.create(ProblemController.prototype),{
    problemTags:service,problemService:service,problemAccess:service
  });
  const remove=()=>controller.deleteProblemTag({id:1},tag);
  assert.deepEqual(await remove(),{error:"PERMISSION_DENIED"});
  assert.deepEqual(attempts.map(({locked})=>locked),[[3,22],[3,22],[3,22]]);
  assert.equal(new Set(attempts.map(({manager})=>manager)).size,3);
  attempts.length=0;
  const deadlock={driverError:{errno:1213}};
  errors=Array(6).fill(deadlock);
  await assert.rejects(remove(),error=>error===deadlock);
  assert.equal(attempts.length,4);
  const unrelated={driverError:{errno:1062}};
  errors=[unrelated];
  await assert.rejects(remove(),error=>error===unrelated);
  assert.equal(attempts.length,5);
});

test("a conflict after saving the tag leaves the caller's entity unchanged until commit", async () => {
  const service = bareProblemServices();
  const tag = { id: 4, color: "old", locales: ["zh_CN"] };
  const attempts = [];
  service.connection = {
    transaction: async (_level, work) => {
      const saved = await work({ save: async value => { attempts.push(value); return value; } });
      assert.deepEqual(tag, { id: 4, color: "old", locales: ["zh_CN"] });
      if (attempts.length === 1) throw { errno: 1213 };
      return saved;
    }
  };
  service.localizedContentService = { delete: async () => {}, createOrUpdate: async () => {} };
  await service.updateProblemTag(tag, [["en_US", "Tag"]], "new");
  assert.equal(attempts.length, 2);
  assert.notEqual(attempts[0], attempts[1]);
  assert.deepEqual(tag, { id: 4, color: "new", locales: ["en_US"] });
});

test("type conversion and file registration use the effective permissions of the locked actor", async () => {
  const { UserEntity } = require("../user/user.entity.ts");
  const service = bareProblemServices();
  const request = { id: 1, isAdmin: true };
  const actor = { id: 1, isAdmin: false };
  const problem = { id: 3 };
  const tx = { findOne: async (type, { lock }) => {
    if (type === UserEntity) {
      assert.equal(lock.mode, "pessimistic_read");
      return actor;
    }
    assert.equal(type, ProblemEntity);
    return problem;
  } };
  let revoked;
  const allowed = async (user, right, manager) => {
    assert.equal(user, actor);
    assert.equal(manager, tx);
    return right !== revoked;
  };
  Object.assign(service, {
    userPrivilegeService: { userHasPrivilege: allowed },
    userHasPermission: (user, current, right, _, manager) => allowed(user, right, manager),
    connection: { transaction: (_, work) => work(tx) },
    lockManageProblemFile: (id, type, run) => run(problem),
    submissionService: { problemHasAnySubmission: async () => false },
    fileService: { processUploadRequest: async (_info, checkSize) => checkSize(10) },
    redisService: { generationCache: { invalidate: async () => {} } },
    checkAddProblemFileLimit: async () => "TOTAL_SIZE_TOO_LARGE"
  });
  const upload = () => service.addProblemFile(problem, "TestData", {}, "input", true, request);
  for (revoked of ["ViewSite", "EditProblemData", "Modify"])
    await assert.rejects(upload(), error => error.getStatus?.() === 403, revoked);
  revoked = "ManageProblem";
  assert.equal(await upload(), "TOTAL_SIZE_TOO_LARGE");
  let sealed=0;
  service.fileService.processUploadRequest=async()=>{
    sealed++;
    throw Object.assign(new Error("snapshot changed"),{driverError:{errno:1020}});
  };
  await assert.rejects(upload(),error=>error.getStatus?.()===409);
  assert.equal(sealed,1,"never retry a single-use upload");
  revoked = "Delete";
  await assert.rejects(service.changeProblemType(problem, "SubmitAnswer", request), error => error.getStatus?.() === 403);
});
