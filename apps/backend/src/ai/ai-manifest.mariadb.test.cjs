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
  const {ProblemStatementRevisionEntity}=require("../problem/problem-statement-revision.entity.ts");
  const {LocalizedContentEntity,LocalizedContentType}=require("../localized-content/localized-content.entity.ts");
  const {LocalizedContentService}=require("../localized-content/localized-content.service.ts");
  const {AiWorkflowService}=require("./ai-workflow.service.ts");
  const {AiGeneratedFileEntity}=require("./ai-generated-file.entity.ts");
  const {AiObservationEntity}=require("./ai-observation.entity.ts");
  const {AiEvidenceService,evidenceObject}=require("./ai-evidence.service.ts");
  const {replacementReceipt}=require("./ai-holdout.ts");
  const {aiContractDigest}=require("@libreoj/judge-protocol");
  String.prototype.format ||= function(...args){return require("node:util").format(this,...args);};
  const entities = [LocalizedContentEntity,ProblemStatementRevisionEntity,AuditLogEntity, UserEntity, UserAuthEntity, FileEntity, ProblemEntity, ProblemSampleEntity, ProblemJudgeInfoEntity,
    ProblemFileEntity, DeferredFileDeletionEntity, ProblemDataVersionEntity, SubmissionEntity, SubmissionDetailEntity,
    AiJobEntity, AiExecutionEntity, AiObservationEntity, AiGeneratedFileEntity, Manifest, Owned, Score, JudgeJobEntity,JudgeJobAttemptEntity,ContestEntity,ContestVirtualParticipationEntity,TeamResourceEntity];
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
  let manageProblem=false;
  const privileges = {userHasPrivilege:async(_user,p)=>(p!=="ManageProblem" || manageProblem) && p!=="ManageContest" && (p!=="ViewSubmission" || visible) && p!==noGrant,permissionDecision:async(_user,p)=>p!==noGrant};
  const access={userHasPermission:async()=>!noGrant || noGrant==="ReadProblemData",authorizeProblemMutation:async()=>{}};
  const redis={generationCache:{async invalidate(){invalidations++;if(onInvalidate)await onInvalidate();}}};
  const p=bareProblemServices();
  Object.assign(p,{connection:db, problemRepository:repo(ProblemEntity), problemJudgeInfoRepository:repo(ProblemJudgeInfoEntity),
    problemSampleRepository:repo(ProblemSampleEntity), problemFileRepository:repo(ProblemFileEntity),
    problemTypeFactoryService:types, configService:config, fileService:store, redisService:redis,
    lockService:{lock:async(_key,_opts,fn)=>typeof _opts==="function"?_opts():fn()},
    localizedContentService:new LocalizedContentService(repo(LocalizedContentEntity),{cacheDelete:async()=>{}}),
    auditService:new AuditService(repo(AuditLogEntity)),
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
  scores.onModuleInit();
  queue.taskServices=new Map([["Submission",judging]]);
  const service=()=>new AiTestdataManifestService(db,store,publisher,coordinator,privileges,types,redis,config,scores);
  const api=service();
  const publication=async f=>(await api.publications([f.job])).get(f.job.id).publication;
  const titleOf=target=>({objectId:target.id,type:LocalizedContentType.ProblemTitle,locale:"en_US"});
  const newProblem=async()=>{
    const problem=await repo(ProblemEntity).save({ ownerId:actor.id,type:"Traditional",isPublic:false,privateTestData:false,locales:["en_US"],
      originalProblemTitle:"Baseline",submissionCount:0,acceptedSubmissionCount:0 });
    await repo(ProblemJudgeInfoEntity).insert({problemId:problem.id,judgeInfo:types.type("Traditional").getDefaultJudgeInfo(),submittable:false});
    await repo(ProblemSampleEntity).insert({problemId:problem.id,data:[]});
    await repo(LocalizedContentEntity).insert({...titleOf(problem),data:"Baseline"});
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
      async finish(){
        job.state.testdataManifestId=f.id;
        job.state.generated={count};
        await repo(AiJobEntity).update(job.id,{state:job.state});
        return api.finish(job,f.id,snapshot);
      },
      inspect:async()=> (await api.candidate(actor,job.id)).candidate,
      approve:async(digest,waiver)=>(await api.candidate(actor,job.id,"approve",digest,waiver)).candidate};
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
  assert.equal((await repo(Manifest).findOneByOrFail({id:old.id})).evidence.installation.dataVersion,pin.digest);
  assert.deepEqual(await publication(old),{state:"active",activated:5});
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
    for (const boundary of [ProblemFileEntity, ProblemJudgeInfoEntity, ProblemEntity]) {
      const target=boundary===ProblemEntity ? await newProblem() : problem;
      const before=await selectedState(target);
      const f=await proposal(target);await f.stage();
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
      assert.deepEqual(await selectedState(target),before);
      assert.deepEqual(await selectedState(),oldState);
      assert.equal(await repo(FileEntity).count(),registered);
      assert.equal((await repo(ProblemEntity).findOneByOrFail({id:target.id})).privateTestData,target===problem);
      assert.equal((await repo(Manifest).findOneBy({id:f.id})).state,"sealed");
      assert.deepEqual(await publication(f),{state:"none",activated:0});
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
    assert.equal(c.comparisons.status,"none");
    assert.equal(c.comparisons.requested,0);
    assert.deepEqual(c.publication,{state:"pending",activated:0});
    assert.deepEqual(await publication(f),c.publication);
    assert.deepEqual(await publication(old),{state:"active",activated:5});
    assert.deepEqual(c.cases,{added:5,removed:5,kept:0});
    assert.deepEqual(c.rejectedPrograms,evidence.rejectedPrograms);
    assert.deepEqual(c.referenceAgreement,evidence.referenceAgreement);
    assert.equal(c.cost,null);
    assert(!JSON.stringify(c).includes("ai-managed-"));
    assert.deepEqual(await selectedState(),oldState);
    await assert.rejects(api.candidate({id:actor.id+1},f.job.id),/NO_SUCH_JOB/);
    await assert.rejects(f.approve(hash("other")),/CANDIDATE_DIGEST_MISMATCH/);
    for (const denied of ["EditProblemData","ReadProblemData"]) {
      noGrant=denied;
      try {await assert.rejects(f.approve(c.digest),/PERMISSION_DENIED/);await assert.rejects(f.inspect(),/PERMISSION_DENIED/);}
      finally {noGrant=null;}
    }
    const quota=config.config.resourceLimit.problemTestdataFiles;
    config.config.resourceLimit.problemTestdataFiles=1;
    try {await assert.rejects(f.approve(c.digest),/TOO_MANY_FILES/);} finally {config.config.resourceLimit.problemTestdataFiles=quota;}
    assert.deepEqual(await selectedState(),oldState);
    await repo(Manifest).update(f.id,{expiresAt:new Date(0)});
    assert.deepEqual(await publication(f),{state:"expired",activated:0});
    await assert.rejects(f.approve(c.digest),/CANDIDATE_EXPIRED/);
    assert.equal((await f.inspect()).state,"expired");
    assert.equal(await repo(Owned).countBy({manifestId:f.id}),0);
    const another=await proposal(problem,true);
    await another.stage();await another.finish();
    const discard=()=>api.candidate(actor,another.job.id,"discard");
    const outcomes=await Promise.all([discard(),discard()]);
    assert(outcomes.every(value=>value.candidate.state==="discarded"));
    assert.deepEqual(await publication(another),{state:"discarded",activated:0});
    assert.equal(await repo(Owned).countBy({manifestId:another.id}),0);
    assert.deepEqual(await selectedState(),oldState);
    await pinned();
  });

  await t.test("a generated pair cannot become author validation by renaming, changing settings or uploading the same bytes again",async()=>{
    const {sampleOrigin}=require("./ai-sample-provenance.ts");
    const {bindOrigin}=require("./ai-evidence-policy.ts");
    const {validationCorpus,corpusContext}=require("./ai-corpus.ts");
    const {releaseSamples}=require("./ai-sample-snapshot.ts");
    const target=await newProblem(), first=await proposal(target,false,{variant:randomUUID()});
    await first.stage(); await first.finish();
    const pair=first.info.subtasks[0].testcases[0];
    const hidden={inputFile:"fixture.in",outputFile:"fixture.out"};
    const renamed=structuredClone(first.info);
    Object.assign(renamed.subtasks[0].testcases[0],hidden);
    for (const key of Object.keys(pair)) assert.equal(await p.renameProblemFile(target,"TestData",pair[key],hidden[key],actor),true);
    const verify=async(info,pair)=>{
      info.hiddenSamples=[pair];
      assert.equal(await p.updateProblemJudgeInfo(target,info,true,true),null);
      const job=await jobFor(target);
      job.input.corpusPolicy="model_visible";
      const workflow=Object.assign(Object.create(AiWorkflowService.prototype),{
        db,coordinator,files:store,problemFiles:p,execution:{mode:()=>"judges"}
      });
      const lease=await workflow.prepareSampleFiles(job,target,await publisher.snapshot(target));
      try {
        assert.equal(sampleOrigin(lease.snapshot,"1.in"),"protected_holdout");
        const corpus=validationCorpus(lease,job.input.corpusPolicy,[123,456]);
        assert.deepEqual(corpusContext({corpus,candidates:[]},"summaries").validationSummary,[]);
        const observation={phase:"validate-samples",caseOrigin:"author_validation",artifacts:first.sources.slice(0,2).map((f,i)=>({
          role:i?"expected":"input",classification:"author-private",size:f.size,originalSize:f.size,sha256:f.sha256
        }))};
        assert.equal(bindOrigin(observation,{operation:"generate"},{sampleSnapshot:lease.snapshot,sampleFiles:lease.files}),"protected_holdout");
      } finally {await lease.release();await releaseSamples(job);}
    };
    await verify(renamed,hidden);
    const next=await proposal(target,false,{variant:randomUUID()});
    await next.stage(); await next.finish();
    assert.equal(await repo(Owned).countBy({manifestId:first.id}),0);
    const copy={inputFile:"author.in",outputFile:"author.out"};
    for(const [i,filename] of Object.values(copy).entries()){
      const file=first.sources[i];
      await publisher.putFile(target,filename,file.data,file.size,file.sha256);
      const stored=await repo(ProblemFileEntity).findOneByOrFail({problemId:target.id,type:"TestData",filename});
      assert.equal(await repo(Owned).countBy({uuid:stored.uuid}),0);
    }
    await verify(next.info,copy);
  });

  await t.test("sealed and pending legacy proposals cannot replace integers by tokens under a valid old base",async()=>{
    const {canonicalJson}=require("../problem/canonical-json.ts");
    const {publicationDigest}=require("./ai-testdata-plan.ts");
    for (const pending of [false,true]) {
      const target=await newProblem();
      const info={...types.type("Traditional").getDefaultJudgeInfo(),checker:{type:"integers"},runSamples:false};
      await repo(ProblemJudgeInfoEntity).update({problemId:target.id},{judgeInfo:info});
      const f=await proposal(target,pending);
      f.info.checker={type:"tokens",caseSensitive:false};
      await f.stage();
      if(pending) await f.finish();
      const row=await repo(Manifest).findOneByOrFail({id:f.id});
      const {displayId,locales}=await repo(ProblemEntity).findOneByOrFail({id:target.id});
      const base=hash(canonicalJson({snapshot:f.snapshot,displayId,locales,publicTime:null,files:[]}));
      const digest=publicationDigest(base,target.type,row.judgeInfo,await repo(Owned).findBy({manifestId:f.id}));
      delete row.evidence.baseVersion;
      await repo(Manifest).update(f.id,{base,digest,evidence:row.evidence});
      if(pending) {
        assert.equal((await f.inspect()).state,"stale");
        for(let i=0;i<2;i++) await assert.rejects(f.approve(digest),/CANDIDATE_REGENERATION_REQUIRED/);
      } else await assert.rejects(f.finish(),/CANDIDATE_REGENERATION_REQUIRED/);
      assert.deepEqual((await selectedState(target)).settings,info);
      assert.equal((await selectedState(target)).rows.length,0);
      assert.equal(await repo(Manifest).countBy({problemId:target.id,installed:true}),0);
    }
  });

  await t.test("statement and identity-only file edits individually invalidate a reviewed digest",async()=>{
    for(const change of ["statement","file"]) {
      const f=await proposal(problem,true);await f.stage();await f.finish();const c=await f.inspect();
      if(change==="statement") await repo(LocalizedContentEntity).update(titleOf(problem),{data:"editor change"});
      else {
        const uuid=randomUUID(),bytes=Buffer.from("extra");
        objects.set(uuid,bytes);
        await repo(FileEntity).insert({uuid,sha256:hash(bytes),size:bytes.length,uploadTime:new Date()});
        await repo(ProblemFileEntity).insert({problemId:problem.id,type:"AdditionalFile",filename:"extra.txt",uuid});
      }
      assert.deepEqual(await publication(f),{state:"stale",activated:0});
      await assert.rejects(f.approve(c.digest),/CANDIDATE_STALE/);
      assert.equal((await f.inspect()).state,"stale");
      await pinned();
      assert.equal(await repo(Owned).countBy({manifestId:f.id}),0);
      if(change==="statement") await repo(LocalizedContentEntity).update(titleOf(problem),{data:"Baseline"});
    }
  });

  await t.test("approval serialized behind an ongoing edit cannot overtake the editor",async()=>{
    const f=await proposal(problem,true);await f.stage();await f.finish();const c=await f.inspect();
    const wrote=Promise.withResolvers(), release=Promise.withResolvers();
    const edit=db.transaction("READ COMMITTED",async manager=>{
      await manager.update(ProblemEntity,problem.id,{difficulty:1350});
      await manager.update(LocalizedContentEntity,titleOf(problem),{data:"concurrent edit"});
      wrote.resolve();
      await release.promise;
    });
    await wrote.promise;
    const decision=assert.rejects(f.approve(c.digest),/CANDIDATE_STALE/);
    release.resolve();
    await Promise.all([edit,decision]);
    assert.equal((await f.inspect()).state,"stale");
    assert.equal((await repo(LocalizedContentEntity).findOneBy(titleOf(problem))).data,"concurrent edit");
    await repo(LocalizedContentEntity).update(titleOf(problem),{data:"Baseline"});
    await pinned();
  });

  await t.test("private score task uses candidate bytes, confirms its fence and returns authorized rows only",async()=>{
    const f=await proposal(problem,true,{variant:"review",selected:[submission.id]});await f.stage();await f.finish();
    const c=await f.inspect(), score=await repo(Score).findOneByOrFail({manifestId:f.id});
    assert.equal(c.comparisons.status,"running");
    assert.equal(c.comparisons.running,1);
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
    const complete=await f.inspect();
    assert.equal(complete.comparisons.status,"complete");
    assert.equal(complete.comparisons.completed,1);
    assert.notEqual(complete.comparisons.digest,c.comparisons.digest);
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
    await repo(AiJobEntity).update(automatic.job.id,{input:automatic.job.input});
    await automatic.stage();await automatic.finish();
    assert.deepEqual((await repo(Score).findBy({manifestId:automatic.id})).map(s=>s.submissionId),[submission.id],
      "an omitted selection remains practice-only");
    const abandoned = await repo(Score).findOneByOrFail({manifestId:automatic.id});
    assert.equal((await automatic.inspect()).comparisons.requested,1);
    const discarded=await api.candidate(actor,automatic.job.id,"discard");
    assert.equal(discarded.candidate.comparisons.failed,1);
    assert.equal((await repo(JudgeJobEntity).findOneByOrFail({taskId:abandoned.taskId})).state,"Canceled");
    // The contest manager keeps EditContest and ViewContest throughout these decisions.
    const managedCandidate=async()=>{
      const item=await proposal(problem,true,{variant:"contest",selected:[jury.id]});
      await item.stage(); await item.finish(); return item;
    };
    const granted=privileges.userHasPrivilege;
    privileges.userHasPrivilege=async(user,right,manager)=>{
      if(right==="ViewSubmission") assert.equal(manager?.queryRunner?.isTransactionActive,true);
      return granted(user,right,manager);
    };
    try {
      visible=false;
      const denied=await managedCandidate();
      assert.equal((await denied.inspect()).comparisons.skipped,1);
      assert.equal(await repo(Score).countBy({manifestId:denied.id}),0);
      await api.candidate(actor,denied.job.id,"discard");
      visible=true;
      const dispatch=await managedCandidate();
      const pending=await repo(Score).findOneByOrFail({manifestId:dispatch.id});
      visible=false;
      assert.equal(await scores.prepare(pending.taskId,4),null);
      assert.equal((await dispatch.inspect()).comparisons.revoked,1);
      await api.candidate(actor,dispatch.job.id,"discard");
      visible=true;
      const completed=await managedCandidate();
      const {taskId}=await repo(Score).findOneByOrFail({manifestId:completed.id});
      assert(await scores.prepare(taskId,4));
      assert.equal(await scores.progress(taskId,{progressType:"Finished",status:"WrongAnswer",score:0,totalOccupiedTime:1},
        {confirm:async manager=>(await manager.update(JudgeJobEntity,{taskId,state:"Queued"},{state:"Finished"})).affected===1}),true);
      const before=await completed.inspect();
      assert.equal(before.comparisons.status,"complete");
      assert.equal(before.scoreChanges.changed,1);
      visible=false;
      await assert.rejects(completed.approve(before.digest),/CANDIDATE_INCOMPLETE/);
      const after=await completed.inspect();
      assert.equal(after.comparisons.revoked,1);
      assert.deepEqual(after.scoreChanges,{inspected:0,changed:0,rows:[]});
      await api.candidate(actor,completed.job.id,"discard");
    } finally {visible=true; privileges.userHasPrivilege=granted;}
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
    const lost=await f.inspect();
    assert.deepEqual(lost.comparisons,{status:"incomplete",requested:4,authorized:2,completed:0,failed:0,
      skipped:2,revoked:2,running:0,digest:lost.comparisons.digest,canWaive:false});
    await assert.rejects(f.approve(lost.digest),/CANDIDATE_INCOMPLETE/);
    assert.deepEqual(await official(),baseline);
    await api.candidate(actor,f.job.id,"discard");
  });

  const pendingComparison=async (target,selected,variant="review")=>{
    const f=await proposal(target,false,{selected,variant});
    await f.stage();await f.finish();
    assert.equal((await f.inspect()).state,"pending","explicit selections always require review");
    return f;
  };
  const scoreFor=f=>repo(Score).findOneByOrFail({manifestId:f.id});
  const settle=async(f,verdict)=>{
    const {taskId}=await scoreFor(f);
    const task=await judging.getTaskToBeSentToJudgeByTaskId(taskId,4);
    const result=verdict??await grade(task);
    assert.equal(await judging.onTaskProgress(taskId,{progressType:"Finished",...result,totalOccupiedTime:1},{
      confirm:async manager=>(await manager.update(JudgeJobEntity,{taskId,state:"Queued"},{state:"Finished"})).affected===1
    }),true);
  };
  const approvals=async f=>(await repo(AuditLogEntity).findBy({action:"ai.candidate.approve"}))
    .filter(row=>row.details.jobId===f.job.id);
  const waive=(c,reason="Checked the affected rule manually.")=>({digest:c.comparisons.digest,reason});
  const emptyChanges={inspected:0,changed:0,rows:[]};

  await t.test("interrupted leases survive a restart and terminal failures block approval independently",async()=>{
    const f=await pendingComparison(problem,[submission.id]);
    const {taskId}=await scoreFor(f);
    const restarted=new AiCandidateScoreService(db,judging,queue,rawAccess,publisher,coordinator,types,config);
    restarted.onModuleInit();
    try {
      const owner={connectionId:"disconnected",judgeClientId:1};
      for(let fence=1;fence<=5;fence++) {
        assert((await judging.listActiveTasks()).some(item=>item.taskId===taskId));
        assert.equal(await queue.lease({taskId},fence,owner),true);
        const active=await f.inspect();
        assert.equal(active.comparisons.running,1);
        assert.equal(active.comparisons.status,"running");
        const jobs=repo(JudgeJobEntity);
        assert.equal((await jobs.update({taskId,fence,state:"Leased"},{leaseUntil:()=> "NOW(3) - INTERVAL 1 SECOND"})).affected,1);
        const {leaseUntil}=await jobs.findOneByOrFail({taskId});
        await queue.release(taskId,fence,owner.connectionId,"Expired",leaseUntil);
        const released=await jobs.findOneByOrFail({taskId});
        assert.equal(released.state,fence===5?"Failed":"Queued");
        assert.equal(released.fence,fence);
      }
      assert.equal((await repo(JudgeJobEntity).findOneByOrFail({taskId})).state,"Failed");
      assert.equal(await repo(JudgeJobAttemptEntity).countBy({taskId,outcome:"Expired"}),5);
      assert.equal((await scoreFor(f)).active,false);
      assert.deepEqual((await scoreFor(f)).after,{outcome:"failed"});
      const ended=await service().candidate(actor,f.job.id);
      const c=ended.candidate;
      assert.deepEqual(c.comparisons,{status:"incomplete",requested:1,authorized:1,completed:0,failed:1,
        skipped:0,revoked:0,running:0,digest:c.comparisons.digest,canWaive:false});
      assert.deepEqual(c.scoreChanges,emptyChanges);
      await assert.rejects(f.approve(c.digest),/CANDIDATE_INCOMPLETE/);
      assert.equal((await approvals(f)).length,0);
      await api.candidate(actor,f.job.id,"discard");
    } finally {scores.onModuleInit();}
    for(const mode of ["Canceled","Failed","system","null","missing"]) {
      const next=await pendingComparison(problem,[submission.id]);
      const row=await scoreFor(next);
      if(mode==="system")await settle(next,{status:"SystemError",score:0});
      else if(mode==="null")await settle(next,{status:"Accepted",score:null});
      else if(mode==="missing")await repo(Score).delete(row.taskId);
      else await repo(JudgeJobEntity).update(row.taskId,{state:mode});
      const c=await next.inspect();
      assert.equal(c.comparisons.failed,1,mode);
      assert.equal(c.comparisons.authorized,1);
      assert.equal(c.comparisons.running,0);
      assert.deepEqual(c.scoreChanges,emptyChanges);
      await assert.rejects(next.approve(c.digest),/CANDIDATE_INCOMPLETE/);
      if(mode==="missing")assert.equal((await repo(JudgeJobEntity).findOneByOrFail({taskId:row.taskId})).state,"Canceled");
      else assert.equal((await scoreFor(next)).active,false);
      await api.candidate(actor,next.job.id,"discard");
    }
  });

  await t.test("loss of raw access independently retires a completed grade, even when approval observes it first",async()=>{
    const f=await pendingComparison(problem,[submission.id]);
    await settle(f);
    const before=await f.inspect();
    assert.equal(before.comparisons.status,"complete");
    assert.equal(before.scoreChanges.changed,1);
    visible=false;
    try {
      await assert.rejects(f.approve(before.digest),/CANDIDATE_INCOMPLETE/);
      const lost=await f.inspect();
      assert.equal(lost.comparisons.revoked,1);
      assert.equal(lost.comparisons.completed,0);
      assert.equal(lost.comparisons.failed,0);
      assert.notEqual(lost.comparisons.digest,before.comparisons.digest);
      assert.deepEqual(lost.scoreChanges,emptyChanges);
      assert.deepEqual((await scoreFor(f)).after,{outcome:"revoked"});
    } finally {visible=true;}
    assert.deepEqual((await f.inspect()).scoreChanges,emptyChanges);
    await assert.rejects(f.approve(before.digest),/CANDIDATE_INCOMPLETE/);
    await api.candidate(actor,f.job.id,"discard");
    const denied=await pendingComparison(problem,[submission.id]);
    const {taskId}=await scoreFor(denied);
    assert(await scores.prepare(taskId,4));
    visible=false;
    try {
      assert(await scores.progress(taskId,{progressType:"Finished",status:"Accepted",score:100},{
        confirm:async manager=>(await manager.update(JudgeJobEntity,{taskId,state:"Queued"},{state:"Finished"})).affected===1
      }));
    } finally {visible=true;}
    assert.deepEqual((await scoreFor(denied)).after,{outcome:"revoked"});
    assert.equal((await denied.inspect()).comparisons.revoked,1);
    await api.candidate(actor,denied.job.id,"discard");
  });

  await t.test("missing and initially hidden explicit IDs are identical skips, legacy rows carry no proof",async()=>{
    visible=false;
    let f;
    try {f=await pendingComparison(problem,[submission.id,2147483647]);} finally {visible=true;}
    const c=await f.inspect();
    assert.equal(c.comparisons.skipped,2);
    assert.equal(c.comparisons.requested,2);
    assert.equal(c.comparisons.authorized,0);
    assert.deepEqual(c.scoreChanges,emptyChanges);
    assert.equal(await repo(Score).countBy({manifestId:f.id}),0);
    assert(!JSON.stringify(c).includes("submissionId"));
    await assert.rejects(f.approve(c.digest),/CANDIDATE_INCOMPLETE/);
    await api.candidate(actor,f.job.id,"discard");
    f=await pendingComparison(problem,[submission.id,2147483647]);
    await settle(f);
    const row=await scoreFor(f),manifest=await repo(Manifest).findOneByOrFail({id:f.id});
    delete manifest.evidence.comparisons;
    await repo(Manifest).update(f.id,{evidence:manifest.evidence});
    await repo(Score).update(row.taskId,{after:{status:"WrongAnswer",score:0}});
    const unknown=await f.inspect();
    assert.equal(unknown.comparisons.status,"incomplete");
    assert.equal(unknown.comparisons.skipped,1);
    assert.equal(unknown.comparisons.failed,1);
    assert.deepEqual(unknown.scoreChanges,emptyChanges);
    await assert.rejects(f.approve(unknown.digest),/CANDIDATE_INCOMPLETE/);
    await api.candidate(actor,f.job.id,"discard");
  });

  const other=await repo(UserEntity).save({username:"reviewer",email:"reviewer@example.test",nickname:"",bio:"",avatarInfo:"",
    isAdmin:false,acceptedProblemCount:0,submissionCount:0,rating:0,publicEmail:false});
  const settings=await db.query("SHOW SESSION VARIABLES LIKE 'innodb_snapshot_isolation'");
  for(const mode of settings.length?["OFF","ON"]:[null]) {
    // Use the server default on versions predating the session switch. Restore every pooled connection.
    const connection=Object.create(db);
    connection.transaction=async (...args)=>{
      if(!mode)return db.transaction(...args);
      const runner=db.createQueryRunner();
      try {
        await runner.query("SET SESSION innodb_snapshot_isolation="+mode);
        return await runner.manager.transaction(...args);
      } finally {
        if(runner.isTransactionActive)await runner.rollbackTransaction();
        await runner.query("SET SESSION innodb_snapshot_isolation=DEFAULT");
        await runner.release();
      }
    };
    await t.test(`private retirement, replacement, restart and revocation (snapshot isolation ${mode??"unavailable"})`,async()=>{
      const target=await newProblem(),job=await jobFor(target,true),id=randomUUID();
      const bytes=Buffer.from("retained-"+randomUUID());
      const artifact={role:"input",name:"0.input",classification:"hidden-test",caseOrigin:"protected_holdout",
        size:bytes.length,originalSize:bytes.length,sha256:hash(bytes),stored:true,preview:bytes.toString(),binary:false};
      const observation={kind:"validator_rejection",caseOrigin:"protected_holdout",phase:"generate",subtask:1,
        role:"validator",artifacts:[artifact],summary:bytes.toString(),operation:"generate",origin:"local",attemptId:randomUUID()};
      await repo(AiObservationEntity).insert({jobId:job.id,id,fatal:true,kind:observation.kind,
        runToken:job.runToken,observation,evidence:"stored",bytes:bytes.length,createdAt:new Date(),expiresAt:new Date(Date.now()+60000)});
      job.state.dependencies={version:1,sources:{},builds:{},qualifications:{q:"old"},publication:"old"};
      await repo(AiJobEntity).update(job.id,{status:"failed",state:job.state});
      const audit=coordinator.aiAudit;
      const action=mode=>api.independentCase(actor,target.id,job.id,id,"debug_generator",mode);
      const read=store.readObjectRange;
      let reads=0;
      store.readObjectRange=async(name,offset,size)=>{
        assert.equal(name,evidenceObject(id,"input")); reads++; return bytes.subarray(offset,offset+size);
      };
      const reload=()=>repo(AiJobEntity).findOneByOrFail({id:job.id});
      api.db=connection;
      try {
        await assert.rejects(action("retire"),/PERMISSION_DENIED/);
        manageProblem=true;
        coordinator.aiAudit={logInTransaction:async(...args)=>{await audit.logInTransaction(...args);throw new Error("rollback");}};
        await assert.rejects(action("retire"),/rollback/);
        assert(!(await reload()).state.retirements);
        coordinator.aiAudit=audit;
        await action("retire");
        await action("retire");
        await assert.rejects(action("develop"),/EVIDENCE_UNAVAILABLE/);
        assert.equal(reads,0);
        const resumed=await reload();
        assert.equal(resumed.state.retirements.length,1);
        assert.equal(resumed.state.retirements[0].input,hash(bytes));
        assert.deepEqual(resumed.state.dependencies.qualifications,{});
        assert(!resumed.state.dependencies.publication);
        const current=service();
        await current.baseline(target,await publisher.snapshot(target),resumed);
        const operation=hash(Buffer.from("fresh:"+id)),policy=resumed.state.holdoutExclusion;
        const proof=aiContractDigest({policy,operation});
        const receipt=input=>replacementReceipt(resumed,[{subtask:1,caseOrigin:"protected_holdout",input:{sha256:hash(input)}}],operation,proof);
        assert.throws(()=>receipt(bytes),/EVIDENCE_UNAVAILABLE/);
        await repo(AiJobEntity).update(job.id,{status:"running"});
        resumed.status="running";
        const f=await proposal(target,true,{job:resumed,variant:"replacement"});
        const bind=receipt(Buffer.from("replacement-0"));
        await f.stage();
        bind(f.id);
        await f.finish();
        await repo(AiJobEntity).update(job.id,{status:"completed"});
        noGrant="EditProblemData";
        await assert.rejects(action("develop"),/PERMISSION_DENIED/);
        noGrant=null;
        assert.equal(reads,0);
        assert((await action("develop")).input.equals(bytes));
        assert.equal(reads,1);
        assert.equal((await new AiEvidenceService(db,store).list(await reload()))[0].protected,true);
        assert(!JSON.stringify(await f.inspect()).includes(hash(bytes)));
        const next=await jobFor(target);
        await service().baseline(target,await publisher.snapshot(target),next);
        assert.deepEqual(next.state.holdoutExclusion.retired,[hash(bytes)]);
        await repo(AiJobEntity).update(next.id,{status:"cancelled"});
      } finally {
        store.readObjectRange=read;coordinator.aiAudit=audit;api.db=db;manageProblem=false;noGrant=null;
      }
    });
    await t.test(`waiver scope, rollback, recovery and competing owners (snapshot isolation ${mode??"unavailable"})`,async()=>{
      api.db=connection;
      scores.db=connection;
      const audit=coordinator.aiAudit;
      try {
        const target=await newProblem(),before=await selectedState(target);
        const s=await repo(SubmissionEntity).save({problemId:target.id,submitterId:actor.id,status:"Accepted",score:100,
          submitTime:new Date(),isPublic:false});
        await repo(SubmissionDetailEntity).insert({submissionId:s.id,content,result:null});
        const f=await pendingComparison(target,[s.id,2147483647],"old");
        const running=await f.inspect();
        assert.equal(running.comparisons.running,1);
        assert.equal(running.comparisons.skipped,1);
        await assert.rejects(f.approve(running.digest,waive(running)),/PERMISSION_DENIED/);
        manageProblem=true;
        await assert.rejects(f.approve(running.digest,waive(running)),/CANDIDATE_INCOMPLETE/);
        await settle(f);
        const c=await f.inspect();
        assert.equal(c.comparisons.completed,1);
        assert.equal(c.comparisons.skipped,1);
        assert.equal(c.comparisons.status,"incomplete");
        assert.equal(c.comparisons.canWaive,true);
        assert.deepEqual(c.scoreChanges,{inspected:1,changed:0,rows:[]});
        assert.notEqual(c.comparisons.digest,running.comparisons.digest);
        await assert.rejects(f.approve(c.digest,waive(running)),/CANDIDATE_COMPARISONS_CHANGED/);
        await assert.rejects(f.approve(c.digest),/CANDIDATE_INCOMPLETE/);
        await assert.rejects(f.approve(c.digest,waive(c,"   ")),/INVALID_COMPARISON_WAIVER/);
        await assert.rejects(f.approve(c.digest,waive(c,"x".repeat(501))),/INVALID_COMPARISON_WAIVER/);
        const waiver=waive(c,"  Verified manually.  ");
        await assert.rejects(f.approve(hash("another candidate"),waiver),/CANDIDATE_DIGEST_MISMATCH/);
        await assert.rejects(api.candidate(other,f.job.id,"approve",c.digest,waiver),/PERMISSION_DENIED/);
        manageProblem=false;
        assert.equal((await f.inspect()).comparisons.canWaive,false);
        await assert.rejects(f.approve(c.digest,waiver),/PERMISSION_DENIED/);
        manageProblem=true;
        const registered=await repo(FileEntity).count(),evictions=invalidations;
        coordinator.aiAudit={async logInTransaction(manager,...args){
          await audit.logInTransaction(manager,...args);
          const staged=await manager.findOneByOrFail(Manifest,{id:f.id});
          assert.equal(staged.installed,true);
          assert.equal(staged.state,"approved");
          assert.equal(staged.evidence.waiver.digest,waiver.digest);
          assert.equal((await manager.findBy(AuditLogEntity,{action:"ai.candidate.approve"}))
            .filter(a=>a.details.jobId===f.job.id).length,1);
          throw Error("interrupted after audit");
        }};
        try {await assert.rejects(f.approve(c.digest,waiver),/interrupted after audit/);}
        finally {coordinator.aiAudit=audit;}
        const rolledBack=await repo(Manifest).findOneByOrFail({id:f.id});
        assert.equal(rolledBack.state,"pending");
        assert.equal(rolledBack.installed,false);
        assert.equal(rolledBack.evidence.waiver,undefined);
        assert.equal(rolledBack.evidence.installation,undefined);
        assert.deepEqual(await selectedState(target),before);
        assert.equal(await repo(FileEntity).count(),registered);
        assert.equal((await approvals(f)).length,0);
        assert.equal(invalidations,evictions);
        onInvalidate=async()=>{throw Error("lost decision reply");};
        try {await assert.rejects(f.approve(c.digest,waiver),/lost decision reply/);} finally {onInvalidate=null;}
        const decisions=await Promise.all([f.approve(c.digest,waiver),f.approve(c.digest,waiver)]);
        for(const decision of [...decisions,await f.inspect()]) {
          assert.equal(decision.state,"approved");
          assert.equal(decision.comparisons.status,"waived");
          assert.equal(decision.comparisons.completed,1);
          assert.equal(decision.comparisons.skipped,1);
          assert.equal(decision.comparisons.canWaive,false);
          assert(!JSON.stringify(decision).includes("Verified manually."));
        }
        const installed=await repo(Manifest).findOneByOrFail({id:f.id});
        assert.equal(installed.installed,true);
        assert.equal(installed.invalidate,false);
        assert.equal(installed.evidence.waiver.reason,"Verified manually.");
        assert.deepEqual(installed.evidence.waiver.outcomes,["completed","skipped"]);
        const logs=await approvals(f);
        assert.equal(logs.length,1);
        const [log]=logs;
        assert.equal(log.userId,actor.id);
        assert.equal(log.details.waiver.actorId,actor.id);
        assert.equal(log.details.manifestId,f.id);
        assert.equal(log.details.digest,c.digest);
        assert.equal(log.details.waiver.digest,c.comparisons.digest);
        assert.deepEqual(log.details.waiver,installed.evidence.waiver);
        assert(Number.isFinite(Date.parse(log.details.waiver.time)));
        assert(!JSON.stringify(log.details).includes("submissionId"));
        assert(!JSON.stringify(log.details).includes("2147483647"));
        visible=false;
        const changed=await f.inspect();
        assert.equal(changed.comparisons.revoked,1);
        assert.equal(changed.comparisons.status,"incomplete");
        assert.deepEqual(changed.scoreChanges,emptyChanges);
        await assert.rejects(f.approve(c.digest,waiver),/CANDIDATE_COMPARISONS_CHANGED/);
        await assert.rejects(f.approve(c.digest,waive(changed)),/CANDIDATE_COMPARISONS_CHANGED/);
        assert.equal((await approvals(f)).length,1);
        visible=true;

        // Each owner has a valid pending proposal against the same installed base. Only one may replace it.
        const a=await pendingComparison(target,[2147483647],"first");
        const b=await proposal(target,true,{variant:"second",selected:[2147483647]});
        b.job.ownerId=other.id;
        await repo(AiJobEntity).update(b.job.id,{ownerId:other.id});
        await b.stage();await b.finish();
        const first=await a.inspect(),second=(await api.candidate(other,b.job.id)).candidate;
        await assert.rejects(a.approve(first.digest,waive(second)),/CANDIDATE_COMPARISONS_CHANGED/);
        const race=await Promise.allSettled([
          a.approve(first.digest,waive(first)),
          api.candidate(other,b.job.id,"approve",second.digest,waive(second))
        ]);
        assert.equal(race.filter(r=>r.status==="fulfilled").length,1);
        assert.match(race.find(r=>r.status==="rejected").reason.message,/CANDIDATE_STALE/);
        const records=await Promise.all([a,b].map(item=>repo(Manifest).findOneByOrFail({id:item.id})));
        assert.deepEqual(records.map(row=>row.state).sort(),["approved","stale"]);
        assert.equal(records.filter(row=>row.installed&&row.evidence.waiver).length,1);
        assert.equal((await approvals(a)).length+(await approvals(b)).length,1);
      } finally {
        coordinator.aiAudit=audit;
        visible=true; manageProblem=false; onInvalidate=null;
        api.db=db; scores.db=db;
      }
    });
  }

  await t.test("two concurrent approvals converge on one installed receipt and one eviction",async()=>{
    const f=await proposal(problem,true);await f.stage();await f.finish();const c=await f.inspect(), before=invalidations;
    const decisions=await Promise.all([f.approve(c.digest),f.approve(c.digest)]);
    assert(decisions.every(r=>r.state==="approved" && r.digest===c.digest));
    assert.deepEqual(await publication(f),{state:"active",activated:5});
    assert.deepEqual(await publication(old),{state:"superseded",activated:0});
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

  await t.test("a 20-case review binds the sealed reference and live version without creating versions on reads",async()=>{
    const target=await newProblem();
    const f=await proposal(target,true,{count:20});
    f.info.runSamples=true;
    f.job.state.stdCode="checked reference";
    f.sources.push(sourceFile("std.cpp",Buffer.from(f.job.state.stdCode)));
    await f.stage();await f.finish();
    const c=await f.inspect();
    assert.deepEqual(c.publication,{state:"pending",activated:0});
    assert.deepEqual(await publication(f),c.publication);
    f.job.state.stdCode="mutable checkpoint";
    await repo(AiJobEntity).update(f.job.id,{state:f.job.state});
    const approved=await f.approve(c.digest);
    assert.deepEqual(approved.publication,{state:"active",activated:20});
    assert.equal((await repo(ProblemEntity).findOneByOrFail({id:target.id})).privateTestData,true);
    assert.equal(approved.installation,undefined);
    assert.equal((await api.publications([f.job])).get(f.job.id).reference,hash("checked reference"));
    const changed=async()=>{
      assert.deepEqual(await publication(f),{state:"superseded",activated:0});
      const candidate=await f.inspect();
      assert.equal(candidate.state,"approved");
      assert.deepEqual(candidate.publication,await publication(f));
    };
    await repo(ProblemSampleEntity).update({problemId:target.id},{data:[{inputData:"1",outputData:"2"}]});
    await changed();
    await repo(ProblemSampleEntity).update({problemId:target.id},{data:[]});
    assert.deepEqual(await publication(f),approved.publication);
    await repo(ProblemJudgeInfoEntity).update({problemId:target.id},{judgeInfo:{...f.info,timeLimit:900}});
    await changed();
    await repo(ProblemJudgeInfoEntity).update({problemId:target.id},{judgeInfo:f.info});
    const file=await repo(ProblemFileEntity).findOneByOrFail({problemId:target.id,filename:"std.cpp"});
    const replacement=randomUUID(),bytes=Buffer.from("replacement");
    objects.set(replacement,bytes);
    await repo(FileEntity).insert({uuid:replacement,sha256:hash(bytes),size:bytes.length,uploadTime:new Date()});
    await repo(ProblemFileEntity).update({problemId:target.id,filename:file.filename},{uuid:replacement});
    await changed();
    assert.equal(await repo(ProblemDataVersionEntity).countBy({problemId:target.id}),0);
  });

  for (const first of [true,false]) for (const review of [true,false])
    await t.test(`qualify first=${first}, review=${review}: own translation and unrelated editorial saves preserve data`,async()=>{
      let target=await newProblem();
      const job=await jobFor(target,review);
      const workflow=Object.assign(Object.create(AiWorkflowService.prototype),{
        publisher,coordinator,manifests:api,problems:p,
        async roleModel(role){assert.equal(role,"translate");return {locale:"zh_CN",title:"翻译"};}
      });
      const translate=async()=>{
        const snapshot=await publisher.snapshot(target);
        await workflow.edit(job,actor,target,{},snapshot,"translate");
        const saved=await repo(AiJobEntity).findOneByOrFail({id:job.id});
        assert.equal(saved.state.translationReceipt.before,snapshot.statementRevision);
        target=await repo(ProblemEntity).findOneByOrFail({id:target.id});
      };
      if(!first) await translate();
      const f=await proposal(target,review,{job});
      await f.stage();
      await repo(ProblemEntity).update(target.id,{difficulty:1100});
      await f.finish();
      assert.equal((await publisher.snapshot(target)).difficulty,1100);
      if(first) await translate();
      await repo(ProblemEntity).update(target.id,{difficulty:1260,originalProblem:"source",originalProblemTitle:"credit"});
      if(review){
        const pending=await f.inspect();
        assert.equal(pending.state,"pending");
        assert.deepEqual(await publication(f),pending.publication);
        assert.equal(pending.translation,undefined);
        assert.equal((await f.approve(pending.digest)).state,"approved");
      }
      const after=await publisher.snapshot(target);
      assert.equal(after.statements[1].title,"翻译");
      assert.equal(after.difficulty,1260);
      assert.deepEqual((await selectedState(target)).settings,f.info);
      assert.equal((await repo(Manifest).findOneByOrFail({id:f.id})).installed,true);
      assert.deepEqual(await publication(f),{state:"active",activated:5});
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
