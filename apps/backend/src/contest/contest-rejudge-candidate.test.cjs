// Storage-free wire routing and SQLite projections of a private preview. The D1 MariaDB suite covers real
// selection, durable job fences, competing managers, history, cache publication, rollback and retention.
const assert = require("node:assert/strict");
const { createHash, randomUUID } = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");
const { test } = require("node:test");
require("../redis/register-typescript.cjs");
require("@nestjs/common").Logger.overrideLogger(false);

const { ContestRejudgeCandidates } = require("./contest-rejudge-candidate.ts");
const { ContestRejudgeCandidateEntity: Candidate, ContestRejudgeCandidateResultEntity: Result } = require("./contest-rejudge-candidate.entity.ts");
const { ContestRejudgeItemEntity: Item } = require("./contest-rejudge.entity.ts");
const { ContestScoreService } = require("./contest-score.service.ts");
const { shadowTaskId } = require("../submission/shadow-submission.ts");
const { SubmissionJudgingService } = require("../submission/submission-judging.service.ts");

const judgingFixture = () => Object.assign(Object.create(SubmissionJudgingService.prototype), {
  problemTypeFactoryService: { type: () => ({
    getTimeAndMemoryUsedFromFinishedSubmissionProgress: () => ({timeUsed: 7, memoryUsed: 19})
  }) }
});

test("a losing jury decision returns the winning state in the frontend action envelope", async () => {
  const { ContestRejudgeService } = require("./contest-rejudge.service.ts");
  const { ContestController } = require("./contest.controller.ts");
  const batch = { id: 2, contestId: 5, pins: [] };
  const candidate = { state: "applied", digest: "f".repeat(64), counts: { total: 1, judged: 1, changed: 1 } };
  const manager = {
    findOneBy: async () => batch,
    existsBy: async () => true,
    findOne: async entity => entity === Candidate ? { phase: "applied" } : batch
  };
  const service = Object.assign(Object.create(ContestRejudgeService.prototype), {
    db: { manager, transaction: (_level, work) => work(manager) },
    authorize: async () => ({ id: 8 }),
    candidates: { summary: async () => candidate }
  });
  const controller = new ContestController(null, null, null, null, service);
  assert.deepEqual(await controller.discardRejudge({ id: 8 }, { id: 5, batchId: 2 }), {
    error: "CANDIDATE_FINISHED", candidate
  });
});

test("private UUIDs route preparation, progress, failure and reconciliation only to their registered owner", async () => {
  const judging = judgingFixture(), calls = [];
  judging.registerShadowHandler("1234abcd", {
    prepare: async (id, p) => ({ id, p }),
    progress: async (...args) => (calls.push(["progress", ...args]), true),
    failed: async (...args) => calls.push(["failure", ...args]),
    active: async () => [{taskId: "private", priority: 3}]
  });
  const taskId = shadowTaskId("1234abcd");
  assert.match(taskId, /^1234abcd-[a-f0-9]{4}-8[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  assert.notEqual(shadowTaskId("1234abcd"), taskId);
  assert.throws(() => shadowTaskId("Submission"));
  const lease = {confirm: async () => true}, verdict = {progressType:"Finished"};
  assert.deepEqual(await judging.getTaskToBeSentToJudgeByTaskId(taskId, 3), {id:taskId,p:3});
  assert.equal(await judging.onTaskProgress(taskId,verdict,lease),true);
  await judging.onTaskFailed(taskId,"late failure");
  assert.deepEqual(calls,[["progress",taskId,verdict,lease],["failure",taskId,"late failure"]]);
  const qb = { select: () => qb, where: () => qb, getRawMany: async () => [{id:8,taskId:"official"}] };
  judging.submissionRepository = {createQueryBuilder: () => qb};
  assert.deepEqual((await judging.listActiveTasks()).map(r=>r.taskId),["official","private"]);
  // Even an official UUID beginning with a registered prefix must still use the ordinary owner.
  let lookedUp = "";
  judging.findSubmissionByTaskId = async id => {lookedUp=id; return null;};
  const officialId = "1234abcd" + randomUUID().slice(8);
  assert.equal(await judging.getTaskToBeSentToJudgeByTaskId(officialId,1),null);
  assert.equal(lookedUp,officialId);
});

test("a fenced private completion commits only its own result and the durable item; interruption rolls both back",async () => {
  const judging=judgingFixture(), taskId=shadowTaskId("ca5e4a11");
  let state={phase:"pending",fence:3,job:"Leased",item:"dispatched",judged:null};
  let interrupt=false;
  const managerFor = value => {
    const qb={
      innerJoin:()=>qb,where:()=>qb,
      getOne:async()=>value.phase==="pending" && value.item==="dispatched" ?
        {batchId:2,submissionId:9,problemId:5,dataVersionId:11,taskId}:null
    };
    return {
      state:value,
      createQueryBuilder:()=>qb,
      findOne:async table=>(assert.equal(table,Candidate),{phase:value.phase}),
      findOneBy:async()=>({id:11,problemType:"Traditional"}),
      update:async (table,ids,changes)=>{
        assert.deepEqual(ids,{batchId:2,submissionId:9});
        if(table===Result) {value.judged=changes.judged;return {affected:1};}
        assert.equal(table,Item);
        if(interrupt) throw new Error("before item commit");
        value.item=changes.status;
      }
    };
  };
  const db={
    get manager(){return managerFor(state);},
    async transaction(level,callback){
      const draft=structuredClone(state);
      const result=await callback(managerFor(draft));
      state=draft;
      return result;
    }
  };
  new ContestRejudgeCandidates(db,judging);
  const lease=fence=>({judgeClientId:7,judgeRuntimeId:8,confirm:async tx=>{
    if(tx.state.fence!==fence)return false;
    tx.state.job="Finished";
    return true;
  }});
  const grade={progressType:"Finished",status:"Accepted",score:100,totalOccupiedTime:3};
  const initial=structuredClone(state);
  assert.equal(await judging.onTaskProgress(taskId,{progressType:"Compiling"}),true);
  assert.equal(await judging.onTaskProgress(taskId,grade,lease(2)),false);
  assert.deepEqual(state,initial);
  interrupt=true;
  await assert.rejects(judging.onTaskProgress(taskId,grade,lease(3)),/before item commit/);
  assert.deepEqual(state,initial);
  interrupt=false;
  assert.equal(await judging.onTaskProgress(taskId,grade,lease(3)),true);
  assert.equal(state.job,"Finished");
  assert.equal(state.item,"done");
  assert.equal(state.judged.problemDataVersionId,11);
  assert.equal(state.judged.judgeRuntimeId,8);
  assert.equal(state.judged.timeUsed,7);
  assert.equal(state.judged.result.completion.taskId,taskId);
  assert.equal(state.judged.result.completion.judgeMachineId,7);
  assert.equal(await judging.onTaskProgress(taskId,grade,lease(3)),false);
});

test("review digest covers grade evidence and the baseline; previews paginate changes and use the official and virtual windows", async t=>{
  const db=new DatabaseSync(":memory:");
  t.after(()=>db.close());
  // SQLite supports the same JSON path reads. Translate MariaDB's null-safe equality operator.
  db.function("SHA2",(value,_bits)=>value===null?null:createHash("sha256").update(value).digest("hex"));
  db.function("IF",(condition,yes,no)=>condition?yes:no);
  db.function("JSON_VALUE",(value,path)=>value===null?null:(JSON.parse(value)[path.slice(2)]??null));
  db.exec(`
    CREATE TABLE user(id INTEGER PRIMARY KEY,username TEXT);
    INSERT INTO user VALUES(1,'live'),(2,'virtual'),(3,'unscored');
    CREATE TABLE contest_rejudge_item(batchId INTEGER,submissionId INTEGER,problemId INTEGER,submitterId INTEGER);
    CREATE TABLE contest_rejudge_candidate_result(batchId INTEGER,submissionId INTEGER,prior TEXT,judged TEXT);
    CREATE TABLE submission(id INTEGER,submitterId INTEGER,contestId INTEGER,contestProblemId INTEGER,
      submitTime INTEGER,status TEXT,score INTEGER,problemDataVersionId INTEGER);
    CREATE TABLE contest_virtual_participation(id INTEGER,userId INTEGER,contestId INTEGER,startTime INTEGER,endTime INTEGER);
    INSERT INTO contest_virtual_participation VALUES (7,2,99,2000,3000);
  `);
  const sub=db.prepare("INSERT INTO submission VALUES (?,?,99,42,?,'WrongAnswer',0,1)");
  const item=db.prepare("INSERT INTO contest_rejudge_item VALUES(5,?,112,?)");
  const image=db.prepare("INSERT INTO contest_rejudge_candidate_result VALUES(5,?,?,?)");
  const prior=JSON.stringify({status:"WrongAnswer",score:0,problemDataVersionId:1});
  const judged=JSON.stringify({status:"Accepted",score:100,problemDataVersionId:2,result:{systemMessage:"jury evidence"}});
  // The end of either scoring window is exclusive; the jury still reviews these selected submissions.
  for(const [id,owner,time] of [[1,1,10],[2,2,2010],[3,3,1000],[4,2,3000]]){
    sub.run(id,owner,time);item.run(id,owner);image.run(id,prior,id===4?null:judged);
  }
  const manager={
    async query(sql,args){return db.prepare(sql.replaceAll("<=>"," IS ").replaceAll("AS BINARY","AS BLOB")).all(...args.map(a=>a instanceof Date?+a:a));},
    async findBy(){return [{id:42,weight:1}];}
  };
  const service=new ContestRejudgeCandidates({manager},judgingFixture());
  const batch={id:5,contestId:99,operationId:randomUUID(),selection:[112],pins:[{problemId:112,dataVersionId:2}]};
  const record={batchId:5,baseline:"snapshot",phase:"pending"};
  const before=await service.summary(manager,batch,record);
  assert.equal(before.state,"judging");
  assert.deepEqual(before.counts,{total:4,judged:3,changed:3});
  assert.notEqual(before.digest,(await service.summary(manager,batch,{...record,baseline:"another"})).digest);
  const changes=await service.changes(manager,5,1);
  assert.deepEqual(changes.map(r=>r.submissionId),[2,3]);
  assert.deepEqual(changes[0],{submissionId:2,problemId:112,submitterId:2,submitterName:"virtual",
    before:{status:"WrongAnswer",score:0},after:{status:"Accepted",score:100}});
  db.prepare("UPDATE contest_rejudge_candidate_result SET judged=? WHERE submissionId=4").run(prior);
  const ready=await service.summary(manager,batch,record);
  assert.equal(ready.state,"ready");
  assert.deepEqual(ready.counts,{total:4,judged:4,changed:3});
  db.prepare("UPDATE contest_rejudge_candidate_result SET judged=? WHERE submissionId=1").run(
    JSON.stringify({...JSON.parse(judged),result:{systemMessage:"different private judge log"}})
  );
  assert.notEqual(ready.digest,(await service.summary(manager,batch,record)).digest);
  const contest={id:99,rule:"ioi",startTime:new Date(0),endTime:new Date(1000)};
  const ranks=await ContestScoreService.candidateRanks(manager,contest,5);
  assert.deepEqual(ranks.map(r=>[r.username,r.virtual,r.before.score,r.after.score]),[
    ["live",false,0,100],["virtual",true,0,100]
  ]);
  assert.deepEqual(db.prepare("SELECT DISTINCT status FROM submission").all().map(s=>s.status),["WrongAnswer"]);
  assert.ok(!JSON.stringify({changes,ranks}).includes("jury evidence"));
});
