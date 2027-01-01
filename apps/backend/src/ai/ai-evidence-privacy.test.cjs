const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { generationFixture } = require("./ai-prompt-replay.fixture.cjs");
const protocol = require("@libreoj/judge-protocol");
const { AiEvidenceService, evidenceObject } = require("./ai-evidence.service.ts");
const { AiObservationEntity } = require("./ai-observation.entity.ts");
const { AiJobEntity } = require("./ai.entity.ts");
const { AiReplayService } = require("./ai-replay.service.ts");
const { AiJobViewService } = require("./ai-job-view.service.ts");
const { AiTestdataManifestService } = require("./ai-testdata-manifest.service.ts");
const { AiService } = require("./ai.service.ts");
const { AiError } = require("./ai.types.ts");
const { AiWorkflowService } = require("./ai-workflow.service.ts");
const { bindOrigin, routingFailure } = require("./ai-evidence-policy.ts");
const { failureContext } = require("./ai-repair.ts");
const { jobSummary, projectJob } = require("./ai-job-view.ts");
const { loadExclusions, replacementReceipt } = require("./ai-holdout.ts");
const { aiJobFeatures } = require("./ai-job-options.ts");
const { safeSpan } = require("./observability/measurements.ts");

const marker = "sealed-" + crypto.randomUUID();
const digest = value => crypto.createHash("sha256").update(value).digest("hex");
const roles = ["input", "actual", "expected", "diagnostics"];
const content = role => marker + "-" + role;
const hiddenHash = digest(content("input"));
function clean(...values) {
  const text = JSON.stringify(values);
  assert(!text.includes(marker) && !text.includes(hiddenHash) && !text.includes("777111"), "protected value escaped");
}
const makeObservation = (extra = {}) => ({
  caseOrigin: "protected_holdout",
  phase: "quality-differential",
  fatal: true,
  subtask: 1,
  kind: "solver_disagreement",
  role: "std",
  subject: content("subject"),
  summary: content("summary"),
  candidate: marker,
  evidenceError: content("error"),
  difference: {
    caseOrigin: "protected_holdout",
    unit: "byte",
    index: 777111,
    actual: content("actual"),
    expected: content("expected")
  },
  artifacts: roles.map(role => ({
    role,
    name: "0." + role,
    classification: "hidden-test",
    caseOrigin: "protected_holdout",
    sha256: digest(content(role)),
    size: content(role).length,
    originalSize: content(role).length,
    preview: content(role),
    binary: false
  })),
  ...extra
});
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evidence-view-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const objects = new Map(),
    rows = [],
    audit = [],
    reads = [];
  const job = {
    id: crypto.randomUUID(),
    ownerId: 1,
    status: "failed",
    action: "testdata",
    runToken: crypto.randomUUID(),
    problemId: 3,
    revision: 1,
    input: { count: 5, corpusPolicy: "model_visible" },
    state: { completed: [] },
    step: "testdata.generate",
    progress: 80,
    createdAt: new Date(),
    updatedAt: new Date()
  };
  const user = { id: 1, isAdmin: true };
  const query = {
    insert() {
      return this;
    },
    into() {
      return this;
    },
    values(value) {
      this.rows = value;
      return this;
    },
    orIgnore() {
      return this;
    },
    execute() {
      rows.push(...[this.rows].flat());
    },
    select(field) {
      this.fields = [field];
      return this;
    },
    addSelect(field) {
      this.fields.push(field);
      return this;
    },
    where(condition, args) {
      this.filter = [condition, args];
      return this;
    },
    groupBy(field) {
      this.group = field;
      return this;
    },
    getRawMany() {
      if (this.group === "failure.kind") {
        assert.deepEqual(this.fields, ["failure.kind", "COUNT(*)"]);
        assert.deepEqual(this.filter, ["failure.jobId = :jobId", { jobId: job.id }]);
        const counts = new Map();
        for (const row of rows) if (row.jobId === job.id) counts.set(row.kind, (counts.get(row.kind) || 0) + 1);
        return [...counts].map(([kind, count]) => ({ kind, count: String(count) }));
      }
      return [{ jobId: job.id, count: rows.length }];
    }
  };
  const repository = {
    findOneBy: ({ id }) => rows.find(row => row.id === id),
    find: async () => rows,
    existsBy: ({ id }) => rows.some(row => row.id === id),
    createQueryBuilder: () => query
  };
  const db = {
    query: async () => [{ observations: 0, job: 0, site: 0 }],
    getRepository: entity =>
      entity === AiObservationEntity
        ? repository
        : entity === AiJobEntity
          ? { findOneBy: async () => job, find: async () => [job] }
          : { findOneBy: async () => user, find: async () => [] }
  };
  const files = {
    uploadFile: async (name, bytes) => objects.set(name, bytes),
    readObjectRange: async (name, offset, size) => {
      reads.push(name);
      return objects.get(name).subarray(offset, offset + size);
    },
    signDownloadLink: async ({ uuid }) => {
      reads.push(uuid);
      return "unavailable";
    }
  };
  const evidence = new AiEvidenceService(db, files);
  const coordinator = {
    assertJobAccess: async () => {},
    canReadEvidence: async () => true,
    assertEvidenceAccess: async () => {},
    policy: async () => ({}),
    editable: async () => ({ type: "Traditional" }),
    admitJobAction: async (_user, current, _kind, work) =>
      work({ findOne: (_, query) => repository.findOneBy(query.where) }, current, { type: "Traditional" }),
    recordAiAudit: async (...args) => audit.push(args)
  };
  const workflow = Object.create(AiWorkflowService.prototype);
  const replays = new AiReplayService(
    coordinator,
    evidence,
    { replay: () => assert.fail("unexpected replay") },
    workflow
  );
  const usage = {
    jobTotals: async () => new Map(),
    stageTotals: async () => new Map(),
    generations: async () => [],
    generationCounts: async () => ({}),
    recentFailures: async () => []
  };
  const service = Object.assign(Object.create(AiService.prototype), {
    coordinator,
    workflow,
    evidence,
    replays,
    jobs: db.getRepository(AiJobEntity),
    usage
  });
  const views = Object.assign(Object.create(AiJobViewService.prototype), {
    db,
    coordinator,
    evidence,
    workflow,
    usage,
    problemRows: async () => new Map(),
    deployment: async () => ({})
  });
  async function record(origin, observation, request) {
    const result = {
      operation: "generate",
      attemptId: crypto.randomUUID(),
      observations: [observation],
      sourceHashes: { std: digest("std") },
      profile: { hash: hiddenHash, checker: marker, compiler: marker }
    };
    const id = await evidence.record(
      job,
      result,
      {
        origin,
        fetch: async name => {
          const file = path.join(dir, name);
          fs.writeFileSync(file, content(name.split(".")[1]));
          return { path: file };
        }
      },
      { runToken: job.runToken, request }
    );
    return rows.find(row => row.id === id);
  }
  return { job, user, files, objects, rows, reads, audit, evidence, coordinator, workflow, service, views, record };
}

test("local, remote, expired and legacy evidence closes previews, links, tool text and external replay before any read", async t => {
  const { job, user, record, service, evidence, objects, reads, audit, coordinator } = fixture(t);
  for (const source of ["local", "judge"]) {
    const row = await record(source, makeObservation());
    assert.equal(objects.get(evidenceObject(row.id, "input")).toString(), content("input"));
    assert.equal(row.observation.caseOrigin, "protected_holdout");
    row.observation.replays = [{ status: "failed", error: marker, runs: [{ summary: marker }] }];
    for (const state of ["fresh", "legacy", "expired", "missing"]) {
      if (state === "legacy") {
        delete row.observation.caseOrigin;
        row.observation.phase = marker;
      }
      if (state === "expired") {
        row.evidence = "expired";
        row.expiresAt = new Date(0);
      }
      if (state === "missing") row.observation.artifacts = [];
      const { failures } = await service.failures(user, job.id);
      assert(failures.every(v => v.protected === true && !v.replay.available && v.artifacts.length === 0));
      clean(failures, [...(await evidence.summaries([job])).values()], routingFailure(row.observation));
      for (const role of roles) {
        const query = { jobId: job.id, id: row.id, role, offset: 3 };
        await assert.rejects(service.failureArtifact(user, query), /EVIDENCE_UNAVAILABLE/);
        await assert.rejects(service.downloadFailureArtifact(user, query), /EVIDENCE_UNAVAILABLE/);
        assert.equal(await evidence.readText(job.id, row.id, role, 80), null);
      }
      await assert.rejects(service.replayFailure(user, { jobId: job.id, id: row.id }), /EVIDENCE_UNAVAILABLE/);
    }
  }
  const id = await evidence.recordObserved(
    job,
    crypto.randomUUID(),
    { kind: "unclassified", phase: marker, summary: marker, evidenceError: marker },
    "generate"
  );
  clean(await service.failures(user, job.id));
  coordinator.assertEvidenceAccess = async () => {
    throw new AiError("PERMISSION_DENIED");
  };
  await assert.rejects(service.failureArtifact(user, { jobId: job.id, id, role: "input" }), /PERMISSION_DENIED/);
  assert.deepEqual([reads, audit], [[], []]);
});

test("reading historical repair and tutorial audits withholds source fingerprints and preserves approval receipts",async()=>{
  const {AuditService}=require("../audit/audit.service.ts");
  const historical={jobId:crypto.randomUUID(),from:hiddenHash,to:hiddenHash,source:marker};
  const waiver={manifestId:crypto.randomUUID(),digest:digest("comparison"),reason:"verified"};
  const rows=[
    {action:"ai.job.repair",details:{...historical,round:2}},
    {action:"ai.tutorial.correct",details:{...historical,discussionId:13}},
    {action:"ai.candidate.approve",details:{waiver}}
  ];
  const service=new AuditService({findAndCount:async()=>[rows,rows.length]});
  const [result]=await service.query(1,null,null,null,null,"en_US",{id:1},0,10);
  clean(result);
  assert.deepEqual(result.map(row=>row.details),[{jobId:historical.jobId,round:2},{jobId:historical.jobId,discussionId:13},{waiver}]);
  assert.equal(rows[0].details.from,hiddenHash);
});

test("private problem helpers keep compilation receipts internally and expose only status across owner views",async t=>{
  const {job,user,workflow,service,views,coordinator}=fixture(t);
  const old=process.env.HYHOJ_AI_SAMPLE_INPUTS_DIR;
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"helper-access-"));
  process.env.HYHOJ_AI_SAMPLE_INPUTS_DIR=dir;
  t.after(()=>{
    if(old===undefined) delete process.env.HYHOJ_AI_SAMPLE_INPUTS_DIR;
    else process.env.HYHOJ_AI_SAMPLE_INPUTS_DIR=old;
    fs.rmSync(dir,{recursive:true,force:true});
  });
  const at=new Date().toISOString();
  const problem={id:job.problemId,type:"Traditional"};
  const snapshot={judgeInfo:{checker:{type:"custom",filename:"private.cpp",language:"cpp",interface:"testlib",
    compileAndRunOptions:{compiler:"g++",std:"c++17",O:"2",m:"64"}}}};
  const source=content("input");
  Object.assign(workflow,{
    publisher:{assertSnapshot:async()=>user},coordinator:{checkpoint:async()=>{}},
    problemFiles:{getProblemFiles:async()=>[{filename:"private.cpp",uuid:"registered"}]},
    files:{downloadFileToPath:async(uuid,filename)=>{assert.equal(uuid,"registered");fs.writeFileSync(filename,source);return source.length;}},
    execution:{replay:async(_job,request)=>{
      assert.equal(request.replay.programs.checker,source);
      return {execution:{contract:protocol.AI_EXECUTION_PROTOCOL_VERSION,qualityPolicy:protocol.AI_QUALITY_POLICY_VERSION,
        receiptVersion:protocol.AI_RECEIPT_VERSION,attemptId:crypto.randomUUID(),startedAt:at,finishedAt:at,
        runtime:{judgeProgram:"2".repeat(64),sandboxImage:"fixture",arch:"x64"},reuse:{builds:0,inputs:0}},
        replay:{runs:[{outcome:"passed",summary:"OK"}]},validation:{profiles:protocol.aiContractDigest(request.profiles)}};
    }}
  });
  job.state.plan={timeLimitMs:1000,memoryLimitMiB:256,needsSpj:true};
  const helper=await workflow.readExistingAiHelpers(job,problem,snapshot);
  job.state.checkerCode=helper.checkerCode;job.state.problemHelpers=["checker"];
  await workflow.compileArtifact(job,problem,snapshot,"checker",helper.checkerCode);
  const flow=job.state.workflow;
  assert.equal(flow.compiled.checker.source,hiddenHash);
  flow.compiled.manager={source:hiddenHash,interface:hiddenHash,profiles:hiddenHash,at};
  flow.candidates=[{role:"baseline",id:"a",status:"compiled",source:hiddenHash,qualification:hiddenHash}];
  flow.stages[0].operationKey=hiddenHash;
  flow.contract={snapshot:hiddenHash,status:"verified",available:[],checkedAt:at};
  flow.receipts={executions:1,comparisons:1,legality:1,fresh:1,reusedTiming:0,source:hiddenHash};
  job.state.generated={revision:{digest:hiddenHash,sources:{checker:hiddenHash},repairs:1},execution:{operation:hiddenHash,receipts:flow.receipts}};
  job.state.repair={revisions:[{round:1,caseOrigin:"program_source",role:"checker",from:hiddenHash,to:hiddenHash,diff:{text:source}}]};
  const detail=await views.detail(user,{id:job.id,includeSpans:true});
  assert.equal(detail.technical.compiled.checker.status,"compiled");
  assert.equal(detail.job.result.workflow.compiled.manager.status,"compiled");
  assert.equal(detail.technical.receipts.fresh,1);
  clean(detail,await views.exportDiagnostic(user,job.id,true),await service.listJobs(user));
  await assert.rejects(service.repairChange(user,{jobId:job.id,round:1}),/EVIDENCE_UNAVAILABLE/);
  coordinator.assertJobAccess=coordinator.assertEvidenceAccess=async()=>{throw new AiError("PERMISSION_DENIED");};
  delete job.state.problemHelpers;
  await assert.rejects(views.detail(user,{id:job.id}),/PERMISSION_DENIED/);
  const legacy=await service.listJobs(user);
  assert.equal(legacy.jobs[0].result.workflow.compiled.checker.status,"compiled");
  clean(legacy);
});

function uploadedFailure() {
  const observation=makeObservation({caseOrigin:"author_validation",phase:"validate-samples",difference:undefined});
  for(const artifact of observation.artifacts) Object.assign(artifact,{classification:"author-private",caseOrigin:"author_validation"});
  return observation;
}

async function validationLease(job, workflow, {owned=false, earlier=[], uuids=[crypto.randomUUID(),crypto.randomUUID()]}={}) {
  const hashes=[hiddenHash,digest(content("expected"))];
  const names=["renamed.in","renamed.out"];
  Object.assign(workflow,{
    db:{manager:{findBy:async(entity,where)=>{
      if(entity.name==="AiManifestFileEntity") return owned?[{uuid:uuids[0]}]:[];
      assert.equal(entity.name,"AiGeneratedFileEntity");assert.equal(where.problemId,job.problemId);
      return earlier.filter(hash=>where.sha256.value.includes(hash)).map(sha256=>({sha256}));
    }}},
    files:{getContentHashes:async()=>Object.fromEntries(uuids.map((id,index)=>[id,hashes[index]])),
      getFileSizes:async()=>[777111,777111]},
    execution:{mode:()=>"judges"},coordinator:{assertJob:async()=>({id:job.ownerId})},
    problemFiles:{getProblemFiles:async()=>names.map((filename,index)=>({filename,uuid:uuids[index]}))}
  });
  return await workflow.prepareSampleFiles(job,{id:job.problemId},{judgeInfo:{hiddenSamples:[{inputFile:names[0],outputFile:names[1]}]}});
}

test("registered holdouts and reuploaded copies stay protected from qualification to evidence and repair",async t=>{
  const {validationCorpus,corpusContext}=require("./ai-corpus.ts");
  const {aiManifestObjectUuid}=require("../file/ai-manifest-object.ts");
  const {job,workflow,record,evidence,service,user,reads}=fixture(t);
  for (const change of [{owned:true},{uuids:[aiManifestObjectUuid(),crypto.randomUUID()]},
    {earlier:[hiddenHash]},{earlier:[digest(content("expected"))]}]) {
    const lease=await validationLease(job,workflow,change);
    const corpus=validationCorpus(lease,"model_visible",[777111,777111]);
    assert.equal(corpus[0].class,"protected_holdout");
    clean(corpus,corpusContext({corpus,candidates:[]},"summaries"));
    for(const source of ["local","judge"]){
      const sampleFiles=source==="local"?lease.files.map(({inputFile,outputFile})=>({
        inputFile:"s-"+lease.snapshot.id+"-"+inputFile,outputFile:"s-"+lease.snapshot.id+"-"+outputFile
      })):lease.files;
      const row=await record(source,uploadedFailure(),{sampleSnapshot:lease.snapshot,sampleFiles});
      assert.equal(row.observation.caseOrigin,"protected_holdout");
      assert(row.observation.artifacts.every(item=>item.classification==="hidden-test"));
      clean(failureContext(row.observation,marker,"model_visible"),await evidence.list(job));
      await assert.rejects(service.downloadFailureArtifact(user,{jobId:job.id,id:row.id,role:"input"}),/EVIDENCE_UNAVAILABLE/);
    }
    await lease.release();
  }
  assert.deepEqual(reads,[]);
});

test("a statement editor denied data still has translation history, live detail and review suggestions",async t=>{
  const {job,user,service,views,coordinator}=fixture(t);
  const {translationPlan,translateFragments}=require("./ai-translation.ts");
  const {AiJobCoordinator}=require("./ai-job-coordinator.service.ts");
  const plan=translationPlan([{locale:"zh_CN",title:"标题",contentSections:[]},
    {locale:"en_US",title:"Draft",contentSections:[]}],0,"en_US",true);
  const {changes}=translateFragments(plan,{locale:"en_US",title:"Suggested title"});
  const review={changes,locale:plan.locale,revision:"1.saved",state:plan.state};
  user.isAdmin=false;
  Object.assign(job,{action:"translate",step:"translate",status:"completed",state:{translationReview:review}});
  let modify=true;
  const real=Object.assign(Object.create(AiJobCoordinator.prototype),{
    db:{manager:{}},
    problems:{findProblemById:async id=>({id})},problemAccess:{userHasPermission:async()=>modify},
    privileges:{userHasPrivilege:async(_user,p)=>p==="UseAi",permissionDecision:async()=>false}
  });
  for(const method of ["assertJobAccess","canReadEvidence","assertEvidenceAccess"])
    coordinator[method]=real[method].bind(real);
  const detail=await views.detail(user,{id:job.id,ifRevision:job.revision});
  assert.equal(detail.summary.action,"translate");
  assert.equal(detail.translationReview.changes[0].proposed,"Suggested title");
  assert.equal(detail.translationReview.changes[0].current,"Draft");
  assert.equal(detail.testDataWithheld,true);
  const list=await service.listJobs(user);
  assert.deepEqual(list.jobs[0],detail.job);
  assert(!JSON.stringify(list).includes("Suggested title"));
  await assert.rejects(service.failures(user,job.id),/PERMISSION_DENIED/);
  await assert.rejects(views.exportDiagnostic(user,job.id),/PERMISSION_DENIED/);
  modify=false;
  await assert.rejects(views.detail(user,{id:job.id}),/PERMISSION_DENIED/);
  assert(!JSON.stringify(await service.listJobs(user)).includes("Suggested title"));
});

test("default retries keep their estimate, while program changes and tutorial correction use the locked actor",async t=>{
  const {job,user,service,workflow,coordinator}=fixture(t);
  const {AiJobCoordinator}=require("./ai-job-coordinator.service.ts");
  const locked={id:job.ownerId,isAdmin:false};
  const manager={};
  const real=Object.assign(Object.create(AiJobCoordinator.prototype),{
    privileges:{permissionDecision:async (actor,right,_fallback,tx)=>{
      assert.equal(actor,locked);assert.equal(tx,manager);assert.equal(right,"ReadProblemData");return false;
    }}
  });
  const run=async (_user,current,plan)=>plan(current,{id:job.problemId},manager,locked);
  Object.assign(coordinator,{
    assertEvidenceRead:real.assertEvidenceRead.bind(real),requirePrivilege:async()=>{},
    requeue:run,previewRequeue:run,wake:()=>{}
  });
  let plans=0;
  workflow.planRetry=async()=>{plans++;return {state:{},preview:{repeats:[],reuses:[]}};};
  assert.deepEqual(await service.retryPreview(user,job.id),{repeats:[],reuses:[]});
  assert.deepEqual(await service.retry(user,job.id),{});
  for(const mode of ["repair","replace-scoring","validate-samples","std","regenerate"]) {
    await assert.rejects(service.retryPreview(user,job.id,mode),/PERMISSION_DENIED/);
    await assert.rejects(service.retry(user,job.id,mode),/PERMISSION_DENIED/);
  }
  job.state.tutorialCorrection={};
  await assert.rejects(service.retry(user,job.id),/PERMISSION_DENIED/);
  job.status="completed";
  await assert.rejects(service.correctTutorial(user,job.id),/PERMISSION_DENIED/);
  assert.equal(plans,2);
});

test("restricted detail counts invalid candidates and failed qualifications without fetching observations", async t => {
  const { job, user, coordinator, views, evidence, reads } = fixture(t);
  user.isAdmin = false;
  const add = (kind, target = job) => evidence.recordObserved(
    target, crypto.randomUUID(), { kind, phase: marker, summary: marker }, "generate"
  );
  for (const kind of ["invalid_challenge", "time_limit", "time_limit", "canceled", "infrastructure_error", "unclassified"])
    await add(kind);
  await add("invalid_challenge", { id: crypto.randomUUID() });
  coordinator.canReadEvidence = async () => false;
  evidence.repository.find = () => assert.fail("restricted detail queried observation contents");
  const detail = await views.detail(user, { id: job.id, ifRevision: job.revision });
  assert.equal(detail.testDataWithheld, true);
  assert.equal(detail.counters.invalidCandidates, 1);
  assert.equal(detail.counters.failedQualifications, 2);
  assert.deepEqual(detail.failures, []);
  assert.deepEqual(reads, []);
  clean(detail);
});

test("the 64-item detail limit does not change failure counts when evidence access changes", async t => {
  const { job, user, coordinator, views, evidence } = fixture(t);
  for (let index = 0; index < 66; index++) {
    const kind = index < 65 ? "time_limit" : "invalid_challenge";
    await evidence.recordObserved(job, crypto.randomUUID(), { kind, phase: marker, summary: marker }, "generate");
  }
  const full = await views.detail(user, { id: job.id });
  assert.equal(full.failures.length, 64);
  assert.equal(full.retention.observationsTruncated, true);
  coordinator.canReadEvidence = async () => false;
  const restricted = await views.detail(user, { id: job.id });
  assert.deepEqual(restricted.counters, full.counters);
  assert.equal(restricted.counters.failedQualifications, 65);
  assert.equal(restricted.counters.invalidCandidates, 1);
  clean(restricted);
});

test("an explicit read denial after capture blocks previews, artifacts, signing, repair and replay despite Modify",async t=>{
  const {job,user,service,views,workflow,record,coordinator,reads,evidence}=fixture(t);
  user.isAdmin=false;
  const lease=await validationLease(job,workflow);
  const row=await record("judge",uploadedFailure(),{sampleSnapshot:lease.snapshot,sampleFiles:lease.files});
  await lease.release();
  const {AiJobCoordinator}=require("./ai-job-coordinator.service.ts");
  let allowed=true;
  const real=Object.assign(Object.create(AiJobCoordinator.prototype),{
    db:{manager:{}},privileges:{userHasPrivilege:async()=>true,
      permissionDecision:async(_user,permission,_fallback,tx)=>{
        if(permission!=="ReadProblemData") return true;
        assert(tx.snapshot);return allowed;
      }},
    problems:{findProblemById:async id=>({id})},problemAccess:{userHasPermission:async()=>true}
  });
  for (const method of ["assertJobAccess","canReadEvidence","assertEvidenceAccess"])
    coordinator[method]=real[method].bind(real);
  const query={id:row.id,jobId:job.id,role:"input"};
  assert.equal((await service.failures(user,job.id)).failures[0].artifacts[0].preview,content("input"));
  assert.equal((await service.failureArtifact(user,query)).text,content("input"));
  reads.length=0; allowed=false;
  for(const read of [
    ()=>service.failures(user,job.id),
    ()=>service.failureArtifact(user,query),()=>service.downloadFailureArtifact(user,query),
    ()=>service.replayFailure(user,query),()=>service.repairChange(user,{jobId:job.id,round:1})
  ]) await assert.rejects(read(),/PERMISSION_DENIED/);
  Object.assign(job.state,{
    ioProfile:{bytes:777111},runs:[{operation:marker}],warnings:[marker],stdCode:marker,
    plan:{timeLimitMs:777111},scoringReview:{changed:marker},allocationReview:{digest:hiddenHash},
    generated:{count:3,scoring:{filename:marker},helpers:{checker:marker}},
    workflow:{stages:[],compiled:{checker:{source:hiddenHash}},contract:{value:{description:marker}},
      candidates:[{claim:marker}],blocking:{kind:"interface_mismatch",expected:{name:marker}}},
    technical:{profiles:{custom:marker}},protocolPlan:{header:marker},
    repair:{revisions:[{role:"std",caseOrigin:"author_validation",validationChecked:true,diff:{text:marker,added:777111}}]}
  });
  const poll = ()=>views.detail(user,{id:job.id,ifRevision:job.revision,includeSpans:true});
  const detail=await poll();
  assert.equal(detail.unchanged,false,"a revoked right replaces a cached full detail");
  assert.equal(detail.testDataWithheld,true);
  assert.equal(detail.counters.cases.generated,3);
  assert.deepEqual(detail.failures,[]);
  assert.deepEqual(detail.retry.roles,[]);
  assert(!detail.technical.taskContract && !detail.job.result.repair);
  const list=await service.listJobs(user);
  assert.deepEqual(list.jobs[0],detail.job);
  job.status="running";
  service.validateStart=async()=>({run:work=>work()});
  coordinator.enqueue=async()=>job;
  coordinator.wake=()=>{};
  const existing=await service.start(user,{problemId:job.problemId,action:"testdata"});
  assert.equal(existing.job.testDataWithheld,true);
  job.status="failed";
  clean(detail,list,existing);
  const summarize=evidence.summaries.bind(evidence);
  evidence.summaries=async(...args)=>{allowed=false;return summarize(...args);};
  allowed=true;
  const changed=await views.detail(user,{id:job.id});
  assert.equal(changed.testDataWithheld,true);
  clean(changed);
  allowed=true;
  clean(await service.listJobs(user));
  const find=evidence.repository.findOneBy;
  evidence.repository.findOneBy=async where=>{const result=await find(where);allowed=false;return result;};
  allowed=true;
  await assert.rejects(service.downloadFailureArtifact(user,query),/PERMISSION_DENIED/);
  assert.deepEqual(reads,[],"the signer never runs after revocation");
  delete row.observation.validationChecked;
  clean(await evidence.list(job),failureContext(row.observation,marker,"model_visible"));
});

test("sample provenance binds both sides, source diagnostics and mixed origins before choosing an audience", async t => {
  const { record, job, evidence, reads } = fixture(t);
  const hashes = { "1.in": hiddenHash, "1.out": digest(content("expected")) };
  const request = {
    sampleSnapshot: { hashes, id: "snapshot" },
    sampleFiles: [{ inputFile: "1.in", outputFile: "1.out" }]
  };
  const sample = makeObservation({ caseOrigin: "author_validation", phase: "validate-samples", difference: undefined });
  sample.artifacts = sample.artifacts.map(a => ({
    ...a,
    classification: "author-private",
    caseOrigin: sample.caseOrigin
  }));
  const unproved = await record("local", sample, request);
  assert.equal(unproved.observation.caseOrigin,"unknown","a snapshot hash alone proves no authorship");
  await require("./ai-sample-provenance.ts").classifySamples({findBy:async()=>[]},job.problemId,
    {snapshot:request.sampleSnapshot,files:[{...request.sampleFiles[0],inputUuid:"a",outputUuid:"b"}]});
  const row = await record("local", sample, request);
  assert.equal(row.observation.caseOrigin, "author_validation");
  assert.equal((await evidence.readArtifact(job, row.id, "input", 0)).text, content("input"));
  assert.equal(reads.length, 1);
  for (const policy of ["private", "summaries", "model_visible"]) {
    const ctx = failureContext(row.observation, marker, policy);
    if (policy !== "model_visible") clean(ctx);
    else assert(ctx.artifacts.some(a => a.preview === content("input")));
    assert.equal(!!ctx.structuralSummary, policy === "summaries");
  }
  for (const change of [
    item => {
      item.phase = "quality-differential";
    },
    item => {
      delete item.caseOrigin;
    },
    item => {
      item.artifacts[0].sha256 = digest("other");
    },
    item => {
      item.artifacts[2].sha256 = digest("other");
    },
    item => {
      item.artifacts[1].classification = "hidden-test";
    },
    item => {
      item.artifacts[3].caseOrigin = "shadow";
    },
    item => {
      item.difference = makeObservation().difference;
    },
    item => {
      item.artifacts = [];
    }
  ]) {
    const item = structuredClone(sample);
    change(item);
    const bad = await record("judge", item, request);
    clean(failureContext(bad.observation, marker, "model_visible"));
    assert.equal((await evidence.list(job)).find(view => view.id === bad.id).protected, true);
  }
  const compiler = makeObservation({
    caseOrigin: "program_source",
    phase: "compile-std",
    kind: "compile_error",
    difference: undefined,
    artifacts: [{ ...sample.artifacts[3], caseOrigin: "program_source" }]
  });
  const run = { operation: "generate", sourceHashes: { std: digest("std") } };
  assert.equal(bindOrigin(compiler, run, { sources: run.sourceHashes }), "program_source");
  assert.equal(bindOrigin(compiler, run, { sources: { std: hiddenHash } }), "unknown");
  const helper={...compiler,role:"checker",phase:"compile-checker"};
  const sources={checker:digest("my checker")};
  const compile=known=>bindOrigin(helper,{...run,sourceHashes:sources},{sources},known);
  assert.equal(compile(undefined),"unknown");
  assert.equal(compile(["checker"]),"unknown");
  assert.equal(compile([]),"program_source");
});

test("job lists, blockers, spans, retries, repair changes and both diagnostic exports do not reproduce protected fields", async t => {
  const { job, user, record, service, views, workflow } = fixture(t);
  const failure = await record("judge", makeObservation());
  const observationId = failure.id;
  job.error = "SANDBOX_GENERATION_FAILED: " + marker;
  const blocking = {
    kind: "qualification_failed",
    role: "std",
    failureKind: "solver_disagreement",
    subject: marker,
    inputSize: 777111,
    diagnostics: marker,
    replay: "pending",
    observationId
  };
  const corpus = [{ class: "sealed_final", id: marker, inputBytes: 777111, inputSha256: hiddenHash }];
  const repair = {
    role: "std",
    by: "owner",
    round: 1,
    observationId,
    from: hiddenHash,
    to: hiddenHash,
    failure: { kind: marker, phase: marker, subject: marker },
    result: marker,
    signature: hiddenHash,
    diff: { added: 777111, text: marker, removed: 1 }
  };
  job.state = {
    completed: [],
    plan: {},
    stdCode: "int main(){}",
    makeCode: "int main(){}",
    generationFailure: marker,
    workflow: {
      version: 1,
      option: "default",
      stages: [],
      blocking,
      corpus,
      regressions: [],
      candidates: [],
      compiled: {},
      provenance: { status: "verified" }
    },
    generated: {
      corpus: { cases: 1, digest: hiddenHash },
      count: 1,
      qualityValidation: {
        version: 1,
        extra: { secret: marker },
        challengeResults: [{ id: marker, diagnostics: marker }],
        matrix: [{ case: 1, killed: [marker], passed: [] }]
      }
    },
    technical: { corpus, finalCorpus: corpus, sourceRevision: marker },
    planProposal: { hash: hiddenHash, candidate: { oracleMethod: marker }, issues: [{ actual: marker }] },
    planRepair: { status: "pending", spent: 0, proposalHash: hiddenHash, acceptedRevision: hiddenHash },
    repair: {
      version: 1,
      automatic: 1,
      revisions: [repair, { ...repair, round: 2, caseOrigin: "protected_holdout" }],
      review: { roles: ["std"], phase: marker, subject: marker, reason: "ATTRIBUTION", observationId }
    },
    attention: { code: "qualification_failed", message: marker }
  };
  job.projection = projectJob(job);
  job.projection.attention.message = marker;
  for (const round of [1, 2])
    await assert.rejects(service.repairChange(user, { jobId: job.id, round }), /EVIDENCE_UNAVAILABLE/);
  clean(
    jobSummary(job, null),
    await service.listJobs(user),
    await views.detail(user, { id: job.id, includeSpans: true })
  );
  for (const opt of [false, true]) clean(await views.exportDiagnostic(user, job.id, opt));
  for (const kind of ["plan_schema", "plan_feasibility"]) {
    job.state.workflow.blocking = { kind, hash: hiddenHash, issues: [{ actual: marker }] };
    const detail = await views.detail(user, { id: job.id });
    assert.equal(detail.blockingReason.kind, kind);
    assert.deepEqual(detail.planIssues, []);
    clean(detail, await service.listJobs(user), await views.exportDiagnostic(user, job.id, true));
  }
  assert.equal(workflow.retryState(job, "regenerate").generationFailure, "SANDBOX_GENERATION_FAILED");
  const span = safeSpan(
    {
      id: crypto.randomUUID(),
      jobId: job.id,
      logicalId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      worker: "judge",
      kind: "judge",
      role: marker,
      diagnostics: marker,
      startedAt: 0,
      endedAt: 1,
      durationMs: 1,
      attempt: 1,
      outcome: "error"
    },
    job.id
  );
  assert(span);
  clean(span);
});

test("all program roles, old and projected prompts, withhold legacy retry and technical payloads", async () => {
  for (const features of [{}, aiJobFeatures({})]) {
    const fixture = generationFixture("10", features);
    fixture.job.state.generationFailure = "SANDBOX_GENERATION_FAILED: " + marker;
    fixture.job.state.compileFailure = { diagnostics: marker };
    fixture.job.state.technical = { corpus: makeObservation(), sourceRevision: marker };
    fixture.job.state.attachmentContext = { referenceCode: [{ filename: marker, code: marker }] };
    const calls = await fixture.run();
    assert.equal(calls.length, 10);
    assert(calls.some(c => c.prompt.includes("SANDBOX_GENERATION_FAILED")));
    clean(calls);
  }
});

test("preflight, retry preview and dispatch agree on which saved proposals are safe to reuse", async () => {
  const { aiImportPreflight } = require("./ai-import-preflight.ts");
  const { aiPlanProposal } = require("./ai-testdata-quality.ts");
  const { fieldRepairPrompt, retainedFieldRepair } = require("./ai-plan-schema.ts");
  const config = { llm: { apiKey: crypto.randomUUID(), model: "fixture" }, search: {} };
  const preflight = aiImportPreflight({ action: "import", problemType: "Traditional", markdown: marker, attachmentToken: hiddenHash }, config);
  clean(preflight);
  assert(preflight.phases.some(phase => phase.action === "testdata.quality-plan"));
  for (const caseOrigin of [undefined, "protected_holdout", "shadow"]) {
    const { job, source, svc, run, quality } = generationFixture("10", aiJobFeatures({}));
    Object.assign(job, { action: "testdata", status: "failed", error: "SANDBOX_GENERATION_FAILED: " + marker });
    const proposal = aiPlanProposal({ ...quality, oracleMethod: marker }, [{ actual: marker }], 1);
    proposal.caseOrigin = caseOrigin;
    job.state.planProposal = proposal;
    job.state.repair = {
      version: 1, automatic: 1, revisions: [{
        caseOrigin, role: "std", failure: { kind: "validator_rejection", phase: "generate" },
        diff: { text: marker, added: 777111 }, from: hiddenHash, to: hiddenHash
      }]
    };
    const preview = () => svc.previewRetryState(job, undefined, undefined, source, config);
    const planned = preview();
    assert(planned.repeats.some(item => item.step === "testdata.quality-plan"));
    assert.equal(planned.newGenerations.contingencies.find(item => item.step === "testdata.repair").max, 2);
    assert.throws(() => fieldRepairPrompt(proposal), /INVALID_AI_PLAN_FIELD_REPAIR/);
    const budget = { status: "repairing", proposalHash: proposal.hash, spent: 1, repairGenerationId: crypto.randomUUID() };
    assert.equal(retainedFieldRepair({ ...job.state, planRepair: budget }), undefined);
    const calls = await run();
    assert(calls.some(call => call.role === "quality-plan"));
    clean(planned, calls);
    job.state.planProposal = aiPlanProposal(quality, [], 1);
    job.state.planRepair = { ...budget, proposalHash: job.state.planProposal.hash };
    assert.equal(retainedFieldRepair(job.state), budget.repairGenerationId);
    delete job.state.qualityPlan;
    assert(preview().reuses.some(item => item.step === "testdata.quality-plan"));
  }
});

test("retirement, rollback, duplicate attempts, durable replacement and an authorized internal read", async t => {
  const { job, user, record, files, audit, reads, evidence } = fixture(t);
  const row = await record("local", makeObservation());
  const nextHash = digest("new-run");
  const problem = { id: job.problemId };
  let permission = false,
    failAudit = false,
    sealed = false;
  job.state.workflow = {
    candidates: [{ qualification: hiddenHash }],
    receipts: { fresh: 3 },
    regressions: [],
    corpus: [{ class: "sealed_final" }]
  };
  job.state.dependencies = { version: 1, sources: {}, builds: {}, qualifications: { a: marker }, publication: marker };
  let saved = structuredClone(job);
  const manifest = Object.assign(Object.create(AiTestdataManifestService.prototype), {
    files,
    owner: async () => user,
    coordinator: {
      assertEvidenceRead: async () => {},
      requirePrivilege: async () => {
        if (!permission) throw new AiError("PERMISSION_DENIED");
      },
      recordAiAudit: async (_user, action, _job, details) => {
        if (failAudit) throw new Error("rollback");
        audit.push({ action, details });
      }
    },
    locked: async work => {
      let state = structuredClone(saved);
      const result = await work({
        findOne: async entity => (entity === AiJobEntity ? state : entity === AiObservationEntity ? row : problem),
        existsBy: async () => sealed,
        update: async (_entity, _id, patch) => Object.assign(state, patch)
      });
      saved = state;
      return result;
    }
  });
  let locked = false;
  const transaction = manifest.locked;
  manifest.locked = async work => {
    locked = true;
    try { return await transaction(work); } finally { locked = false; }
  };
  const read = files.readObjectRange;
  let revoke = false;
  files.readObjectRange = async (...args) => {
    assert.equal(locked, false);
    if (revoke) permission = false;
    return read(...args);
  };
  const action = mode => manifest.independentCase(user, job.problemId, job.id, row.id, "debug_generator", mode);
  await assert.rejects(action("retire"), /PERMISSION_DENIED/);
  permission = true;
  failAudit = true;
  await assert.rejects(action("retire"), /rollback/);
  assert(!saved.state.retirements);
  failAudit = false;
  await action("retire");
  await action("retire");
  assert.equal(saved.state.retirements.length, 1);
  assert.equal(saved.state.retirements[0].input, hiddenHash);
  assert.deepEqual(saved.state.dependencies.qualifications, {});
  assert(!saved.state.dependencies.publication && !saved.state.workflow.receipts);
  assert.deepEqual(saved.state.workflow.candidates, []);
  assert.equal(audit.length, 1);
  await assert.rejects(action("develop"), /EVIDENCE_UNAVAILABLE/);
  assert.equal(reads.length, 0);
  saved = JSON.parse(JSON.stringify(saved));
  const db = { query: async () => [{ retired: JSON.stringify(saved.state.retirements) }] };
  await loadExclusions(db, saved);
  const sibling = { problemId: job.problemId, state: {} };
  await loadExclusions(db, sibling);
  assert.deepEqual(sibling.state.holdoutExclusion, saved.state.holdoutExclusion);
  const operation = digest("fresh generation");
  const proof = protocol.aiContractDigest({ policy: saved.state.holdoutExclusion, operation });
  const corpus = sha256 => [{ caseOrigin: "protected_holdout", input: { sha256 }, subtask: 1 }];
  for (const [cases, receipt] of [
    [corpus(hiddenHash), proof],
    [corpus(nextHash), undefined],
    [[], proof]
  ]) {
    assert.throws(() => replacementReceipt(saved, cases, operation, receipt), /EVIDENCE_UNAVAILABLE/);
  }
  assert.throws(
    () => replacementReceipt(saved, [...corpus(nextHash), ...corpus(nextHash)], operation, proof),
    /EVIDENCE_UNAVAILABLE/
  );
  assert.throws(
    () => replacementReceipt(saved, corpus(nextHash), operation, proof, { samples: [{ input: "new-run" }] }),
    /EVIDENCE_UNAVAILABLE/
  );
  const manifestId = crypto.randomUUID();
  replacementReceipt(saved, corpus(nextHash), operation, proof)(manifestId);
  saved.state.testdataManifestId = manifestId;
  saved.status = "completed";
  await assert.rejects(action("develop"), /EVIDENCE_UNAVAILABLE/);
  sealed = true;
  permission = false;
  await assert.rejects(action("develop"), /PERMISSION_DENIED/);
  assert.equal(reads.length, 0);
  permission = true;
  revoke = true;
  await assert.rejects(action("develop"), /PERMISSION_DENIED/);
  assert.equal(audit.length, 1);
  revoke = false;
  permission = true;
  const released = await action("develop");
  assert.equal(released.caseOrigin, "development");
  assert(released.input.equals(Buffer.from(content("input"))));
  assert.equal(audit.length, 2);
  clean(audit, await evidence.list(saved));
  await assert.rejects(evidence.downloadLink(saved, row.id, "input"), /EVIDENCE_UNAVAILABLE/);
});

test("data access keeps ordinary public data available and respects private imports, explicit rights and later revocation", async () => {
  const { ProblemAccessService } = require("../problem/problem-access.service.ts");
  const { publicJudgeSettings } = require("../problem/problem-public-settings.ts");
  let permission, modify = false;
  const access = Object.assign(Object.create(ProblemAccessService.prototype), {
    userPrivilegeService: { permissionDecision: async (_, right, fallback) => permission ?? fallback },
    userHasPermission: async () => modify,
    connection: { query: async () => assert.fail("no history reads during authorization") }
  });
  const reader = { id: 3 },
    problem = { id: 42, privateTestData: false };
  assert.equal(await access.canReadTestData(null, problem), true);
  problem.privateTestData = true;
  assert.equal(await access.canReadTestData(null, problem), false);
  assert.equal(await access.canReadTestData(reader, problem), false);
  permission = true;
  assert.equal(await access.canReadTestData(reader, problem), true);
  modify = true;
  permission = false;
  assert.equal(await access.canReadTestData(reader, problem), false);
  const publicSettings = publicJudgeSettings(
    {
      timeLimit: 500,
      memoryLimit: 64,
      runSamples: true,
      grader: { filename: marker },
      checker: { filename: marker },
      hiddenSamples: [{ inputFile: marker }],
      selfEval: { generatorSha256: hiddenHash },
      extraSourceFiles: { cpp: { "public.h": marker, [marker]: marker } },
      subtasks: [{ testcases: [{ inputFile: marker, inputSize: 777111, outputFile: marker }] }]
    },
    new Set(["public.h"]),
    "Communication"
  );
  assert.deepEqual(publicSettings.extraSourceFiles.cpp, { "public.h": "public.h" });
  clean(publicSettings);
});

test("restricted problem settings preserve only output-only upload names, including defaults after preprocessing and an explicit deny", async () => {
  const { ProblemController } = require("../problem/problem.controller.ts");
  const { ProblemAccessService } = require("../problem/problem-access.service.ts");
  const { ProblemTypeSubmitAnswerService } = require("../problem-type/types/submit-answer/problem-type.service.ts");
  const { UserPrivilegeType } = require("../user/user-privilege.entity.ts");
  const service = new ProblemTypeSubmitAnswerService();
  const reader = { id: 3 }, problem = { id: 42, type: "SubmitAnswer" };
  let deny = false, type = problem.type;
  let settings = { subtasks: [
    { testcases: [{ inputFile: marker, outputFile: marker, userOutputFilename: "solution.txt" }] },
    { testcases: [{ inputFile: marker, outputFile: "02.out" }, { outputFile: "03.out", userOutputFilename: "" }] }
  ] };
  const access = Object.assign(Object.create(ProblemAccessService.prototype), {
    userPrivilegeService: { permissionDecision: async (_, right, fallback) => {
      assert.equal(right, UserPrivilegeType.ReadProblemData);
      return deny ? false : fallback;
    } },
    userHasPermission: async (_, __, permission) => deny || permission === "View",
    connection: { getRepository: () => ({ findOneBy: async () => ({ ...problem, privateTestData: true }) }) }
  });
  const controller = Object.assign(Object.create(ProblemController.prototype), {
    problemAccess: access,
    userPrivilegeService: { userHasPrivilege: async () => false },
    problemService: {
      findProblemById: async () => problem,
      getProblemMeta: async () => ({ id: problem.id, type: problem.type }),
      getProblemJudgeSettings: async (_, preprocess) => ({
        type, submittable: true, judgeInfoRevision: hiddenHash,
        judgeInfo: preprocess && type === "SubmitAnswer"
          ? service.preprocessJudgeInfo(settings, [{filename: "01.in"}, {filename: "01.out"}])
          : settings
      })
    }
  });
  const get = (testData = false) => controller.getProblem(reader, {
    id: 42, judgeInfo: true, judgeInfoToBePreprocessed: true, testData
  });
  async function check(expected) {
    const response = await get();
    clean(response);
    assert.equal(response.submittable, true);
    const cases = response.judgeInfo.subtasks.flatMap(subtask => subtask.testcases);
    assert.deepEqual(cases.map(item => item.userOutputFilename || item.outputFile), expected);
    assert(cases.every(item => !("inputFile" in item) && !("outputFile" in item)));
  }
  await check(["solution.txt", "02.out", "03.out"]);
  deny = true;
  await check(["solution.txt", "02.out", "03.out"]);
  assert.equal((await get(true)).error, "PERMISSION_DENIED");
  for (type of ["Traditional", "Interaction", "Communication"]) {
    const response = await get();
    clean(response);
    assert(response.judgeInfo.subtasks.every(group => group.testcases.every(item => !("userOutputFilename" in item))));
  }
  type = "SubmitAnswer";
  settings = service.getDefaultJudgeInfo();
  await check(["01.out"]);
});

test("legacy repairs with known exposed bytes stay out of fresh holdouts", async () => {
  const job = { problemId: 3, state: {} };
  const id = crypto.randomUUID();
  const old = makeObservation();
  delete old.caseOrigin;
  await loadExclusions(
    {
      query: async () => [{ retired: null, legacy: JSON.stringify([id]) }],
      findBy: async () => [{ id, observation: old }]
    },
    job
  );
  assert.deepEqual(job.state.holdoutExclusion.retired, [hiddenHash]);
  const operation = digest("legacy-restart"),
    policy = job.state.holdoutExclusion;
  const proof = protocol.aiContractDigest({ policy, operation });
  assert.throws(
    () => replacementReceipt(job, [{ input: { sha256: hiddenHash } }], operation, proof),
    /EVIDENCE_UNAVAILABLE/
  );
});

test("contest detail includes verdict and score but no judge payload, diagnostic or comparison key", async () => {
  const { ContestSubmissionService } = require("../contest/contest-submission.service.ts");
  const contest = { id: 1, rule: "IOI", startTime: new Date(0), endTime: new Date(10000) };
  const submission = {
    id: 2,
    contestId: 1,
    submitterId: 3,
    problemId: 4,
    score: 95,
    status: "WrongAnswer",
    submitTime: new Date(500)
  };
  const result = {
    subtasks: [{ score: 95, fullScore: 100, testcases: [{ testcaseHash: hiddenHash }] }],
    testcaseResult: {
      [hiddenHash]: {
        status: "WrongAnswer",
        score: 0,
        input: marker,
        checkerMessage: marker,
        testcaseInfo: { inputFile: marker },
        userOutput: marker
      }
    },
    systemMessage: marker
  };
  const service = Object.assign(Object.create(ContestSubmissionService.prototype), {
    access: { get: async () => ({ contest, manager: false, now: 20000 }) },
    db: { transaction: async (_, work) => work({ getRepository: () => ({ findOneBy: async () => submission }) }) },
    submissions: { getSubmissionDetail: async () => ({ content: { code: "public-control" }, result }) }
  });
  const view = await service.submissionDetail({ id: 3 }, 1, 2);
  assert.equal(view.subtasks[0].testcases[0].status, "WrongAnswer");
  assert.equal(view.subtasks[0].score, 95);
  clean(view);
});

test("problem readers see declared public headers for both linked modes, even without private test data", async () => {
  const { ProblemController } = require("../problem/problem.controller.ts");
  const { UserPrivilegeType } = require("../user/user-privilege.entity.ts");
  const reader = { id: 3 }, problem = { id: 42, type: "Interaction" };
  const settings = {
    timeLimit: 1000,
    grader: { filename: marker },
    interactor: { filename: marker },
    extraSourceFiles: { cpp: { "task.h": marker, "local.hpp": marker } },
    subtasks: [{ testcases: [{ inputFile: marker }] }]
  };
  let allow = true, reads = 0;
  const controller = Object.assign(Object.create(ProblemController.prototype), {
    problemAccess: { userHasPermission: async () => true, canReadTestData: async () => false },
    userPrivilegeService: {
      userHasPrivilege: async (_, right) => allow && right === UserPrivilegeType.DownloadProblemAttachments
    },
    problemFiles: {
      listProblemFiles: async (_, type) => {
        assert.equal(type, "AdditionalFile");
        reads++;
        return [{ filename: "task.h" }, { filename: "unrelated.h" }];
      }
    },
    problemService: {
      findProblemById: async () => problem,
      getProblemMeta: async () => ({ id: problem.id, type: problem.type }),
      getProblemJudgeSettings: async () => ({
        type: problem.type, submittable: true, judgeInfoRevision: hiddenHash, judgeInfo: settings
      })
    }
  });
  const page = () => controller.getProblem(reader, { id: 42, judgeInfo: true, judgeInfoToBePreprocessed: true });
  for (const type of ["Interaction", "Communication"]) {
    problem.type = type;
    allow = true;
    const before = reads;
    const shown = await page();
    clean(shown);
    assert.deepEqual(shown.judgeInfo.grader, {});
    assert.deepEqual(shown.judgeInfo.extraSourceFiles.cpp, { "task.h": "task.h" });
    assert.equal(reads, before + 1);
    allow = false;
    const unavailable = await page();
    clean(unavailable);
    assert.deepEqual(unavailable.judgeInfo.grader, {});
    assert.deepEqual(unavailable.judgeInfo.extraSourceFiles.cpp, {});
    assert.equal(reads, before + 1);
  }
  allow = true;
  problem.type = "Interaction";
  delete settings.grader;
  const stream = await page();
  clean(stream);
  assert.equal(stream.judgeInfo.extraSourceFiles, undefined);
  assert.equal(reads, 2);
});
