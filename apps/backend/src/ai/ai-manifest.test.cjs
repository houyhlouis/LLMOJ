// Service-free checks of the candidate's content proof and visibility boundary.
const test = require("node:test");
const assert = require("node:assert/strict");
const { hash } = require("../problem/archive-plan-harness.cjs");
const { publicationDigest, publicationBase, caseChanges, publicHeaderSources, sourceFile, validatePublicationFiles } = require("./ai-testdata-plan.ts");
const { AiTestdataManifestService } = require("./ai-testdata-manifest.service.ts");
const { matchesPublicationBase } = require("./ai-testdata-plan.ts");
const { translateFragments, translationPlan } = require("./ai-translation.ts");
const { ProblemFileType } = require("../problem/problem-file.entity.ts");
const { TestData, AdditionalFile } = ProblemFileType;
const {judgingIdentity,installationProof,readPublications}=require("./ai-publication.ts");

const author = {locale:"en_US",title:"Addition",contentSections:[
  {type:"Text",sectionTitle:"Description",text:"Add X and Y."}
]};
const partial = {locale:"zh_CN",title:"求和",contentSections:[{type:"Text",sectionTitle:"题目描述",text:""}]};
const initial = {id:7,type:"Traditional",ownerId:5,isPublic:false,statements:[author],samples:[{input:"1",output:"2"}],
  submittable:true,judgeInfo:{checker:{type:"integers"},timeLimit:1000,subtasks:[]},
  tagIds:[10],difficulty:1200,originalProblem:"source",originalProblemTitle:"label",statementRevision:"1.before"};

test("review ignores only editorial fields and the composite revision, retaining every judging dependency", () => {
  const problem={id:7,locales:["en_US"],displayId:20};
  const rows=[{type:AdditionalFile,filename:"public.h",uuid:"a"},{type:TestData,filename:"private.h",uuid:"b"}];
  const digest=(patch={},files=rows,p=problem)=>publicationBase({...initial,...patch},files,p);
  for (const [key,value] of Object.entries({difficulty:2000,originalProblem:"source2",originalProblemTitle:"other",
    tagIds:[2,10],statementRevision:"2.after"})) assert.equal(digest({[key]:value}),digest(),key);
  for (const patch of [{ownerId:4},{isPublic:true},{submittable:false},{type:"Interaction"},{samples:[]},
    {statements:[{...author,title:"New"}]},{statements:[{...author,contentSections:[]}]},{statements:[author,partial]},
    {judgeInfo:{...initial.judgeInfo,timeLimit:10}},{judgeInfo:{...initial.judgeInfo,checker:{type:"binary"}}},
    {judgeInfo:{...initial.judgeInfo,subtasks:[{points:1}]}},{futureField:"unknown"}])
    assert.notEqual(digest(patch),digest(),JSON.stringify(patch));
  for (const file of rows) assert.notEqual(digest({},rows.map(f=>f===file?{...f,uuid:"c"}:f)),digest());
  assert.notEqual(digest({},rows,{...problem,publicTime:new Date(0)}),digest());
  assert.equal(digest({},[...rows].reverse()),digest());
  for (const version of [2,3]) {
    const sealed={problemId:7,base:publicationBase(initial,rows,problem,version),evidence:{baseVersion:version}};
    assert.equal(matchesPublicationBase(sealed,initial,rows,problem),true);
    assert.equal(matchesPublicationBase(sealed,initial,rows,{...problem,displayId:30}),version===3);
    assert.equal(matchesPublicationBase(sealed,initial,rows,{...problem,id:8}),false);
    assert.equal(matchesPublicationBase({...sealed,evidence:{baseVersion:4}},initial,rows,problem),false);
  }
  const legacy=hash(require("../problem/canonical-json.ts").canonicalJson({
    snapshot:initial,displayId:20,locales:problem.locales,publicTime:null,files:[["AdditionalFile","public.h","a"],["TestData","private.h","b"]]}));
  const row={problemId:7,evidence:{},base:legacy};
  assert.equal(matchesPublicationBase(row,initial,rows,problem),true);
  assert.equal(matchesPublicationBase(row,{...initial,difficulty:2000},rows,problem),false);
});

test("a legacy full-image proof cannot authorize new judging semantics or replacement helper bytes",()=>{
  const {compatibleLegacyJudging}=require("./ai-testdata-plan.ts");
  const settings={...initial.judgeInfo, memoryLimit:128,runSamples:true,extraSourceFiles:{cpp:{"lib.h":"private.h"}}};
  const compatible=(base,patch,staged=[])=>compatibleLegacyJudging(
    {judgeInfo:{...base,...patch},evidence:{}},{judgeInfo:base},staged);
  assert.equal(compatible(settings,{subtasks:[{testcases:[{inputFile:"new",outputFile:"new.out"}]}]}),true);
  for (const patch of [{checker:{type:"tokens",caseSensitive:true}},{timeLimit:2},{memoryLimit:33},
    {fileIo:{inputFilename:"task.in",outputFilename:"task.out"}},{runSamples:false},{extraSourceFiles:{}},
    {subtasks:[{testcases:[{timeLimit:5}]}]}]) assert.equal(compatible(settings,patch),false);
  for(const [checker,patch] of [
    [{type:"floats",precision:5},{precision:6}],[{type:"tokens",caseSensitive:false},{caseSensitive:true}],
    [{type:"custom",filename:"checker.cpp",interface:"testlib"},{interface:"other"}],
    [{type:"custom",filename:"checker.cpp"},{filename:"other.cpp"}]
  ]) assert.equal(compatible({...settings,checker},{checker:{...checker,...patch}}),false);
  assert.equal(compatible(settings,{},[{filename:"private.h",type:TestData}]),false);
  const group={points:100,scoringType:"GroupMin",testcases:[{inputFile:"a",outputFile:"b"}]};
  const established={...settings,subtasks:[group]};
  assert.equal(compatible(established,{subtasks:[{...group,testcases:[{inputFile:"new",outputFile:"new.out"}]}]}),true);
  assert.equal(compatible(established,{subtasks:[{...group,scoringType:"Sum"}]}),false);
  assert.equal(compatible({manager:{interface:"stdio"}},{manager:{interface:"shm"}}),false);
  const wf=Object.create(require("./ai-workflow.service.ts").AiWorkflowService.prototype);
  const failed={action:"testdata",status:"failed",error:"CANDIDATE_REGENERATION_REQUIRED",
    state:{testdataManifestId:"sealed",generated:{count:5},plan:{needsSpj:false},checkerCode:"stale",judging:{}}};
  assert.deepEqual(wf.retryOptions(failed),["regenerate"]);
  for(const mode of [undefined,"regenerate"]) {
    const next=wf.retryState(failed,mode);
    for(const key of Object.keys(failed.state)) assert.equal(next[key],undefined,key);
  }
});

test("only the exact pending job's additive translation survives review, including a partial language", async () => {
  for (const version of [2,3]) for (const statements of [[author],[author,partial]]) {
    const before={...initial,statements};
    const problem={id:7,locales:statements.map(entry=>entry.locale)};
    const job={id:"producer",problemId:7,state:{testdataManifestId:"attempt"}};
    const row={jobId:job.id,problemId:7,id:"attempt",state:"pending",base:publicationBase(before,[],problem,version),evidence:{baseVersion:version}};
    const manager={findOne:async(_type,{where})=>Object.keys(where).every(k=>row[k]===where[k])?row:null,
      findBy:async()=>[],update:async(_type,id,patch)=>{assert.equal(id,row.id); Object.assign(row,patch);}};
    const svc=new AiTestdataManifestService();
    const plan=translationPlan(statements,1,"zh_CN");
    const {content}=translateFragments(plan,{locale:"zh_CN",title:"求和",description:"计算和。"});
    const after={...before,statements:[author,content],statementRevision:"3.after",difficulty:1300};
    problem.locales=["en_US","zh_CN"];
    assert.equal(matchesPublicationBase(row,after,[],problem),false);
    await svc.recordTranslation(manager,{...job,id:"outsider"},problem,before,content);
    if (statements.length===2) await svc.recordTranslation(manager,job,problem,before,{...content,title:"overwritten"});
    await svc.recordTranslation(manager,job,problem,{...before,samples:[]},content);
    assert.equal(row.evidence.translation,undefined);
    await svc.recordTranslation(manager,job,problem,before,content);
    assert.equal(matchesPublicationBase(row,after,[],problem),true);
    for (const patch of [{jobId:"another"},{id:"retry"},{base:"changed"},{problemId:9}])
      assert.equal(matchesPublicationBase({...row,...patch},after,[],problem),false);
    for (const patch of [{samples:[]},{statements:[content,author]},{statements:[author,{...content,title:"edited"}]},
      {statements:[{...author,title:"subtraction"},content]}]) assert.equal(matchesPublicationBase(row,{...after,...patch},[],problem),false);
    assert.equal(matchesPublicationBase(row,before,[],{...problem,locales:statements.map(entry=>entry.locale)}),false);
  }
});

test("case changes compare content and multiplicity across renames and regenerated duplicates", () => {
  const previous = [{filename:"a.in",uuid:"x"}, {filename:"a.out",uuid:"y"}];
  const next = [{ type:TestData,filename:"b.in",sha256:hash("1") },{ type:TestData,filename:"b.out",sha256:hash("2") },{ type:TestData,filename:"c.out",sha256:hash("3") }];
  const group = cases => [{ testcases: cases.map(([inputFile,outputFile])=>({inputFile,outputFile})) }];
  const before = { type:"Traditional",judgeInfo:{subtasks:group([["a.in","a.out"],["a.in","a.out"]])}};
  const after = {subtasks:group([["b.in","b.out"],["b.in","c.out"]])};
  assert.deepEqual(caseChanges(before,previous,{x:hash("1"),y:hash("2")},after,next),{added:1,removed:1,kept:1});
  assert.deepEqual(caseChanges(before,previous,{x:hash("1"),y:hash("2")},{subtasks:group([["a.in","a.out"]])},[]),{added:0,removed:1,kept:1});
  const automatic={ type:"Traditional",judgeInfo:{subtasks:null}};
  assert.deepEqual(caseChanges(automatic,previous,{x:hash("1"),y:hash("2")},after,next),{added:1,removed:0,kept:1});
});

test("an attempt contributes only the committed cases and reference matching the live judging identity", async () => {
  const {types}=require("../problem/archive-plan-harness.cjs").judgeTypes();
  const {serializeAiJobs,serializeAiJob}=require("./ai-job-serialization.ts");
  const {projectJob}=require("./ai-job-view.ts");
  const {dataVersionDigest}=require("../problem/problem-data-version.service.ts");
  const owner={id:1},problem={id:7,type:"Traditional",ownerId:5,isPublic:false,locales:["en_US"]};
  const reference=hash("checked"), job={id:"job",ownerId:1,problemId:7,status:"completed",input:{count:100,candidatePreview:true},
    state:{testdataManifestId:"attempt",stdCode:"changed later",generated:{count:20},caseAllocation:{count:40},
      tutorialBindings:[{sha256:reference,discussionId:3,locale:"en_US"}],
      tutorialChecks:{[reference]:{result:"passed",samples:1}}}};
  const files=[{problemId:7,type:TestData,filename:"std.cpp",uuid:"reference",sha256:reference}];
  const testcases=Array.from({length:20},(_,i)=>({inputFile:i+".in",outputFile:i+".out"}));
  for (const name of testcases.flatMap(c=>Object.values(c))) files.push({problemId:7,type:TestData,filename:name,uuid:name});
  const info={...initial.judgeInfo,runSamples:true,subtasks:[{points:100,scoringType:"Sum",testcases}]};
  const settings={problemId:7,judgeInfo:info,submittable:true};
  const sample={problemId:7,data:[{inputData:"1",outputData:"2"},{inputData:"3",outputData:"4"}]};
  const row={jobId:job.id,problemId:7,id:"attempt",digest:hash("candidate"),state:"pending",installed:false,
    base:publicationBase({...initial,judgeInfo:info,samples:sample.data},files,problem),
    evidence:{baseVersion:3,cases:{added:4,kept:16,removed:2}},expiresAt:new Date(Date.now()+60000)};
  const tables={AiTestdataManifestEntity:[row],ProblemEntity:[problem],ProblemJudgeInfoEntity:[settings],
    ProblemSampleEntity:[sample],ProblemFileEntity:files,LocalizedContentEntity:[
      {objectId:7,type:"ProblemTitle",locale:"en_US",data:author.title},
      {objectId:7,type:"ProblemContent",locale:"en_US",data:JSON.stringify(author.contentSections)}]};
  const reads=[];
  const manager={findBy:async table=>{reads.push(table.name);return tables[table.name];}};
  const workflow={tutorialCodes:async()=>new Map([[job.id,new Map([[3,reference]])]]),publications:jobs=>readPublications(manager,jobs,types,1),retryOptions:()=>[],repairRoles:()=>[]};
  const view=async (state,activated,status)=>{
    reads.length=0;
    const [result]=await serializeAiJobs(owner,[job],{workflow});
    assert.deepEqual(result.result.publication,{state,activated});
    assert.equal(result.result.generatedCount,20);
    assert.equal(result.result.tutorials[0].status,status);
    assert(!JSON.stringify(result).includes(reference));
    assert.equal(projectJob(job,result.result.publication).activated,activated);
    assert.equal(new Set(reads).size,reads.length);
  };
  assert.equal(projectJob(job).activated,0);
  assert.equal(serializeAiJob({...job,state:{caseAllocation:{count:30}}},workflow).result.generatedCount,undefined);
  await view("pending",0,"passed-samples");
  for (const [state,published] of [["staging","none"],["sealed","none"],["discarded","discarded"],["expired","expired"],["stale","stale"]]) {
    row.state=state;await view(published,0,"passed-samples");
  }
  row.state="pending"; row.expiresAt=new Date(0);
  await view("expired",0,"passed-samples");
  row.expiresAt=new Date(Date.now()+60000);
  tables.LocalizedContentEntity[0].data="edited";
  await view("stale",0,"passed-samples");
  tables.LocalizedContentEntity[0].data=author.title;
  row.state="approved";row.installed=true;
  await view("unknown",null,"passed-samples");
  const identity=judgingIdentity(types,1,problem,info,files,sample.data);
  assert.equal(identity.dataVersion,dataVersionDigest({problemType:problem.type,judgeInfo:info,
    testData:[...files].sort((a,b)=>a.filename<b.filename?-1:1),samples:sample.data.slice(0,1)}));
  row.evidence.installation=installationProof(row,files,identity);
  await view("active",20,"qualified");
  sample.data[1].outputData="outside limit";
  await view("active",20,"qualified");
  for (const [item,key,value] of [[sample.data[0],"outputData","changed"],[files[0],"uuid","different"],
    [info,"timeLimit",50],[settings,"submittable",false],[row,"installed",false]]) {
    const old=item[key];item[key]=value;
    await view("superseded",0,"superseded");
    item[key]=old;
  }
  for (const [item,key,value] of [[job.state,"testdataManifestId","another"],[row,"jobId","other"],
    [row,"problemId",8],[row.evidence.installation,"count",19],[row.evidence.installation,"digest","wrong"]]) {
    const old=item[key];item[key]=value;
    await view("unknown",null,"passed-samples");
    item[key]=old;
  }
  delete job.state.testdataManifestId;
  await view("unknown",null,"passed-samples");
});

test("review proof covers baseline, settings, public headers and every content hash independently of row order", () => {
  const files=[sourceFile("1.in",Buffer.from("a")),sourceFile("h.hpp",Buffer.from("public"),AdditionalFile)];
  const digest = (base,info,entries)=>publicationDigest(base,"Traditional",info,entries);
  const base=hash("base"), info={ timeLimit:1000, subtasks:[] }, d=digest(base,info,files);
  assert.equal(digest(base,info,[...files].reverse()),d);
  assert.notEqual(digest(base,{...info,timeLimit:1001},files),d);
  assert.notEqual(digest(hash("edit"),info,files),d);
  for (const i of [0,1])
    assert.notEqual(digest(base,info,files.map((f,n)=>n===i?{...f,sha256:hash("different")}:f)),d);
  const rows=[{type:TestData,filename:"1.in",uuid:"old"}], snapshot={type:"Traditional",statements:["Original"]};
  assert.notEqual(publicationBase(snapshot,rows),publicationBase(snapshot,[{...rows[0],uuid:"new"}]));
  assert.notEqual(publicationBase(snapshot,rows),publicationBase({...snapshot,statements:["Edited"]},rows));
});

test("qualified headers honor the declared filename allowlist and never publish private helper source", () => {
  const sources={"public.h":"int f();","private.h":"int internal();","private.cpp":"int f(){return 1;}"};
  const snapshot={statements:[]};
  assert.deepEqual(publicHeaderSources(sources,[],snapshot,[]),[]);
  const selected=publicHeaderSources(sources,["public.h"],snapshot,[]);
  assert.equal(selected.length,1);
  assert.equal(selected[0].type,AdditionalFile);
  assert.equal(selected[0].sha256,hash(sources["public.h"]));
  assert.throws(()=>publicHeaderSources({"../leak.h":"unsafe"},["../leak.h"],snapshot,[]),/INVALID_AI_PROTOCOL/);
  assert.throws(()=>validatePublicationFiles([selected[0],{...selected[0],filename:"PUBLIC.H"}]),/GENERATOR_FILENAME_CONFLICT/);
  assert.throws(()=>validatePublicationFiles([{...selected[0],filename:"../escape"}]),/GENERATOR_FILENAME_CONFLICT/);
});

test("disabling new manifests still looks up candidates from admitted jobs", async () => {
  const old=process.env.LLMOJ_AI_TESTDATA_MANIFEST;
  process.env.LLMOJ_AI_TESTDATA_MANIFEST="0";
  try {
    const service=Object.create(AiTestdataManifestService.prototype);
    let reads = 0;
    service.db = {manager:{findOne:async()=>({problemId:1}),existsBy:async()=>{reads++;return false;}}};
    assert.deepEqual(await service.candidate({id:1},"job"),{candidate:null});
    assert.equal(reads,1);
    await assert.rejects(service.baseline({},{}),/AI_MANIFEST_DISABLED/);
    await assert.rejects(service.candidate({id:1},"job","approve",hash("test")),/NO_CANDIDATE/);
  } finally {
    if(old===undefined) delete process.env.LLMOJ_AI_TESTDATA_MANIFEST;
    else process.env.LLMOJ_AI_TESTDATA_MANIFEST=old;
  }
});

test("20, 250 and 1000 pairs have one visible registration and one eviction with four immutable uploads in flight", async t => {
  const { randomUUID } = require("node:crypto");
  const { performance } = require("node:perf_hooks");
  const { AiArtifactPublisher } = require("./ai-artifact-publisher.service.ts");
  const { AiManifestFileEntity: Owned, AiTestdataManifestEntity: Manifest } = require("./ai-testdata-manifest.entity.ts");
  const { ProblemEntity } = require("../problem/problem.entity.ts");
  const { ProblemJudgeInfoEntity: Settings } = require("../problem/problem-judge-info.entity.ts");
  const { ProblemFileEntity: FileLink } = require("../problem/problem-file.entity.ts");
  const { FileEntity: File } = require("../file/file.entity.ts");
  const { judgeTypes } = require("../problem/archive-plan-harness.cjs");
  const { types, config } = judgeTypes();

  for(const pairs of [20,250,1000]) {
    const testcases=Array.from({length:pairs},(_,i)=>({inputFile:i+".in",outputFile:i+".out"}));
    const sources=testcases.flatMap((c,i)=>[sourceFile(c.inputFile,Buffer.from(String(i))),sourceFile(c.outputFile,Buffer.from(String(i)))]);
    const expected = sources.reduce((a,f)=>a+f.size,0);
    const problem={id:1,type:"Traditional"}, owner={id:1};
    const initial={...types.type("Traditional").getDefaultJudgeInfo(),runSamples:false};
    const settings={...initial,subtasks:[{points:100,scoringType:"Sum",testcases}]};
    const job={id:randomUUID(),ownerId:owner.id,problemId:problem.id,input:{count:pairs},state:{ioProfile:{}}};

    // Preserve the old per-file call boundary and two byte copies. Elapsed times characterize
    // JS/serialization and in-memory storage only. The companion MariaDB case exercises real SQL.
    const uploaded = new Map(), beforeFiles = new Map();
    let writes=0, evictions=0;
    const beforePublisher = Object.create(AiArtifactPublisher.prototype);
    beforePublisher.files = {async storeUpload(data) {
      const uuid=randomUUID(); uploaded.set(uuid,Buffer.from(data));writes+=data.length;return {uuid,size:data.length};
    }};
    beforePublisher.problemFiles = {async addProblemFile(_problem,type,upload,name,_ignore,_actor,expectedHash) {
      const sealed=Buffer.from(uploaded.get(upload.uuid));
      assert.equal(hash(sealed),expectedHash);
      writes+=sealed.length;uploaded.delete(upload.uuid);beforeFiles.set(name,sealed);evictions++;
      return null;
    }};
    let start=performance.now();
    for(const file of sources) await beforePublisher.putFile(problem,file.filename,file.data,file.size,file.sha256);
    evictions++;
    const before={registrations:beforeFiles.size,invalidations:evictions,uploadedBytes:writes,elapsedMs:+(performance.now()-start).toFixed(2)};
    assert.equal(before.registrations,2*pairs);assert.equal(before.invalidations,2*pairs+1);
    assert.equal(before.uploadedBytes,2*expected);

    const {ProblemSampleEntity}=require("../problem/problem-sample.entity.ts");
    const tables=new Map([[ProblemEntity,[problem]],[Settings,[{problemId:1,judgeInfo:initial,submittable:false}]],
      [ProblemSampleEntity,[{problemId:1,data:[]}]],
      [FileLink,[]],[File,[]],[Owned,[]],[Manifest,[]]]);
    const matches = (record,where) => Object.entries(where || {}).every(([key,value]) =>
      value?.type==="in" ? value.value.includes(record[key]) : value===record[key]);
    let registrations=0, active=0, peak=0;
    const manager={
      async findBy(table,where){return tables.get(table).filter(r=>matches(r,where));},
      async find(table,{where}){return this.findBy(table,where);},
      async findOne(table,{where}){return (await this.findBy(table,where))[0] || null;},
      async upsert(table,rows,conflict){
        assert.equal(table.name,"AiGeneratedFileEntity");
        assert.deepEqual(conflict,["problemId","sha256"]);
        assert.deepEqual(new Set(rows.map(r=>r.sha256)),new Set(sources.map(r=>r.sha256)));
      },
      async insert(table,rows){if(table===FileLink) registrations++;tables.get(table).push(...[].concat(rows).map(r=>structuredClone(r)));},
      async update(table,criteria,patch){
        const where=typeof criteria==="string"?{id:criteria}:criteria;
        const rows=await this.findBy(table,where);for(const r of rows) Object.assign(r,patch);
        return {affected:rows.length};
      }
    };
    if (pairs === 20) {
      const insert = manager.insert;
      let conflicted = false;
      settings.discardedByValidator = "original";
      manager.insert = async (entity, data) => {
        if (entity === Manifest) {
          assert.equal(data.judgeInfo.discardedByValidator, undefined);
          assert.equal(settings.discardedByValidator, "original");
          if (!conflicted) {
            conflicted = true;
            throw { errno: 1020 };
          }
        }
        return insert(entity, data);
      };
    }
    const db={manager,transaction:async(_isolation,fn)=>fn(manager)};
    const objects=new Map();
    const files={async uploadFile(id,data) {
      peak=Math.max(peak,++active);
      await new Promise(resolve=>setImmediate(resolve));
      active--;writes+=data.length;objects.set(id,Buffer.from(data));
      assert.equal(tables.get(FileLink).length,0);
      assert.equal(tables.get(File).length,0);
      return hash(data);
    },async hashStoredObject(id){const b=objects.get(id);return {size:b.length,sha256:hash(b)};}};
    const snapshot=()=>({id:problem.id,type:problem.type,judgeInfo:tables.get(Settings)[0].judgeInfo,
      submittable:tables.get(Settings)[0].submittable,statements:[],samples:[]});
    const svc=new AiTestdataManifestService(db,files,{snapshot,authorizeTestdataCommit:async()=>{}},
      {assertJob:async()=>owner},{userHasPrivilege:async()=>true},types,
      {generationCache:{invalidate:async()=>{evictions++;}}},config,{});
    writes=0;evictions=0;start=performance.now();
    const base=await svc.baseline(problem,snapshot());
    const id=await svc.stage(job,problem,snapshot(),base,settings,sources,{referenceAgreement:{agreed:pairs,total:pairs},rejectedPrograms:[]});
    assert.equal(settings.discardedByValidator, undefined);
    assert.equal(tables.get(Owned).length,sources.length);
    assert.equal(tables.get(Manifest)[0].state,"sealed");
    job.state.testdataManifestId=id;
    assert.deepEqual((await svc.publications([job])).get(job.id).publication,{state:"none",activated:0});
    await svc.finish(job,id,snapshot());
    assert.equal(problem.privateTestData, true);
    const after={registrations,invalidations:evictions,uploadedBytes:writes,elapsedMs:+(performance.now()-start).toFixed(2),peak};
    assert.equal(after.registrations,1);assert.equal(after.invalidations,1);assert.equal(after.uploadedBytes,expected);assert.equal(peak,4);
    assert.equal(tables.get(FileLink).length,2*pairs);
    assert.deepEqual((await svc.publications([job])).get(job.id).publication,{state:"active",activated:pairs});
    tables.get(FileLink)[0].uuid=randomUUID();
    assert.deepEqual((await svc.publications([job])).get(job.id).publication,{state:"superseded",activated:0});
    for(const file of tables.get(File)) assert.equal(hash(objects.get(file.uuid)),file.sha256);
    t.diagnostic(JSON.stringify({pairs,fixture:"in-memory storage and SQL",before,after}));
  }
});

test("explicit contest candidates use raw submission access and share the official slot overlay", async () => {
  const { AiCandidateScoreService } = require("./ai-candidate-score.service.ts");
  const { SubmissionAccessService } = require("../submission/submission-access.service.ts");
  const { submissionJudgeInfo } = require("../submission/submission-judging.service.ts");
  const user={id:1}, problem={id:3};
  const now=Date.now(), ended=new Date(now-10000), future=new Date(now+60000);
  const contests=[{id:20,ownerId:1,adminIds:[],endTime:future},{id:21,ownerId:9,adminIds:[],endTime:future},
    {id:22,ownerId:9,adminIds:[],endTime:ended}];
  const virtual={startTime:ended,endTime:future};
  const db={getRepository(entity) {
    if(entity.name==="TeamResourceEntity") return {findOne:async()=>null};
    if(entity.name==="ContestEntity") return {findOneBy:async({id})=>contests.find(c=>c.id===id)};
    assert.equal(entity.name,"ContestVirtualParticipationEntity");
    return {findOneBy:async({contestId})=>contestId===22?virtual:null};
  }};
  const access=new SubmissionAccessService({getRepository(){assert.fail("read outside the selection transaction");}},
    {},null,null,{userHasPrivilege:async(_user,privilege,tx)=>{assert.equal(tx,manager);return privilege!=="ManageContest";}});
  const submissions=[null,20,21,22].map((contestId,i)=>({id:i+1,contestId,submitterId:1,problemId:3,status:"Accepted",score:100,
    contestSubtaskAllOrNothing:true,contestInputFilename:"contest.in",contestOutputFilename:"contest.out"}));
  const scores=[],queued=[];
  const manager={...db,async findOneBy(){return {content:"source"};},async find(_entity,{where}) {
    if(where.id){assert.equal(where.contestId,undefined);return submissions.filter(s=>where.id.value.includes(s.id));}
    assert.equal(where.contestId.type,"isNull");return [submissions[0]];
  },async insert(_entity,row){scores.push(row.submissionId);}};
  const service=new AiCandidateScoreService(db,null,{async enqueue(taskId){queued.push(taskId);}},access);
  await service.enqueue(manager,{input:{}},user,problem,"practice");
  assert.deepEqual(scores.splice(0),[1]);
  await service.enqueue(manager,{input:{candidateSubmissionIds:[2,3,4]}},user,problem,"explicit");
  assert.deepEqual(scores,[2]);
  assert.equal(queued.length,2);
  const base={fileIo:null,subtasks:[{scoringType:"Sum",testcases:[{points:100}]}]};
  const overlay=submissionJudgeInfo(base,submissions[1]);
  assert.deepEqual(overlay.fileIo,{inputFilename:"contest.in",outputFilename:"contest.out"});
  assert.deepEqual(overlay.subtasks,[{scoringType:"GroupMin",testcases:[{points:100}],allOrNothing:true}]);
  assert.equal(submissionJudgeInfo(base,submissions[0]),base);
  assert.equal(base.subtasks[0].scoringType,"Sum");
});

test("explicit selections force review and cannot reuse a job with a different set", async () => {
  const {AiJobCoordinator}=require("./ai-job-coordinator.service.ts");
  const user={id:2},problem={id:3};
  let saved;
  const jobs={findOneBy:async()=>saved,countBy:async()=>0,save:async job=>(saved=job)};
  const manager={findOne:async entity=>entity.name==="UserEntity"?user:problem,getRepository:()=>jobs};
  const coordinator=new AiJobCoordinator({transaction:async(_,work)=>work(manager)},jobs,{userHasPrivilege:async()=>true,permissionDecision:async()=>true},null,{userHasPermission:async()=>true},{config:async()=>({llm:{},search:{}})});
  const input={action:"testdata",problemId:problem.id,candidatePreview:false,candidateSubmissionIds:[51,14]};
  const first=await coordinator.enqueue(user,input);
  assert.equal(first.input.candidatePreview,true);
  assert.deepEqual(first.input.candidateSubmissionIds,[51,14]);
  assert.equal(await coordinator.enqueue(user,{...input,candidateSubmissionIds:[14,51]}),first);
  for(const ids of [[14],[],undefined])
    await assert.rejects(coordinator.enqueue(user,{...input,candidateSubmissionIds:ids}),/PROBLEM_AI_BUSY/);
});

const {AiCandidateScoreService}=require("./ai-candidate-score.service.ts");
const {decideComparisons}=require("./ai-candidate-comparisons.ts");
async function comparisonsFixture(ids=[1],denied=[]) {
  const user={id:10},problem={id:9};
  const job={id:"job",ownerId:user.id,problemId:problem.id,status:"completed",input:{candidateSubmissionIds:ids}};
  const manifest={id:"attempt",jobId:job.id,problemId:problem.id,state:"pending",digest:hash("sealed"),expiresAt:new Date(Date.now()+60000),evidence:{}};
  const submissions=Array.from({length:6},(_,i)=>({id:i+1,problemId:9,status:"Accepted",score:100,taskId:null}));
  const details=submissions.map(s=>({submissionId:s.id,content:{code:"private-"+s.id}}));
  const scores=[],queueRows=[];
  const tables={SubmissionEntity:submissions,SubmissionDetailEntity:details,UserEntity:[user],ProblemEntity:[problem],
    AiJobEntity:[job],AiTestdataManifestEntity:[manifest],AiCandidateScoreEntity:scores,JudgeJobEntity:queueRows};
  const matches=(row,where)=>Object.entries(where).every(([key,value])=>value?.type==="in"?value.value.includes(row[key]):row[key]===value);
  const manager={
    async find(entity,{where,take}) {
      if(entity.name==="SubmissionEntity")return submissions.filter(s=>!where.id||where.id.value.includes(s.id)).slice(0,take);
      return tables[entity.name].filter(row=>matches(row,where));
    },
    async findOneBy(entity,where) {return tables[entity.name].find(row=>matches(row,where));},
    async findOne(entity,{where}) {return this.findOneBy(entity,where);},
    async insert(entity,row) {assert.equal(entity.name,"AiCandidateScoreEntity");scores.push(row);},
    async update(entity,where,patch) {
      const row=await this.findOneBy(entity,typeof where==="string"?{taskId:where}:where);
      if(row)Object.assign(row,patch);
      return {affected:Number(!!row)};
    }
  };
  const db={manager,transaction:async(mode,work)=>{assert.equal(mode,"SERIALIZABLE");return work(manager);}};
  const queue={
    async enqueue(taskId,type,priority,tx) {
      assert.equal(tx,manager);assert.equal(type,"Submission");assert.equal(priority,4);
      queueRows.push({taskId,state:"Queued"});
    },
    async cancel(taskId,tx) {
      assert.equal(tx,manager);
      const row=queueRows.find(r=>r.taskId===taskId);
      if(row&&["Queued","Leased"].includes(row.state))row.state="Canceled";
    }
  };
  const access={async userHasPermission(actor,submission,permission,target,_,tx) {
    assert.equal(tx,manager);assert.equal(actor,user);assert.equal(target,problem);assert.equal(permission,"View");
    return !denied.includes(submission.id);
  }};
  const coordinator={async assertCandidateAccess(actor,current,target,tx){
    assert.equal(actor,user);assert.equal(current,job);assert.equal(target,problem);assert.equal(tx,manager);
  }};
  const service=()=>new AiCandidateScoreService(db,null,queue,access,null,coordinator);
  const requests=await service().enqueue(manager,job,user,problem,manifest.id);
  manifest.evidence.comparisons={version:1,requests};
  const task=id=>scores.find(s=>s.submissionId===id).taskId;
  const review=(manage=true)=>service().review(manager,manifest,job,user,problem,manage);
  const decide=(review,waiver,manage=true)=>decideComparisons(manifest,review,user.id,manage,waiver);
  const finish=(id,status,score,held=true)=>service().progress(task(id),{progressType:"Finished",status,score},{
    confirm:async tx=>{
      assert.equal(tx,manager);
      if(!held)return false;
      queueRows.find(row=>row.taskId===task(id)).state="Finished";
      return true;
    }
  });
  return {manifest,job,requests,scores,service,manager,queueRows,task,review,decide,finish,denied,submissions,details,
    db,problem,user,coordinator};
}

test("a rolled-back comparison confirmation cannot suppress cancellation of the withdrawn task", async () => {
  const { JudgeQueueService } = require("../judge/judge-queue.service.ts");
  const { db, scores, service, task } = await comparisonsFixture();
  const taskId = task(1);
  const lease = { fence: 1, connectionId: "judge" };
  const attempts = [];
  let transactions = 0;
  db.transaction = async (_level, work) => {
    const result = await work(db.manager);
    if (++transactions === 1) {
      assert.equal(result, true);
      // Roll back the result and simulate a concurrent cancellation before the next locking read.
      delete scores[0].after;
      scores[0].active = false;
      throw { errno: 1213 };
    }
    return result;
  };
  const scoreService = service();
  const queue = Object.assign(Object.create(JudgeQueueService.prototype), {
    connection: { manager: {}, query: async () => [{ state: "Leased", fence: 1, leaseOwner: "judge" }] },
    taskServices: new Map([["Submission", { onTaskProgress: scoreService.progress.bind(scoreService) }]]),
    endLease: async (_manager, id, _fence, _connection, state) => {
      assert.equal(id, taskId);
      attempts.push(state);
      return true;
    }
  });
  const meta = { taskId, type: "Submission", extraInfo: { judgeInfo: { subtasks: [{ testcases: [{}] }] } } };
  const progress = {
    progressType: "Finished", status: "Accepted", score: 100, totalOccupiedTime: 1,
    subtasks: [{ score: 100, fullScore: 100, testcases: [{ testcaseHash: "one" }] }],
    testcaseResult: { one: { status: "Accepted", score: 100 } }
  };
  assert.equal(await queue.onTaskProgress(meta, lease, progress), false);
  assert.equal(transactions, 2);
  assert.deepEqual(attempts, ["Finished", "Canceled"]);
});

function checkOutcomes(review,status,requested,authorized,completed,failed,skipped,revoked,running,canWaive=false) {
  const {digest,...rest}=review.comparisons;
  assert.match(digest,/^[a-f0-9]{64}$/);
  assert.deepEqual(rest,{status,requested,authorized,completed,failed,skipped,revoked,running,canWaive});
  assert.equal(requested,completed+failed+skipped+revoked+running);
  assert.equal(review.scoreChanges.inspected,completed);
}

test("a proved empty selection differs from missing admissions, legacy grades and a missing receipt",async()=>{
  const empty=await comparisonsFixture([]);
  checkOutcomes(await empty.review(),"none",0,0,0,0,0,0,0);
  assert.deepEqual(empty.decide(await empty.review()),{});
  delete empty.manifest.evidence.comparisons;
  const unknown=await empty.review();
  checkOutcomes(unknown,"incomplete",0,0,0,0,0,0,0,true);
  assert.equal(empty.decide(unknown).error,"CANDIDATE_INCOMPLETE");
  const f=await comparisonsFixture([1,2,3,404],[3]);
  checkOutcomes(await f.review(),"running",4,2,0,0,2,0,2);
  assert.deepEqual(f.requests.slice(2),[{submissionId:3,taskId:null},{submissionId:404,taskId:null}]);
  await f.finish(1,"WrongAnswer",0);
  f.scores.splice(1,1);
  const incomplete=await f.review();
  checkOutcomes(incomplete,"incomplete",4,2,1,1,2,0,0,true);
  assert.equal(f.queueRows[1].state,"Canceled");
  delete f.manifest.evidence.comparisons;
  delete f.scores[0].after.outcome;
  const old=await f.review();
  checkOutcomes(old,"incomplete",4,1,0,1,3,0,0,true);
  assert.deepEqual(old.scoreChanges,{inspected:0,changed:0,rows:[]});
  assert.equal(f.decide(old).error,"CANDIDATE_INCOMPLETE");
});

test("a fresh handler retains the active fence, distinguishes terminal queue records and suppresses invalid results",async()=>{
  const f=await comparisonsFixture([1,2,3,4,5,6]);
  assert.equal((await f.service().active()).length,6);
  f.queueRows[0].state="Leased";
  assert.equal(await f.finish(1,"Accepted",100,false),false);
  assert.equal(f.scores[0].after,null);
  f.queueRows[1].state="Failed";
  f.queueRows[2].state="Canceled";
  f.queueRows[3].state="Finished";
  f.queueRows.splice(4,1);
  await f.service().failed(f.task(6));
  checkOutcomes(await f.review(),"running",6,6,0,5,0,0,1);
  assert.deepEqual((await f.service().active()).map(r=>r.taskId),[f.task(1)]);
  await f.service().cancel(f.manager,f.task(1));
  assert.equal(f.queueRows[0].state,"Canceled");
  const result=await f.review();
  checkOutcomes(result,"incomplete",6,6,0,6,0,0,0,true);
  assert.equal(f.decide(result).error,"CANDIDATE_INCOMPLETE");
  assert.equal(await f.finish(1,"Accepted",100),false);
  for(const [status,score] of [["SystemError",0],["JudgementFailed",0],["ConfigurationError",0],["Canceled",0],
    ["Unknown",100],["Accepted",null],["WrongAnswer",NaN],["Accepted",101]]) {
    const run=await comparisonsFixture();
    assert.equal(await run.finish(1,status,score),true);
    checkOutcomes(await run.review(),"incomplete",1,1,0,1,0,0,0,true);
    assert.deepEqual(run.scores[0].after,{outcome:"failed"});
  }
});

test("only still-comparable completed submissions contribute to grades, including after a lost grant",async()=>{
  const f=await comparisonsFixture([1,2,3,4,5]);
  for(const id of [1,2,3,4])await f.finish(id,id===1?"Accepted":"WrongAnswer",id===1?100:0);
  f.denied.push(5);
  await f.finish(5,"WrongAnswer",0);
  assert.deepEqual(f.scores[4].after,{outcome:"revoked"});
  const initial=await f.review();
  checkOutcomes(initial,"incomplete",5,5,4,0,0,1,0,true);
  assert.deepEqual(initial.scoreChanges.rows.map(r=>r.submissionId),[2,3,4]);
  f.denied.push(2);
  f.submissions[2].score=99;
  f.details[3].content={code:"replaced"};
  const now=await f.review();
  checkOutcomes(now,"incomplete",5,5,1,2,0,2,0,true);
  assert.deepEqual(now.scoreChanges,{inspected:1,changed:0,rows:[]});
  assert.notEqual(now.comparisons.digest,initial.comparisons.digest);
  f.denied.length=0;
  assert.deepEqual(await f.review(),now);
  assert.equal(f.decide(now).error,"CANDIDATE_INCOMPLETE");
  const removed=await comparisonsFixture();
  removed.submissions.shift();
  checkOutcomes(await removed.review(),"incomplete",1,1,0,0,0,1,0,true);
  assert.equal(removed.queueRows[0].state,"Canceled");
});

test("waivers bind actor, exact manifest and outcomes, expire on change and cannot mark reviews complete",async()=>{
  const f=await comparisonsFixture([1,2,404]);
  const reason=" Checked manually. ";
  const running=await f.review();
  const early={reason,digest:running.comparisons.digest};
  assert.equal(f.decide(running,early).error,"CANDIDATE_INCOMPLETE");
  await f.finish(1,"Accepted",100);
  await f.finish(2,"WrongAnswer",0);
  const review=await f.review();
  checkOutcomes(review,"incomplete",3,2,2,0,1,0,0,true);
  assert.equal(f.decide(review,early).error,"CANDIDATE_COMPARISONS_CHANGED");
  const waiver={reason,digest:review.comparisons.digest};
  assert.equal(f.decide(await f.review(false),waiver,false).error,"PERMISSION_DENIED");
  for(const invalid of [null,{},false,{reason,digest:"!"},{...waiver,extra:1},...[null,""," \t ",1,"界".repeat(501)].map(reason=>({...waiver,reason}))])
    assert.equal(f.decide(review,invalid).error,"INVALID_COMPARISON_WAIVER");
  assert.equal(f.decide(review,{...waiver,reason:" 界 "}).receipt.reason,"界");
  assert.equal(f.decide(review,{...waiver,reason:"😀".repeat(500)}).receipt.reason,"😀".repeat(500));
  const {receipt}=f.decide(review,waiver);
  assert.deepEqual(receipt.outcomes,["completed","completed","skipped"]);
  assert.equal(receipt.reason,reason.trim());
  assert.equal(receipt.actorId,10);
  assert.equal(receipt.manifestId,"attempt");
  assert(Number.isFinite(Date.parse(receipt.time)));
  f.manifest.evidence.waiver=receipt;
  f.manifest.state="approved";
  const approved=await f.review();
  checkOutcomes(approved,"waived",3,2,2,0,1,0,0);
  assert.deepEqual(f.decide(approved,waiver),{});
  assert.equal(f.decide(approved,{...waiver,reason:"new"}).error,"INVALID_COMPARISON_WAIVER");
  assert(!JSON.stringify(approved).includes(reason.trim()));
  f.denied.push(2);
  const revoked=await f.review();
  checkOutcomes(revoked,"incomplete",3,2,1,0,1,1,0);
  assert.equal(f.decide(revoked,waiver).error,"CANDIDATE_COMPARISONS_CHANGED");
  assert.equal(f.decide(revoked,{reason,digest:revoked.comparisons.digest}).error,"CANDIDATE_COMPARISONS_CHANGED");
  const complete=await comparisonsFixture();
  await complete.finish(1,"Accepted",100);
  const ok=await complete.review();
  checkOutcomes(ok,"complete",1,1,1,0,0,0,0);
  assert.deepEqual(complete.decide(ok),{});
  assert.equal(complete.decide(ok,{reason,digest:ok.comparisons.digest}).error,"INVALID_COMPARISON_WAIVER");
});

test("the approval endpoint validates the waiver under lock and returns no private receipt on replay",async()=>{
  const {ValidationPipe}=require("@nestjs/common");
  const {AiCandidateApprovalDto}=require("./ai.dto.ts");
  const {AiController}=require("./ai.controller.ts");
  const pipe=new ValidationPipe({transform:true,whitelist:true,forbidNonWhitelisted:true});
  const f=await comparisonsFixture([1,2,999]);
  const {job,manifest,problem,user,manager,db,coordinator}=f;
  const snapshot={id:problem.id,samples:[]};
  const jobId=require("node:crypto").randomUUID();
  Object.assign(job,{id:jobId,state:{testdataManifestId:manifest.id}});
  Object.assign(manifest,{jobId,review:true,createdAt:new Date(),base:publicationBase(snapshot,[],problem)});
  manifest.evidence.baseVersion=3;
  manager.existsBy=async (entity,where)=>!!await manager.findOneBy(entity,where);
  let manage=false,installs=0;
  const logs=[];
  coordinator.recordAiAudit=async(actor,action,locked,details,tx)=>{
    assert.equal(actor,user);assert.equal(locked,job);assert.equal(tx,manager);
    assert.equal(action,"candidate.approve");
    logs.push(structuredClone(details));
  };
  const privileges={async userHasPrivilege(actor,right,tx){
    assert.equal(actor,user);assert.equal(right,"ManageProblem");assert.equal(tx,manager);return manage;
  }};
  const service=new AiTestdataManifestService(db,null,null,coordinator,privileges,null,null,null,f.service());
  service.current=async()=>({problem,snapshot,rows:[]});
  service.install=async(tx,row)=>{
    assert.equal(tx,manager);assert.equal(row,manifest);
    assert.equal(row.evidence.waiver.reason,"Verified separately.");
    installs++;row.state="approved";
  };
  service.flushInvalidation=async()=>{};
  const controller=new AiController(null,null,service);
  const inspect=async()=> (await controller.candidate(user,{jobId})).candidate;
  const approve=async(waiver,digest=manifest.digest)=>controller.approveCandidate(user,
    await pipe.transform({jobId,digest,...(waiver!==undefined?{waiver}:{})},{type:"body",metatype:AiCandidateApprovalDto}));
  const start=await inspect();
  const early={digest:start.comparisons.digest,reason:"Verified separately."};
  assert.equal((await approve()).error,"CANDIDATE_INCOMPLETE");
  assert.equal((await approve(early)).error,"PERMISSION_DENIED");
  manage=true;
  assert.equal((await approve(early)).error,"CANDIDATE_INCOMPLETE");
  await f.finish(1,"WrongAnswer",0);
  await f.service().failed(f.task(2));
  const current=await inspect();
  assert.equal(current.comparisons.status,"incomplete");
  assert.equal(current.comparisons.canWaive,true);
  const waiver={digest:current.comparisons.digest,reason:"  Verified separately. "};
  assert.equal((await approve(early)).error,"CANDIDATE_COMPARISONS_CHANGED");
  assert.equal((await approve(waiver,hash("wrong"))).error,"CANDIDATE_DIGEST_MISMATCH");
  for(const bad of [null,"",{},[],{...waiver,reason:" "},{...waiver,reason:"X".repeat(501)},{...waiver,digest:""}])
    assert.equal((await approve(bad)).error,"INVALID_COMPARISON_WAIVER");
  assert.equal(installs,0);assert.equal(logs.length,0);
  for(const result of [await approve(waiver),await approve(waiver)]) {
    assert.equal(result.candidate.state,"approved");
    assert.equal(result.candidate.comparisons.status,"waived");
    assert.equal(result.candidate.comparisons.failed,1);
    assert.deepEqual(result.candidate.scoreChanges.rows.map(r=>r.submissionId),[1]);
    assert(!JSON.stringify(result).includes("Verified separately."));
    assert(!JSON.stringify(result).includes(f.task(2)));
  }
  assert.equal(installs,1);assert.equal(logs.length,1);
  assert.deepEqual(logs[0].waiver,manifest.evidence.waiver);
  assert.deepEqual(logs[0].waiver.outcomes,["completed","failed","skipped"]);
  f.denied.push(1);
  assert.deepEqual((await inspect()).scoreChanges,{inspected:0,changed:0,rows:[]});
  assert.equal((await approve(waiver)).error,"CANDIDATE_COMPARISONS_CHANGED");
  assert.equal(installs,1);assert.equal(logs.length,1);
});

test("manual replacement detaches only old installation ownership and leaves real version pins alone",async()=>{
  const {detachManifestFiles}=require("../problem/manifest-ownership.ts");
  const {AiManifestFileEntity:Member,AiTestdataManifestEntity:Manifest}=require("./ai-testdata-manifest.entity.ts");
  const entries=[{manifestId:"active",uuid:"replaced"},{manifestId:"active",uuid:"kept"},{manifestId:"pending",uuid:"waiting"}];
  let installed=true;
  const tx={connection:{hasMetadata:()=>true},find:async(type,{where,lock})=>{
    if(type===Manifest){
      assert.equal(lock.mode,"pessimistic_write");
      assert.deepEqual(where,{problemId:7,installed:true});
      return [{id:"active"}];
    }
    assert.equal(type,Member);
    return entries.filter(m=>where.manifestId.value.includes(m.manifestId));
  },delete:async(type,where)=>{
    assert.equal(type,Member);
    assert.deepEqual(where.manifestId.value,["active"]);
    for(const id of where.uuid.value)entries.splice(entries.findIndex(e=>e.uuid===id),1);
  },update:async(type,_,patch)=>{assert.equal(type,Manifest);installed=patch.installed;}};
  await detachManifestFiles(tx,7,["replaced"]);
  assert.deepEqual(entries.map(e=>e.uuid),["kept","waiting"]);
  assert(installed);
  await detachManifestFiles(tx,7,["kept"]);
  assert(!installed);
  assert.deepEqual(entries.map(e=>e.uuid),["waiting"]);
});

test("publication differences contain only a category and display changes do not create one",()=>{
  const {publicationSections,changedSection}=require("./ai-testdata-plan.ts");
  const problem={id:7,locales:["en_US"],displayId:5};
  const parts=(patch={},rows=[],extra={})=>publicationSections({...initial,...patch},rows,{...problem,...extra});
  for(const [expected,after] of [[undefined,parts({},[],{displayId:7})],["judging",parts({judgeInfo:{timeLimit:7}})],
   ["statement",parts({samples:[]})],["files",parts({},[{type:TestData,filename:"a",uuid:"id"}])],["access",parts({ownerId:999})]])
    assert.equal(changedSection(parts(),after),expected);
});

test("an owner-reviewed correction needs both full replays and never rewrites the original proof", () => {
  const {reviewScope,verifiedRevision}=require("./ai-reviewed-installation.ts");
  const {manifestPublication}=require("./ai-publication.ts");
  const {dataVersionDigest}=require("../problem/problem-data-version.service.ts");
  const file = filename=>({filename,uuid:"id-"+filename,sha256:hash(filename)});
  const before = {
    problemType:"Traditional",problemId:7,version:1,
    judgeInfo:{checker:{type:"tokens"},timeLimit:3000,memoryLimit:512,
      subtasks:[{points:100,scoringType:"Sum",testcases:[{inputFile:"1.in",outputFile:"1.out"}]}]},
    samples:[{inputData:"1",outputData:"2"}],testData:["1.in","1.out","std.cpp"].map(file)
  };
  before.digest=dataVersionDigest(before);
  const manifest={id:"M",jobId:"J",problemId:7,digest:hash("sealed"),state:"approved",installed:true,evidence:{
    referenceAgreement:{agreed:1,total:1}
  }};
  const identity={dataVersion:before.digest,count:1};
  const files=before.testData.map(f=>({...f,type:"TestData"}));
  const proof=manifest.evidence.installation=installationProof(manifest,files,identity);
  const original=structuredClone(proof);
  for (const change of ["group-min","boundary"]){
    const v=structuredClone(before);
    v.version=2;
    if(change==="boundary"){
      v.testData.splice(2,0,file("2.in"),file("2.out"));
      v.judgeInfo.subtasks[0].testcases.push({inputFile:"2.in",outputFile:"2.out"});
    } else v.judgeInfo.subtasks[0].scoringType="GroupMin";
    v.digest=dataVersionDigest(v);
    const decision={problemId:7,jobId:"J",original:before.digest,proposed:v.digest,change,statementRevision:"pinned"};
    const hashes=Object.fromEntries(v.testData.map(f=>[f.uuid,f.sha256]));
    const verify=(requested,current,stored=hashes,alternatives=[{code:"different"}])=>
      reviewScope(requested,manifest,before,current,stored,alternatives);
    const {scope}=verify(decision,v);
    assert.equal(scope.count,change==="boundary"?2:1);
    const reviewed={dataVersion:v.digest,count:scope.count};
    assert.equal(manifestPublication(manifest,reviewed).publication.state,"superseded");
    for(const edit of [
      x=>x.judgeInfo.timeLimit++,x=>x.judgeInfo.checker.type="binary",
      x=>x.judgeInfo.subtasks[0].points--,x=>x.samples[0].inputData="different",
      x=>x.testData[0].uuid="other",x=>x.problemType="Interaction",
      x=>x.judgeInfo.subtasks[0].testcases[0].inputFile="different.in"
    ]){
      const current=structuredClone(v);edit(current);current.digest=dataVersionDigest(current);
      assert.throws(()=>verify({...decision,proposed:current.digest},current),/CANDIDATE_DIGEST_MISMATCH/);
    }
    assert.throws(()=>verify(decision,v,{}),/CANDIDATE_DIGEST_MISMATCH/);
    assert.throws(()=>verify(decision,v,hashes,[{code:"std.cpp"}]),/CANDIDATE_DIGEST_MISMATCH/);
    const runs=[hash("std.cpp"),hash("different")].map(source=>({
      source,dataVersion:v.digest,status:"Accepted",score:100,acceptedCases:scope.count,acceptedSamples:1
    }));
    for(const bad of [{status:"PartiallyCorrect"},{acceptedCases:0},{acceptedSamples:0},{score:99},{source:"other"},{dataVersion:before.digest}])
      assert.throws(()=>verifiedRevision(scope,5,[runs[0],{...runs[1],...bad}]),/CANDIDATE_DIGEST_MISMATCH/);
    const record=manifest.evidence.reviewedInstallation=verifiedRevision(scope,5,runs);
    assert.deepEqual(manifest.evidence.installation,original);
    assert.equal(manifestPublication(manifest,identity).publication.state,"active");
    assert.equal(manifestPublication(manifest,reviewed).publication.activated,scope.count);
    assert.throws(()=>verify(decision,v),/CANDIDATE_DIGEST_MISMATCH/);
    record.actorId++;
    assert.equal(manifestPublication(manifest,reviewed).publication.state,"superseded");
    delete manifest.evidence.reviewedInstallation;
  }
});
