// Service-free checks of the candidate's content proof and visibility boundary.
const test = require("node:test");
const assert = require("node:assert/strict");
const { hash } = require("../problem/archive-plan-harness.cjs");
const { publicationDigest, publicationBase, caseChanges, publicHeaderSources, sourceFile, validatePublicationFiles } = require("./ai-testdata-plan.ts");
const { AiTestdataManifestService } = require("./ai-testdata-manifest.service.ts");
const { ProblemFileType } = require("../problem/problem-file.entity.ts");
const { TestData, AdditionalFile } = ProblemFileType;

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

test("disabling test-data manifests refuses new publication before reading tables and hides candidate endpoints", async () => {
  const old=process.env.LLMOJ_AI_TESTDATA_MANIFEST;
  process.env.LLMOJ_AI_TESTDATA_MANIFEST="0";
  try {
    const service=Object.create(AiTestdataManifestService.prototype);
    assert.deepEqual(await service.candidate({id:1},"job"),{candidate:null});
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

    const tables=new Map([[ProblemEntity,[problem]],[Settings,[{problemId:1,judgeInfo:initial,submittable:false}]],
      [FileLink,[]],[File,[]],[Owned,[]],[Manifest,[]]]);
    const matches = (record,where) => Object.entries(where || {}).every(([key,value]) =>
      value?.type==="in" ? value.value.includes(record[key]) : value===record[key]);
    let registrations=0, active=0, peak=0;
    const manager={
      async findBy(table,where){return tables.get(table).filter(r=>matches(r,where));},
      async find(table,{where}){return this.findBy(table,where);},
      async findOne(table,{where}){return (await this.findBy(table,where))[0] || null;},
      async insert(table,rows){if(table===FileLink) registrations++;tables.get(table).push(...[].concat(rows).map(r=>structuredClone(r)));},
      async update(table,criteria,patch){
        const where=typeof criteria==="string"?{id:criteria}:criteria;
        const rows=await this.findBy(table,where);for(const r of rows) Object.assign(r,patch);
        return {affected:rows.length};
      }
    };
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
      {assertJob:async()=>owner},{userHasPrivilege:async()=>true},{},types,
      {generationCache:{invalidate:async()=>{evictions++;}}},config,{});
    writes=0;evictions=0;start=performance.now();
    const base=await svc.baseline(problem,snapshot());
    const id=await svc.stage(job,problem,snapshot(),base,settings,sources,{referenceAgreement:{agreed:pairs,total:pairs},rejectedPrograms:[]});
    assert.equal(tables.get(Owned).length,sources.length);
    assert.equal(tables.get(Manifest)[0].state,"sealed");
    await svc.finish(job,id,snapshot());
    const after={registrations,invalidations:evictions,uploadedBytes:writes,elapsedMs:+(performance.now()-start).toFixed(2),peak};
    assert.equal(after.registrations,1);assert.equal(after.invalidations,1);assert.equal(after.uploadedBytes,expected);assert.equal(peak,4);
    assert.equal(tables.get(FileLink).length,2*pairs);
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
  const access=new SubmissionAccessService(db,{},null,null,{userHasPrivilege:async(_user,privilege)=>privilege!=="ManageContest"});
  const submissions=[null,20,21,22].map((contestId,i)=>({id:i+1,contestId,submitterId:1,problemId:3,status:"Accepted",score:100,
    contestSubtaskAllOrNothing:true,contestInputFilename:"contest.in",contestOutputFilename:"contest.out"}));
  const scores=[],queued=[];
  const manager={async find(_entity,{where}) {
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
