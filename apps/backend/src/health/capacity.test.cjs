const {test}=require("node:test");
const assert=require("node:assert/strict");
const {DatabaseSync}=require("node:sqlite");
require("../metrics/site-query-harness.cjs");
const {AI_RUNNER_CAPABILITIES,AI_EXECUTION_PROTOCOL_VERSION,AI_QUALITY_POLICY_VERSION,AI_RECEIPT_VERSION}=require("@libreoj/judge-protocol");
const {CapacityService}=require("./capacity.service.ts");
const {CapacityController}=require("./capacity.controller.ts");
const {HealthService}=require("./health.service.ts");
const {JudgeClientService}=require("../judge/judge-client.service.ts");
const {JudgeGateway}=require("../judge/judge.gateway.ts");

test("readiness stays healthy without a suitable judge and a thousand author hints perform no reads",async t=>{
  const sql=new DatabaseSync(":memory:");
  t.after(()=>sql.close());
  sql.function("FIND_IN_SET",(needle,list)=>Number((list??"").split(",").includes(needle)));
  sql.function("IF",(v,x,y)=>v?x:y);
  sql.function("NOW",()=>1000);
  sql.function("GREATEST",Math.max);
  sql.function("TIMESTAMPDIFF",(_unit,a,b)=>b-a);
  sql.exec("CREATE TABLE judge_job (type,state,createdAt,availableAt,requirements)");
  const insert=sql.prepare("INSERT INTO judge_job VALUES(?,?,?,?,?)");
  for(const [state,created,available,arch] of [
    ["Queued",500,500,null],["Queued",700,700,null],["Queued",800,1000,null],
    ["Queued",100,1001,null],["Leased",50,700,null],["Failed",30,500,null],["Queued",200,500,"32"]
  ])insert.run("AiExecution",state,created,available,arch);
  let reads=0,fail=false;
  const db={getRepository:()=>({find:async options=>{
    assert.deepEqual(options,{select:["id"],where:{draining:false}});
    reads++;
    return Array.from({length:203},(_,id)=>({id}));
  }}),query:async(query,[roles])=>{
    reads++;
    if(fail)throw Error("private");
    return sql.prepare(query.replaceAll("NOW(3)","NOW()").replace("TIMESTAMPDIFF(SECOND,","TIMESTAMPDIFF('SECOND',").replace("IN (?)","IN ("+roles.map(()=>"?").join(",")+")")).all(...roles);
  }};
  const compatible={taskTypes:["Submission","AiExecution","Hack"],protocolVersion:AI_EXECUTION_PROTOCOL_VERSION,
    architectures:["64"],runtime:{arch:"arm64"},aiCapabilities:AI_RUNNER_CAPABILITIES,
    aiQualityPolicyVersions:[AI_QUALITY_POLICY_VERSION],aiReceiptVersions:[AI_RECEIPT_VERSION],
    consumerThreads:3,executionSlots:3,aiExecutionSlots:2};
  const fleet=[null,{...compatible,protocolVersion:8},{...compatible,aiCapabilities:{}},compatible,compatible];
  const service=new CapacityService(db,{fleetStates:JudgeClientService.prototype.fleetStates,
    judgeClientRepository:db.getRepository(),diagnosticStates:async ids=>{
    reads++;
    assert.ok(ids.length<=100);
    return ids.map(id=>({id,online:id<4,revoked:id===3,seenAt:Date.now(),capabilities:fleet[id]??null}));
  }});
  const controller=new CapacityController(service),admin={id:1,isAdmin:true},user={id:2},data={role:"AiExecution"};
  const ready=new HealthService({query:async()=>[]},{ping:async()=>"PONG"},{storageAvailable:async()=>true});
  assert.equal((await ready.ready()).status,"ready");
  assert.throws(()=>controller.status(user),e=>e.getStatus()===403);
  assert.throws(()=>controller.hint(null,data),e=>e.getStatus()===403);
  assert.equal(controller.status(admin).status,"unknown");
  await Promise.all([service.refresh(),service.refresh()]);
  assert.equal(reads,5);
  assert.equal(controller.hint(user,data).message,"At the moment no judge can run this kind of task.");
  assert.equal(controller.hint(user,{role:"SelfEvalPrepare"}).state,"unavailable");
  assert.equal(controller.hint(user,{role:"Submission",architecture:"32"}).state,"available");
  fleet[2]=compatible;
  await service.refresh();
  for(let i=0;i<1000;i++)assert.deepEqual(controller.hint(user,data),{state:"waiting",queued:3,message:"3 tasks of this kind are waiting."});
  assert.equal(reads,10);
  assert.equal(controller.hint(user,{...data,locale:"zh_CN"}).message,"目前有 3 个同类任务正在等待。");
  assert.equal(controller.hint(user,{...data,architecture:"32"}).state,"unavailable");
  const status=controller.status(admin),row=status.rows.find(r=>r.role===data.role&&r.architecture==="64");
  assert.equal(status.rows.length,10);
  assert.deepEqual(row,{role:"AiExecution",architecture:"64",requiredProtocol:AI_EXECUTION_PROTOCOL_VERSION,protocols:[AI_EXECUTION_PROTOCOL_VERSION],
    hosts:["arm64"],slots:2,compatibleJudges:1,queued:3,oldestEligibleAt:500,ageSeconds:500});
  assert.equal(status.rows.find(r=>r.role===data.role&&r.architecture==="32").queued,1);
  service.sample.checkedAt=new Date(0);
  assert.equal(controller.status(admin).status,"unknown");
  fail=true;
  await service.refresh();
  assert.equal(controller.hint(user,data).state,"unknown");
  assert.equal((await ready.ready()).status,"ready");
});

test("an offline registration needs no revocation record, but an online one does",async()=>{
  const live={id:1,online:true,seenAt:Date.now(),revoked:false,capabilities:null};
  const service=new CapacityService({query:async()=>[{role:"Submission",architecture:"64",queued:1,oldestEligibleAt:1,ageSeconds:2}]},
    {fleetStates:async()=>[live,{id:2,online:false,revoked:null,capabilities:null,seenAt:null}]});
  const controller=new CapacityController(service);
  await service.refresh();
  assert.equal(service.read()?.onlineJudges,1);
  assert.equal(controller.hint({id:4},{role:"Submission"}).message,"1 task of this kind is waiting.");
  assert.equal(controller.hint({id:4},{role:"Submission",locale:"zh_CN"}).message,"目前有 1 个同类任务正在等待。");
  live.revoked=null;
  await service.refresh();
  assert.equal(service.read(),null);
});

// The service builds atomic writes and pipelines. The lock integration suite executes the scripts in Redis.
function presenceRedis() {
  const store=new Map();
  const mset=(...pairs)=>{
    for(let i=0;i<pairs.length;i+=2)store.set(pairs[i],pairs[i+1]);
  };
  const redis={
    store,mset,
    get:key=>store.get(key)??null,
    set:(key,value)=>store.set(key,value),
    exists:key=>Number(store.has(key)),
    mget:(...keys)=>keys.map(redis.get),
    eval:(_script,n,...args)=>{
      const keys=args.slice(0,n),values=args.slice(n);
      if(values[0]===0)values.splice(0,2);
      if(store.get(keys[0])===values[0])mset(...keys.slice(1).flatMap((key,i)=>[key,values[i+1]]));
      return 0;
    },
    pipeline:()=>{
      const calls=[];
      const pipeline={exec:async()=>calls.map(call=>[null,call()])};
      for(const op of ["get","mget","exists","set","eval"])pipeline[op]=(...args)=>{
        calls.push(()=>redis[op](...args));
        return pipeline;
      };
      return pipeline;
    }
  };
  return redis;
}

test("the current socket alone can refresh presence and publish live capabilities",async t=>{
  let now=1700000000000;
  t.mock.method(Date,"now",()=>now);
  const redis=presenceRedis(),machine={id:7},never={id:8};
  const repository={find:async()=>[machine,never]};
  const judges=new JudgeClientService(repository,{}, {getClient:()=>redis});
  const gateway=Object.assign(Object.create(JudgeGateway.prototype),{judgeClientService:judges});
  const service=new CapacityService({getRepository:()=>repository,query:async()=>[]},judges);
  const snapshot=async()=>{await service.refresh();return service.read();};
  const caps={taskTypes:["AiExecution"],protocolVersion:AI_EXECUTION_PROTOCOL_VERSION,
    aiCapabilities:AI_RUNNER_CAPABILITIES,aiQualityPolicyVersions:[AI_QUALITY_POLICY_VERSION],
    aiReceiptVersions:[AI_RECEIPT_VERSION],consumerThreads:3,executionSlots:3,aiExecutionSlots:2};
  const connect=session=>judges.setJudgeClientOnlineSessionId(machine,session);
  const announce=session=>judges.updateJudgeClientCapabilities(machine,caps,session);
  const beat=sessionId=>judges.noteConnected([{id:machine.id,sessionId}]);
  await connect("old");
  await announce("old");
  const prior=new Map(redis.store);
  await connect("new");
  assert.equal((await judges.diagnosticStates([7]))[0].capabilities,null,"connect clears the previous announcement atomically");
  await announce("old");
  const legacy=await snapshot();
  assert.equal(legacy.onlineJudges,1);
  assert.equal(legacy.rows.find(r=>r.role==="Submission").compatibleJudges,1);
  assert.deepEqual(await gateway.availableAiCapabilities(),[]);
  const sessionKey="judge-client-session-id:7";
  const fresh=new Map(redis.store);
  for(const [key,value] of prior) if(key!==sessionKey&&key.includes("capabilities")) redis.set(key,value);
  assert.equal((await snapshot()).onlineJudges,0,"an announcement from another session is not a legacy judge");
  for(const [key,value] of fresh)redis.set(key,value);
  await announce("new");
  assert.equal((await snapshot()).rows.find(r=>r.role==="AiExecution").compatibleJudges,1);
  assert.equal((await gateway.availableAiCapabilities()).length,1);
  now+=50000;
  await beat("old");
  assert.equal((await snapshot()).onlineJudges,1);
  now+=11000;
  assert.equal(service.read(),null,"the cache cannot outlive the last presence");
  assert.equal((await snapshot()).onlineJudges,0);
  assert.equal(await judges.isJudgeClientOnline(machine),false);
  assert.deepEqual(await gateway.availableAiCapabilities(),[]);
  await beat("new");
  assert.equal((await snapshot()).onlineJudges,1);
  redis.set(sessionKey,"another");
  assert.equal((await snapshot()).onlineJudges,0);
  redis.set(sessionKey,"new");
  redis.set("judge-client-session-revoked:7","1");
  assert.equal((await snapshot()).onlineJudges,0);
  assert.deepEqual(await gateway.availableAiCapabilities(),[]);
  assert.ok(!JSON.stringify(await judges.diagnosticStates([7])).includes("new"));
});
