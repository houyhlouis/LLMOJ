// Uses the production manifest, PIN, private task and activation paths with MariaDB and in-memory object bytes.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { randomUUID } = require("node:crypto");
const { performance } = require("node:perf_hooks");

const configPath = process.env.LLMOJ_AI_MANIFEST_TEST_DB_CONFIG;
test("attempt-scoped AI publication and review on MariaDB", {
  skip: !configPath && "needs LLMOJ_AI_MANIFEST_TEST_DB_CONFIG", timeout: 600000
}, async t => {
  const { judgeTypes, hash } = require("../problem/archive-plan-harness.cjs");
  const { DataSource } = require("typeorm");
  const { AiJobEntity } = require("./ai.entity.ts");
  const { AiExecutionEntity } = require("./ai-execution.entity.ts");
  const { AiJobCoordinator } = require("./ai-job-coordinator.service.ts");
  const { AiArtifactPublisher } = require("./ai-artifact-publisher.service.ts");
  const { AiCandidateScoreService } = require("./ai-candidate-score.service.ts");
  const { AiTestdataManifestService } = require("./ai-testdata-manifest.service.ts");
  const { AiTestdataManifestEntity: Manifest, AiManifestFileEntity: Owned, AiCandidateScoreEntity: Score } = require("./ai-testdata-manifest.entity.ts");
  const { sourceFile } = require("./ai-testdata-plan.ts");
  const { UserEntity } = require("../user/user.entity.ts");
  const { UserAuthEntity } = require("../auth/user-auth.entity.ts");
  const { ProblemEntity } = require("../problem/problem.entity.ts");
  const { ProblemJudgeInfoEntity } = require("../problem/problem-judge-info.entity.ts");
  const { ProblemFileEntity } = require("../problem/problem-file.entity.ts");
  const { ProblemSampleEntity } = require("../problem/problem-sample.entity.ts");
  const { ProblemDataVersionEntity } = require("../problem/problem-data-version.entity.ts");
  const { ProblemDataVersionService } = require("../problem/problem-data-version.service.ts");
  const { DeferredFileDeletionEntity } = require("../problem/deferred-file-deletion.entity.ts");
  const { FileEntity } = require("../file/file.entity.ts");
  const { FileService, stagingObject } = require("../file/file.service.ts");
  const { SubmissionEntity } = require("../submission/submission.entity.ts");
  const { SubmissionDetailEntity } = require("../submission/submission-detail.entity.ts");
  const { ContestEntity } = require("../contest/contest.entity.ts");
  const { ContestVirtualParticipationEntity } = require("../contest/contest-virtual-participation.entity.ts");
  const { TeamResourceEntity } = require("../team/team.entity.ts");
  const { SubmissionAccessService } = require("../submission/submission-access.service.ts");
  const { SubmissionJudgingService } = require("../submission/submission-judging.service.ts");
  const { JudgeQueueService } = require("../judge/judge-queue.service.ts");
  const { JudgeJobEntity, JudgeJobAttemptEntity } = require("../judge/judge-job.entity.ts");
  const { bareProblemServices } = require("../problem/problem-test-services.cjs");
  const { AuditLogEntity } = require("../audit/audit-log.entity.ts");
  const { AuditService } = require("../audit/audit.service.ts");
  const entities = [AuditLogEntity, UserEntity, UserAuthEntity, FileEntity, ProblemEntity, ProblemSampleEntity, ProblemJudgeInfoEntity,
    ProblemFileEntity, DeferredFileDeletionEntity, ProblemDataVersionEntity, SubmissionEntity, SubmissionDetailEntity,
    AiJobEntity, AiExecutionEntity, Manifest, Owned, Score, JudgeJobEntity,JudgeJobAttemptEntity,ContestEntity,ContestVirtualParticipationEntity,TeamResourceEntity];
  const options = require("js-yaml").load(await fs.readFile(configPath,"utf8")).services.database;
  assert.equal(options.database,"llmoj_test_ai_manifest");
  const db = new DataSource({...options, entities, synchronize:false, dropSchema:false, migrationsRun:false});
  await db.initialize();
  let owned=false;
  t.after(async()=>{
    try {
      if(!owned) return;
      const sql=db.createQueryRunner();
      await sql.connect();
      try {
        await sql.query("SET FOREIGN_KEY_CHECKS=0");
        for(const metadata of db.entityMetadatas) {
          assert.match(metadata.tableName,/^[a-z_]+$/);
          await sql.query("DROP TABLE IF EXISTS \`"+metadata.tableName+"\`");
        }
      } finally {await sql.query("SET FOREIGN_KEY_CHECKS=1");await sql.release();}
    } finally { await db.destroy(); }
  });
  assert.deepEqual(await db.query("SHOW TABLES"),[],"the dedicated AI manifest database must start empty");
  owned=true;
  await db.synchronize();
  const repo = entity => db.getRepository(entity);
  const actor = await repo(UserEntity).save({username:"setter",email:"setter@example.test",nickname:"",bio:"",avatarInfo:"",
    isAdmin:false,acceptedProblemCount:0,submissionCount:0,rating:0,publicEmail:false});
  const { config, types } = judgeTypes();
  Object.assign(config.config.resourceLimit,{problemSamplesToRun:5,problemAdditionalFileFiles:16,problemAdditionalFileSize:1024*1024});
  const objects = new Map();
  let onWrite, onInvalidate, invalidations = 0, storageBytes = 0, noGrant = null, visible = true;
  const store = Object.assign(Object.create(FileService.prototype),{
    bucket:"private", fileRepository:repo(FileEntity),
    minioClient:{
      async putObject(_bucket,id,bytes) {
        if(onWrite) await onWrite(id);
        objects.set(id,Buffer.from(bytes)); storageBytes+=bytes.length;
      },
      async getObject(_bucket,id) {
        assert(objects.has(id),"referenced object must exist");
        return require("node:stream").Readable.from([objects.get(id)]);
      },
      async statObject(_bucket,id) {return {size:objects.get(id).length,etag:hash(objects.get(id))};},
      async removeObjects(_bucket,ids) {for(const id of ids) objects.delete(id);return [];},
    },
    async findUpload(uuid) {
      const name=stagingObject(uuid);
      return objects.has(name)?{name,etag:hash(objects.get(name)),size:objects.get(name).length}:null;
    },
    async sealObjects(uploadUuid,size,sources,_hash,uuid=randomUUID()) {
      const bytes=Buffer.from(objects.get(sources[0].name));
      objects.set(uuid,bytes); storageBytes+=bytes.length;
      return {uuid,uploadUuid,size,sha256:hash(bytes)};
    }
  });
  const privileges = {userHasPrivilege:async(_user,p)=>p!=="ManageProblem" && p!=="ManageContest" && (p!=="ViewSubmission" || visible) && p!==noGrant,permissionDecision:async(_user,p)=>p!==noGrant};
  const access={userHasPermission:async()=>!noGrant,authorizeProblemMutation:async()=>{}};
  const redis={generationCache:{async invalidate(){invalidations++;if(onInvalidate)await onInvalidate();}}};
  const p=bareProblemServices();
  Object.assign(p,{connection:db, problemRepository:repo(ProblemEntity), problemJudgeInfoRepository:repo(ProblemJudgeInfoEntity),
    problemSampleRepository:repo(ProblemSampleEntity), problemFileRepository:repo(ProblemFileEntity),
    problemTypeFactoryService:types, configService:config, fileService:store, redisService:redis,
    lockService:{lock:async(_key,_opts,fn)=>typeof _opts==="function"?_opts():fn()},
    getProblemAllLocalizedContents:async problem=>[{locale:"en_US",title:problem.originalProblemTitle,contentSections:[]}],
    getProblemTagIdsByProblem:async()=>[],authorizeProblemMutation:async()=>{},
    lockProblemById:async(id,_mode,fn)=>fn(await repo(ProblemEntity).findOneBy({id}))});
  const coordinator=new AiJobCoordinator(db,repo(AiJobEntity),privileges,p,access,{});
  coordinator.aiAudit = new AuditService(repo(AuditLogEntity));
  const publisher=new AiArtifactPublisher(db,privileges,p,access,p,p,store,coordinator);
  const versions=new ProblemDataVersionService(repo(ProblemDataVersionEntity),p,store,config);
  const judging=Object.assign(Object.create(SubmissionJudgingService.prototype),{
    submissionRepository:repo(SubmissionEntity),submissionDetailRepository:repo(SubmissionDetailEntity),problemService:p,
    problemDataVersionService:versions,problemTypeFactoryService:types,fileService:store,configService:config});
  const queue=Object.assign(Object.create(JudgeQueueService.prototype),{connection:db,notifyJobsAvailable(){}});
  const rawAccess=new SubmissionAccessService(db,repo(SubmissionEntity),p,access,privileges);
  const scores=new AiCandidateScoreService(db,judging,queue,rawAccess,publisher,coordinator,types,config);
  const service=()=>new AiTestdataManifestService(db,store,publisher,coordinator,privileges,access,types,redis,config,scores);
  const api=service();
  const newProblem=async()=>{
    const problem=await repo(ProblemEntity).save({ ownerId:actor.id,type:"Traditional",isPublic:false,locales:["en_US"],
      originalProblemTitle:"Baseline",submissionCount:0,acceptedSubmissionCount:0 });
    await repo(ProblemJudgeInfoEntity).insert({problemId:problem.id,judgeInfo:types.type("Traditional").getDefaultJudgeInfo(),submittable:false});
    await repo(ProblemSampleEntity).insert({problemId:problem.id,data:[]});
    return problem;
  };
  const problem=await newProblem();
  const jobFor=async(target,review=false,selected=[])=>repo(AiJobEntity).save({id:randomUUID(),ownerId:actor.id,problemId:target.id,
    action:"testdata",status:"running",runToken:randomUUID(),input:{count:5,candidatePreview:review,candidateSubmissionIds:selected},
    state:{ioProfile:{complete:false},completed:[]},progress:0});
  const evidence={referenceAgreement:{agreed:5,total:5},rejectedPrograms:[{name:"off_by_one",verdict:"WA"}]};
  async function proposal(target=problem,review=false,{count=5,variant="new",selected=[],job}={}) {
    job ||= await jobFor(target,review,selected);
    const snapshot=await publisher.snapshot(target);
    const base=await api.baseline(target,snapshot);
    const prefix="ai-managed-"+randomUUID()+"-";
    const testcases=Array.from({length:count},(_,i)=>({inputFile:prefix+i+".in",outputFile:prefix+i+".out"}));
    const info={...types.type("Traditional").getDefaultJudgeInfo(),checker:{type:"binary"},runSamples:false,subtasks:[{points:100,scoringType:"Sum",testcases}]};
    const sources=testcases.flatMap(({inputFile,outputFile},i)=>[sourceFile(inputFile,Buffer.from(variant+"-"+i)),sourceFile(outputFile,Buffer.from(variant+"-"+i))]);
    const f={job,snapshot,base,info,sources,
      async stage(){f.id=await api.stage(job,target,snapshot,base,info,sources,evidence);return f.id;},
      finish:()=>api.finish(job,f.id,snapshot),
      inspect:async()=> (await api.candidate(actor,job.id)).candidate,
      approve:async(digest)=>(await api.candidate(actor,job.id,"approve",digest)).candidate};
    return f;
  }
  async function selectedState(target=problem) {
    const rows=await repo(ProblemFileEntity).find({where:{problemId:target.id},order:{filename:"ASC"}});
    const info=await repo(ProblemJudgeInfoEntity).findOneBy({problemId:target.id});
    return {rows,settings:info.judgeInfo,submittable:info.submittable};
  }
  const old=await proposal(problem,false,{variant:"old"});
  await old.stage();
  assert.equal(await repo(FileEntity).count(),0,"sealed staging creates no file registrations");
  assert.equal((await selectedState()).rows.length,0);
  await old.finish();
  assert.equal(invalidations,1);
  const pin=await versions.current(problem);
  const submission=await repo(SubmissionEntity).save({problemId:problem.id,submitterId:actor.id,status:"Accepted",score:100,
    problemDataVersionId:pin.id,submitTime:new Date(),isPublic:false});
  // The closed-over fixture source is the only program this non-sandboxed integration test executes.
  // It solves the old cases exactly. On review-* or after-* it still prints old-* and scores zero.
  const content={language:"python",code:"import sys; sys.stdout.write('old-' + sys.stdin.read().split('-')[1])",compileAndRunOptions:{}};
  await repo(SubmissionDetailEntity).insert({submissionId:submission.id,content,result:null});
  const pending=await db.transaction(async manager=>{
    const row=await manager.save(SubmissionEntity,{problemId:problem.id,submitterId:actor.id,status:"Pending",score:null,
      taskId:randomUUID(),problemDataVersionId:pin.id,submitTime:new Date(),isPublic:false});
    await manager.insert(SubmissionDetailEntity,{submissionId:row.id,content,result:null});
    await queue.enqueue(row.taskId,"Submission",1,manager);
    return row;
  });
  // Load the actual judge's testcase allocator, subtask runner and final verdict/score consumer.
  // The test executes its tiny Python producer locally, with an in-memory object store and no sandbox scheduler.
  const {Module,createRequire}=require("node:module");
  const commonPath=require.resolve("../../../judge/src/task/submission/common.ts");
  const common=new Module(commonPath);
  const fromJudge=createRequire(commonPath);
  const dependencies={
    ".":require("@libreoj/judge-protocol"),
    "../../taskQueue":{runTaskQueued:(_reservation,run)=>run()},
    "./testcaseResources":{testcaseResources:()=>({peakMemory:1})},
    winston:{verbose(){}}
  };
  common.require=key=>Object.hasOwn(dependencies,key)?dependencies[key]:fromJudge(key);
  require.extensions[".ts"](common,commonPath);
  async function grade(task) {
    assert.deepEqual(task.extraInfo.submissionContent,content);
    assert.equal(task.extraInfo.judgeInfo.checker.type,"binary");
    common.exports.validateJudgeInfoSubtasks(task.extraInfo.judgeInfo,task.extraInfo.testData);
    let verdict;
    const events={startedRunning(){},runTestcaseOnce(_i,_j,_programs,run){return run();},testcaseRunning(){},testcaseFinished(){},subtaskScoreUpdated(){},
      finished(status,score){verdict={status,score};}};
    await common.exports.runCommonTask({task:{...task,events},extraParameters:[],async onTestcase(delivered,_settings,_sampleId,_sample,_subtaskIndex,_testcaseIndex,testcase){
      const read=name=>{
        const id=delivered.extraInfo.testData[name], bytes=objects.get(id);
        assert.equal(hash(bytes),delivered.fileHashes[id]);
        return bytes;
      };
      const result=require("node:child_process").spawnSync("python3",["-I","-S","-c",content.code],{
        input:read(testcase.inputFile),timeout:5000,maxBuffer:4096
      });
      assert.equal(result.status,0,result.stderr?.toString()||String(result.error));
      const correct=result.stdout.equals(read(testcase.outputFile));
      return {status:correct?"Accepted":"WrongAnswer",score:correct?100:0};
    }});
    return verdict;
  }
  const oldState=await selectedState();
  const pinned=async()=>{
    const queued=await repo(JudgeJobEntity).findOneByOrFail({taskId:pending.taskId,state:"Queued"});
    const task=await judging.getTaskToBeSentToJudgeByTaskId(queued.taskId,queued.priority);
    assert.deepEqual(task.extraInfo.judgeInfo,pin.judgeInfo);
    assert.deepEqual(await grade(task),{status:"Accepted",score:100});
  };
  await pinned();

  await t.test("interruption in an upload group or lost worker lease leaves zero partial registrations",async()=>{
    for(const mode of ["fail","cancel","lease"]) {
      const f=await proposal(), registered=await repo(FileEntity).count();
      let writes=0;
      onWrite=async()=>{
        if(++writes!==3) return;
        await pinned();
        if(mode==="fail") throw Error("synthetic storage interruption");
        await repo(AiJobEntity).update(f.job.id,mode==="cancel"?{status:"cancelled"}:{runToken:randomUUID()});
      };
      try {await assert.rejects(f.stage(),/synthetic storage interruption|JOB_CANCELLED|JOB_LEASE_LOST/);}
      finally {onWrite=null;}
      assert.equal(await repo(FileEntity).count(),registered);
      assert.deepEqual(await selectedState(),oldState);
      assert.equal(await repo(Owned).countBy({manifestId:(await repo(Manifest).findOneBy({jobId:f.job.id})).id}),0);
      assert.equal(objects.size,registered);
      await pinned();
    }
  });

  await t.test("a sealed receipt without a worker checkpoint is replaced and reclaimed by a fenced resume",async()=>{
    const f=await proposal();
    const first=await f.stage();
    await pinned();
    const previous=await repo(Owned).findBy({manifestId:first});
    const resumed=await proposal(problem,false,{job:f.job});
    await resumed.stage();
    assert.equal((await repo(Manifest).findOneBy({id:first})).state,"discarded");
    assert(previous.every(file=>!objects.has(file.uuid)));
    await repo(Manifest).update(resumed.id,{expiresAt:new Date(0)});
    await api.sweep();
    assert.equal((await repo(Manifest).findOneBy({id:resumed.id})).state,"expired");
    assert.deepEqual(await selectedState(),oldState);
    await pinned();
  });

  await t.test("edit after sealing and before activation preserves the editor's committed settings",async()=>{
    const f=await proposal();
    await f.stage();
    const edited={...oldState.settings,timeLimit:919};
    await repo(ProblemJudgeInfoEntity).update({problemId:problem.id},{judgeInfo:edited});
    await assert.rejects(f.finish(),/PROBLEM_CHANGED_DURING_AI/);
    assert.deepEqual((await selectedState()).settings,edited);
    assert.deepEqual((await selectedState()).rows,oldState.rows);
    await repo(ProblemJudgeInfoEntity).update({problemId:problem.id},{judgeInfo:oldState.settings});
    await repo(Manifest).update(f.id,{expiresAt:new Date(0)});
    await api.sweep();
    await pinned();
  });

  await t.test("crash after registry insert or settings write rolls back the whole installation",async()=>{
    for (const boundary of [ProblemFileEntity, ProblemJudgeInfoEntity]) {
      const f=await proposal();await f.stage();
      const original=api.db, registered=await repo(FileEntity).count();
      api.db=Object.create(db);
      api.db.transaction=(isolation,work)=>db.transaction(isolation,async manager=>{
        const method=boundary===ProblemFileEntity?"insert":"update";
        const proxy=new Proxy(manager,{get(target,key){
          const value=target[key];
          if(key!==method) return typeof value==="function"?value.bind(target):value;
          return async (entity,...args)=>{
            const result=await value.call(target,entity,...args);
            if(entity===boundary) throw Error("synthetic interruption at "+boundary.name);
            return result;
          };
        }});
        return work(proxy);
      });
      try {await assert.rejects(f.finish(),/synthetic interruption/);} finally {api.db=original;}
      assert.deepEqual(await selectedState(),oldState);
      assert.equal(await repo(FileEntity).count(),registered);
      assert.equal((await repo(Manifest).findOneBy({id:f.id})).state,"sealed");
      await pinned();
      await repo(Manifest).update(f.id,{expiresAt:new Date(0)});
      await api.sweep();
    }
  });

  await t.test("candidate ACL, digest, quota, permission loss, expiry and concurrent discard",async()=>{
    const f=await proposal(problem,true,{variant:"review"});
    await f.stage(); await f.finish();
    const c=await f.inspect();
    assert.equal(c.state,"pending");
    assert.deepEqual(c.cases,{added:5,removed:5,kept:0});
    assert.deepEqual(c.rejectedPrograms,evidence.rejectedPrograms);
    assert.deepEqual(c.referenceAgreement,evidence.referenceAgreement);
    assert.equal(c.cost,null);
    assert(!JSON.stringify(c).includes("ai-managed-"));
    assert.deepEqual(await selectedState(),oldState);
    await assert.rejects(api.candidate({id:actor.id+1},f.job.id),/NO_SUCH_JOB/);
    await assert.rejects(f.approve(hash("other")),/CANDIDATE_DIGEST_MISMATCH/);
    noGrant="EditProblemData";
    try {await assert.rejects(f.approve(c.digest),/PERMISSION_DENIED/);await assert.rejects(f.inspect(),/PERMISSION_DENIED/);}
    finally {noGrant=null;}
    const quota=config.config.resourceLimit.problemTestdataFiles;
    config.config.resourceLimit.problemTestdataFiles=1;
    try {await assert.rejects(f.approve(c.digest),/TOO_MANY_FILES/);} finally {config.config.resourceLimit.problemTestdataFiles=quota;}
    assert.deepEqual(await selectedState(),oldState);
    await repo(Manifest).update(f.id,{expiresAt:new Date(0)});
    await assert.rejects(f.approve(c.digest),/CANDIDATE_EXPIRED/);
    assert.equal((await f.inspect()).state,"expired");
    assert.equal(await repo(Owned).countBy({manifestId:f.id}),0);
    const another=await proposal(problem,true);
    await another.stage();await another.finish();
    const discard=()=>api.candidate(actor,another.job.id,"discard");
    const outcomes=await Promise.all([discard(),discard()]);
    assert(outcomes.every(value=>value.candidate.state==="discarded"));
    assert.equal(await repo(Owned).countBy({manifestId:another.id}),0);
    assert.deepEqual(await selectedState(),oldState);
    await pinned();
  });

  await t.test("statement and identity-only file edits individually invalidate a reviewed digest",async()=>{
    for(const change of ["statement","file"]) {
      const f=await proposal(problem,true);await f.stage();await f.finish();const c=await f.inspect();
      if(change==="statement") await repo(ProblemEntity).update(problem.id,{originalProblemTitle:"editor change"});
      else {
        const uuid=randomUUID(),bytes=Buffer.from("extra");
        objects.set(uuid,bytes);
        await repo(FileEntity).insert({uuid,sha256:hash(bytes),size:bytes.length,uploadTime:new Date()});
        await repo(ProblemFileEntity).insert({problemId:problem.id,type:"AdditionalFile",filename:"extra.txt",uuid});
      }
      await assert.rejects(f.approve(c.digest),/CANDIDATE_STALE/);
      assert.equal((await f.inspect()).state,"stale");
      await pinned();
      assert.equal(await repo(Owned).countBy({manifestId:f.id}),0);
      if(change==="statement") await repo(ProblemEntity).update(problem.id,{originalProblemTitle:problem.originalProblemTitle});
    }
  });

  await t.test("approval serialized behind an ongoing edit cannot overtake the editor",async()=>{
    const f=await proposal(problem,true);await f.stage();await f.finish();const c=await f.inspect();
    const wrote=Promise.withResolvers(), release=Promise.withResolvers();
    const edit=db.transaction("READ COMMITTED",async manager=>{
      await manager.update(ProblemEntity,problem.id,{originalProblemTitle:"concurrent edit"});
      wrote.resolve();
      await release.promise;
    });
    await wrote.promise;
    const decision=assert.rejects(f.approve(c.digest),/CANDIDATE_STALE/);
    release.resolve();
    await Promise.all([edit,decision]);
    assert.equal((await f.inspect()).state,"stale");
    assert.equal((await repo(ProblemEntity).findOneBy({id:problem.id})).originalProblemTitle,"concurrent edit");
    await repo(ProblemEntity).update(problem.id,{originalProblemTitle:problem.originalProblemTitle});
    await pinned();
  });

  await t.test("private score task uses candidate bytes, confirms its fence and returns authorized rows only",async()=>{
    const f=await proposal(problem,true,{variant:"review",selected:[submission.id]});await f.stage();await f.finish();
    const c=await f.inspect(), score=await repo(Score).findOneByOrFail({manifestId:f.id});
    const queued=await repo(JudgeJobEntity).findOneByOrFail({taskId:score.taskId});
    assert.equal(queued.type,"Submission"); assert.equal(queued.priority,4);
    const task=await scores.prepare(score.taskId,queued.priority);
    const probe=task.extraInfo.judgeInfo.subtasks[0].testcases[0].inputFile;
    assert.deepEqual(Object.keys(task.extraInfo.testData).sort(),f.sources.map(s=>s.filename).sort(),"shadow file list has removed the old generation exactly as activation will");
    assert.equal(objects.get(task.extraInfo.testData[probe]).toString(),"review-0");
    assert.equal(task.fileHashes[task.extraInfo.testData[probe]],hash("review-0"));
    await pinned(); assert.equal((await selectedState()).settings.subtasks[0].testcases[0].inputFile,oldState.settings.subtasks[0].testcases[0].inputFile);
    await assert.rejects(f.approve(c.digest),/CANDIDATE_INCOMPLETE/);
    const candidateVerdict=await grade(task);
    assert.deepEqual(candidateVerdict,{status:"WrongAnswer",score:0});
    const progress={progressType:"Finished",...candidateVerdict,totalOccupiedTime:1};
    assert.equal(await scores.progress(score.taskId,progress,{confirm:async()=>false}),false);
    assert.equal((await repo(Score).findOneBy({taskId:score.taskId})).after,null);
    assert.equal(await scores.progress(score.taskId,progress,{confirm:async manager=>(await manager.update(JudgeJobEntity,{taskId:score.taskId,state:"Queued"},{state:"Finished"})).affected===1}),true);
    assert.equal((await repo(SubmissionEntity).findOneBy({id:submission.id})).score,100);
    assert.deepEqual((await f.inspect()).scoreChanges,{inspected:1,changed:1,rows:[{submissionId:submission.id,before:{status:"Accepted",score:100},after:{status:"WrongAnswer",score:0}}]});
    visible=false;try {assert.deepEqual((await f.inspect()).scoreChanges,{inspected:0,changed:0,rows:[]});} finally {visible=true;}
    const before=invalidations;
    const results=await Promise.allSettled([f.approve(c.digest),api.candidate(actor,f.job.id,"discard")]);
    assert.equal(results.filter(r=>r.status==="fulfilled").length,1);
    assert.match(results.find(r=>r.status==="rejected").reason.message,/CANDIDATE_STALE/);
    const state=(await f.inspect()).state;
    assert.equal(invalidations,before+Number(state==="approved"));
    await pinned();
  });

  await t.test("explicit contest comparisons honor raw feedback, virtual secrecy, saved slot rules and revocation",async()=>{
    const now=Date.now();
    const contest=(title,managed,ended)=>repo(ContestEntity).save({title,subtitle:"",description:"",rule:"IOI",ruleOptions:null,
      startTime:new Date(now-86400000),endTime:new Date(now+(ended?-3600000:3600000)),ownerId:actor.id+100,
      adminIds:managed?[actor.id]:[],isPublic:true,hideStatistics:true,languages:["python"],createdAt:new Date(now)});
    const managed=await contest("managed",true,false), live=await contest("participant",false,false), replay=await contest("virtual",false,true);
    await repo(ContestVirtualParticipationEntity).save({contestId:replay.id,userId:actor.id,startTime:new Date(now-1000),endTime:new Date(now+3600000),createdAt:new Date(now)});
    async function scored(c) {
      const s=await repo(SubmissionEntity).save({problemId:problem.id,contestId:c.id,contestProblemId:1,submitterId:actor.id,
        contestSubtaskAllOrNothing:true,contestInputFilename:"a.in",contestOutputFilename:"a.out",
        status:"Accepted",score:100,problemDataVersionId:pin.id,submitTime:new Date(now),isPublic:false});
      await repo(SubmissionDetailEntity).insert({submissionId:s.id,content,result:null});
      return s;
    }
    const jury=await scored(managed), revoked=await scored(managed), hidden=await scored(live), virtual=await scored(replay);
    const official=async()=>Promise.all([jury,revoked,hidden,virtual].map(async s=>({
      submission:await repo(SubmissionEntity).findOneBy({id:s.id}),
      detail:await repo(SubmissionDetailEntity).findOneBy({submissionId:s.id})
    })));
    const baseline=await official();
    const automatic=await proposal(problem,true);
    delete automatic.job.input.candidateSubmissionIds;
    await automatic.stage();await automatic.finish();
    assert.deepEqual((await repo(Score).findBy({manifestId:automatic.id})).map(s=>s.submissionId),[submission.id],
      "an omitted selection remains practice-only");
    const abandoned = await repo(Score).findOneByOrFail({manifestId:automatic.id});
    await api.candidate(actor,automatic.job.id,"discard");
    assert.equal((await repo(JudgeJobEntity).findOneByOrFail({taskId:abandoned.taskId})).state,"Canceled");
    const f=await proposal(problem,true,{variant:"contest",selected:[jury.id,revoked.id,hidden.id,virtual.id]});
    await f.stage();await f.finish();
    const eligible=await repo(Score).find({where:{manifestId:f.id},order:{submissionId:"ASC"}});
    assert.deepEqual(eligible.map(s=>s.submissionId),[jury.id,revoked.id],
      "live participants and active virtual participants cannot select hidden raw feedback");
    const task=await scores.prepare(eligible[0].taskId,4);
    const officialInputs=await judging.resolveJudgingData(jury,problem);
    const proposed=task.extraInfo.judgeInfo;
    assert.deepEqual(proposed.fileIo,{inputFilename:"a.in",outputFilename:"a.out"});
    assert.deepEqual(proposed.fileIo,officialInputs.judgeInfo.fileIo);
    assert.equal(proposed.subtasks[0].scoringType,"GroupMin");assert.equal(proposed.subtasks[0].allOrNothing,true);
    assert.equal(officialInputs.judgeInfo.subtasks[0].allOrNothing,true);
    const verdict=await grade(task);assert.deepEqual(verdict,{status:"WrongAnswer",score:0});
    assert.equal(await scores.progress(eligible[0].taskId,{progressType:"Finished",...verdict,totalOccupiedTime:1},
      {confirm:async manager=>(await manager.update(JudgeJobEntity,{taskId:eligible[0].taskId,state:"Queued"},{state:"Finished"})).affected===1}),true);
    assert.deepEqual((await f.inspect()).scoreChanges.rows.map(r=>r.submissionId),[jury.id]);
    await repo(ContestEntity).update(managed.id,{adminIds:[]});
    assert.equal(await scores.prepare(eligible[1].taskId,4),null,"revocation at dispatch suppresses the code and files");
    assert.equal((await repo(JudgeJobEntity).findOneByOrFail({taskId:eligible[1].taskId})).state,"Canceled");
    assert.deepEqual((await f.inspect()).scoreChanges,{inspected:0,changed:0,rows:[]});
    assert.deepEqual(await official(),baseline);
    await api.candidate(actor,f.job.id,"discard");
  });

  await t.test("two concurrent approvals converge on one installed receipt and one eviction",async()=>{
    const f=await proposal(problem,true);await f.stage();await f.finish();const c=await f.inspect(), before=invalidations;
    const decisions=await Promise.all([f.approve(c.digest),f.approve(c.digest)]);
    assert(decisions.every(r=>r.state==="approved" && r.digest===c.digest));
    const audits=await repo(AuditLogEntity).findBy({userId:actor.id,action:"ai.candidate.approve"});
    assert.equal(audits.filter(audit=>audit.details.digest===c.digest && audit.details.jobId===f.job.id).length,1);
    assert.equal(invalidations,before+1);
    await pinned();
  });

  await t.test("lost invalidation acknowledgement replays the committed receipt and preserved pinned inputs",async()=>{
    const f=await proposal(problem,false,{variant:"after"});await f.stage();
    onInvalidate=async()=>{throw Error("cache unavailable");};
    try {await assert.rejects(f.finish(),/cache unavailable/);} finally {onInvalidate=null;}
    assert.equal((await repo(Manifest).findOneBy({id:f.id})).state,"approved");
    await pinned();
    const installed=await selectedState(), count=await repo(FileEntity).count();
    await service().finish(f.job,f.id,f.snapshot);
    await api.sweep();
    assert.deepEqual(await selectedState(),installed);
    assert.equal(await repo(FileEntity).count(),count);
    assert.equal((await repo(Manifest).findOneBy({id:f.id})).invalidate,false);
    const outbox=await repo(DeferredFileDeletionEntity).find();
    assert(pin.testData.every(oldFile=>outbox.some(row=>row.uuid===oldFile.uuid)));
    const currentVersion=await versions.current(problem);
    assert.notEqual(currentVersion.id,pin.id);
    const newInputs=await judging.resolveJudgingData({...pending,problemDataVersionId:currentVersion.id},problem);
    const newTask=await judging.buildSubmissionTask(randomUUID(),1,{content,fileUuid:null},newInputs);
    assert.deepEqual(await grade(newTask),{status:"WrongAnswer",score:0});
    await pinned();
  });

  await t.test("a setter's rename transfers ownership of that registration",async()=>{
    const current=await selectedState();
    const first=current.settings.subtasks[0].testcases[0];
    const file=current.rows.find(f=>f.filename===first.inputFile);
    const filename="setters-own-input.in";
    await db.transaction(async manager=>{
      await manager.update(ProblemFileEntity,{problemId:problem.id,type:"TestData",filename:file.filename},{filename});
      first.inputFile=filename;
      await manager.update(ProblemJudgeInfoEntity,{problemId:problem.id},{judgeInfo:current.settings});
    });
    const next=await proposal();await next.stage();await next.finish();
    assert.equal((await repo(ProblemFileEntity).findOneByOrFail({problemId:problem.id,filename})).uuid,file.uuid);
    assert.equal(await repo(Owned).countBy({uuid:file.uuid}),0);
    assert.equal(await repo(DeferredFileDeletionEntity).countBy({uuid:file.uuid}),0);
  });

  await t.test("20, 250 and 1000 pairs compare legacy per-file and manifest registrations, evictions, bytes and elapsed time",async()=>{
    for(const count of [20,250,1000]) {
      const legacy=await newProblem(),beforeHeap=process.memoryUsage().heapUsed;
      const f=await proposal(legacy,false,{count});
      let start=performance.now(),startBytes=storageBytes,startEvictions=invalidations;
      for(const file of f.sources) await publisher.putFile(legacy,file.filename,file.data,file.size,file.sha256);
      await p.updateProblemJudgeInfo(legacy,f.info,true,true);
      const baseline={registrations:f.sources.length, invalidations:invalidations-startEvictions,
        uploadedBytes:storageBytes-startBytes,elapsedMs:Math.round(performance.now()-start)};
      assert.equal(baseline.invalidations,2*count+1);
      const fresh=await newProblem(),next=await proposal(fresh,false,{count});
      start=performance.now();startBytes=storageBytes;startEvictions=invalidations;
      await next.stage();
      assert.equal(await repo(ProblemFileEntity).countBy({problemId:fresh.id}),0);
      await next.finish();
      const after={registrations:1,invalidations:invalidations-startEvictions,uploadedBytes:storageBytes-startBytes,
        elapsedMs:Math.round(performance.now()-start),heapDelta:process.memoryUsage().heapUsed-beforeHeap};
      assert.equal(await repo(ProblemFileEntity).countBy({problemId:fresh.id}),2*count);
      assert.equal(after.invalidations,1);
      assert.equal(after.uploadedBytes,next.sources.reduce((n,s)=>n+s.size,0));
      assert.equal(baseline.uploadedBytes,2*after.uploadedBytes);
      t.diagnostic(JSON.stringify({pairs:count,concurrency:4,storage:"in-memory MinIO double; MariaDB transactions",legacy:baseline,manifest:after}));
    }
  });

  await t.test("a promoted case refuses an inconsistent previous pin and survives a restart before activation",async()=>{
    const saved=process.env.LLMOJ_AI_REMOTE_PROMOTION;
    process.env.LLMOJ_AI_REMOTE_PROMOTION="1";
    try {
      const target=await newProblem(), prior=await proposal(target);
      await prior.stage(); await prior.finish();
      const previous=await versions.current(target), before=await selectedState(target);
      const f=await proposal(target,false,{variant:"remote"});
      const taskId=randomUUID(), operationKey=hash(taskId), prefix="ai-managed-"+randomUUID()+"-";
      const files=f.sources.map((source,i)=>{
        const name=(1+Math.floor(i/2))+(i%2?".out":".in");
        objects.set("temporary/ai-execution/"+taskId+"/files/"+name,Buffer.from(source.data));
        source.filename=prefix+name;
        source.data={taskId,operationKey,name};
        f.info.subtasks[0].testcases[Math.floor(i/2)][i%2?"outputFile":"inputFile"]=source.filename;
        return {name,size:source.size,sha256:source.sha256};
      });
      await repo(AiExecutionEntity).insert({taskId,operationKey,operation:"generate",jobId:f.job.id,
        state:"Complete",createdAt:new Date(),finishedAt:new Date(),sampleFiles:[],
        result:{status:"Complete",finished:true,files,result:{}},uploads:files.map(({name,size})=>({name,size}))});
      const first=previous.testData[0];
      assert(first.sha256);
      await repo(FileEntity).update({uuid:first.uuid},{sha256:hash("different")});
      const count=objects.size;
      await assert.rejects(f.stage(),/FILE_HASH_MISMATCH/);
      assert.equal(objects.size,count);
      assert.equal(await repo(Manifest).countBy({jobId:f.job.id}),0);
      await repo(FileEntity).update({uuid:first.uuid},{sha256:first.sha256});
      await f.stage();
      assert.deepEqual(await selectedState(target),before);
      assert.equal((await repo(Manifest).findOneByOrFail({id:f.id})).state,"sealed");
      process.env.LLMOJ_AI_REMOTE_PROMOTION="0";
      await service().finish(f.job,f.id,f.snapshot);
      await service().finish(f.job,f.id,f.snapshot);
      const current=await versions.current(target);
      assert.notEqual(current.id,previous.id);
      const deferred=new Set((await repo(DeferredFileDeletionEntity).find()).map(row=>row.uuid));
      for(const file of previous.testData) {
        assert(deferred.has(file.uuid));
        assert.equal(hash(objects.get(file.uuid)),file.sha256);
      }
      for(const file of current.testData) {
        assert(!deferred.has(file.uuid));
        assert.equal(hash(objects.get(file.uuid)),file.sha256);
      }
    } finally {
      if(saved===undefined) delete process.env.LLMOJ_AI_REMOTE_PROMOTION;
      else process.env.LLMOJ_AI_REMOTE_PROMOTION=saved;
    }
  });
});
