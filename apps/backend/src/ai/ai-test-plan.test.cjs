const { test } = require("node:test");
const assert = require("node:assert/strict");
const { generationFixture, services } = require("./ai-prompt-replay.fixture.cjs");
const {
  cleanSavedPlan,
  resolveTestPlan,
  runnerChecker,
  initialJudging,
  configuredChecker
} = require("./ai-test-plan.ts");
const { generationRevision } = require("./ai-repair.ts");
const { aiJobFeatures } = require("./ai-job-options.ts");
const secret = "UNEXPECTED_MODEL_VALUE";
const options = { fileIo: null, resumed: false, problemType: "Traditional", communicationMode: "run-twice" };
const example = () => generationFixture("10", aiJobFeatures({}));

test("fresh plans reject unknown fields and malformed nested values before any artifact checkpoint", async () => {
  for (const inject of [
    p => (p.builtinChecker = { type: "tokens", caseSensitive: true, secret }),
    p => (p.checker = { filename: secret }),
    p => (p.compileAndRunOptions = { compiler: secret }),
    p => (p.extraSourceFiles = { cpp: secret }),
    p => (p.fileIo = { inputFilename: "x", outputFilename: "y", path: secret }),
    p => (p.scoring = secret),
    p => (p.subtasks[0].scoringType = secret),
    p => (p.subtasks[0].memoryLimit = secret),
    p => (p.subtasks[0].coverage = [{ secret }]),
    p => (p.outputComparison = secret),
    p => (p.needsSpj = secret),
    p => (p.spjReason = { secret }),
    p => (p.publicInterface = { functions: [{ name: "ok", signature: "int ok();", secret }] }),
    p => (p.timeLimitMs = { secret })
  ]) {
    const { job, svc, source, plan } = example();
    inject(plan);
    const states = [];
    svc.checkpoint = async current => states.push(structuredClone(current.state));
    svc.roleModel = async role => {
      assert.equal(role, "testdata.plan");
      return plan;
    };
    await assert.rejects(
      svc.testdata(job, { id: 1 }, { id: 1, type: "Traditional" }, { llm: {} }, source, 0, 100),
      error => error.code === "INVALID_TEST_PLAN" && !String(error).includes(secret)
    );
    assert(states.length);
    assert(!JSON.stringify([states, job.state]).includes(secret));
    assert.equal(job.state.plan, undefined);
  }
});

test("legacy injected comparison fields are discarded with a diagnostic, nested overrides cannot be resumed", () => {
  const { plan } = example();
  const state = { plan: { ...plan, builtinChecker: { type: "binary", secret }, taskContract: { secret } } };
  cleanSavedPlan(state);
  assert.deepEqual(state.plan, plan);
  assert.deepEqual(state.warnings, ["INVALID_TEST_PLAN"]);
  state.plan.subtasks[0].testcases = [secret];
  assert.throws(() => cleanSavedPlan(state), /INVALID_TEST_PLAN/);
  assert.equal(state.plan, undefined);
  assert(!JSON.stringify(state).includes(secret));
});

test("configured comparison precedes model, output hints and file/resource proposals across every dispatched operation", async () => {
  for (const checker of [
    { type: "integers" },
    { type: "binary" },
    { type: "floats", precision: 5 },
    ...["lines", "tokens"].flatMap(type => [true, false].map(caseSensitive => ({ type, caseSensitive })))
  ]) {
    const { source, plan, job, svc } = example();
    const fileIo = { inputFilename: "author.in", outputFilename: "author.out" };
    Object.assign(source.judgeInfo, { checker, timeLimit: 2300, memoryLimit: 128, fileIo });
    source.statements[0].contentSections.push({
      type: "Text",
      sectionTitle: "Output",
      text: "Letter case is ignored. Absolute error 1e-5."
    });
    Object.assign(plan, {
      needsSpj: true,
      timeLimitMs: 1,
      memoryLimitMiB: 1,
      fileIo: null,
      caseSensitive: !checker.caseSensitive,
      outputComparison: checker.type === "tokens" ? "lines" : "tokens"
    });
    const resolved = resolveTestPlan(job, source, plan, { ...options, fileIo });
    assert.equal(resolved.needsSpj, false);
    assert.deepEqual(resolved.fileIo, fileIo);
    assert.equal(resolved.timeLimitMs, 2300);
    assert.equal(resolved.memoryLimitMiB, 128);
    job.state.plan = resolved;
    assert.deepEqual(runnerChecker(job, source), checker);
    svc.snapshot = async () => source;
    job.state.stdCode = "int main(){}";
    const { request } = await svc.replayRequest(
      job,
      { id: 1, type: "Traditional" },
      { programs: ["std"], check: "compile", role: "std", artifacts: [], repeat: 1 }
    );
    assert.deepEqual(request.checker, checker);
    assert.equal(request.profiles.roles.checker, undefined);
    assert.equal(request.profiles.roles.std.timeLimitMs, 2300);
    const revision = value => generationRevision({ checker: value, stdCode: "int main(){}" }, {}).digest;
    assert.notEqual(revision(checker), revision({ type: "floats", precision: 4 }));
  }
});

test("only an importing job's own untouched default permits generated comparison", () => {
  const { job, source, plan } = example();
  source.id = 7;
  job.action = "import";
  source.judgeInfo.checker = { type: "lines", caseSensitive: false };
  job.state.initialJudging = initialJudging(job, source.id, source.judgeInfo);
  plan.needsSpj = true;
  assert.equal(resolveTestPlan(job, source, plan, options).needsSpj, true);
  assert.equal(resolveTestPlan({ ...job, id: "other" }, source, plan, options).needsSpj, false);
  assert.equal(resolveTestPlan(job, { ...source, id: 8 }, plan, options).needsSpj, false);
  source.judgeInfo.timeLimit++;
  assert.deepEqual(configuredChecker(job, source), source.judgeInfo.checker);
});

test("unsupported or missing existing helpers fail closed even with cached programs", async t => {
  const fs = require("node:fs"),
    path = require("node:path");
  const old = process.env.HYHOJ_AI_SAMPLE_INPUTS_DIR;
  const dir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "test-plan-"));
  process.env.HYHOJ_AI_SAMPLE_INPUTS_DIR = dir;
  t.after(() => {
    if (old === undefined) delete process.env.HYHOJ_AI_SAMPLE_INPUTS_DIR;
    else process.env.HYHOJ_AI_SAMPLE_INPUTS_DIR = old;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  for (const [checker, error] of [
    [{ type: "custom" }, /AI_PROTOCOL_HELPER_MISSING/],
    [
      { type: "custom", interface: "testlib", language: "java", filename: "test.java" },
      /AI_PROTOCOL_HELPER_UNSUPPORTED/
    ],
    ...["legacy", "lemon", "hustoj", "qduoj", "domjudge"].map(value => [
      { type: "custom", interface: value, language: "cpp", filename: "old.cpp" },
      /AI_PROTOCOL_HELPER_UNSUPPORTED/
    ])
  ]) {
    const { job, source } = example();
    source.judgeInfo.checker = checker;
    job.state.checkerCode = "int main(){}";
    assert.throws(() => configuredChecker(job, source), error);
  }
  const svc = services(),
    job = { id: "fixture", input: {}, state: { checkerCode: "int main(){}" } };
  svc.assertSnapshot = async () => {};
  const snapshot = {
    judgeInfo: { checker: { type: "custom", interface: "testlib", language: "cpp", filename: "missing.cpp" } }
  };
  await assert.rejects(svc.readExistingAiHelpers(job, { type: "Traditional" }, snapshot), /AI_PROTOCOL_HELPER_MISSING/);
});

test("replay cannot silently change a checker or use a different registered file under the same name", async () => {
  const svc = services();
  const checker = {
    type: "custom",
    interface: "testlib",
    filename: "old.cpp",
    language: "cpp",
    compileAndRunOptions: { compiler: "g++", std: "c++17", O: "2", m: "64" }
  };
  const { job, source } = example();
  source.judgeInfo.checker = checker;
  job.state.plan = { needsSpj: true, timeLimitMs: 1000, memoryLimitMiB: 256 };
  job.state.judging = { checker, fileIds: { "old.cpp": "original" } };
  job.state.checkerCode = "int main(){}";
  const plan = { programs: ["checker"], role: "checker", check: "compile", artifacts: [], repeat: 1 };
  const problem = { id: 1, type: "Traditional" };
  let uuid = "replacement";
  svc.snapshot = async () => source;
  svc.problemFiles = { getProblemFiles: async () => [{ filename: "old.cpp", uuid }] };
  await assert.rejects(svc.replayRequest(job, problem, plan), /PROBLEM_CHANGED_DURING_AI/);
  uuid = "original";
  const { request } = await svc.replayRequest(job, problem, plan);
  assert.equal(request.replay.programs.checker, job.state.checkerCode);
  assert.equal(request.profiles.roles.checker.origin, "problem");
  const original = { ...source.judgeInfo, timeLimit: 1000, memoryLimit: 256, fileIo: null };
  Object.assign(job.state.judging, { timeLimit: 1000, memoryLimit: 256, fileIo: null });
  source.judgeInfo = { ...original };
  delete source.judgeInfo.fileIo;
  source.statements = [{ locale: "en_US", title: "Task", contentSections: [
    { type: "Text", sectionTitle: "Input", text: "Input file: local.in" },
    { type: "Text", sectionTitle: "Output", text: "Output file: local.out" }
  ] }];
  const standard = (await svc.replayRequest(job, problem, plan)).request;
  assert.equal(standard.stdFileIo, null);
  assert.equal(standard.profiles.roles.std.fileIo, undefined);
  job.state.stdFileIo = { inputFilename: "local.in", outputFilename: "local.out" };
  await assert.rejects(svc.replayRequest(job, problem, plan), /INVALID_AI_FILE_IO/);
  delete job.state.stdFileIo;
  for (const change of [
    { checker: { ...checker, timeLimit: 700 } },
    { checker: undefined },
    { timeLimit: 2500 },
    { memoryLimit: 128 },
    { extraSourceFiles: { cpp: { "new.h": "old.cpp" } } },
    { fileIo: { inputFilename: "test.in", outputFilename: "test.out" } }
  ]) {
    source.judgeInfo = { ...original, ...change };
    await assert.rejects(svc.replayRequest(job, problem, plan), /PROBLEM_CHANGED_DURING_AI/);
  }
});

const { initialContract } = require("./ai-initial-plan.ts");
const { decodeProgram, visibleValidation, rejectAuthoring } = require("./ai-authoring-validation.ts");
const { structuredOutputBody } = require("./ai-model-dispatch.ts");
const { authorChallenge, reserveReplacement, replacementPlan, installReplacement, replacementRequest, flagTarget } =
  require("./ai-target-recovery.ts");
function current() {
  const f = example();
  Object.assign(f.job.input, { authoring: 1, engine: "legacy", allocationMode: "coverage" });
  f.job.attempt = 2;
  return f;
}

test("initial plan contracts agree for strict and fallback, one or sixteen scored subtasks", () => {
  const {job,source,plan} = current();
  for (const n of [1,16]) {
    const p = {...plan, subtasks:Array.from({length:n},(_,i)=>({
      ...plan.subtasks[0],id:i+1,points:100/n,coverage:Array(12).fill("a".repeat(4000))
    }))};
    const resolve = value => resolveTestPlan(job,source,value,options);
    assert.equal(resolve(p).subtasks.length,n);
    const row = p.subtasks[n-1];
    const reject = (key, value, reason) => {
      const invalid = structuredClone(p);
      invalid.subtasks[n-1][key] = value;
      assert.throws(()=>resolve(invalid), e=>e.reason === reason && (reason === "score_total" || e.index === n-1) && !JSON.stringify(e).includes(secret));
    };
    reject("coverage", [...row.coverage,"one too many"],"coverage_too_many");
    reject("coverage", ["a".repeat(4001)],"text_too_long");
    reject("id", "1", "type_mismatch");
    reject("id", 1001, "out_of_range");
    if (n > 1) reject("id",1,"id_duplicate");
    reject("points", row.points + 0.1,"score_total");
    reject("constraints",null,"type_mismatch");
    reject(secret, secret, "unknown_key");
    const partial = structuredClone(p);
    delete partial.subtasks[n-1].coverage;
    assert.throws(()=>resolve(partial),e=>e.reason==="missing_field" && e.field==="coverage");
    partial.subtasks[n-1].coverage=[];
    partial.subtasks[n-1].points += 5e-7;
    assert.equal(resolve(partial).subtasks.length,n);
    partial.subtasks[n-1].points += 1e-6;
    assert.throws(()=>resolve(partial), /INVALID_SUBTASK_SCORES/);
  }
  for (const [type,mode] of [["Traditional","run-twice"],["Interaction","run-twice"],["Communication","grader"],["Communication","run-twice"]]) {
    const {output,instructions} = initialContract(type,mode);
    assert.equal(output.schema.additionalProperties,false);
    assert.equal(output.schema.properties.subtasks.items.properties.coverage.maxItems,12);
    assert.match(instructions,/0\.\.12/);
    const provider = structuredOutputBody({type:"responses", structuredOutput:"json_schema"},output);
    assert.equal(provider.text.format.name,"initial_test_plan_v1");
    assert.deepEqual(structuredOutputBody({type:"anthropic",structuredOutput:"json_schema"},output),{});
    assert.deepEqual(structuredOutputBody({type:"chat",structuredOutput:"prompt_fallback"},output),{});
    const p = { ...plan, ...(type !== "Traditional" && { protocolInputFormat:"integer",protocolDescription:"dialogue" }),
      ...(type === "Communication" && {communicationMode:mode}),...(mode === "grader" && {publicInterface:"int answer(int x);"}) };
    assert.deepEqual(Object.keys(p).sort(),output.schema.required.sort());
    const resolve = value => resolveTestPlan(job,source,value,{...options,problemType:type,communicationMode:mode});
    assert.equal(resolve(p).timeLimitMs,source.judgeInfo.timeLimit);
    delete p.fileIo;
    assert.throws(()=>resolve(p), e=>e.reason==="missing_field" && e.field==="fileIo");
  }
});

test("one bounded initial repair is saved before dispatch and revalidated, including on interruption", async () => {
  for (const scenario of ["accepted","exhausted","JOB_CANCELLED","JOB_LEASE_LOST","interrupted"]) {
    const {job,svc,source,plan} = current();
    const calls = [], states = [];
    const run = () => svc.testdata(job,{id:1},{id:1,type:"Traditional"},{llm:{}},source,0,100);
    svc.checkpoint = async (current,step) => {
      states.push(structuredClone(current.state));
      current.step=step;
      if (current.state.authoringValidation && scenario.startsWith("JOB_")) throw Error(scenario);
    };
    svc.roleModel = async (role,_,prompt,_image,spec) => {
      calls.push(role);
      if (role==="testdata.quality-plan") throw Error("QUALITY_REACHED");
      assert.equal(spec.name,"initial_test_plan_v1");
      assert.match(prompt,/supplied limits/);
      if (role==="testdata.plan") return {...plan, [secret]:secret};
      assert.equal(role,"testdata.plan-repair");
      assert.match(prompt,/unknown_key/);
      assert(!prompt.includes(secret));
      assert.equal(states.at(-1).authoringRepairs["plan-repair"].status,"pending");
      if (scenario==="interrupted" && calls.length===2) throw Error("INTERRUPTED");
      return scenario==="exhausted" ? {...plan,subtasks:[]} : plan;
    };
    if (scenario==="interrupted") await assert.rejects(run(),/INTERRUPTED/);
    await assert.rejects(run(),new RegExp(scenario==="exhausted" ? "INVALID_TEST_PLAN" :
      scenario.startsWith("JOB_") ? scenario : "QUALITY_REACHED"));
    assert(!JSON.stringify(states).includes(secret));
    assert.equal(calls.filter(role=>role==="testdata.plan").length,1);
    assert.equal(job.state.authoringValidation.initialRejected, scenario==="exhausted"?2:1);
    assert.equal(job.state.planRepair?.spent || 0,0);
    if (scenario.startsWith("JOB_")) assert.equal(calls.length,1);
    if (scenario==="exhausted") {
      assert.equal(job.state.plan,undefined);
      assert.equal(job.state.authoringRepairs["plan-repair"].status,"exhausted");
      assert.equal(states.at(-1).authoringValidation.history.at(-1).remaining,0);
    }
  }
});

test("program admission distinguishes malformed envelopes, absent entry, library, byte limit and conflict",()=>{
  for(const [text,reason] of [["","empty_program"],["```python\nint main(){}\n```","invalid_envelope"],
    ["```cpp\nint main(){}","invalid_envelope"],["// main(){}","missing_entry"],['const char* s="main(";',"missing_entry"],
    ["/* main ( */ void f(){}","missing_entry"],["int main(){}"+"测".repeat(100000),"program_too_large"],
    ["TARGET_INFEASIBLE","target_infeasible"]]) {
    assert.throws(()=>decodeProgram(text,false,true),e=>e.reason===reason);
  }
  assert.equal(decodeProgram("```c++\nint main(){}\n```"),"int main(){}");
  assert.equal(decodeProgram("int answer(){return 1;}",true),"int answer(){return 1;}");
  assert.throws(()=>decodeProgram("",true),e=>e.reason==="empty_program");
});

test("one challenge correction keeps slot, target and durable budget across cancellation",async()=>{
  const {job} = current();
  const target = {id:"first"};
  job.state.qualityPlan={targets:[target,{id:"second"}]};
  const sent=[];
  const send = async (role,prompt)=>{
    sent.push(role);
    return role.endsWith("repair") ? "int main(){}" : "No program: "+secret;
  };
  const run = (t,save) => authorChallenge(job,0,t,"original",send,()=>{},save);
  await assert.rejects(run(target,async()=>{throw Error("JOB_LEASE_LOST");}),/JOB_LEASE_LOST/);
  assert.deepEqual(sent,["testdata.challenge"]);
  assert(!JSON.stringify(job.state).includes(secret));
  await assert.rejects(run({id:"second"},async()=>{}),/INVALID_AI_QUALITY_PLAN/);
  assert.equal(await run(target,async()=>{}),"int main(){}");
  assert.deepEqual(sent,["testdata.challenge","testdata.challenge-repair"]);
  await assert.rejects(authorChallenge(job,1,{id:"second"},"next",send,()=>{},async()=>{}),/INVALID_GENERATED_CODE/);
  assert.equal(sent.length,3);
  assert.equal(job.state.authoringValidation.history.at(-1).ordinal,2);
});

test("replace only unsuitable obligations with fresh identities, regenerate dependents and requalify retained siblings",()=>{
  const {job,plan,source} = current();
  const quality = require("./ai-quality.fixture.cjs").qualityState().qualityPlan;
  quality.targets.push({...quality.targets[0],id:"qualified",algorithm:"A different defect"});
  const artifacts={challenges:quality.targets.map(t=>({...t,code:"source-"+t.id}))};
  Object.assign(job.state,{qualityPlan:quality,plan,qualityArtifacts:artifacts,caseAllocation:{count:20},makeCode:"old",
    allocationApproval:"old",workflow:{compiled:{stale:true},candidates:[{}],receipts:{stale:true}}});
  const issue=rejectAuthoring(job,{stage:"preflight",role:"challenge",field:"target",ordinal:1,reason:"public_baseline",next:"replace",sample:1,verdict:"WA"});
  flagTarget(job,quality.targets[0].id,issue);
  assert(reserveReplacement(job));
  assert.equal(reserveReplacement(job),false);
  const {prompt}=replacementRequest(job,source);
  assert(!prompt.includes("PRIVATE_SENTINEL"));
  const valid = {...quality.targets[0],algorithm:"Boundary typo",reason:"Loses an equality",construction:"Use the upper boundary."};
  for(const raw of [{targets:[]},{targets:[quality.targets[0]]},{targets:[{...valid,subtasks:[123]}]},{targets:[{...valid,kind:"slow"}]},{targets:[valid],extra:true}])
    assert.throws(()=>replacementPlan(job,raw),/INVALID_AI_QUALITY_PLAN/);
  const replaced=replacementPlan(job,{targets:[valid]});
  assert.deepEqual(replacementPlan(job,{targets:[valid]}),replaced);
  assert.notEqual(replaced.targets[0].id,quality.targets[0].id);
  assert.equal(replaced.targets[1].id,"qualified");
  installReplacement(job,replaced);
  assert.equal(artifacts.challenges[0],undefined);
  assert.equal(artifacts.challenges[1].code,"source-qualified");
  assert.deepEqual(job.state.workflow.candidates,[]);
  for(const key of ["caseAllocation","makeCode","allocationApproval"]) assert.equal(job.state[key],undefined);
  assert(!reserveReplacement(job));
});

test("bounded validation projection never exports arbitrary keys, private indexes or explanations",()=>{
  const {job} = current();
  for(let i=0;i<21;i++)
    rejectAuthoring(job,{stage:"preflight",role:"challenge",field:"target",reason:"private_baseline",next:"review",sample:50,verdict:"WA",index:8,bytes:13,raw:secret});
  job.state.authoringValidation.history[0].field=secret;
  const safe=visibleValidation(job.state);
  assert.equal(safe.baselines,21);
  assert.equal(safe.history.length,15);
  assert(!/UNEXPECTED_MODEL_VALUE|sample|verdict|index|bytes/.test(JSON.stringify(safe)));
});

test("only an explicit retry of a legacy rejection may adopt the new contract",()=>{
  const {job,svc}=current();
  const { recoveryEnabled }=require("./ai-authoring-validation.ts");
  delete job.input.features.authoringRecovery;
  assert(!recoveryEnabled(job.input,job.state));
  for(const error of ["INVALID_TEST_PLAN","INVALID_GENERATED_CODE","AI_NOVEL_TARGET_REQUIRED: x"]) {
    job.error=error;
    assert(recoveryEnabled(job.input,svc.retryState(job)));
    assert(!recoveryEnabled(job.input,job.state));
  }
  for(const error of ["PROBLEM_CHANGED_DURING_AI","RESPONSE_RECOVERY_INTERRUPTED","PROVIDER_ACKNOWLEDGEMENT_UNKNOWN"]) {
    job.error=error;
    assert(!recoveryEnabled(job.input,svc.retryState(job)));
  }
  job.error="INVALID_TEST_PLAN";
  job.input.features.authoringRecovery=0;
  assert(!recoveryEnabled(job.input,svc.retryState(job)));
  job.input.features.authoringRecovery=1;
  job.input.features.dispatch=0;
  assert(!recoveryEnabled(job.input,svc.retryState(job)));
});

test("retry comparison recognizes the original prompt after both it and a correction fail", async()=>{
  const {job,svc,source,plan}=current();
  const { rejectedRequestMatch }=require("./ai-retry-preview.ts");
  const { renderedIdentity, promptVersionOf }=require("./ai-model-policy.ts");
  const { SYSTEM }=require("./graph/text-port.ts");
  svc.checkpoint=async()=>{};
  svc.roleModel=async(role,_,prompt,image,output)=>{
    if(role.endsWith("repair")) assert.equal(rejectedRequestMatch(job,source),"correction");
    job.state.workflow.stages.push({stage:role,status:"completed",
      renderedDigest:renderedIdentity(promptVersionOf(job,role),SYSTEM,prompt,image,output)});
    return {...plan,[secret]:secret};
  };
  await assert.rejects(svc.testdata(job,{id:1},{id:1,type:"Traditional"},{llm:{}},source,0,100), /INVALID_TEST_PLAN/);
  assert.equal(rejectedRequestMatch(job,source),"identical");
  job.input.count++;
  assert.equal(rejectedRequestMatch(job,source),"changed");
  delete job.state.rejectedRequests;
  assert.equal(rejectedRequestMatch(job,source),"unknown");
});

test("the first confirmed capacity redesign retains independent sources and charges one generator",()=>{
  const {job,svc,source,plan}=current();
  const {canRedesignGenerator,generatorPolicy}=require("./ai-authoring-validation.ts");
  const {promptVersionOf}=require("./ai-model-policy.ts");
  const {planAttempt}=require("./ai-task-plan.ts");
  const {generatorDiversity}=require("./ai-authoring-prompts.ts");
  const {qualityPlan}=require("./ai-quality.fixture.cjs").qualityState();
  Object.assign(job,{status:"failed",problemId:1,action:"testdata",error:"SANDBOX_GENERATION_FAILED"});
  delete job.input.features.generatorDiversity;
  Object.assign(job.state,{
    dataset:{version:1,id:"retained"},testdataSnapshotHash:"snapshot",plan,qualityPlan,
    qualityArtifacts:{version:1,smallMakeCode:"s",oracleCode:"o",alternatives:[{code:"alt"}],
      challenges:qualityPlan.targets.map(t=>({...t,code:"challenge"}))},
    makeCode:"original",stdCode:"solution",validatorCode:"validator",caseProgress:{generated:4},
    workflow:{candidates:[{status:"qualified"}],compiled:{std:"v1"},receipts:{old:true},blocking:{kind:"failure"}},
    repair:{version:1,revisions:[],review:{reason:"CAPACITY",roles:[],kind:"insufficient_case_capacity",role:"make",phase:"generate",observationId:secret}}
  });
  assert(canRedesignGenerator(job));
  assert.equal(generatorPolicy(job),0);
  assert.equal(svc.retryState(job).makeCode,"original");
  const state=svc.retryState(job,"regenerate");
  const next={...job,state};
  assert.equal(state.makeCode,undefined);
  assert.equal(state.caseProgress,undefined);
  assert.deepEqual(state.workflow.candidates,[]);
  assert(!state.workflow.blocking && !state.workflow.receipts && !state.repair.review);
  assert.equal(job.state.makeCode,"original");
  assert.equal(job.state.workflow.candidates.length,1);
  for(const key of ["stdCode","validatorCode","qualityArtifacts","dataset","qualityPlan","plan"])
    assert.deepEqual(state[key],job.state[key]);
  assert.equal(promptVersionOf(next,"testdata.make"),7);
  assert.equal(state.generatorDiversityVersion,3);
  for (const version of [1,2]) {
    const old={...job,state:{...job.state,generatorRedesigned:true,generatorDiversityVersion:version}};
    assert.equal(promptVersionOf(old,"testdata.make"),2*version+1);
    assert(canRedesignGenerator(old));
    const resume=svc.retryState(old);
    assert.equal(resume.generatorDiversityVersion,version);
    assert.equal(resume.makeCode,"original");
    const migrated=svc.retryState(old,"regenerate");
    assert.equal(promptVersionOf({...job,state:migrated},"testdata.make"),7);
    assert(!canRedesignGenerator({...old,state:{...old.state,generatorDiversityVersion:migrated.generatorDiversityVersion}}));
  }
  assert(!generatorDiversity(true,true).includes(secret));
  assert.equal(generatorPolicy(next),3);
  const {repeats,reuses,estimate}=planAttempt({job:next,action:job.action,input:job.input,snapshot:source,mode:"regenerate"});
  assert.equal(estimate.ordinary.min,1);
  assert.equal(estimate.ordinary.max,1);
  for(const step of ["testdata.make","testdata.qualify","testdata.generate-data"])
    assert(repeats.some(item=>item.step===step),step);
  for(const step of ["testdata.validator","testdata.std","testdata.challenge","testdata.quality-plan"])
    assert(reuses.some(item=>item.step===step),step);
  for(const forbidden of [{pinnedReference:true},{generatorRedesigned:true},{protectedBaseline:true},{generated:{}},{testdataManifestId:"sealed"},
    {dataset:undefined},{repair:{review:{...job.state.repair.review,kind:"challenge_survived"}}}])
    assert(!canRedesignGenerator({...job,state:{...job.state,...forbidden}}));
  assert(!canRedesignGenerator({...job,input:{...job.input,engine:"graph"}}));
});

test("small-case capacity requests a new paired domain and oracle once, without revealing observations", () => {
  const {job,svc,source,plan} = current();
  const {canRedesignDifferential,retainedCorrections} = require("./ai-authoring-validation.ts");
  const {differentialRequest,acceptDifferential} = require("./ai-differential-plan.ts");
  const {promptVersionOf} = require("./ai-model-policy.ts");
  const {planAttempt} = require("./ai-task-plan.ts");
  Object.assign(job,{status:"failed",problemId:1,action:"testdata",error:"SANDBOX_GENERATION_FAILED"});
  delete job.input.features.differentialDiversity;
  Object.assign(job.state,{
    dataset:{version:1,id:"retained"},testdataSnapshotHash:"snapshot",plan,
    ...require("./ai-quality.fixture.cjs").qualityState(),
    makeCode:"original",stdCode:"solution",validatorCode:"validator",
    caseProgress:{generated:3},sharedQualificationOffset:12345, qualificationReceipts:[secret],
    workflow:{candidates:[{}],compiled:{std:"v1"},receipts:{old:true},
      blocking:{kind:"qualification_failed",failureKind:"insufficient_case_capacity",role:"quality-small-make",subject:secret}}
  });
  assert(canRedesignDifferential(job));
  assert(!svc.retryState(job).differentialPlan);
  const state=svc.retryState(job,"regenerate");
  const next={...job,state};
  assert(!canRedesignDifferential(next));
  assert.equal(promptVersionOf(next,"testdata.quality-plan"),4);
  for(const field of ["smallMakeCode","oracleCode"]) {
    assert(!state.qualityArtifacts[field]);
    assert(job.state.qualityArtifacts[field]);
  }
  assert.equal(state.makeCode, "original");
  for (const field of ["stdCode","validatorCode","qualityPlan","plan","dataset"])
    assert.deepEqual(state[field],job.state[field]);
  for (const field of ["alternatives","challenges"])
    assert.deepEqual(state.qualityArtifacts[field],job.state.qualityArtifacts[field]);
  assert(!state.workflow.blocking && !state.workflow.receipts && !state.sharedQualificationOffset &&
    !state.caseProgress && !state.qualificationReceipts);
  const estimate=planAttempt({job:next,action:job.action,input:job.input,snapshot:source,mode:"regenerate"});
  assert.deepEqual(estimate.estimate.ordinary,{min:3,max:3});
  for(const step of ["quality-plan","small-make","oracle"])
    assert(estimate.repeats.some(item=>item.step==="testdata."+step));
  for(const step of ["make","alternative","challenge"])
    assert(estimate.reuses.some(item=>item.step==="testdata."+step));
  const req=differentialRequest(next,source);
  assert(!JSON.stringify(req).includes(secret));
  assert.match(req.prompt,/64 DISTINCT/);
  assert.deepEqual(req.output.schema.required,["oracleMethod","smallInputStrategy"]);
  const revision={smallInputStrategy:"A broad legal family",oracleMethod:"Independent exact recurrence"};
  for(const malformed of [null,42,{},[],{...revision,targets:[]},{...revision,oracleMethod:""},
    {...revision,smallInputStrategy:42},{...revision,oracleMethod:"x".repeat(4001)}])
    assert.throws(()=>acceptDifferential(next,malformed),/INVALID_AI_QUALITY_PLAN/);
  assert.equal(state.differentialPlan.status,"pending");
  for(const changed of [{protectedBaseline:true},{testdataSnapshotHash:"changed"}])
    assert.throws(()=>differentialRequest({...next,state:{...state,...changed}},source),/INVALID_RETRY_MODE/);
  state.differentialPlan.generationId="unsettled";
  assert.deepEqual(retainedCorrections(state),["unsettled"]);
  acceptDifferential(next,revision);
  assert.deepEqual(state.qualityPlan,{...job.state.qualityPlan,...revision});
  assert.deepEqual(retainedCorrections(state),[]);
  assert.equal(state.differentialPlan.status,"accepted");
  assert.throws(()=>acceptDifferential(next,revision),/INVALID_AI_QUALITY_PLAN/);
  for(const blocked of [{generated:{}},{protectedBaseline:true},{testdataManifestId:"sealed"},
    {pinnedReference:true},{differentialPlan:state.differentialPlan},{workflow:{blocking:{...job.state.workflow.blocking,role:"std"}}}])
    assert(!canRedesignDifferential({...job,state:{...job.state,...blocked}}));
  assert(!canRedesignDifferential({...job,input:{...job.input,engine:"graph"}}));
});

test("confirmed paired redesign resumes on its original contract and refuses invalid or unsolicited changes", async () => {
  for (const scenario of ["resume", "invalid"]) {
    const {job,svc,source,plan} = current();
    Object.assign(job,{problemId:1,status:"failed",action:"testdata",error:"SANDBOX_GENERATION_FAILED"});
    Object.assign(job.state,{
      ...require("./ai-quality.fixture.cjs").qualityState(),plan,
      testdataSnapshotHash:svc.testdataFingerprint(source),
      dataset:{version:1,id:"existing"},
      makeCode:"int main(){}",stdCode:"int main(){}",validatorCode:"int main(){}",stdFileIo:null
    });
    const workflow = require("./ai-workflow-state.ts").workflowState(job.state);
    workflow.blocking={kind:"qualification_failed",failureKind:"insufficient_case_capacity",role:"quality-small-make",subject:secret};
    job.state=svc.retryState(job,"regenerate");
    svc.prepareDataset=async()=>{}; // Dataset is already attached in this DB-free test.
    const run=()=>svc.testdata(job,{id:1},{id:1,type:"Traditional"},{llm:{}},source,0,100);
    const requests=[];
    svc.checkpoint=async(j,step)=>{
      j.step=step;
      if (j.state.differentialPlan?.status==="accepted") throw Error("PLAN_ACCEPTED");
    };
    svc.roleModel=async (role,_,prompt,_image,spec)=>{
      assert.equal(role,"testdata.quality-plan");
      assert.equal(spec.name,"differential_plan");
      assert(!prompt.includes(secret) && !prompt.includes("PRIVATE_SENTINEL"));
      requests.push(prompt);
      if (scenario==="invalid") return {oracleMethod:"changed",targets:[]};
      if (requests.length===1) throw Error("INTERRUPTED");
      return {smallInputStrategy:"Expanded legal domain",oracleMethod:"Exact enumeration"};
    };
    if (scenario==="invalid") {
      await assert.rejects(run(),/AI_PLAN_REPAIR_EXHAUSTED/);
      await assert.rejects(run(),/AI_PLAN_REPAIR_EXHAUSTED/);
      assert.equal(job.state.differentialPlan.status,"review");
      assert.equal(requests.length,1);
    } else {
      await assert.rejects(run(),/INTERRUPTED/);
      await assert.rejects(run(),/PLAN_ACCEPTED/);
      assert.equal(job.state.qualityPlan.oracleMethod,"Exact enumeration");
      assert.equal(requests.length,2);
      assert.equal(requests[0],requests[1]);
    }
  }
});

test("new coverage rules distinguish published examples from the fresh cases while old in-flight prompts remain stable",async()=>{
  const {promptVersionOf}=require("./ai-model-policy.ts");
  for(const version of [1,2,3]){
    const {svc,job,plan,source,quality}=current();
    job.input.features.generatorDiversity=version;
    job.state.dataset={version:1,id:"existing"};
    svc.prepareDataset=async()=>{};
    svc.checkpoint=async()=>{};
    const requests={};
    svc.roleModel=async(role,_,prompt)=>{
      requests[role]=prompt;
      if(role==="testdata.plan")return {...plan,subtasks:[{...plan.subtasks[0],coverage:["Published sample cases"]}]};
      if(role==="testdata.quality-plan")return quality;
      throw Error("unexpected role");
    };
    const provider=require("./ai-provider.ts");
    const old=provider.generateText;
    provider.generateText=async(_,system,prompt)=>{
      requests.make=prompt;
      throw Error("MAKE_REACHED");
    };
    try{
      await assert.rejects(svc.testdata(job,{id:1},{id:1,type:"Traditional"},{llm:{}},source,0,100),/MAKE_REACHED/);
    }finally{provider.generateText=old;}
    assert.equal(promptVersionOf(job,"testdata.plan"),version===1?2:3);
    assert.equal(promptVersionOf(job,"testdata.make"),2*version);
    assert.equal(requests["testdata.plan"].includes("checks published examples separately"),version>=2);
    assert.equal(requests.make.includes("Implement each case index exactly"),version===1);
    assert.equal(requests.make.includes("Never assign a slot to reproducing samples"),version>=2);
    assert.equal(requests.make.includes("within the same legal family"),version<3);
    assert.equal(requests.make.includes("ordinals 0 through 7"),version===3);
    assert.equal(requests.make.includes("draws 2 through 7"),version===3);
    assert.equal(requests.make.includes("EVERY tiny input"),version===3);
    assert.equal(requests.make.includes("Keep minimum index 1 and maximum index 2 on the first draw."),version===3);
    assert.equal(requests.make.includes("nearest legal sizes in the same family"),version<3);
    assert(!requests.make.includes("PRIVATE_SENTINEL"));
    assert.deepEqual(job.state.plan.subtasks[0].coverage,["Published sample cases"]);
  }
});

test("zero-pass batches get a single two-program retry with stable targets, solvers, and unrelated builds",()=>{
  const {job,svc,source,plan}=current();
  const {pairingIndex,rememberQualification,requireNewPairSource}=require("./ai-challenge-coverage.ts");
  const {planAttempt}=require("./ai-task-plan.ts");
  Object.assign(job,{status:"failed",problemId:1,action:"testdata",error:"TESTDATA_QUALITY_GATE_FAILED"});
  Object.assign(job.state,{dataset:{version:1},testdataSnapshotHash:"snapshot",plan,
    ...require("./ai-quality.fixture.cjs").qualityState([1,2]),makeCode:"original",stdCode:"solution",validatorCode:"validator",
    dependencies:{version:1,sources:{std:"ok","quality-small-make":"ab"},builds:{std:"ok","quality-challenge-0":"cd"},qualifications:{old:"stale"}},
    workflow:{compiled:{std:true},candidates:[{}],blocking:{kind:"qualification_failed",failureKind:"invalid_challenge",role:"quality-challenge-0"}}});
  const checks=["pass","WA","WA","RE","TLE"].flatMap((outcome,i)=>[
     {phase:"differential",role:"validator",args:[i?"2":"1"],input:secret+i,outcome:"pass"},
     {phase:"differential",role:"quality-challenge-0",args:[],input:secret+i,basis:i<3?"candidate_oracle":undefined,outcome},
  ]);
  for(let i=0;i<2;i++)rememberQualification(job.state,checks,job.state.qualityArtifacts.challenges,[0]);
  assert.deepEqual(job.state.challengeCoverage,[
    {ordinal:1,group:1,passed:1,wrong:0,runtime:0,resource:0},
    {ordinal:1,group:2,passed:0,wrong:2,runtime:1,resource:1}]);
  assert(job.state.repeatedZeroPass);
  assert.equal(pairingIndex(job),0);
  for (const mode of ["regenerate",undefined]){
    const state=svc.retryState(job,mode);
    const next={...job,state};
    assert.equal(pairingIndex(next),undefined);
    assert.equal(state.stdCode,"solution");assert.equal(state.makeCode,"original");
    assert.equal(state.qualityArtifacts.oracleCode,job.state.qualityArtifacts.oracleCode);
    assert.equal(state.qualityArtifacts.smallMakeCode,undefined);
    assert(!state.qualityArtifacts.challenges[0]);
    assert.deepEqual(state.dependencies.builds,{std:"ok"});
    assert.deepEqual(state.dependencies.qualifications,{});
    assert.throws(()=>requireNewPairSource(state,"quality-small-make",job.state.qualityArtifacts.smallMakeCode),/AI_UNCHANGED_PATCH/);
    const estimate=planAttempt({job:next,action:job.action,input:job.input,snapshot:source,mode});
    assert.deepEqual(estimate.estimate.ordinary,{min:2,max:2});
    assert(!JSON.stringify(estimate).includes(secret));
    assert.throws(()=>svc.retryState({...next,error:"AI_UNCHANGED_PATCH"}),/AI_REPAIR_REVIEW_REQUIRED/);
  }
  for(const blocked of [{protectedBaseline:true},{testdataManifestId:"sealed"},{generated:{}},{challengeCoverage:[]}])
    assert.equal(pairingIndex({...job,state:{...job.state,...blocked}}),undefined);
  const legacy={...job,state:{...job.state,challengeCoverage:[],repair:{review:{role:"quality-challenge-0",reason:"UNCHANGED",kind:"invalid_challenge"}}}};
  assert.equal(pairingIndex(legacy),0);
});

test("v2 requires an ordered group policy and converts one-based dependencies exactly once",()=>{
 const {job,source,plan}=current();
 const {decideScoring,publishedSubtasks,existingScoring}=require("./ai-judging-contract.ts");
 const v2=initialContract("Traditional","run-twice",2);
 assert.equal(v2.output.name,"initial_test_plan_v2");
 assert(v2.output.schema.properties.subtasks.items.required.includes("dependencies"));
 const input={...plan,subtasks:["GroupMin","GroupMul","Sum"].map((scoringType,i)=>({
   ...plan.subtasks[0],id:i+1,points:[10,30,60][i],scoringType,dependencies:i?[i]:[],
   timeLimitMs:i===0?1000:null,memoryLimitMiB:i===1?64:null}))};
 const resolve=v=>resolveTestPlan(job,source,v,options);
 assert.throws(()=>resolve(input),/INVALID_TEST_PLAN/);
 job.input.scoringPlanVersion=2;
 const result=resolve(input);
 assert.deepEqual(resolveTestPlan(job,source,result,{...options,resumed:true}),result);
 const {decision}=decideScoring(null,result.subtasks,true);
 const groups=publishedSubtasks(decision,[1,2,3],[{subtask:2}],()=>({inputFile:"2.in",outputFile:"2.out"}));
 assert.equal(groups[0].scoringType,"GroupMin");
 assert.equal(groups[0].timeLimit,1000);
 assert.equal(groups[1].memoryLimit,64);
 assert.equal(groups[1].scoringType,"GroupMul");
 assert.deepEqual(groups[1].dependencies,[0]);
 assert.deepEqual(groups[2].dependencies,[1]);
 assert.deepEqual(existingScoring({subtasks:groups},true).unsupported,[]);
 groups[1].testcases[0].timeLimit=17;
 const existing=existingScoring({subtasks:groups},true);
 assert.deepEqual(existing.unsupported,[{code:"CASE_LIMITS",subtask:2}]);
 const {review}=decideScoring(existing,result.subtasks,true);
 assert.equal(review.proposed.subtasks[0].timeLimit,1000);
 for(const change of [{id:4},{scoringType:"Invalid"},{dependencies:[1,1]},{dependencies:[3]},{dependencies:[0]},{timeLimitMs:60001},{memoryLimitMiB:0},{unknown:"private"}]){
   const bad=structuredClone(input);Object.assign(bad.subtasks[1],change);assert.throws(()=>resolve(bad));
 }
});

function checkerGoal(mode, text) {
  const { job, source, plan } = example();
  Object.assign(job.input, { authoring: 1, scoringPlanVersion: 2 });
  if (mode === "points") job.input.judgeReview = { checker: mode, confirmed: true };
  source.statements[0].contentSections.push({ type: "Text", sectionTitle: "Output", text });
  Object.assign(plan.subtasks[0], { scoringType: "Sum", dependencies: [], timeLimitMs: null, memoryLimitMiB: null });
  plan.checkerExample = {
    subtask: 1, input: "2\n", answer: "1\n", wrong: "4\n",
    alternative: mode === "constructive" ? "2\n" : "1\n",
    ...(mode === "tolerance" && { alternative: "1.0000099\n", outside: "1.0000101\n" }),
    ...(mode === "points" && { partial: "3\n", score: 42.5 })
  };
  return { job, source, plan };
}

for (const [mode, text] of [
  ["constructive", "Print any valid coloring."],
  ["constructive", "若有多组解，输出任意一组。"],
  ["special", "This problem uses a special judge."],
  ["special", "本题采用特殊评测。"],
  ["tolerance", "Absolute error 1e-5."],
  ["points", "You may earn partial credit."]
]) test(`versioned ${mode} judging binds legal, wrong and malformed controls for ${text}`, () => {
  const { job, source, plan } = checkerGoal(mode, text);
  const { requiredCheckerTest } = require("./ai-test-plan.ts");
  const { aiRunProfiles } = require("./ai-run-profiles.ts");
  const { judgePreview } = require("./ai-judge-review.ts");
  const { checkerBatch, checkExampleScores } = require("./ai-checker-example.ts");
  const { controlAuthorized, controlRequest } = require("./verification/controls.ts");
  const { validControlReport, aiContractDigest } = require("@libreoj/judge-protocol");
  assert.equal(requiredCheckerTest(job, source), mode);
  const estimate = judgePreview(job.input, undefined, source);
  assert.deepEqual(estimate.gaps, []);
  if (mode !== "points") {
    assert.equal(estimate.comparison, mode);
    assert(judgePreview({ judgeReview: { checker: "exact", confirmed: true } }, undefined, source)
      .gaps.includes("AI_CHECKER_CONFLICT"));
  }
  const { checkerExample, ...missing } = plan;
  assert.throws(() => resolveTestPlan(job, source, missing, options), /INVALID_TEST_PLAN/);
  const resolved = resolveTestPlan(job, source, plan, options);
  assert.equal(resolved.needsSpj, true);
  assert.deepEqual(job.state.checkerExample, checkerExample);
  assert(!("checkerExample" in resolved));
  assert.deepEqual(resolveTestPlan(job, source, resolved, { ...options, resumed: true }), resolved);
  const { profiles } = aiRunProfiles("Traditional", source.judgeInfo, resolved, null);
  const batch = checkerBatch(job.id, mode, checkerExample, {
    profiles, validatorCode: "int main(){}", checkerCode: "int main(){ return 1; }"
  });
  const request = controlRequest(batch);
  assert(controlAuthorized(request));
  assert(!JSON.stringify(request.controls.items).includes("expected"));
  for (const label of ["legal", "correct", "missing", "excess", "semantic",
    ...(mode === "points" ? ["partial"] : mode === "tolerance" ? ["absolute","alternative","nonfinite"]
      : mode === "constructive" ? ["alternative"] : [])])
    assert(batch.fixtures.some(f => f.label === label), label);
  const rows = batch.fixtures.map(({ item, expected }, index) => ({
    index, runs: [{ role: item.kind, timeMs: 1, memoryBytes: 1,
      ...(item.kind === "validator" ? { verdict: "accept" } : { verdict: "score", score: expected }) }]
  }));
  assert(validControlReport(request, { version: 1, rows, basis: aiContractDigest(request.controls) }));
  checkExampleScores(batch.fixtures, rows);
  for (const row of rows) {
    const broken = structuredClone(rows);
    const run = broken[row.index].runs[0];
    if (run.verdict === "accept") run.verdict = "reject";
    else run.score = run.score === 100 ? 0 : 100;
    assert.throws(() => checkExampleScores(batch.fixtures, broken), /AI_CHECKER_CONTROL_FAILED/);
  }
  request.controls.items.reverse();
  assert(!controlAuthorized(request));
});

test("comparison review rejects ambiguous labels, conflicting files and duplicate or inverted examples", () => {
  const { multipleAnswers, specialJudge } = require("./ai-judge-detection.ts");
  for (const s of ["Print one integer.", "Do not print any valid coloring.", "本题不使用特殊评测。", "No special judge."])
    assert(!multipleAnswers(s) && !specialJudge(s), s);
  const { readCheckerExample } = require("./ai-checker-example.ts");
  const { job, source, plan } = checkerGoal("constructive", "Output any valid coloring.");
  for (const extra of [{ subtask: 2 }, { wrong: " 1 " }, { alternative: "1\n" }, { hidden: true }])
    assert.throws(() => readCheckerExample({ ...plan.checkerExample, ...extra }, "constructive", 1));
  assert.throws(() => readCheckerExample({ ...plan.checkerExample, outside: "1.5\n" }, "tolerance", 1));
  source.judgeInfo.checker = { type: "tokens", caseSensitive: true };
  assert.throws(() => resolveTestPlan(job, source, plan, options), /AI_CHECKER_CONFLICT/);
});

test("a general all-tests rule applies by default and a confirmed local override takes precedence",()=>{
  const {sourceScoringStyle}=require("./ai-judge-detection.ts");
  for (const phrase of ["You must pass all tests in a subtask to score.","你需要通过一个子任务内的所有测试点才能取得这个子任务的分数。"]) {
    const {job,source,plan}=current();
    job.input.scoringPlanVersion=2;
    source.statements[0].contentSections.push({type:"Text",sectionTitle:"Scoring",text:phrase});
    for (const group of plan.subtasks) Object.assign(group,{scoringType:"Sum",dependencies:[],timeLimitMs:null,memoryLimitMiB:null});
    assert.equal(resolveTestPlan(job,source,plan,options).subtasks[0].scoringType,"GroupMin");
    job.input.judgeReview={confirmed:true,scoring:"Sum"};
    assert.equal(resolveTestPlan(job,source,plan,options).subtasks[0].scoringType,"Sum");
  }
  for(const s of ["You need not pass all tests in each group.","无需通过每个子任务内所有的测试点。","Pass all tests in subtask 2.","通过子任务 $3$ 的所有测试点。"])
    assert.equal(sourceScoringStyle(s),undefined);
});
