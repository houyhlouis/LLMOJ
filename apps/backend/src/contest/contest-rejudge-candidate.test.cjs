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

test("delete checks the saved submission ID before removal and a missing row cannot stall the next copy", async () => {
  const { SubmissionService } = require("../submission/submission.service.ts");
  const { StatisticsOutboxService } = require("../submission/statistics-outbox.service.ts");
  const { copyReviewedGrades } = require("./contest-candidate-publication.ts");
  const release = { contestId: 5, batchId: 3, lastId: 16, action: "apply", activatedAt: new Date() };
  const rows = new Map([17,18].map(id=>[id,{id,contestId:5,submitterId:2}]));
  const writes = [];
  const manager = {
    connection:{hasMetadata:()=>true},
    async query(sql,args) {
      if(sql.includes("contest_grade_release")) {
        assert.deepEqual(args,[5,17,17]);
        return [{pending:1}];
      }
      assert.deepEqual(args,[3,16,16]);
      return [{submissionId:17},{submissionId:18}];
    },
    remove: async row=>{rows.delete(row.id);row.id=undefined;},
    getRepository:()=>({existsBy:async()=>false}),
    findOne:async (_,options)=>rows.get(options.where.id),
    findOneByOrFail:async (_,key)=>({judged:{score:key.submissionId}}),
    delete:async (_,id)=>writes.push(["drained",id])
  };
  const service = Object.assign(Object.create(SubmissionService.prototype),{
    submissionJudgingService:{lockSubmission:(row,_lock,work)=>work(row)},
    statisticsOutboxService:Object.assign(Object.create(StatisticsOutboxService.prototype),{
      contestScores:{noteChange:async()=>writes.push("revision")},apply:async()=>{}
    }),
    connection:{transaction:(_isolation,work)=>work(manager)},
    getSubmissionDetail:async()=>({}),submissionStatisticsService:{onSubmissionUpdated(){}}
  });
  await assert.rejects(service.deleteSubmission(rows.get(17)),e=>e.getStatus()===409);
  assert.equal(rows.get(17).id,17);
  assert.deepEqual(writes,[]);
  rows.delete(17); // A previous version already removed it after the first checkpoint.
  const judging={publishContestResult:async (_,row,image)=>writes.push([row.id,image.score])};
  assert.equal(await copyReviewedGrades(manager,judging,3,8,"apply",release),false);
  assert.deepEqual(writes,[[18,18],["drained",5]]);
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

function enableCandidates(t) {
  const previous=process.env.LLMOJ_CONTEST_REJUDGE_CANDIDATES;
  process.env.LLMOJ_CONTEST_REJUDGE_CANDIDATES="1";
  t.after(()=>{if(previous===undefined)delete process.env.LLMOJ_CONTEST_REJUDGE_CANDIDATES;
    else process.env.LLMOJ_CONTEST_REJUDGE_CANDIDATES=previous;});
}

function decisionFixture(t) {
  enableCandidates(t);
  const {ContestRejudgeService}=require("./contest-rejudge.service.ts");
  const batch={id:9,operationId:"review",contestId:7,selection:[2],pins:[{problemId:2,dataVersionId:5}]};
  const summary={state:"ready",digest:"approved",counts:{total:1,judged:1,changed:1}};
  const state={phase:"pending",token:1,audits:0,histories:0};
  const attempts={prepared:0,locked:0,authorized:0,owners:0};
  const service=Object.assign(Object.create(ContestRejudgeService.prototype),{
    db:{
      manager:{findOneBy:async entity=>entity===Candidate?{phase:state.phase}:batch},
      async transaction(level,work){
        assert.equal(level,"READ COMMITTED");
        assert.ok(attempts.locked);
        const pending={...state};
        const result=await work({
          pending,connection:{hasMetadata:()=>true},
          async query(sql) {
            if(sql.startsWith("SELECT token")) return [{token:pending.token}];
            if(sql.startsWith("DELETE FROM contest_grade_generation")) {pending.token=null;return;}
            assert.match(sql,/SELECT submissionId FROM contest_rejudge_candidate_result/);
            return [{submissionId:17}];
          },
          findOne:async entity=>entity===Candidate?{phase:pending.phase}:batch,
          findOneByOrFail:async()=>({judged:{status:"Accepted"}}),
          existsBy:async()=>false,
          update:async (entity,id,row)=>{if(entity===Candidate)pending.phase=row.phase;},
          save:async record=>{pending.phase=record.phase;}
        });
        Object.assign(state,pending);
        return result;
      }
    },
    async authorize(_id,_contest,tx){if(tx) attempts.authorized++;return {id:4};},
    candidates:{
      summary:async()=>summary,
      async authorized(_tx,_batch,owners,lock){
        assert.deepEqual(owners,[3]);assert.equal(lock,true);attempts.owners++;return true;
      }
    },
    async prepareDecision(){
      assert.equal(attempts.locked,0);
      attempts.prepared++;
      return {generation:state.token,owners:[3],after:id=>"result-"+id};
    },
    async audit(tx){return {identifiers:[{id:++tx.pending.audits}]};},
    judging:{
      async withPublicationLocks(_ids,commit){
        attempts.locked++;
        try {return await commit();} finally {attempts.locked--;}
      },
      async publishContestResult(tx){tx.pending.histories++;}
    }
  });
  return {service,state,attempts,apply:()=>service.decide({id:4},7,9,"apply",summary.digest,true)};
}

test("publication restarts the whole SQL decision on team lock conflicts, and commits only once",async t=>{
  const {service,state,attempts,apply}=decisionFixture(t);
  const audit=service.audit, conflicts=[{driverError:{errno:1213}},{errno:1205}];
  service.audit=async tx=>{
    const result=await audit(tx);
    if(conflicts.length) throw Object.assign(new Error("participant lock"),conflicts.shift());
    return result;
  };
  assert.equal((await apply()).candidate.state,"applied");
  assert.equal(attempts.authorized,3);
  assert.equal(attempts.owners,3);
  assert.deepEqual(state,{phase:"applied",token:null,audits:1,histories:1});
});

test("persistent team lock timeouts leave the review and all its grades untouched",async t=>{
  const {service,state,attempts,apply}=decisionFixture(t);
  const conflict=Object.assign(new Error("participant lock"),{driverError:{code:"ER_LOCK_WAIT_TIMEOUT"}});
  service.audit=async ()=>{
    assert.ok(attempts.authorized<=3);
    throw conflict;
  };
  await assert.rejects(apply(),error=>error===conflict);
  assert.equal(attempts.authorized,3);
  assert.deepEqual(state,{phase:"pending",token:1,audits:0,histories:0});
});

test("a changed generation after a description edit is compared again outside publication locks",async t=>{
  const {service,state,attempts,apply}=decisionFixture(t);
  const acquire=service.judging.withPublicationLocks;
  service.judging.withPublicationLocks=(ids,work)=>{
    if(attempts.prepared===1) state.token++;
    return acquire(ids,work);
  };
  assert.equal((await apply()).candidate.state,"applied");
  assert.equal(attempts.prepared,2);
  assert.deepEqual(state,{phase:"applied",token:null,audits:1,histories:1});
});

test("continuous token changes leave the review pending after bounded retries",async t=>{
  const {service,state,attempts,apply}=decisionFixture(t);
  const acquire=service.judging.withPublicationLocks;
  service.judging.withPublicationLocks=(ids,work)=>{
    assert.ok(++state.token<=5);
    return acquire(ids,work);
  };
  await assert.rejects(apply(),e=>e.getResponse?.().error==="CANDIDATE_STALE");
  assert.ok(attempts.prepared>1);
  assert.equal(state.phase,"pending");
  assert.equal(state.audits+state.histories,0);
});

test("a grade commit fences a prepared decision even when a subsequent reviewer registers again",async t=>{
  const {ContestRejudgeService}=require("./contest-rejudge.service.ts");
  const {ContestScoreRevisionService}=require("../submission/contest-score-revision.service.ts");
  const {observeGrades}=require("./contest-grade-generation.ts");
  const {ContestGradeGenerationEntity:Generation}=require("./contest-publication.entity.ts");
  enableCandidates(t);
  const db=new DatabaseSync(":memory:");
  t.after(()=>db.close());
  db.exec(`CREATE TABLE contest(id INTEGER PRIMARY KEY); INSERT INTO contest VALUES (7);
    CREATE TABLE contest_grade_generation(contestId INTEGER PRIMARY KEY,token TEXT);
    CREATE TABLE contest_score_change(contestId INTEGER,isVirtual INTEGER,submitterId INTEGER);`);
  const batch={id:9,operationId:"review",contestId:7,selection:[2],pins:[{problemId:2,dataVersionId:5}]};
  const record={batchId:9,phase:"pending",baseline:"original"};
  const summary={state:"ready",digest:"approved",counts:{total:1,judged:1,changed:1}};
  let locked=false;
  const manager={
    connection:{hasMetadata:entity=>entity===Generation},queryRunner:{isTransactionActive:true,data:{}},
    getRepository:()=>({metadata:{tableName:"contest_score_change",connection:{driver:{escape:x=>x}}}}),
    findOneBy:async entity=>entity===Generation?db.prepare("SELECT * FROM contest_grade_generation").get():
      entity===Candidate?{...record}:batch,
    findOne:async entity=>entity===Candidate?{...record}:batch,
    insert:async (entity,row)=>{
      assert.equal(entity,Generation);
      db.prepare("INSERT INTO contest_grade_generation VALUES (?,?)").run(row.contestId,row.token);
    },
    update:async (entity,id,row)=>{assert.equal(entity,Candidate);assert.equal(id,9);Object.assign(record,row);},
    query:async (sql,args)=>{
      if (sql.startsWith("SELECT token")) {
        assert.ok(locked);
        assert.match(sql,/FOR UPDATE$/);
      }
      return db.prepare(sql.replace(/ (FOR UPDATE|LOCK IN SHARE MODE)$/,"")).all(...args);
    }
  };
  const source={manager,transaction:async (_level,fn)=>fn(manager)};
  const service=Object.assign(Object.create(ContestRejudgeService.prototype),{
    db:source, authorize:async()=>({id:4}),
    candidates:{summary:async()=>{assert.equal(locked,false);return summary;}},
    async prepareDecision() {
      assert.equal(locked,false);
      if(db.prepare("SELECT COUNT(*) n FROM contest_score_change").get().n) return null;
      return {generation:await observeGrades(source,7),owners:[3]};
    },
    judging:{async withPublicationLocks(ids,commit) {
      assert.deepEqual(ids,[2]);
      if (!db.prepare("SELECT COUNT(*) n FROM contest_score_change").get().n) {
        const revision=new ContestScoreRevisionService(source);
        await revision.noteChange(manager,7,false,3);
        await observeGrades(source,7);
      }
      locked=true;
      try {return await commit();} finally {locked=false;}
    }}
  });
  await assert.rejects(service.decide({id:4},7,9,"apply",summary.digest,true),e=>e.getResponse?.().error==="CANDIDATE_STALE");
  assert.equal(record.phase,"stale");
  assert.equal(db.prepare("SELECT COUNT(*) n FROM contest_score_change").get().n,1);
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

test("candidate owners are authorized per bounded page including explicit team denial and archived invitations", async () => {
  const { candidateOwnerIds, candidateOwnersAllowed } = require("./contest-candidate-owners.ts");
  const keys = Array.from({length:601},(_,i)=>i+1);
  const attempts = [...keys,...keys].reverse().map((submitterId,i)=>({submitterId,submissionId:i+1}));
  const resource = {teamId:8,visibility:"invite",archived:false,invitedUserIds:[601]};
  const team = {id:8,ownerId:1,archived:false};
  let deny = false,blocked=false, missing=false;
  let idsReads=0,userReads=0,memberReads=0;
  const manager = {
    findOneBy:async()=>resource,
    findOne:async (entity,options)=>{
      assert.equal(options.lock.mode,"pessimistic_read");
      return entity.name==="TeamEntity"?team:resource;
    },
    async query(sql,args){
      if (sql.startsWith("SELECT r.submissionId")) {
        idsReads++;
        assert.match(sql,/r\.batchId=\? AND r\.submissionId>\? ORDER BY r\.submissionId LIMIT 512$/);
        assert.doesNotMatch(sql,/DISTINCT|FOR UPDATE|LOCK IN SHARE MODE/);
        return attempts.filter(k=>k.submissionId>args[1]).slice(0,512);
      }
      assert.match(sql,/LOCK IN SHARE MODE$/);
      userReads++;
      return args[0].filter(id=>!(missing&&id===601)).map(id=>({id,isAdmin:0,canView:Number(!deny||id!==601),canManage:0}));
    },
    async find(_entity,options){
      memberReads++;
      assert.equal(options.lock.mode,"pessimistic_read");
      return options.where.userId.value.map(userId=>({userId,status:userId===601?(blocked?"blocked":"former"):"member",permissions:[]}));
    }
  };
  const prepared=await candidateOwnerIds(manager,9);
  assert.deepEqual(prepared,keys);
  const allowed=()=>candidateOwnersAllowed(manager,7,prepared,true);
  assert.equal(await allowed(),true);
  assert.deepEqual([idsReads,userReads,memberReads],[3,3,3]);
  deny=true;assert.equal(await allowed(),false);
  deny=false;blocked=true;assert.equal(await allowed(),false);
  blocked=false;resource.archived=true;assert.equal(await allowed(),false);
  resource.archived=false;missing=true;assert.equal(await allowed(),false);
  assert.equal(idsReads,3,"the locked checks consume the prepared set without rereading images");
});

test("prepared fingerprints stream both images before locking and match a completed physical copy", async () => {
  const {reviewBaseline}=require("./contest-review-baseline.ts");
  const {canonicalJson}=require("../problem/canonical-json.ts");
  const contest={rule:"ioi",ruleOptions:null,startTime:new Date(0),endTime:new Date(1000)};
  const values=Array.from({length:1010},(_,i)=>createHash("sha256").update(String(i)).digest("hex"));
  const applied=[...values];
  applied[516]="f".repeat(64);
  let copied=false,empty=false;
  const pages=[];
  const manager={
    findOneByOrFail:async()=>contest,
    find:async()=>[],
    getRepository:()=>({metadata:{connection:{driver:{escape:x=>x}},tableName:"counter"}}),
    async query(sql,args) {
      assert.doesNotMatch(sql,/FOR UPDATE|LOCK IN SHARE MODE/);
      if(sql.startsWith("SELECT MAX("))return [{revision:copied?23:null}];
      if(sql.startsWith("SELECT CAST("))return [{official:copied&&!empty?"1":"0",virtual:"0"}];
      if(sql.startsWith("SELECT COUNT(virtualRun.id)"))return [{runs:0}];
      const after=args.at(-1);
      pages.push(after);
      return (copied?applied:values).slice(after,after+512).map((signature,j)=>
        ({id:after+j+1,signature,applied:empty?signature:applied[after+j]}));
    }
  };
  const prepared=await reviewBaseline(manager,7,{batchId:9,total:1});
  assert.deepEqual(pages,[0,512]);
  const legacy=[null,"ioi",null,0,1000,[],[],values];
  assert.equal(prepared.baseline,createHash("sha256").update(canonicalJson(legacy)).digest("hex"));
  copied=true;
  const stored=await reviewBaseline(manager,7);
  assert.equal(prepared.after(23),stored.published);
  assert.notEqual(prepared.after(24),stored.published);
  applied[900]=values[5];
  assert.notEqual(prepared.after(23),(await reviewBaseline(manager,7)).published);
  empty=true;
  const noChanges=await reviewBaseline(manager,7,{batchId:10,total:0});
  assert.equal(noChanges.after(23),(await reviewBaseline(manager,7)).published);
});

test("private preparation resumes from committed deltas, keeps exact evidence and excludes diagnostics",async()=>{
  const { prepareDeltas }=require("./contest-candidate-publication.ts");
  const rows=new Map();
  let interrupted=true;
  let imageReads=0;
  const image=JSON.stringify({status:"Accepted",score:100,problemDataVersionId:13,result:{
    compile:{message:"private diagnostic"},testcaseResult:{a:{input:"private diagnostic"}},
    subtasks:[{score:100,fullScore:100}],completion:{taskId:"task",fence:7,scoring:{version:1,layout:"100",subtasks:[]}}
  }});
  const db={
    async query(sql,args){
      if(sql.startsWith("SELECT r.submissionId")) {
        assert.match(sql,/g.submissionId IS NULL/);
        return Array.from({length:33},(_,i)=>i+1).filter(id=>id>args[1]&&!rows.has(id)).slice(0,args[2]).map(submissionId=>({submissionId}));
      }
      imageReads++;
      return [{prior:image,judged:image}];
    },
    transaction:async (_level,write)=>write({upsert:async (_entity,values)=>{
      assert.ok(values.length<=16);
      if(rows.size===16 && interrupted) throw Error("interrupted preparation");
      for(const row of values) rows.set(row.submissionId,row);
    }})
  };
  await assert.rejects(prepareDeltas(db,42),/interrupted preparation/);
  assert.equal(rows.size,16);
  interrupted=false;
  imageReads=0;
  await prepareDeltas(db,42);
  assert.equal(rows.size,33);
  assert.equal(imageReads,17);
  const {judged}=rows.get(22);
  assert.deepEqual([judged.taskId,judged.fence,judged.problemDataVersionId,judged.grade.scoring.layout],["task",7,13,"100"]);
  assert.doesNotMatch(JSON.stringify(judged),/private diagnostic/);
});
