const {test}=require("node:test");
const assert=require("node:assert/strict");
const {bare}=require("../metrics/site-query-harness.cjs");
const {CreateOperationEntity}=require("./create-operation.entity.ts");
const {UserEntity}=require("../user/user.entity.ts");
const {DiscussionService}=require("../discussion/discussion.service.ts");
const {ContestService}=require("../contest/contest.service.ts");
const {AiJobCoordinator}=require("../ai/ai-job-coordinator.service.ts");
const {TeamService}=require("../team/team.service.ts");

const aiAdmission = {
  configuration: { config: async () => ({ llm: { type: "chat", model: "test", apiKey: crypto.randomUUID() } }) },
  privileges: { userHasPrivilege: async () => true, permissionDecision: async () => true },
  workflow: { canDiscuss: async () => true }
};

test("new discussions, replies, contests, teams and jobs recover their committed records only",async()=>{
  const owner={id:1,isAdmin:true},receipts=new Map(),records=new Map(),key=row=>row.action+":"+row.operationId;
  let id=0,visible=true,writes=0;
  const tx={
    findOne:async (entity,{where,lock})=>{
      assert.equal(lock.mode,"pessimistic_write");
      if(entity===UserEntity) return owner;
      assert.equal(entity,CreateOperationEntity);
      return receipts.get(key(where));
    },
    insert:async (entity,row)=>{
      assert.equal(entity,CreateOperationEntity);
      assert.ok(!receipts.has(key(row)));
      receipts.set(key(row),row);
    },
    findOneBy:async (_,where)=>records.get(where.id),
    create:(C,row)=>Object.assign(new C(),row),
    save:async (...args)=>{
      const row=args.at(-1);
      row.id??=++id;
      records.set(row.id,row);
      writes++;
      return row;
    },
    getRepository:()=>({
      findOne:async ({where})=>Array.from(records.values()).find(row=>row.clientOperationId===where.clientOperationId),
      findOneBy:async ({id})=>records.get(id),countBy:async()=>0,save:tx.save
    })
  };
  const db={transaction:async (...args)=>args.at(-1)(tx),getRepository:()=>({create:row=>row,countBy:async()=>0})};
  const community=bare(DiscussionService,{connection:db,configService:{config:{preference:{security:{discussionDefaultPublic:true,discussionReplyDefaultPublic:true}}}},
    userHasPermission:async()=>visible,authorizeTeamDiscussionWrite:async()=>{},lockDiscussionForReplyChange:async()=>{},
    updateSortTime:async()=>{},updateReplyCount:async()=>{}});
  const contests=bare(ContestService,{db,access:{requirePrivilege:async()=>{},get:async(_,id)=>({manager:visible,contest:records.get(id)})}});
  const teams=bare(TeamService,{db,privileges:{userHasPrivilege:async()=>true,permissionDecision:async()=>true},
    audit:{logInTransaction:async()=>{}},requireMember:async(_,id)=>({team:records.get(id)})});
  const jobs = bare(AiJobCoordinator, {
    ...aiAdmission,
    db,
    problemAccess: { userHasPermission: async () => visible, userHasCreateProblemPermission: async () => true }
  });
  const create={operationId:crypto.randomUUID(),expectedOwnerId:owner.id};
  const inputs=[
    [r=>community.createDiscussion(owner,r.title,r.content,null,undefined,undefined,undefined,r),{title:"post",content:"text"}],
    [r=>community.addReply(owner,{id:r.discussionId},r.content,r),{content:"reply",discussionId:1}],
    [r=>contests.save(owner,undefined,r),{title:"contest",rule:"ioi",languages:["cpp:c++17"],adminIds:[],startTime:"2026-01-01",endTime:"2026-01-02"}],
    [r=>teams.create(owner,r),{name:"work"}],
    [r=>jobs.enqueue(owner,r),{action:"import",markdown:"A test"}]
  ];
  for(const [index,[call,payload]] of inputs.entries()){
    const data={...create,...payload};
    const result=await call(data);
    const before=writes;
    assert.equal(receipts.size,index+1);
    assert.deepEqual(await call(data),result);
    await assert.rejects(call({...data,extra:1}),e=>e.getResponse().error==="OPERATION_CONFLICT");
    await assert.rejects(call({...data,expectedOwnerId:2}),e=>e.getResponse().error==="OPERATION_OWNER_CHANGED");
    if(index===4){
      assert.equal(result.clientOperationId,create.operationId);
      assert.equal(result.requestDigest,receipts.get("ai:"+create.operationId).digest);
      result.problemId=1;
      result.status="completed";
      assert.equal((await call(data)).id,result.id);
      visible=false;
      await assert.rejects(call(data),/PERMISSION_DENIED/);
      visible=true;
    }
    if(index<3){
      visible=false;
      await assert.rejects(call(data),e=>e.getStatus()===403);
      visible=true;
    }
    assert.equal(writes,before);
  }
});

test("lost import responses recover one job after draft creation only with current access", async t => {
  const { AiService } = require("../ai/ai.service.ts");
  const owner = { id: 34 };
  const problem = { id: 98 };
  for (const attached of [false, true]) await t.test(attached ? "installed attachment" : "text", async () => {
    let receipt, job, inserts = 0, grants = true, draft = problem, reviews = 0, audits = 0;
    const upload = attached ? require("../ai/ai-attachment.fixture.cjs").fixture(t, "Traditional", owner.id) : null;
    const configuration = upload?.svc.services.configuration ?? aiAdmission.configuration;
    const problemAccess = {
      userHasCreateProblemPermission: async () => true,
      userHasPermission: async (actor, resource, permission) => {
        assert.deepEqual([actor.id, resource.id, permission], [owner.id, problem.id, "Modify"]);
        return grants;
      }
    };
    const repository = {
      findOne: async ({ where, lock }) => {
        assert.equal(lock.mode, "pessimistic_write");
        assert.equal(where.ownerId, owner.id);
        return where.clientOperationId === job?.clientOperationId ? { id: job.id } : null;
      },
      countBy: async () => 0,
      save: async row => {
        inserts++;
        job = row;
        return row;
      },
      findOneBy: async ({ id, ownerId }) => job && id === job.id && ownerId === job.ownerId ? job : null
    };
    const tx = {
      getRepository: () => repository,
      findOneBy: async (entity, { id }) => {
        assert.equal(entity, require("../problem/problem.entity.ts").ProblemEntity);
        return id === problem.id ? draft : null;
      },
      findOne: async (entity, { where }) => {
        if (entity === UserEntity) return owner;
        assert.equal(entity, CreateOperationEntity);
        assert.equal(where.ownerId, owner.id);
        return receipt;
      },
      insert: async (entity, row) => {
        assert.equal(entity, CreateOperationEntity);
        assert.equal(receipt, undefined);
        receipt = row;
      }
    };
    const coordinator = bare(AiJobCoordinator, {
      db: { transaction: async (...args) => args.at(-1)(tx) },
      jobs: repository,
      ...aiAdmission,
      configuration,
      problemAccess,
      recordAiAudit: async () => { audits++; },
      wake() {}
    });
    const service = bare(AiService, {
      coordinator,
      workflow: { retryOptions: () => [], repairRoles: () => [] },
      configuration,
      problemAccess,
      files: attached && {
        ...upload.svc.files,
        holdAiUpload: async uuid => {
          assert.equal(uuid, upload.attachment.uuid);
          if (++reviews > 1) throw Error("staging upload expired");
          return {
            archive: crypto.randomUUID(),
            transfer: async manager => assert.equal(manager, tx),
            release: async () => {}
          };
        },
        registerSealedUpload: async ({ uuid }, manager) => {
          assert.equal(manager, tx);
          assert.deepEqual(upload.state.archives.get(uuid), upload.state.bytes);
        }
      }
    });
    const input = {
      action: "import",
      markdown: "A test",
      expectedOwnerId: owner.id,
      operationId: crypto.randomUUID(),
      ...(attached && { attachmentToken: upload.input.attachmentToken })
    };
    await service.start(owner, { ...input });
    job.problemId = problem.id;
    job.status = "running";
    job.state.attachmentInstalled = attached;
    if (attached) {
      assert.equal(upload.state.copies, 1);
      assert.ok(job.input.attachmentArchive);
      assert.ok(job.input.attachmentSelection.digest);
    }
    const replay = await service.start(owner, { ...input });
    assert.deepEqual([replay.job.id, replay.job.problemId, replay.job.status], [receipt.recordId, problem.id, "running"]);
    await assert.rejects(service.start(owner, { ...input, markdown: "other" }), e => e.getResponse().error === "OPERATION_CONFLICT");
    grants = false;
    await assert.rejects(service.start(owner, input), e => e.code === "PERMISSION_DENIED");
    grants = true;
    draft = null;
    await assert.rejects(service.start(owner, input), e => e.code === "NO_SUCH_PROBLEM");
    job = null;
    await assert.rejects(service.start(owner, input), e => e.code === "NO_SUCH_JOB");
    assert.deepEqual([inserts, audits, reviews], [1, 1, Number(attached)]);
  });
});
