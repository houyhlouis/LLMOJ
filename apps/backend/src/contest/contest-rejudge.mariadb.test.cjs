// Each run uses its own empty disposable database and a private temporary Redis. The judge sends a synthetic
// final verdict through the production claim, preparation and fenced result paths.
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const fs = require("node:fs");
const test = require("node:test");
const v8 = require("node:v8");
const vm = require("node:vm");
require("../redis/register-typescript.cjs");
require("@nestjs/common").Logger.overrideLogger(false);
const { DataSource } = require("typeorm");
const { startRedis } = require("../../test/temporary-redis.cjs");
const { RedisService } = require("../redis/redis.service.ts");
const { LockService } = require("../redis/lock.service.ts");
const { LockLeaseSubscriber } = require("../redis/lock-lease.subscriber.ts");
const { ProblemLockService } = require("../problem/problem-lock.service.ts");
const { ContestAccessService } = require("./contest-access.service.ts");
const { ContestSubmissionService } = require("./contest-submission.service.ts");
const { ContestController } = require("./contest.controller.ts");
const { ContestRejudgeService } = require("./contest-rejudge.service.ts");
const { UserPrivilegeService } = require("../user/user-privilege.service.ts");
const { ProblemDataVersionService } = require("../problem/problem-data-version.service.ts");
const { SubmissionController } = require("../submission/submission.controller.ts");
const { SubmissionService } = require("../submission/submission.service.ts");
const { SubmissionJudgingService } = require("../submission/submission-judging.service.ts");
const { StatisticsOutboxService } = require("../submission/statistics-outbox.service.ts");
const { JudgeQueueService } = require("../judge/judge-queue.service.ts");
const { ContestEntity: Contest } = require("./contest.entity.ts");
const { ContestRejudgeBatchEntity: Batch, ContestRejudgeItemEntity: Item } = require("./contest-rejudge.entity.ts");
const { ContestRejudgeCandidateEntity: Candidate, ContestRejudgeCandidateResultEntity: CandidateResult } = require("./contest-rejudge-candidate.entity.ts");
const { ContestScoreService } = require("./contest-score.service.ts");
const { ContestService } = require("./contest.service.ts");
const { ContestScoreChangeEntity, ContestScoreRevisionEntity } = require("../submission/contest-score-revision.entity.ts");
const { ContestScoreRevisionService } = require("../submission/contest-score-revision.service.ts");
const { ContestVirtualParticipationEntity: Run } = require("./contest-virtual-participation.entity.ts");
const { ContestProblemEntity: Slot } = require("./contest-problem.entity.ts");
const { ProblemEntity: Problem } = require("../problem/problem.entity.ts");
const { ProblemSampleEntity } = require("../problem/problem-sample.entity.ts");
const { ProblemJudgeInfoEntity: Info } = require("../problem/problem-judge-info.entity.ts");
const { ProblemDataVersionEntity: Version } = require("../problem/problem-data-version.entity.ts");
const { DeferredFileDeletionEntity } = require("../problem/deferred-file-deletion.entity.ts");
const { UserEntity: User } = require("../user/user.entity.ts");
const { UserAuthEntity } = require("../auth/user-auth.entity.ts");
const { UserPermissionRuleEntity: Rule } = require("../access/user-permission-rule.entity.ts");
const { UserPrivilegeEntity: Priv } = require("../user/user-privilege.entity.ts");
const { TeamEntity, TeamMemberEntity, TeamResourceEntity } = require("../team/team.entity.ts");
const { AuditLogEntity: Audit } = require("../audit/audit-log.entity.ts");
const { SubmissionEntity: Submission } = require("../submission/submission.entity.ts");
const { SubmissionDetailEntity: Detail } = require("../submission/submission-detail.entity.ts");
const { SubmissionResultHistoryEntity: History } = require("../submission/submission-result-history.entity.ts");
const { FileEntity } = require("../file/file.entity.ts");
const { JudgeJobEntity: Job, JudgeJobAttemptEntity: Attempt } = require("../judge/judge-job.entity.ts");
const configPath = process.env.LLMOJ_CONTEST_REJUDGE_TEST_DB_CONFIG;
const entities = [Batch, Item, Candidate, CandidateResult, DeferredFileDeletionEntity,
  ...Object.values(require("./contest-publication.entity.ts")),
  ...Object.values(require("../submission/contest-score-projection.entity.ts")), Contest, Slot, Run, Problem, Info, ProblemSampleEntity, Version, require("../problem/problem-active-data.entity.ts").ProblemActiveDataEntity, User, UserAuthEntity,
  Priv, Rule, TeamEntity, TeamMemberEntity, TeamResourceEntity, Audit, Submission, Detail, History, Job, Attempt, FileEntity, ContestScoreRevisionEntity, ContestScoreChangeEntity];
const verdict = { progressType: "Finished", status:"Accepted", score:100, totalOccupiedTime:5 };
function judged(...scores) {
  const fullScore = 100 / scores.length;
  const testcaseResult = {};
  const subtasks = scores.map((score, index) => {
    const testcaseHash = "case-" + index;
    testcaseResult[testcaseHash] = { score: score * scores.length, status: score === fullScore ? "Accepted" :
      score === 0 ? "WrongAnswer" : "PartiallyCorrect", time: 1, memory: 1 };
    return { fullScore, score, testcases: [{ testcaseHash }] };
  });
  return { ...verdict, subtasks, testcaseResult, score: Math.round(scores.reduce((x,y) => x+y,0)),
    status: Object.values(testcaseResult).find(v => v.status !== "Accepted")?.status || "Accepted" };
}
v8.setFlagsFromString("--expose-gc");
const collectGarbage = vm.runInNewContext("gc");
// What is still in use. How much garbage waits beside it depends on the memory of the machine.
const retainedHeap = () => { collectGarbage(); return process.memoryUsage().heapUsed; };
const expectedCode = code => error => error.getResponse?.().error === code;
const judge = { connectionId: "fake-judge", judgeClientId: 3 };

test("rejudge actions keep the client operation, problem ids, status and cursor intact", async () => {
  const calls = [];
  const batchService = Object.fromEntries(["start","list","page","change","candidatePage","decide"].map(method => [method, (...args) => calls.push([method,...args])]));
  const c = new ContestController(null,null,null,null,batchService), u = {id:11}, op = randomUUID();
  c.startRejudge(u,{id:5,operationId:op,problemIds:[28,31]});
  c.rejudgeBatches(u,{id:5});
  c.rejudgeBatch(u,{id:5,batchId:9,status:"failed",cursor:"70"});
  c.resumeRejudge(u,{id:5,batchId:9});
  c.cancelRejudge(u,{id:5,batchId:9});
  c.startRejudge(u,{id:5,operationId:op,mode:"candidate"});
  c.rejudgeCandidate(u,{id:5,batchId:9,cursor:"50"});
  c.applyRejudge(u,{id:5,batchId:9,digest:"digest",confirm:true});
  c.discardRejudge(u,{id:5,batchId:9});
  c.revertRejudge(u,{id:5,batchId:9});
  assert.deepEqual(calls, [["start",u,5,op,[28,31],undefined],["list",u,5],["page",u,5,9,"failed","70"],
    ["change",u,5,9,"resume"],["change",u,5,9,"cancel"],["start",u,5,op,undefined,"candidate"],["candidatePage",u,5,9,"50"],
    ["decide",u,5,9,"apply","digest",true],["decide",u,5,9,"discard"],["decide",u,5,9,"revert"]]);
});

test("durable contest rejudge batches on MariaDB", {
  skip: !configPath && "needs LLMOJ_CONTEST_REJUDGE_TEST_DB_CONFIG", timeout: 600000
}, async t => {
  const {database} = JSON.parse(fs.readFileSync(configPath, "utf8")).services;
  assert.equal(database.database, "llmoj_test_contest_rejudge", "dedicated disposable rejudge database required");
  const db = new DataSource({...database,entities,subscribers:[LockLeaseSubscriber],synchronize:false,logging:false});
  await db.initialize();
  let owned = false;
  t.after(async () => {
    try { if (owned) await db.dropDatabase(); }
    finally { await db.destroy(); }
  });
  assert.deepEqual(await db.query("SHOW TABLES"), [], "disposable database must start empty");
  owned = true;
  const m = db.manager;
  const redis = Object.assign(Object.create(RedisService.prototype), {client:await startRedis(t)});
  // Simulate a process stopping between every database commit and the Redis announcement.
  const revisions = new ContestScoreRevisionService(db, redis);
  const outbox = Object.assign(new StatisticsOutboxService(db, redis), {contestScores: revisions});
  const locks = new LockService(redis);
  t.after(() => locks.onModuleDestroy());
  let queries = 0;
  db.subscribers.push({beforeQuery() {queries++;}});
  const queue = new JudgeQueueService(db, redis, {histogram:()=>({observe(){}}),gauge:()=>({})});
  queue.notifyJobsAvailable=()=>{};
  t.after(()=>queue.onModuleDestroy());
  const config = {config:{resourceLimit:{problemSamplesToRun:2},preference:{serverSideOnly:{dynamicTaskPriority:false}}}};
  const problems = {
    findProblemById: id => m.findOneBy(Problem,{id}),
    async readJudgingInputs(problemId,manager) {
      const row = await manager.findOneOrFail(Info,{where:{problemId},lock:{mode:"pessimistic_read"}});
      return {problemType:"Traditional", judgeInfo:row.judgeInfo, samples:null, files:[]};
    }
  };
  const versions = new ProblemDataVersionService(db.getRepository(Version),problems,{getContentHashes:async () => ({})},config);
  const judging = Object.assign(Object.create(SubmissionJudgingService.prototype),{
    connection:db,submissionRepository:db.getRepository(Submission),submissionDetailRepository:db.getRepository(Detail),
    problemService:problems,problemDataVersionService:versions,problemLocks:new ProblemLockService(db.getRepository(Problem),locks),
    problemTypeFactoryService:{type:() => ({shouldUploadAnswerFile:() => false, getTimeAndMemoryUsedFromFinishedSubmissionProgress:() => ({timeUsed:1,memoryUsed:1})})},
    judgeQueueService:queue,lockService:locks,configService:config,statisticsOutboxService:outbox,
    judgeGateway:{notifyCancellation:async id => assert.ok(!["Queued","Leased"].includes((await m.findOneByOrFail(Job,{taskId:id})).state))},submissionStatisticsService:{onSubmissionUpdated(){}},
    submissionProgressService:{emitSubmissionEvent(){}},metricSubmissionJudgeTime:{observe(){}},
    submissionAccessService: {userHasPermission:actor => actor.isAdmin}
  });
  queue.registerTaskType("Submission",judging);
  const access = new ContestAccessService(db,new UserPrivilegeService(db,db.getRepository(Priv)));
  const coordinator = () => new ContestRejudgeService(db,access,judging);
  const service = coordinator();
  const submissions = new ContestSubmissionService(db,access,null,null,null,judging.submissionAccessService,judging,service);
  const controller = new ContestController(null,null,submissions,null,service);
  const mkUser = async (username,isAdmin) => m.save(User,{
    username,email:username+"@test.invalid",nickname:"",bio:"",avatarInfo:"",isAdmin,acceptedProblemCount:0,
    submissionCount:0,rating:1500,publicEmail:false
  });
  let a, b, player;
  t.beforeEach(async () => {
    // A crash test can leave a real queued job. Each fake judge must see only this subtest's work.
    await db.synchronize(true);
    a = await mkUser("one",true);
    b = await mkUser("two",true);
    player = await mkUser("player",false);
  });
  const createContest = async () => m.save(Contest,{
    title:"Batch test",subtitle:"",description:"",rule:"ioi",startTime:new Date(Date.now()-60000),
    endTime:new Date(Date.now()+3600000),ownerId:a.id,adminIds:[],isPublic:true,languages:[],createdAt:new Date()
  });
  const createProblem = async (groups = 1) => {
    const p = await m.save(Problem,{type:"Traditional",isPublic:true,ownerId:a.id,locales:["en_US"],submissionCount:0,acceptedSubmissionCount:0});
    await m.insert(Info,{problemId:p.id,judgeInfo:{timeLimit:1000,
      subtasks:Array.from({length:groups}, () => ({testcases:[{}]}))}});
    return p;
  };
  const slot = async (c,p) => m.save(Slot,{contestId:c.id,problemId:p.id,position:1,weight:1,attachments:[]});
  const seed = async (c,p,sl,total) => {
    // Starting from graded submissions makes every unintended replacement visible as a second history row.
    const [max] = await db.query("SELECT COALESCE(MAX(id),0) n FROM submission");
    const ids = Array.from({length:total},(_,i)=>Number(max.n)+i+1);
    for (let i=0; i<total; i+=100) {
      const part = ids.slice(i,i+100);
      await m.insert(Submission,part.map(id => ({id,contestId:c.id,contestProblemId:sl.id,problemId:p.id,submitterId:player.id,
        isPublic:false,codeLanguage:"cpp",status:"WrongAnswer",score:0,submitTime:new Date()})));
      await m.insert(Detail,part.map(submissionId => ({submissionId,content:{language:"cpp",code:"int main(){}"},result:{...verdict,status:"WrongAnswer",score:0}})));
    }
    return ids;
  };
  const tick = async (svc,id) => {
    // Advance the database-clock schedule. The application still has to acquire and validate its lease.
    await db.query("UPDATE contest_rejudge_batch SET workAfter=NOW(3) WHERE id=? AND workAfter IS NOT NULL",[id]);
    await svc.work(id);
  };
  const finish = async (expectedLimit=1000) => {
    const claimed = await queue.claim(judge,["Submission"]);
    assert.ok(claimed,"a selected job was ready");
    assert.equal(claimed.task.extraInfo.judgeInfo.timeLimit,expectedLimit,"the fake judge receives the original data");
    assert.equal(await queue.onTaskProgress(claimed.task,{...judge,fence:claimed.fence},judged(100)),true);
    return claimed;
  };
  const detail = (u,c,id,status,cursor) => controller.rejudgeBatch(u,{id:c.id,batchId:id,status,cursor});
  const stop = (u,c,id) => controller.cancelRejudge(u,{id:c.id,batchId:id});
  const resume = (u,c,id) => controller.resumeRejudge(u,{id:c.id,batchId:id});

  await t.test("a batch racing admissions on a stale pin retries all writes on 1020 and 1213", async () => {
    const { admissionTransaction } = require("../submission/submission-admission.ts");
    const c=await createContest(), p=await createProblem(), sl=await slot(c,p);
    await seed(c,p,sl,1);
    const admit=()=>admissionTransaction(db,null,tx=>judging.dataVersionToPin(p,tx));
    const original=await admit();
    await db.query("UPDATE problem_active_data SET revision='old' WHERE problemId=?",[p.id]);
    const batcher=coordinator(), audit=batcher.audit.bind(batcher);
    const conflicts=[1020,1213], pins=[];
    batcher.judging=Object.create(judging);
    batcher.judging.dataVersionToPin=(problem,tx)=>{
      if (!pins.length) for(let i=0;i<4;i++) pins.push(admit());
      return judging.dataVersionToPin(problem,tx);
    };
    batcher.audit=async(...args)=>{
      await audit(...args);
      if (conflicts.length) throw Object.assign(Error("retry after audit"),{driverError:{errno:conflicts.shift()}});
    };
    const {batch}=await batcher.start(a,c.id,randomUUID());
    assert.equal(conflicts.length,0);
    assert.equal(pins.length,4);
    assert.ok((await Promise.all(pins)).every(pin=>pin.id===original.id));
    assert.equal(batch.problems[0].dataVersionId,original.id);
    assert.equal(await m.count(Batch),1);
    assert.equal(await m.count(Item),1);
    assert.equal(await m.countBy(Audit,{action:"contest.rejudge.start"}),1);
  });

  await t.test("two operators, fixed cutoff and pins, rollback after enqueue, crash after item one, 1000 items", async scenario => {
    const c = await createContest(), other = await createContest(), p = await createProblem(), sl = await slot(c,p);
    const ids = await seed(c,p,sl,1000);
    const [first,failPin,fake,hacked,gone,moved,newOwner,duringFake,duringHack] = ids;
    await m.update(Submission,fake,{status:"Fake"});
    await m.update(Submission,hacked,{status:"Hacked"});
    const op = randomUUID(), payload = {id:c.id,operationId:op,problemIds:[p.id]};
    const [{batch},again] = await Promise.all([controller.startRejudge(a,payload),controller.startRejudge(b,payload)]);
    assert.equal(again.batch.id,batch.id);
    assert.equal(batch.counts.total,1000);
    assert.equal(batch.counts.skipped,2);
    assert.equal(batch.cutoff,ids.at(-1));
    assert.equal(await m.countBy(Audit,{action:"contest.rejudge.start"}),1);
    assert.equal(await m.count(Item),1000);
    await assert.rejects(controller.startRejudge(b,{id:c.id,operationId:op}),expectedCode("REJUDGE_OPERATION_MISMATCH"));
    await assert.rejects(controller.startRejudge(b,{id:other.id,operationId:op}),expectedCode("REJUDGE_OPERATION_MISMATCH"));
    const otherKeys = await Promise.allSettled([a,b].map(u=>controller.startRejudge(u,{id:c.id,operationId:randomUUID()})));
    for (const result of otherKeys) {
      assert.equal(result.status,"rejected"); assert.equal(result.reason.getResponse().error,"REJUDGE_IN_PROGRESS");
      assert.equal(result.reason.getResponse().batchId,batch.id);
    }
    const [late] = await seed(c,p,sl,1);
    await m.delete(Submission,gone);
    await m.update(Submission,moved,{contestId:null});
    await m.update(Submission,newOwner,{submitterId:b.id});
    await m.update(Submission,duringFake,{status:"Fake"});
    await m.update(Submission,duringHack,{status:"Hacked"});
    await m.update(Info,p.id,{judgeInfo:{timeLimit:2000,subtasks:[{testcases:[{}]}]}});
    const pin = batch.problems[0].dataVersionId;
    assert.notEqual((await versions.current(p)).id,pin);
    const processItem = service.processItem;
    const crash = new Error("simulated loss after first commit");
    const crashHook = scenario.mock.method(service, "processItem", async function (...args) {
      await processItem.apply(this, args);
      throw crash;
    });
    try {
      await assert.rejects(service.work(batch.id), error => error === crash);
    } finally {
      crashHook.mock.restore();
    }
    const committed = await m.findOneByOrFail(Item, { batchId: batch.id, submissionId: first });
    assert.equal(committed.status, "dispatched", committed.reason ?? "first item was not dispatched");
    assert.equal(await m.count(History),1);
    assert.equal(await m.count(Job),1);
    assert.equal((await detail(a,c,batch.id,"dispatched")).items[0].submissionId,first);
    const restarted = coordinator();
    await restarted.work(batch.id);
    assert.equal(await m.count(Job),1,"unexpired lease excludes a second worker");
    const finishOne = await finish();
    assert.equal((await m.findOneByOrFail(Submission,{id:first})).status,"Accepted");

    // An exception between queue insertion and item marking rolls back the history, submission and job.
    const realQueue = judging.queuePinnedSubmission;
    const enqueueHook = scenario.mock.method(judging, "queuePinnedSubmission", async function(manager,s,...args) {
      const after = await realQueue.call(this,manager,s,...args);
      if (s.id === failPin) throw new Error("interrupted before item marker");
      return after;
    });
    try {
      await tick(restarted,batch.id);
    } finally {
      enqueueHook.mock.restore();
    }
    assert.equal((await m.findOneByOrFail(Item,{batchId:batch.id,submissionId:failPin})).reason,"DISPATCH_FAILED");
    assert.equal((await m.findOneByOrFail(Submission,{id:failPin})).status,"WrongAnswer");
    assert.equal(await m.countBy(History,{submissionId:failPin}),0);
    const cancelled = await stop(a,c,batch.id);
    assert.equal(cancelled.batch.state,"cancelled");
    const whileCancelled = await m.count(Job);
    const dispatched = await m.countBy(Item,{batchId:batch.id,status:"dispatched"});
    for (let i=0; i<dispatched; i++) await finish();
    await tick(restarted,batch.id);
    assert.equal(await m.count(Job),whileCancelled);
    assert.equal((await detail(b,c,batch.id)).batch.counts.dispatched,0);
    assert.equal(await m.countBy(Attempt,{taskId:finishOne.task.taskId}),1);

    await resume(b,c,batch.id);
    await m.update(User,b.id,{isAdmin:false});
    try {
      await m.insert(Rule,{userId:b.id,permission:"RejudgeSubmission",allowed:false});
      await tick(restarted,batch.id);
      const stopped = (await detail(a,c,batch.id)).batch;
      assert.equal(stopped.state,"stopped");
      assert.equal(stopped.reason,"PERMISSION_DENIED");
      assert.equal(await m.count(Job),whileCancelled);
      await assert.rejects(detail(b,c,batch.id),e=>e.getStatus()===403);
    } finally {
      await m.delete(Rule,{userId:b.id,permission:"RejudgeSubmission"});
      await m.update(User,b.id,{isAdmin:true});
    }
    await resume(a,c,batch.id);

    const baselineQueries=queries, baselineHeap=retainedHeap();
    let highHeap=baselineHeap, peakQueries=0, largestWindow=0;
    for (let slice=0; slice<150; slice++) {
      const start=queries;
      await tick(restarted,batch.id);
      const states = await m.findBy(Item,{batchId:batch.id,status:"dispatched"});
      largestWindow=Math.max(largestWindow,states.length);
      assert.ok(states.length<=8,"bounded outstanding replacements");
      for (const row of states) await finish();
      peakQueries=Math.max(peakQueries,(queries-start)/Math.max(1,states.length));
      if (slice%10===9) highHeap=Math.max(highHeap,retainedHeap());
      if (!states.length && !(await m.existsBy(Item,{batchId:batch.id,status:"queued"}))) break;
    }
    highHeap=Math.max(highHeap,retainedHeap());
    const final = await detail(a,c,batch.id);
    assert.equal(final.batch.state,"completed");
    assert.equal(final.batch.counts.done,993);
    assert.equal(final.batch.counts.skipped,7);
    assert.equal(final.batch.counts.failed,0);
    assert.equal(await m.count(Job),993);
    assert.equal(await m.count(History),993);
    assert.equal(await m.count(Attempt),993);
    assert.equal(+((await db.query("SELECT COUNT(DISTINCT submissionId) n FROM submission_result_history"))[0].n),993);
    assert.equal((await m.findOneByOrFail(Submission,{id:late})).status,"WrongAnswer");
    assert.equal(await m.countBy(Submission,{contestId:c.id,problemDataVersionId:pin,status:"Accepted"}),993);
    const skipped = await detail(a,c,batch.id,"skipped");
    assert.deepEqual(Object.fromEntries(skipped.items.map(i => [i.submissionId,i.reason])),{
      [fake]:"SUBMISSION_FAKE",[hacked]:"SUBMISSION_HACKED",[gone]:"SUBMISSION_DELETED",[moved]:"SUBMISSION_LEFT_CONTEST",
      [newOwner]:"SUBMISSION_OWNER_CHANGED",[duringFake]:"SUBMISSION_FAKE",[duringHack]:"SUBMISSION_HACKED"
    });
    const firstPage=await detail(a,c,batch.id,"done");
    const nextPage=await detail(a,c,batch.id,"done",firstPage.nextCursor);
    assert.equal(firstPage.items.length,50); assert.equal(nextPage.items.length,50);
    assert.ok(nextPage.items[0].submissionId>firstPage.items.at(-1).submissionId);
    assert.ok(peakQueries<150,"SQL bounded per item independent of selection size");
    assert.ok(highHeap-baselineHeap<8*1024*1024,"bounded Node heap while draining 1000 rows");
    t.diagnostic(JSON.stringify({selected:1000,largestWindow,queries:queries-baselineQueries,peakQueriesPerItem:peakQueries,peakHeapGrowth:highHeap-baselineHeap}));
    assert.equal((await resume(a,c,batch.id)).batch.state,"completed");
    assert.equal((await controller.rejudgeBatches(a,{id:c.id})).batches[0].id,batch.id);
    assert.equal(await m.countBy(Audit,{action:"contest.rejudge.resume"}),2);
    assert.equal(await m.countBy(Audit,{action:"contest.rejudge.cancel"}),1);
    await m.delete(Contest,c.id);
    assert.equal(await m.countBy(Batch,{contestId:c.id}),0);
    assert.equal(await m.countBy(Item,{batchId:batch.id}),0);
  });

  await t.test("different keys racing from idle have one winner; a selected empty problem has its pin and zero counts", async () => {
    const c=await createContest(), p=await createProblem(), empty=await createProblem(), sl=await slot(c,p);
    await slot(c,empty);
    await seed(c,p,sl,1);
    const results=await Promise.allSettled([a,b].map(u=>controller.startRejudge(u,{id:c.id,operationId:randomUUID(),problemIds:[p.id,empty.id]})));
    const won=results.filter(r=>r.status==="fulfilled"), rejected=results.filter(r=>r.status==="rejected");
    assert.equal(won.length,1); assert.equal(rejected.length,1);
    const {batch}=won[0].value;
    assert.equal(rejected[0].reason.getResponse().batchId,batch.id);
    assert.equal(rejected[0].reason.getResponse().error,"REJUDGE_IN_PROGRESS");
    assert.equal(batch.problems.length,2);
    assert.deepEqual(batch.problems[1],{problemId:empty.id,dataVersionId:(await versions.current(empty)).id,total:0,done:0,failed:0});
    await stop(a,c,batch.id);
    await tick(service,batch.id);
    await m.delete(Contest,c.id);
  });

  await t.test("a version requires every retained file when the connection and file collations differ", async () => {
    const p = await createProblem();
    const files = [randomUUID(), randomUUID()];
    await m.insert(FileEntity, files.map(uuid => ({uuid, size:1, uploadTime:new Date()})));
    const version = await m.save(Version, {
      problemId:p.id, version:1, digest:"0".repeat(64), problemType:"Traditional", judgeInfo:{},
      testData:files.map((uuid, i) => ({filename:`${i}.in`, uuid})), createdAt:new Date()
    });
    await db.transaction(async manager => {
      const [{previous}] = await manager.query("SELECT @@collation_connection AS previous");
      try {
        await manager.query("SET SESSION collation_connection = 'utf8mb4_general_ci'");
        const item = {problemId:p.id, dataVersionId:version.id};
        assert.equal(await service.available(manager, item), true);
        await manager.delete(FileEntity, {uuid:files[1]});
        assert.equal(await service.available(manager, item), false);
      } finally {
        await manager.query("SET SESSION collation_connection = ?", [previous]);
      }
    });
  });

  await t.test("legacy endpoints, missing pin before dispatch, lost judge task, explicit retry preserves task and history", async () => {
    await db.query("ALTER TABLE contest_rejudge_item MODIFY taskId char(36) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NULL");
    await db.query("ALTER TABLE submission MODIFY taskId varchar(36) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL");
    const c=await createContest(),p=await createProblem(),sl=await slot(c,p), [one,two,three]=await seed(c,p,sl,3);
    await m.update(Submission,three,{status:"Fake"});
    const legacy=await controller.rejudge(a,{id:c.id});
    assert.equal(legacy.count,2);
    const {batchId}=legacy;
    const v=(await detail(a,c,batchId)).batch.problems[0].dataVersionId;
    await m.update(Item,{batchId,submissionId:one},{dataVersionId:v+1000000});
    await tick(service,batchId);
    assert.equal((await detail(a,c,batchId,"failed")).items[0].reason,"DATA_VERSION_UNAVAILABLE");
    assert.equal(await m.countBy(History,{submissionId:one}),0);
    const row=await m.findOneByOrFail(Item,{batchId,submissionId:two});
    const claimed=await queue.claim(judge,["Submission"]);
    await queue.fail(claimed.task.taskId,"synthetic interrupted judge",{...judge,fence:claimed.fence,outcome:"Failed"});
    await tick(service,batchId);
    assert.equal((await detail(a,c,batchId)).batch.state,"completed");
    assert.equal((await m.findOneByOrFail(Item,{batchId,submissionId:two})).reason,"JUDGE_TASK_FAILED");
    await m.update(Job,{taskId:row.taskId},{finishedAt:new Date(Date.now()-31*86400000)});
    await queue.deleteOldJobs();
    assert.equal(await m.countBy(Job,{taskId:row.taskId}),1,"a failed batch item keeps its retry fence past queue expiry");
    await m.update(Item,{batchId,submissionId:one},{dataVersionId:v});
    await resume(a,c,batchId);
    await tick(service,batchId);
    const second=await m.findOneByOrFail(Item,{batchId,submissionId:two});
    assert.equal(row.taskId,second.taskId,"failed job retains identity and original history");
    await judging.onTaskFailed(row.taskId,"delayed failure from the earlier attempt");
    assert.equal((await m.findOneByOrFail(Submission,{id:two})).status,"Pending");
    await finish(); await finish();
    await tick(service,batchId);
    assert.equal((await detail(a,c,batchId)).batch.counts.done,2);
    assert.equal(await m.countBy(History,{submissionId:two}),1);
    assert.equal(await m.countBy(Attempt,{taskId:row.taskId}),2);
    assert.equal(await m.countBy(Job,{taskId:row.taskId}),1);
    assert.deepEqual(await controller.rejudge(a,{id:c.id,submissionId:three}),{count:1});
    assert.equal(await m.countBy(History,{submissionId:three}),1);
    assert.equal(await m.countBy(Batch,{contestId:c.id}),1);
    await finish();
    await m.update(Batch,batchId,{finishedAt:new Date(Date.now()-31*86400000)});
    await service.cleanup();
    assert.equal(await m.countBy(Item,{batchId}),0);
  });
  const candidateFlag = (scenario, value) => {
    const previous = process.env.LLMOJ_CONTEST_REJUDGE_CANDIDATES;
    process.env.LLMOJ_CONTEST_REJUDGE_CANDIDATES = value;
    scenario.after(() => {
      if (previous === undefined) delete process.env.LLMOJ_CONTEST_REJUDGE_CANDIDATES;
      else process.env.LLMOJ_CONTEST_REJUDGE_CANDIDATES = previous;
    });
  };
  const startCandidate = (actor,c,op=randomUUID()) => controller.startRejudge(actor,{id:c.id,operationId:op,mode:"candidate"});

  for (const mode of ["0", "1"]) await t.test(
    "Strict IOI boards and CSV straddling a conventional rejudge with candidate mode " + mode, async scenario => {
      candidateFlag(scenario, mode);
      for (const view of ["official", "virtual", "csv"]) {
        const c = await createContest(), p = await createProblem(2), sl = await slot(c, p);
        await m.update(Contest, c.id, { rule: "strictioi" });
        c.rule = "strictioi";
        const [first, second] = await seed(c, p, sl, 2);
        const partial = (x, y) => ({ ...verdict, status: "PartiallyCorrect", score: Math.round(x + y),
          subtasks: [x, y].map(score => ({ score, fullScore: 50, testcases: [] })) });
        for (const [id, result] of [[first, partial(20, 0)], [second, partial(0, 50)]]) {
          await m.update(Submission, id, { status: result.status, score: result.score });
          await m.update(Detail, id, { result });
        }
        const virtualUser = await mkUser("runner-" + view, false);
        const startTime = new Date(+c.endTime + 60000);
        await m.insert(Run, { contestId: c.id, userId: virtualUser.id, startTime,
          endTime: new Date(+startTime + 3600000), createdAt: startTime });
        const [virtualId] = await seed(c, p, sl, 1);
        await m.update(Submission, virtualId, { submitterId: virtualUser.id, submitTime: startTime });
        const scores = Object.assign(new ContestScoreService(db), { scoreRevisions: revisions });
        const contests = new ContestService(db, access, scores, { problemList: async () => [{ ...sl, title: "A" }] });
        const read = async () => {
          if (view === "csv") return (await contests.export(a, c.id)).csv;
          const rows = view === "official" ? (await contests.ranklist(a, c.id)).rows : await scores.virtualScores(c, [sl]);
          assert.equal(rows.some(row => row.userId === virtualUser.id), view === "virtual");
          const entry = rows.find(row => row.userId === player.id).problems[sl.id];
          return [entry.score, entry.status, entry.versions, entry.subtasks.map(s => s.submissionId)];
        };
        const project = scores.withSubtasks.bind(scores);
        let rejudged = false;
        scores.withSubtasks = async (snapshot, ...args) => {
          if (!rejudged) {
            rejudged = true;
            await controller.rejudge(a, { id: c.id, submissionId: first });
            const lease = await queue.claim(judge, ["Submission"]);
            assert.equal(await queue.onTaskProgress(lease.task, {...judge, fence: lease.fence}, judged(50, 49.6)), true);
          }
          return project(snapshot, ...args);
        };
        // Mixing the old null pin with the new detail would credit both tasks in the legacy group.
        const before = await read();
        assert.equal(rejudged, true);
        assert.equal(await revisions.revision(c.id), "2", "pending and finished each commit a revision");
        const after = await read();
        if (view === "csv") {
          assert.match(before, /1,"player",70,0,70/);
          assert.match(after, /1,"player",100,0,100/);
          assert.doesNotMatch(after, /runner-/);
        } else {
          assert.deepEqual(before, [70, "PartiallyCorrect", undefined, [first, second]]);
          assert.deepEqual(after, [100, "PartiallyCorrect", 2, [first, first]]);
        }
      }
    });

  await t.test("ordinary pending reports retain the current assignment until its terminal SQL commit",async scenario=>{
    const {SubmissionProgressService}=require("../submission/submission-progress.service.ts");
    const connections=[];
    const cache=new SubmissionProgressService({getClient(){
      const client=redis.getClient();connections.push(client);return client;
    }},{async onSubmissionEvent(){}},db);
    const previous=judging.submissionProgressService;
    judging.submissionProgressService=cache;
    scenario.after(()=>{judging.submissionProgressService=previous;connections.forEach(client=>client.disconnect());});
    const c=await createContest(),p=await createProblem(),sl=await slot(c,p);
    const [id]=await seed(c,p,sl,1);
    await controller.rejudge(a,{id:c.id,submissionId:id});
    const {task,fence}=await queue.claim(judge,["Submission"]);
    const send=(lease,value)=>queue.onTaskProgress(task,{...judge,fence:lease},{progressType:"Running",score:value});
    assert.equal(await send(fence+1,70),false);
    assert.equal(await send(fence,20),true);
    const key="submission-progress:v2:"+id;
    const packet=JSON.parse(await redis.client.get(key));
    assert.deepEqual(packet.attempt,{taskId:task.taskId,fence,sequence:2});
    const ttl=await redis.client.ttl(key);
    assert.ok(ttl>0 && ttl<=120);
    await redis.client.expire(key,5);
    assert.equal(await send(fence,40),true);
    assert.ok(await redis.client.ttl(key)>5);
    await cache.emitSubmissionEvent(id,0,packet.progress,packet.attempt);
    assert.equal((await cache.getPendingSubmissionProgress(id)).score,40);
    const old=await redis.client.get(key);
    assert.equal(await queue.onTaskProgress(task,{...judge,fence},judged(100)),true);
    assert.equal(await redis.client.exists(key),0);
    await redis.client.set(key,old,"EX",120);
    assert.equal(await cache.getPendingSubmissionProgress(id),null);
    await controller.rejudge(a,{id:c.id,submissionId:id});
    assert.equal(await cache.getPendingSubmissionProgress(id),null);
    assert.equal(await send(fence,80),false);
  });

  await t.test("team publication rechecks a description-only edit and rolls back each conflicting decision",async scenario=>{
    candidateFlag(scenario,"1");
    const c=await createContest(),p=await createProblem();
    const [id]=await seed(c,p,await slot(c,p),1);
    await m.update(Contest,c.id,{languages:["c"]});
    const team=await m.save(TeamEntity,{name:"reviewers",description:"",announcement:"",ownerId:a.id,
      permissionGroupId:1,createdAt:new Date()});
    await m.insert(TeamResourceEntity,{teamId:team.id,kind:"contest",resourceId:c.id,visibility:"public",invitedUserIds:[]});
    const {batch}=await startCandidate(a,c),request={id:c.id,batchId:batch.id};
    await tick(service,batch.id);await finish();await tick(service,batch.id);
    const {candidate}=await controller.rejudgeCandidate(a,request);
    const acquire=judging.withPublicationLocks.bind(judging);
    const edit=scenario.mock.method(judging,"withPublicationLocks",async (ids,commit)=>{
      const settings=await m.findOneByOrFail(Contest,{id:c.id});
      await new ContestService(db,access).save(a,c.id,{...settings,description:"another description"});
      return await acquire(ids,commit);
    },{times:1});
    const audit=service.audit.bind(service);
    const conflict=scenario.mock.method(service,"audit",async (...args)=>{
      await audit(...args);
      throw Object.assign(new Error("participant lock"),{driverError:{errno:1213}});
    },{times:1});
    try {
      assert.equal((await controller.applyRejudge(a,{...request,confirm:true,digest:candidate.digest})).candidate.state,"applied");
    } finally {edit.mock.restore();conflict.mock.restore();}
    const saved=await m.findOneByOrFail(Contest,{id:c.id});
    assert.equal(saved.description,"another description");
    assert.equal(saved.ruleOptions,null);
    assert.equal((await m.findOneByOrFail(Submission,{id})).status,"Accepted");
    assert.equal(await m.count(History),1);
    assert.equal(await m.countBy(Audit,{action:"contest.rejudge.apply"}),1);
    assert.equal(await m.count(ContestScoreChangeEntity),1);
  });

  await t.test("a second problem changing after fingerprint preparation fences activation",async scenario=>{
    candidateFlag(scenario,"1");
    const c=await createContest(), p=await createProblem(), q=await createProblem();
    const [selected]=await seed(c,p,await slot(c,p),1);
    const [other]=await seed(c,q,await slot(c,q),1);
    const {batch}=await controller.startRejudge(a,{id:c.id,operationId:randomUUID(),mode:"candidate",problemIds:[p.id]});
    await tick(service,batch.id);await finish();await tick(service,batch.id);
    const request={id:c.id,batchId:batch.id};
    const {candidate}=await controller.rejudgeCandidate(a,request);
    const acquire=judging.withPublicationLocks.bind(judging);
    const guard=scenario.mock.method(judging,"withPublicationLocks",async (ids,commit)=>{
      assert.deepEqual(ids,[p.id]);
      const [prepared]=await db.query("SELECT token FROM contest_grade_generation WHERE contestId=?",[c.id]);
      assert.ok(prepared);
      await db.transaction("READ COMMITTED",async manager=>{
        const row=await manager.findOneByOrFail(Submission,{id:other});
        await manager.update(Detail,other,{result:judged(0)});
        await outbox.record(manager,row,row,judged(0));
      });
      assert.deepEqual(await db.query("SELECT token FROM contest_grade_generation WHERE contestId=?",[c.id]),[]);
      return await acquire(ids,commit);
    },{times:1});
    try {
      await assert.rejects(controller.applyRejudge(a,{...request,digest:candidate.digest,confirm:true}),
        expectedCode("CANDIDATE_STALE"));
    } finally {guard.mock.restore();}
    assert.equal((await m.findOneByOrFail(Submission,{id:selected})).status,"WrongAnswer");
    assert.equal(await m.count(History),0);
    assert.equal(await m.countBy(Audit,{action:"contest.rejudge.apply"}),0);
    assert.equal((await m.findOneByOrFail(Candidate,{batchId:batch.id})).phase,"stale");
  });

  await t.test("a single reviewed submission in 100000 uses indexed preparation and a short decision",async scenario=>{
    candidateFlag(scenario,"1");
    const c=await createContest(), p=await createProblem(), q=await createProblem();
    const [selected]=await seed(c,p,await slot(c,p),1), other=await slot(c,q);
    // MariaDB's sequence engine supplies fixture IDs without sending 100000 rows over the wire.
    for (let i=0;i<10;i++) {
      await db.query(`INSERT INTO submission(id,contestId,contestProblemId,problemId,submitterId,isPublic,submitTime,status,score)
        SELECT seq+?, ?,?,?,?,0,NOW(),'WrongAnswer',0 FROM seq_1_to_10000 WHERE seq+?<=100000`,
        [1+i*10000,c.id,other.id,q.id,player.id,1+i*10000]);
    }
    await db.query("INSERT INTO submission_detail(submissionId,content,result) SELECT id,'{}','{}' FROM submission WHERE id<>?",[selected]);
    assert.equal(await m.count(Submission),100000);
    const {batch}=await controller.startRejudge(a,{id:c.id,operationId:randomUUID(),mode:"candidate",problemIds:[p.id]});
    await tick(service,batch.id);await finish();await tick(service,batch.id);
    const summary=await service.candidates.summary(m,await m.findOneByOrFail(Batch,{id:batch.id}),
      await m.findOneByOrFail(Candidate,{batchId:batch.id}));
    assert.equal(summary.counts.total,1);
    const queries=[], locked=[];
    let holding=false,elapsed;
    const acquire=judging.withPublicationLocks.bind(judging);
    const observation={beforeQuery({query,parameters}){
      if (holding) locked.push(query);
      if (/SELECT s\.id,SHA2|SELECT r\.submissionId,i\.submitterId|SELECT token FROM contest_grade_generation/.test(query))
        queries.push([query,parameters]);
    }};
    db.subscribers.push(observation);
    const guard=scenario.mock.method(judging,"withPublicationLocks",(ids,commit)=>acquire(ids,async()=>{
      holding=true;
      const started=performance.now();
      try {return await commit();} finally {elapsed=performance.now()-started;holding=false;}
    }));
    try {
      await controller.applyRejudge(a,{id:c.id,batchId:batch.id,digest:summary.digest,confirm:true});
    } finally {guard.mock.restore();db.subscribers.splice(db.subscribers.indexOf(observation),1);}
    assert.equal(await m.count(History),1);
    assert.equal((await m.findOneByOrFail(Submission,{id:selected})).score,100);
    assert.ok(locked.some(sql=>/SELECT token FROM contest_grade_generation.*FOR UPDATE/.test(sql)));
    assert.ok(!locked.some(sql=>/SHA2|SELECT DISTINCT i\.submitterId|STRAIGHT_JOIN contest_rejudge_item/i.test(sql)));
    assert.equal(locked.filter(sql=>/FROM `submission`.*FOR UPDATE/.test(sql)).length,1);
    const pages=queries.filter(([sql])=>sql.startsWith("SELECT s.id,SHA2"));
    assert.equal(pages.length,Math.ceil(100000/512));
    // Also prove a late owner page with a full selection. A one-row candidate
    // table could otherwise hide a repeated sort of the entire batch.
    const template=await m.findOneByOrFail(Batch,{id:batch.id});
    const broad=await m.save(Batch,{...template,id:undefined,operationId:randomUUID(),selection:null});
    await m.insert(Candidate,{batchId:broad.id,phase:"discarded",baseline:"0".repeat(64)});
    await db.query(`INSERT INTO contest_rejudge_item(batchId,submissionId,submitterId,problemId,status)
      SELECT ?,id,submitterId,problemId,'done' FROM submission WHERE contestId=?`,[broad.id,c.id]);
    await db.query(`INSERT INTO contest_rejudge_candidate_result(batchId,submissionId,prior,judged)
      SELECT ?,id,'{}','{}' FROM submission WHERE contestId=?`,[broad.id,c.id]);
    const {candidateOwnerIds}=require("./contest-candidate-owners.ts");
    const ownerPages=[];
    const tracing={beforeQuery({query,parameters}){
      if(query.startsWith("SELECT r.submissionId,i.submitterId")) ownerPages.push([query,parameters]);
    }};
    db.subscribers.push(tracing);
    try {
      assert.deepEqual(await candidateOwnerIds(m,broad.id),[player.id]);
    } finally {db.subscribers.splice(db.subscribers.indexOf(tracing),1);}
    assert.equal(ownerPages.length,Math.ceil(100000/512));
    assert.deepEqual(ownerPages[100][1],[broad.id,51200]);
    assert.equal(ownerPages[100][0],queries.find(([sql])=>sql.startsWith("SELECT r.submissionId,i.submitterId"))[0]);
    // Recreate the consumed key so EXPLAIN can resolve a real const access.
    await require("./contest-grade-generation.ts").observeGrades(db,c.id);
    const plans={};
    for (const [name,statement] of [["fingerprints",pages[100]],
      ["owners",ownerPages[100]],
      ["generation",queries.find(([sql])=>sql.startsWith("SELECT token"))]]) {
      assert.ok(statement,name);
      const plan=await db.query("EXPLAIN "+statement[0],statement[1]);
      plans[name]=plan.map(({table,type,key,Extra})=>({table,type,key,Extra}));
      assert.ok(plan.length);
      for (const row of plan) {
        assert.ok(["const","eq_ref","ref","range"].includes(row.type),JSON.stringify(row));
        assert.ok(row.key,JSON.stringify(row));
        assert.doesNotMatch(row.Extra??"",/filesort|temporary/i);
        if(row.table!=="s" && row.table!=="d") assert.equal(row.key,"PRIMARY");
      }
    }
    scenario.diagnostic(JSON.stringify({elapsed,decisionStatements:locked.length,plans}));
  });

  await t.test("a rollback writer cannot reuse the previous Strict IOI attempt after a completed backfill",async ()=>{
    const {backfillContestScores}=require("../submission/contest-score-projection.ts");
    const {SubmissionSubtaskScoreEntity:Projection}=require("../submission/contest-score-projection.entity.ts");
    const c=await createContest(),p=await createProblem(2),sl=await slot(c,p);
    c.rule="strictioi";
    await m.save(Contest,c);
    const ids=await seed(c,p,sl,2);
    const image=(taskId,a,b)=>JSON.stringify({...judged(a,b),completion:{taskId,fence:3}});
    await m.update(Submission, {contestId:c.id},{status:"PartiallyCorrect",score:50,problemDataVersionId:8});
    await db.query("UPDATE submission_detail SET result=?",[image("first",50,0)]);
    const read = async ()=>(await new ContestScoreService(db).contestScores(c,[sl]))[0].score;
    assert.equal(await backfillContestScores(db,true),false);
    assert.equal(await read(),50);
    const id=ids[1];
    for (const [taskId,a,b] of [["second",0,50],["third",50,0],["fourth",0,50]]) {
      // No score projection knowledge, no change to the status, pin or total.
      await db.query("UPDATE submission_detail SET result=? WHERE submissionId=?",[image(taskId,a,b),id]);
      const [old] = await db.query("SELECT scoreInvalidatedAt FROM submission_detail WHERE submissionId=?",[id]);
      assert.ok(old.scoreInvalidatedAt);
      assert.equal(await read(),50+b);
      assert.equal(await backfillContestScores(db,true),false);
      assert.equal((await m.findOneByOrFail(Projection,{submissionId:id})).taskId,taskId);
      const [fresh]=await db.query("SELECT scoreInvalidatedAt FROM submission_detail WHERE submissionId=?",[id]);
      assert.equal(fresh.scoreInvalidatedAt,null);
      assert.equal(await read(),50+b);
    }
  });

  await t.test("large publication checkpoints, immediate effective histories and recovery after copy loss",async scenario=>{
    candidateFlag(scenario,"1");
    const { ContestGradeReleaseEntity:Release,ContestGradeDeltaEntity:Delta }=require("./contest-publication.entity.ts");
    const { SubmissionSubtaskScoreEntity:Projection }=require("../submission/contest-score-projection.entity.ts");
    const c=await createContest(),p=await createProblem(),sl=await slot(c,p);
    const ids=await seed(c,p,sl,19);
    const {batch}=await startCandidate(a,c),request={id:c.id,batchId:batch.id};
    for(let i=0;i<ids.length;i+=8) {
      await tick(service,batch.id);
      for(let j=i;j<Math.min(ids.length,i+8);j++) await finish();
    }
    await tick(service,batch.id);
    const {candidate}=await controller.rejudgeCandidate(a,request);
    const approved={...request,digest:candidate.digest,confirm:true};
    const scores=Object.assign(new ContestScoreService(db),{scoreRevisions:revisions});
    const raw=Object.assign(Object.create(SubmissionService.prototype),{connection:db});
    const check=async (expected,history)=>{
      const board=await scores.contestScores(c,[sl]);
      assert.equal(board[0].score,expected);
      for(const index of [0,18]) {
        const view=await raw.contestGradeSnapshot(await m.findOneByOrFail(Submission,{id:ids[index]}));
        assert.deepEqual([view.submission.score,view.detail.result.score,view.history.map(x=>x.score)],[expected,expected,history]);
      }
    };
    await check(0,[]);
    await controller.applyRejudge(a,approved);
    assert.equal(await m.count(Delta),ids.length);
    assert.equal(await m.count(History),0);
    await check(100,[0]);
    const original=judging.publishContestResult;
    const stop=scenario.mock.method(judging,"publishContestResult",async function(...args){
      await original.apply(this,args);
      throw Error("interrupted materialization");
    });
    try {await assert.rejects(service.recover(),/interrupted materialization/);} finally {stop.mock.restore();}
    assert.equal((await m.findOneByOrFail(Release,{contestId:c.id})).lastId,0);
    assert.equal(await m.count(History),0);
    await check(100,[0]);
    await coordinator().recover();
    assert.equal(await m.count(History),16);
    assert.equal(await m.count(Projection),16);
    const uncopied = await m.findOneByOrFail(Submission,{id:ids[17]});
    Object.assign(raw, {submissionJudgingService:judging,submissionRepository:db.getRepository(Submission),
      submissionDetailRepository:db.getRepository(Detail),statisticsOutboxService:outbox});
    for (const change of [()=>raw.deleteSubmission(uncopied),()=>judging.cancelSubmission(uncopied),
      ()=>judging.rejudgeSubmission(uncopied,a),()=>raw.fakeSubmission(uncopied,a.id),
      ()=>new ContestService(db,access,scores,null,raw).delete(a,c.id)]) {
      await assert.rejects(change(),e=>e.getStatus()===409);
    }
    assert.equal(await m.count(Submission),ids.length);
    assert.equal(await m.count(History),16);
    assert.equal(await raw.setSubmissionPublic(uncopied,true),true);
    await check(100,[0]);
    await service.recover();
    const copied=await m.findOneByOrFail(Submission,{id:uncopied.id});
    assert.deepEqual([copied.isPublic,copied.score],[true,100]);
    assert.equal(await m.count(Release),0);
    await check(100,[0]);
    await controller.revertRejudge(a,request);
    await check(0,[100,0]);
    await service.recover();await service.recover();
    assert.equal(await m.count(History),2*ids.length);
    await check(0,[100,0]);
  });

  await t.test("review, interrupted publication, concurrent managers and audited rollback",async scenario=>{
    await db.query("ALTER TABLE contest_rejudge_candidate_result MODIFY judged longtext CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NULL");
    candidateFlag(scenario,"0");
    const c=await createContest(),p=await createProblem(),sl=await slot(c,p);
    const [first,second,moderated]=await seed(c,p,sl,3);
    await m.update(Submission,moderated,{status:"Fake"});
    const op=randomUUID();
    assert.equal((await controller.rejudgeBatches(a,{id:c.id})).candidateMode,false);
    await assert.rejects(startCandidate(a,c,op),expectedCode("CANDIDATE_MODE_DISABLED"));
    assert.equal(await m.count(Batch),0);
    process.env.LLMOJ_CONTEST_REJUDGE_CANDIDATES="1";
    const {batch}=await startCandidate(a,c,op), request={id:c.id,batchId:batch.id};
    assert.equal(batch.mode,"candidate");
    assert.match((await m.findOneByOrFail(Candidate,{batchId:batch.id})).baseline, /^[0-9a-f]{64}$/);
    assert.equal((await startCandidate(b,c,op)).batch.id,batch.id);
    await assert.rejects(controller.startRejudge(b,{id:c.id,operationId:op}),expectedCode("REJUDGE_OPERATION_MISMATCH"));
    await assert.rejects(controller.rejudgeCandidate(player,request),e=>e.getStatus()===403);
    const original=await m.find(Detail,{order:{submissionId:"ASC"}});
    const scores=new ContestScoreService(db);
    scores.scoreRevisions=revisions;
    const official=()=>scores.contestScores(c,[sl]);
    const old=await official();
    await tick(service,batch.id);
    assert.equal(await m.countBy(Submission,{status:"Pending"}),0);
    const claimed=await finish();
    assert.equal(claimed.task.priorityType,3);
    const partial=await controller.rejudgeCandidate(a,request);
    assert.deepEqual(partial.candidate.counts,{total:2,judged:1,changed:1});
    await assert.rejects(controller.applyRejudge(b,{...request,digest:partial.candidate.digest,confirm:true}),expectedCode("CANDIDATE_INCOMPLETE"));
    await finish(); await tick(service,batch.id);
    const page=await controller.rejudgeCandidate(a,request);
    assert.equal(page.candidate.state,"ready");
    assert.equal(page.changes.length,2);
    assert.deepEqual(page.changes[0],{submissionId:first,problemId:p.id,submitterId:player.id,submitterName:"player",
      before:{status:"WrongAnswer",score:0},after:{status:"Accepted",score:100}});
    assert.deepEqual(page.rankChanges[0],{userId:player.id,username:"player",before:{rank:1,score:0},after:{rank:1,score:100},virtual:false});
    assert.deepEqual(await official(),old);
    assert.deepEqual(await m.find(Detail,{order:{submissionId:"ASC"}}),original);
    assert.equal(await m.count(History),0);
    const approved={...request,digest:page.candidate.digest,confirm:true};
    await assert.rejects(controller.applyRejudge(a,{...approved,digest:partial.candidate.digest}),expectedCode("CANDIDATE_DIGEST_MISMATCH"));
    await assert.rejects(controller.applyRejudge(a,{...approved,confirm:false}),e=>e.getStatus()===400);
    const publish=judging.publishContestResult;
    const crash=scenario.mock.method(judging,"publishContestResult",async function(manager,s,...args) {
      await publish.call(this,manager,s,...args);
      if(s.id===second) throw new Error("simulated process loss before commit");
    });
    try { await assert.rejects(controller.applyRejudge(a,approved),/simulated process loss/); } finally { crash.mock.restore(); }
    assert.equal(await m.countBy(Submission,{status:"Accepted"}),0);
    assert.equal(await m.count(History),0);
    assert.equal(await m.countBy(Audit,{action:"contest.rejudge.apply"}),0);
    assert.equal(await revisions.revision(c.id),"0");
    const decisions=await Promise.all([a,b].map(u=>controller.applyRejudge(u,approved)));
    const winners=decisions.filter(r=>!r.error), losers=decisions.filter(r=>r.error);
    assert.equal(winners.length,1); assert.equal(losers.length,1);
    assert.equal(losers[0].error,"CANDIDATE_FINISHED");
    assert.deepEqual(losers[0].candidate,winners[0].candidate);
    assert.equal((await official())[0].score,100,"publication revision works even if Redis didn't change");
    assert.equal(await revisions.revision(c.id),"2");
    assert.equal(await m.countBy(Submission,{status:"Accepted"}),2);
    assert.equal(await m.countBy(Submission,{status:"Fake"}),1);
    const published=await m.findOneByOrFail(Candidate,{batchId:batch.id});
    assert.match(published.published, /^v2:contest-revisions:[A-Za-z0-9_-]{43}$/);
    const audit=await m.findOneByOrFail(Audit,{id:published.revision});
    assert.equal(audit.action,"contest.rejudge.apply");
    assert.equal(audit.details.digest,approved.digest);
    assert.equal(await m.countBy(History,{status:"WrongAnswer",replacedBy:audit.userId}),2);
    await revisions.compact();
    assert.equal(await m.countBy(ContestScoreChangeEntity,{contestId:c.id}),0);
    assert.equal(await revisions.revision(c.id),"2");
    assert.equal((await controller.revertRejudge(b,request)).candidate.state,"reverted");
    assert.equal(await revisions.revision(c.id),"4");
    assert.equal(await m.countBy(History,{status:"Accepted",replacedBy:b.id}),2);
    assert.deepEqual(await m.find(Detail,{order:{submissionId:"ASC"}}),original);
    assert.deepEqual(await official(),old);
    const finished=await controller.discardRejudge(b,request);
    assert.equal(finished.error,"CANDIDATE_FINISHED"); assert.equal(finished.candidate.state,"reverted");
    await m.update(Batch,batch.id,{finishedAt:new Date(Date.now()-31*86400000)});
    await service.cleanup();
    assert.equal(await m.count(CandidateResult),0); assert.equal(await m.count(Candidate),0);
    assert.equal(await m.count(History),4); assert.equal(await m.countBy(Audit,{action:"contest.rejudge.revert"}),1);
  });

  for (const changed of ["selection","data","moderation","same score completion","restored grade"]) {
    await t.test("candidate staleness after changed "+changed,async scenario=>{
      candidateFlag(scenario,"1");
      const c=await createContest(),p=await createProblem(),sl=await slot(c,p),[id]=await seed(c,p,sl,1);
      const {batch}=await startCandidate(a,c),req={id:c.id,batchId:batch.id};
      await tick(service,batch.id);await finish();await tick(service,batch.id);
      const {candidate}=await controller.rejudgeCandidate(a,req);
      if(changed==="selection") await seed(c,p,sl,1);
      if(changed==="data") await m.update(Info,p.id,{judgeInfo:{timeLimit:2000,subtasks:[{testcases:[{}]}]}});
      if(changed==="moderation") await m.update(Submission,id,{status:"Hacked",score:0});
      if(changed==="restored grade") {
        const initial=await m.findOneByOrFail(Submission,{id});
        for (const status of ["Fake",initial.status]) await db.transaction(async manager=>{
          await manager.update(Submission,id,{status});
          await outbox.record(manager,initial,{...initial,status});
        });
      }
      if(changed==="same score completion") await m.update(Detail,id,{result:{...verdict,status:"WrongAnswer",score:0,
        completion:{judgedAt:new Date().toISOString(),taskId:randomUUID(),judgeMachineId:3}}});
      assert.equal((await controller.rejudgeCandidate(b,req)).candidate.state,"stale");
      await assert.rejects(controller.applyRejudge(b,{...req,confirm:true,digest:candidate.digest}),expectedCode("CANDIDATE_STALE"));
      assert.equal((await m.findOneByOrFail(Candidate,{batchId:batch.id})).phase,"stale");
      assert.equal(await m.count(History),0);
      assert.equal((await controller.discardRejudge(a,req)).candidate.state,"discarded");
    });
  }

  await t.test("reads straddling a publication expose one verdict, detail and history revision on both official HTTP routes",async scenario=>{
    candidateFlag(scenario,"1");
    const c=await createContest(),p=await createProblem(),sl=await slot(c,p),[id]=await seed(c,p,sl,1);
    const image=(status,score)=>({...verdict,status,score,subtasks:[{score,fullScore:100,testcases:[]}]});
    await m.update(Detail,id,{result:image("WrongAnswer",0)});
    const {batch}=await startCandidate(a,c),req={id:c.id,batchId:batch.id};
    await tick(service,batch.id);
    const leased=await queue.claim(judge,["Submission"]);
    assert.equal(await queue.onTaskProgress(leased.task,{...judge,fence:leased.fence},judged(100)),true);
    const {candidate}=await controller.rejudgeCandidate(a,req);

    const gradeService=Object.assign(Object.create(SubmissionService.prototype),{connection:db,
      submissionRepository:m.getRepository(Submission), submissionDetailRepository:m.getRepository(Detail),
      problemDataVersionService:versions,testDataRetentionService:{describeAvailability:async()=>new Map()}});
    const contestRoute=new ContestController(null,null,new ContestSubmissionService(db,access,null,null,gradeService,
      judging.submissionAccessService,judging,service),null,service);
    const rawRoute=Object.assign(Object.create(SubmissionController.prototype),{
      submissionService:gradeService,
      problemAccess:{userHasPermission:async actor=>actor.isAdmin, canReadTestData:async actor=>actor.isAdmin},
      problemService:{...problems,getProblemMeta:async()=>({id:p.id}),getProblemLocalizedTitle:async()=>"fixture"},
      userService:{findUserById:id=>m.findOneBy(User,{id}),getUserMeta:u=>({id:u.id})},
      userPrivilegeService:{userHasPrivilege:async()=>true,permissionDecision:async()=>true},
      submissionAccessService:judging.submissionAccessService
    });
    const read=()=>Promise.all([contestRoute.submission(a,{id:c.id,submissionId:id}),rawRoute.getSubmissionDetail(a,{submissionId:id,locale:"en_US"},{})]);
    const get=gradeService.getSubmissionDetail.bind(gradeService);
    // Each reader has loaded its summary. Let the independent writer commit before either reads the judge detail.
    let started=0, release, bothReaders;
    const entered=new Promise(resolve=>{bothReaders=resolve;}), gate=new Promise(resolve=>{release=resolve;});
    const paused=scenario.mock.method(gradeService,"getSubmissionDetail",async(...args)=>{
      if(++started===2)bothReaders();
      await gate;
      return get(...args);
    });
    const before=read();
    let timer;
    try {
      await Promise.race([entered,before.then(()=>{throw new Error("detail reader did not reach the gate");}),
        new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error("detail readers did not enter in time")),10000);})]);
      await controller.applyRejudge(a,{...req,digest:candidate.digest,confirm:true});
    } finally {clearTimeout(timer);release();paused.mock.restore();}
    const [oldContest,oldRaw]=await before;
    assert.deepEqual([oldContest.submission.score,oldContest.subtasks[0].score],[0,0]);
    assert.deepEqual([oldRaw.meta.score,oldRaw.progress.subtasks[0].score,oldRaw.earlierResults.length],[0,0,0]);
    const [newContest,newRaw]=await read();
    assert.deepEqual([newContest.submission.score,newContest.subtasks[0].score],[100,100]);
    assert.deepEqual([newRaw.meta.score,newRaw.progress.subtasks[0].score,newRaw.earlierResults.map(r=>r.score)],[100,100,[0]]);
  });

  for (const rule of ["strictioi", "ioi"]) {
    await t.test(rule + " export authorizes and scores one snapshot across an extension and weight edit", async () => {
      const { ContestProblemService } = require("./contest-problem.service.ts");
      const c = await createContest(), p = await createProblem(), sl = await slot(c, p);
      await m.update(Contest, c.id, { rule });
      await m.update(Slot, sl.id, { title: "Original" });
      const [first, late] = await seed(c, p, sl, 2);
      await m.update(Submission, first, { status: "PartiallyCorrect", score: 35 });
      await m.update(Submission, late, { submitTime: new Date(+c.endTime + 10000), status: "Accepted", score: 100 });
      const scores = Object.assign(new ContestScoreService(db), { scoreRevisions: revisions });
      const problems = new ContestProblemService(db);
      const list = problems.problemList.bind(problems);
      let edited = false;
      problems.problemList = async (...args) => {
        if (!edited) {
          edited = true;
          await db.transaction("READ COMMITTED", async other => {
            await other.update(Contest, c.id, { endTime: new Date(+c.endTime + 60000) });
            await other.update(Slot, sl.id, { title: "Changed", weight: 2 });
            await other.update(User, player.id, { username: "renamed" });
            await other.update(User, a.id, { isAdmin: false });
            await other.insert(Rule, { userId: a.id, permission: "ExportContest", allowed: false });
            await other.update(Submission, first, { score: 45 });
            await revisions.noteChange(other, c.id, false);
          });
        }
        return list(...args);
      };
      const contests = new ContestService(db, access, scores, problems);
      const before = await contests.export(a, c.id);
      assert.match(before.csv, /Original/);
      assert.match(before.csv, /1,"player",35,\d+,35/);
      await assert.rejects(contests.export(a, c.id), error => error.getStatus() === 403);
      const after = await contests.export(b, c.id);
      assert.match(after.csv, /Changed/);
      assert.match(after.csv, /1,"renamed",200,\d+,100/);
    });
  }

  await t.test("a half point survives candidate review, publication, CSV, virtual scoring and revert", async scenario => {
    candidateFlag(scenario, "1");
    const c = await createContest(), p = await createProblem(), sl = await slot(c, p);
    await m.update(Contest, c.id, {rule: "strictioi"});
    c.rule = "strictioi";
    await m.update(Info, p.id, {judgeInfo: {timeLimit: 1000, subtasks: [{testcases: [{points: 100}]}]}});
    const [id] = await seed(c, p, sl, 1);
    const old = {...verdict, status: "PartiallyCorrect", score: 15,
      subtasks: [{fullScore: 100, score: 14.5, testcases: [{testcaseHash: "one"}]}],
      testcaseResult: {one: {status: "PartiallyCorrect", score: 14.5}}};
    await db.transaction("READ COMMITTED", async tx => {
      await tx.update(Submission, id, {status: old.status, score: old.score});
      await tx.update(Detail, id, {result: old});
      await revisions.noteChange(tx, c.id);
    });
    const scores = Object.assign(new ContestScoreService(db), {scoreRevisions: revisions});
    const contests = new ContestService(db, access, scores, {problemList: async () => [{...sl,title:"A"}]});
    const check = async value => {
      assert.equal((await contests.ranklist(a,c.id)).rows[0].score, value);
      assert.ok((await contests.export(a,c.id)).csv.includes(`1,"player",${value},0,${value}`));
      assert.equal((await scores.virtualScores(c,[sl]))[0].score, value);
    };
    await check(14);
    const {batch} = await startCandidate(a,c), req = {id:c.id,batchId:batch.id};
    assert.match((await m.findOneByOrFail(Candidate, {batchId:batch.id})).baseline,
      /^v2:contest-revisions:[A-Za-z0-9_-]{43}$/);
    await tick(service,batch.id);
    const lease = await queue.claim(judge,["Submission"]);
    const report = () => queue.onTaskProgress(lease.task, {...judge,fence:lease.fence}, structuredClone(old));
    assert.ok(await report());
    assert.ok(await report(), "the original wire hash is acknowledged on retry");
    await tick(service,batch.id);
    const page = await controller.rejudgeCandidate(a,req);
    assert.deepEqual(page.rankChanges.map(row => [row.before.score,row.after.score]), [[14,15]]);
    await check(14);
    await controller.applyRejudge(a,{...req,digest:page.candidate.digest,confirm:true});
    await check(15);
    assert.equal((await m.findOneByOrFail(Detail, {submissionId:id})).result.completion.scoring.version, 1);
    await controller.revertRejudge(a,req);
    await check(14);
    assert.deepEqual((await m.findOneByOrFail(Detail, {submissionId:id})).result, old);
  });

  await t.test("Strict IOI jury preview and its stale check share the same baseline", async scenario => {
    candidateFlag(scenario, "1");
    const c = await createContest(), p = await createProblem(), other = await createProblem();
    await m.update(Contest, c.id, { rule: "strictioi" });
    await seed(c, p, await slot(c, p), 1);
    const [otherId] = await seed(c, other, await slot(c, other), 1);
    const { batch } = await controller.startRejudge(a, {
      id: c.id, problemIds: [p.id], operationId: randomUUID(), mode: "candidate"
    });
    await tick(service, batch.id);
    await finish();
    await tick(service, batch.id);
    const request = { id: c.id, batchId: batch.id };
    const changes = service.candidates.changes.bind(service.candidates);
    const pause = scenario.mock.method(service.candidates, "changes", async (...args) => {
      await controller.rejudge(b, { id: c.id, submissionId: otherId });
      await finish();
      return changes(...args);
    });
    let before;
    try { before = await controller.rejudgeCandidate(a, request); } finally { pause.mock.restore(); }
    assert.equal(before.candidate.state, "ready");
    assert.deepEqual(before.rankChanges.map(row => [row.before.score, row.after.score]), [[0, 100]]);
    const after = await controller.rejudgeCandidate(a, request);
    assert.equal(after.candidate.state, "stale");
    assert.deepEqual(after.rankChanges.map(row => [row.before.score, row.after.score]), [[100, 200]]);
    await assert.rejects(controller.applyRejudge(a, { ...request, digest: before.candidate.digest, confirm: true }),
      expectedCode("CANDIDATE_STALE"));
  });

  await t.test("Strict IOI reviews changed subtask combinations at the same score; a later official change blocks rollback",async scenario=>{
    candidateFlag(scenario,"1");
    const c=await createContest(),p=await createProblem(2),sl=await slot(c,p),ids=await seed(c,p,sl,2);
    await m.update(Contest,c.id,{rule:"strictioi"});
    const previous = judged(50,0);
    for(const id of ids) {
      await m.update(Submission,id,{status:previous.status,score:previous.score});
      await m.update(Detail,id,{result:previous});
    }
    const {batch}=await startCandidate(a,c),req={id:c.id,batchId:batch.id};
    await tick(service,batch.id);
    for(const scores of [[0,50],[50,0]]) {
      const lease=await queue.claim(judge,["Submission"]);
      assert.equal(await queue.onTaskProgress(lease.task,{...judge,fence:lease.fence},judged(...scores)),true);
    }
    const page=await controller.rejudgeCandidate(a,req);
    assert.deepEqual(page.candidate.counts,{total:2,judged:2,changed:0});
    assert.deepEqual(page.changes,[]);
    assert.deepEqual(page.rankChanges.map(r=>[r.before.score,r.after.score]),[[50,100]]);
    await controller.applyRejudge(a,{...req,digest:page.candidate.digest,confirm:true});
    await m.update(Submission,ids[1],{status:"Fake",score:0});
    await assert.rejects(controller.revertRejudge(b,req),expectedCode("CANDIDATE_STALE"));
    assert.equal((await m.findOneByOrFail(Submission,{id:ids[1]})).status,"Fake");
    assert.equal(await m.countBy(Audit,{action:"contest.rejudge.revert"}),0);
    assert.equal(await m.count(History),2);
  });

  await t.test("private result fencing, submitted virtual run, scoreboard permission and discard",async scenario=>{
    candidateFlag(scenario,"1");
    const c=await createContest(),p=await createProblem(),sl=await slot(c,p);
    const virtual=await mkUser("virtual",false);
    const [one,two,three]=await seed(c,p,sl,3);
    const start=new Date(+c.endTime+60000),end=new Date(+start+3600000);
    await m.insert(Run,{contestId:c.id,userId:virtual.id,startTime:start,endTime:end,createdAt:start});
    await m.update(Submission,two,{submitterId:virtual.id,submitTime:new Date(+start+2000)});
    const {batch}=await startCandidate(a,c),req={id:c.id,batchId:batch.id};
    await tick(service,batch.id);
    await finish();await finish();
    const preview=await controller.rejudgeCandidate(a,req);
    assert.deepEqual(preview.rankChanges.map(r=>[r.username,r.virtual,r.after.score]),[["player",false,100],["virtual",true,100]]);
    const deny=scenario.mock.method(access,"scoreboard",async()=>"denied");
    try { assert.deepEqual((await controller.rejudgeCandidate(a,req)).rankChanges,[]); } finally { deny.mock.restore(); }
    const lease=await queue.claim(judge,["Submission"]);
    const taskId=lease.task.taskId;
    await controller.discardRejudge(b,req);
    assert.equal(await queue.onTaskProgress(lease.task,{...judge,fence:lease.fence},judged(100)),false);
    assert.equal((await m.findOneByOrFail(Job,{taskId})).state,"Canceled");
    assert.equal(await m.countBy(Submission,{status:"WrongAnswer"}),3);
    assert.equal(await m.count(History),0);
    assert.equal((await m.findOneByOrFail(CandidateResult,{batchId:batch.id,submissionId:three})).judged,null);
    await assert.rejects(controller.resumeRejudge(a,req),expectedCode("CANDIDATE_FINISHED"));
  });

});
