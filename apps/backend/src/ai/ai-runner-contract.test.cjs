/* Real judge completions through the backend contract, without fabricated execution records or native sandboxes. */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { runnerFixture, requestFor, admissionFixture, source, esm } = require("./ai-runner-contract.fixture.cjs");
const protocol = require("@libreoj/judge-protocol");
const { currentExecution } = require("./ai-operation.ts");

async function consume(fixture, request) {
  const job = { id: request.jobId, state: {}, input: {}, step: "testdata.candidate-preflight", progress: 50 };
  // AiExecutionService supplies its own logical-operation metadata; it cannot repair a missing execution field.
  const result = await fixture.workflow.runSandbox(job, request, async () => {});
  const emitted = fixture.calls.events.filter(event => event.type === "complete").at(-1);
  assert.equal(result.execution, emitted.execution, "the backend consumed the exact runner record");
  assert.deepEqual(currentExecution(emitted), emitted.execution);
  assert.equal(emitted.execution.contract, protocol.AI_EXECUTION_PROTOCOL_VERSION);
  assert.equal(emitted.execution.qualityPolicy, protocol.AI_QUALITY_POLICY_VERSION);
  assert.equal(emitted.execution.receiptVersion, protocol.AI_RECEIPT_VERSION);
  assert.equal(result.operation.origin, "local");
  assert.equal(result.validation.profiles, protocol.aiContractDigest(request.profiles));
  return result;
}

for (const operation of ["qualify", "generate", "validate-reference", "replay"]) {
  test(`real ${operation} completion satisfies the backend execution and workflow contracts`, async t => {
    const fixture = runnerFixture(t);
    const request = requestFor(operation);
    if (operation === "replay") fs.writeFileSync(path.join(fixture.layout.sampleDirectory, "replay.input"), "3\n");
    const result = await consume(fixture, request);
    const trace = protocol.parseAiJudgeTelemetry(fixture.calls.events.find(event => event.type === "complete").telemetry);
    assert.equal(trace.attemptId, result.execution.attemptId);
    const counts = Object.fromEntries(trace.series.map(row => [row.kind, row.count]));
    assert.equal(counts.compile, fixture.calls.compiled.length);
    assert.equal(counts.freshBuild, result.execution.work.freshBuilds);
    assert.equal(counts.judgeQueue, 1);
    assert.equal(counts.materialize, 1);
    if (operation === "qualify" || operation === "generate") {
      assert.equal(counts.differential, 64);
      assert.equal(counts.distinctInput, 4, "the small generator cycles through four inputs");
      assert.equal(counts.checker, fixture.calls.checker);
      assert.ok(counts.validation >= 64);
      assert.ok(counts.receiptHit > 0);
    }
    assert(fixture.calls.compiled.length > 0);
    assert(fixture.calls.executed.length > 0);
    if (operation === "qualify") {
      assert.equal(result.qualification.fuzzPassed, 64);
      assert.deepEqual(result.qualification.candidates, ["boundary"]);
      assert.equal(result.validation.samplesPassed, 1);
      assert.equal(result.validation.sampleInputsPassed, 1);
    } else if (operation === "generate") {
      assert.equal(result.corpus.length, 5);
      assert.equal(result.validation.quality.challengesKilled, 1);
    } else if (operation === "validate-reference") {
      assert.equal(result.validation.samplesPassed, 1);
      assert.deepEqual(result.files, []);
    } else
      assert.deepEqual(
        result.replay.runs.map(run => run.outcome),
        ["passed", "passed", "passed"]
      );
  });
}

test("qualification resumes actual build/input checkpoints and still emits a current execution record", async t => {
  const fixture = runnerFixture(t);
  const request = requestFor("qualify");
  // The normal backend adapter supplies an operation key for resumable generator inputs.
  const interrupted = { ...structuredClone(request), operationKey: "b".repeat(64) };
  fixture.runner.validate(interrupted);
  let canceled = false;
  await assert.rejects(
    fixture.runner.runGeneration(
      interrupted,
      event => {
        if (event.phase === "quality-differential" && event.completed === 8) canceled = true;
      },
      () => canceled,
      fixture.layout
    ),
    /Generation canceled/
  );
  const builds = fixture.calls.compiled.length;
  assert(builds > 0);
  assert.equal(fixture.calls.executed.filter(name => name === "quality-small-make").length, 8);
  assert(fs.existsSync(path.join(fixture.root, "ai-corpus", request.jobId)));

  const result = await consume(fixture, request);
  assert.equal(result.execution.reuse.builds, builds, "all unchanged binaries came from the checkpoint");
  assert.equal(fixture.calls.compiled.length, builds, "resuming compiled no unchanged program again");
  assert.equal(result.execution.reuse.inputs, 8);
  assert.equal(
    fixture.calls.executed.filter(name => name === "quality-small-make").length,
    64,
    "the eight retained inputs were not generated twice"
  );
  assert.equal(result.qualification.fuzzPassed, 64);
});

test("legacy parsing remains separate from strict current execution acceptance", async t => {
  const fixture = runnerFixture(t);
  const result = await consume(fixture, requestFor("validate-reference"));
  for (const field of ["qualityPolicy", "receiptVersion"]) {
    const legacy = { ...result.execution };
    delete legacy[field];
    assert(protocol.parseAiExecutionRecord(legacy));
    assert.equal(currentExecution({ execution: legacy }), null);
    fixture.workflow.execution = { run: async () => ({ ...result, execution: legacy }) };
    await assert.rejects(
      fixture.workflow.runSandbox(
        { id: "legacy", state: {}, input: {}, step: "validation", progress: 0 },
        { operation: "validate-reference" },
        async () => {}
      ),
      error => error.code === "INVALID_SANDBOX_RESPONSE"
    );
  }
});

test('shared runner rejects a baseline after sample and independent checks, before any private differential work', async t=>{
  const fixture=runnerFixture(t), request=requestFor('qualify');
  request.sharedQualification=1;
  request.samples=[{input:'12\n',output:'24\n'}];
  const result=await consume(fixture,request);
  assert.equal(result.qualification.sharedQualification,1);
  assert.equal(result.qualification.cohort,protocol.aiContractDigest(request.quality.fuzzCases));
  assert.equal(result.qualification.fuzzPassed,0);
  assert.deepEqual(result.qualification.baselines,[{id:'boundary',sample:1,corpus:'public_example',verdict:'WA'}]);
  assert(fixture.calls.executed.includes('std') && fixture.calls.executed.includes('quality-alt-0'));
  assert(!fixture.calls.executed.includes('quality-oracle'));
  const calls=fixture.calls.executed.length;
  assert.equal((await consume(fixture,request)).operation.result,'collected-again');
  assert.equal(fixture.calls.executed.length,calls);
  const saved=path.join(fixture.root,'ai-receipts',request.jobId,'shared-preflight.json');
  const corrupt=JSON.parse(fs.readFileSync(saved,'utf8'));
  corrupt.result.qualification.baselines=[];
  fs.chmodSync(saved,0o600);
  fs.writeFileSync(saved,JSON.stringify(corrupt));
  const replay=await consume(fixture,request);
  assert.equal(replay.operation.result,'new');
  assert.equal(replay.qualification.baselines.length,1,'wrong result digest forces new evaluation');
  assert(fixture.calls.executed.length>calls);
  request.checkerCode=source('custom');
  assert.throws(()=>fixture.runner.validate(request),/Unsupported shared qualification/);
});

test('shared runner interruption reuses its private inputs and evaluates surviving challenges on one cohort', async t=>{
  const fixture=runnerFixture(t), request=requestFor('qualify');
  request.sharedQualification=1;
  request.samples=[{input:'12\n',output:'24\n'}];
  request.quality.challenges.push({...request.quality.challenges[0],id:'sibling',code:source('sibling')});
  request.quality.fuzzCases=request.quality.fuzzCases.map(item=>({...item,seed:item.seed+4096}));
  const interrupted={...request,operationKey:'e'.repeat(64)};
  fixture.runner.validate(interrupted);
  let canceled=false;
  await assert.rejects(fixture.runner.runGeneration(interrupted,event=>{
    if(event.phase==='quality-differential' && event.completed===5)canceled=true;
  },()=>canceled,fixture.layout),/Generation canceled/);
  const shared=await consume(fixture,request);
  assert.equal(shared.qualification.fuzzPassed,64);
  assert.equal(shared.qualification.baselines.length,1);
  assert.deepEqual(shared.qualification.candidates,['boundary','sibling']);
  assert.equal(shared.execution.reuse.inputs,5);
  assert.equal(fixture.calls.executed.filter(name=>name==='quality-small-make').length,64);
  assert.equal(fixture.calls.executed.filter(name=>name==='quality-challenge-0').length,2,'baseline only evaluated on samples');
});

test("a slow local socket holds at most one in-flight frame plus the latest counters until the final flush", async t => {
  const { runner } = runnerFixture(t);
  const { EventEmitter } = require("node:events");
  for (const terminal of [{ type: "complete", files: [] }, { type: "error", message: "mismatch" }]) {
    const socket = new EventEmitter();
    const frames = [], callbacks = [];
    socket.write = (line, callback) => {
      frames.push(JSON.parse(line));
      if (callback) callbacks.push(callback);
      return false;
    };
    const send = runner.localRunnerEmitter(socket);
    for (let i = 1; i <= 64; i++)
      send({ type: "progress", phase: "quality-differential", completed: i, total: 64 });
    for (let i = 1; i <= 20; i++) {
      send({ type: "progress", phase: "quality-adversarial", completed: Math.floor(i / 5), total: 4 });
      send({ type: "progress", phase: "generate", completed: i, total: 20 });
    }
    assert.equal(frames.length, 1, "the first write callback is blocked");
    send(terminal);
    assert.deepEqual(frames.map(frame => frame.completed ?? frame.type), [1, 64, 4, 20, terminal.type]);
    assert.deepEqual(frames.at(-1), terminal);
    for (const callback of callbacks) callback();
    await new Promise(setImmediate);
    assert.equal(frames.length, 5, "no late counter writes");
  }
});

for (const remote of [false,true]) {
  test(`the ${remote?"remote task":"local runner"} uses one private sample snapshot across qualification and final generation`,async t=>{
    const { acquireSamples, releaseSamples } = require("./ai-sample-snapshot.ts");
    const fixture = runnerFixture(t);
    const job={id:crypto.randomUUID(),runToken:crypto.randomUUID()};
    const before=process.env.HYHOJ_AI_SAMPLE_INPUTS_DIR;
    process.env.HYHOJ_AI_SAMPLE_INPUTS_DIR=fixture.layout.sampleDirectory;
    t.after(async()=>{
      if (before===undefined) delete process.env.HYHOJ_AI_SAMPLE_INPUTS_DIR;
      else process.env.HYHOJ_AI_SAMPLE_INPUTS_DIR=before;
      await releaseSamples(job);
    });
    const registered=[{filename:"official.in",uuid:crypto.randomUUID()},{filename:"official.out",uuid:crypto.randomUUID()}];
    const pairs=[{inputFile:registered[0].filename,outputFile:registered[1].filename}];
    const sides=new Map([[registered[0].uuid,"3\n"],[registered[1].uuid,"6\n"]]);
    const hash=data=>crypto.createHash("sha256").update(data).digest("hex");
    const hashes=Object.fromEntries([...sides].map(([id,value])=>[id,hash(value)]));
    let downloaded=0,ensured=0,opened=0;
    const store={
      async getFileSizes(ids){return ids.map(id=>sides.get(id).length);},
      async getContentHashes(){return hashes;},
      async downloadFileToPath(id,file){
        downloaded++;
        fs.writeFileSync(file,sides.get(id),{flag:"wx"});
        return Buffer.byteLength(sides.get(id));
      }
    };
    const loadWorker=require("../../../judge/src/task/ai-execution/ai-execution-worker.fixture.cjs");
    const worker=loadWorker({
      winston:esm({error(){},warn(){}}),
      "../../config":esm({dataStore:fixture.root}),
      "../../rpc":esm({
        ensureNotCanceled(){},isCanceled:()=>false,onCancel:()=>()=>{},
        requestUploads:async ({files})=>files.map(({name})=>({name}))
      }),
      "../../error":{CanceledError:class CanceledError extends Error {}},
      "../../aiRunner":fixture.runner,
      "../../file":{
        ensureFiles:async (ids,expected)=>{
          ensured++;
          assert.deepEqual(expected,hashes);
          for(const id of ids) fs.writeFileSync(path.join(fixture.root,id),sides.get(id),{flag:"wx"});
        },
        getFile:id=>path.join(fixture.root,id),
        hashFileAtPath:async file=>hash(fs.readFileSync(file))
      },
      "../../utils":{safelyJoinPath:path.join,uploadWithForm:async()=>{}}
    });
    const cache=path.join(remote?fixture.root:fixture.layout.outputRoot,"ai-samples");
    fixture.layout.openSample=async name=>{
      opened++;
      assert.match(name,/^s-[a-f0-9-]{36}-1\.(in|out)$/);
      return fs.openSync(path.join(fixture.layout.sampleDirectory,job.id,name),"r");
    };
    let binding;
    for (const operation of ["qualify","generate"]) {
      const lease=await acquireSamples(job,pairs,registered,store,remote,async()=>{});
      try {
        if(binding) assert.deepEqual(lease.snapshot,binding);
        binding=lease.snapshot;
        const request={...requestFor(operation),jobId:job.id,sampleFiles:lease.files,sampleSnapshot:binding};
        let result;
        if(remote) {
          const reports=[];
          const sampleFiles=lease.files.flatMap(({inputFile,inputUuid,outputFile,outputUuid})=>
            [{name:inputFile,uuid:inputUuid},{name:outputFile,uuid:outputUuid}]);
          request.sampleFiles=lease.files.map(({inputFile,outputFile})=>({inputFile,outputFile}));
          await worker({taskId:crypto.randomUUID(),extraInfo:{request,sampleFiles},fileHashes:hashes,
            reportProgressRaw:value=>reports.push(value)});
          assert.equal(reports.at(-1).status,"Complete",reports.at(-1).message);
          result=reports.at(-1).result;
          assert.deepEqual(fs.readdirSync(path.join(fixture.root,"ai-work")),[]);
        } else result=await consume(fixture,request);
        assert.equal(result.validation.samplesPassed,2);
        assert.equal(result.validation.sampleInputsPassed,2);
        if(operation==="qualify") {
          const entries=fs.readdirSync(cache);
          assert.equal(entries.length,1);
          assert.deepEqual(fs.readdirSync(path.join(cache,entries[0])).sort(),["1.in","1.out"]);
        } else {
          assert.equal(result.corpus.length,5);
          assert.deepEqual(fs.readdirSync(cache),[],"no inputs remain after final generation");
        }
      } finally { await lease.release(); }
    }
    assert.equal(downloaded,remote?0:2);
    assert.equal(opened,remote?0:2);
    assert.equal(ensured,remote?1:0);
    await releaseSamples(job);
  });
}

test("an installed sample imported under another name stays a holdout at the runner and on a legacy reply",async t=>{
  const {classifySamples,workerSnapshot}=require("./ai-sample-provenance.ts");
  const {bindOrigin}=require("./ai-evidence-policy.ts");
  const hash=data=>crypto.createHash("sha256").update(data).digest("hex");
  const marker="protected-"+crypto.randomUUID();
  const text={"1.in":marker,"1.out":"0\n"};
  const snapshot={id:crypto.randomUUID(),hashes:{"1.in":hash(marker),"1.out":hash(text["1.out"])}};
  const files=[{inputFile:"1.in",outputFile:"1.out",inputUuid:crypto.randomUUID(),outputUuid:crypto.randomUUID()}];
  await classifySamples({findBy:async table=>table.name==="AiGeneratedFileEntity"?[{sha256:hash(marker)}]:[]},1,{files,snapshot});
  const current=protocol.AI_RUNNER_CAPABILITIES;
  const legacy={...current,protectedSamples:undefined};
  assert.equal(workerSnapshot(snapshot,[current,legacy]),snapshot);
  for(const capabilities of [current,legacy]){
    const fixture=runnerFixture(t);
    const wire=workerSnapshot(snapshot,[capabilities]);
    const request={...requestFor("generate"),sampleSnapshot:wire,sampleFiles:files};
    const dir=fixture.layout.sampleDirectory;
    for(const [filename,bytes] of Object.entries(text)) fs.writeFileSync(path.join(dir,"s-"+snapshot.id+"-"+filename),bytes);
    fixture.layout.openSample=async name=>fs.openSync(path.join(dir,name),"r");
    fixture.calls.transform=(program,data,input)=>{
      if(program==="validator" && input===marker) throw new Error(marker);
      return data;
    };
    const failure=await consume(fixture,request).then(()=>null,error=>error.failure);
    assert(failure);
    const observation=failure.observations[0];
    assert(observation.artifacts.some(file=>file.preview.includes(marker)));
    if(capabilities===current) {
      assert.equal(observation.caseOrigin,"protected_holdout");
      assert(observation.artifacts.every(file=>file.classification==="hidden-test"));
    }
    assert.equal(bindOrigin(observation,failure,{sampleSnapshot:snapshot,sampleFiles:files}),"protected_holdout");
  }
});

test("a retired input gets no new credit through cached operations, identical draws or a legacy worker", async t => {
  const fixture = runnerFixture(t);
  const hash = input => crypto.createHash("sha256").update(input).digest("hex");
  const request = requestFor("generate");
  const first = await consume(fixture, request);
  assert(first.corpus.every(row => row.caseOrigin === "protected_holdout"));
  const input = first.corpus[0].input.sha256;
  const job = { id: request.jobId, state: { holdoutExclusion: {version: 1, retired: [input]} }, input: {}, progress: 0 };
  const run = () => fixture.workflow.runSandbox(job, request, async () => {});
  await assert.rejects(run, /Independent replacement unavailable/);
  const execution = fixture.workflow.execution;
  const local = execution.runLocal;
  execution.runLocal = async () => ({...first, holdoutProof: undefined});
  await assert.rejects(run, /EVIDENCE_UNAVAILABLE/);
  execution.runLocal = local;
  fixture.calls.transform = (name, data) => name === "make" && hash(data) === input ? "701\n" : data;
  const fresh = await run();
  assert.equal(fresh.execution.reuse.inputs, 0);
  assert.equal(fresh.corpus[0].input.sha256, hash("701\n"));
  assert.notEqual(fresh.operation.key, first.operation.key);
  assert.equal((await run()).execution.attemptId, fresh.execution.attemptId);
  job.state.holdoutExclusion.retired.push(hash("1\n"));
  await assert.rejects(run, /Independent replacement unavailable/);
  const qualify = requestFor("qualify");
  qualify.jobId = request.jobId;
  await assert.rejects(fixture.workflow.runSandbox(job, qualify, async () => {}), /Independent replacement unavailable/);
});

test("real differential and final failures mark the entire evidence as independent, down to validator stderr", async t => {
  for (const name of ["quality-small-make", "make"]) {
    const fixture = runnerFixture(t);
    const request = requestFor("generate");
    const marker = "sealed-" + crypto.randomUUID();
    fixture.calls.transform = (program, data, input) => {
      if (program === name) return marker;
      if (program === "validator" && input === marker) throw new Error(marker);
      return data;
    };
    const error = await consume(fixture, request).then(() => null, e => e);
    assert(error?.failure);
    const [failure] = error.failure.observations;
    assert.equal(failure.caseOrigin, "protected_holdout");
    assert(failure.artifacts.some(file => file.preview.includes(marker)));
    assert(failure.artifacts.every(file => file.caseOrigin === "protected_holdout" && file.classification === "hidden-test"));
  }
});

test("eight admissions feed two separate qualifications and generation without a ninth compiler launch", async t => {
  const { admit, qualify, request, workflow, calls, job, rows, root } = admissionFixture(t);
  const { buildPolicy } = require("./ai-execution-receipts.ts");
  const codes = {
    make: request.makeCode, validator: request.validatorCode, std: request.stdCode,
    "quality-small-make": request.quality.smallMakeCode, "quality-oracle": request.quality.oracleCode,
    "quality-alt-0": request.quality.alternatives[0].code, "quality-challenge-0": request.quality.challenges[0].code,
    "quality-challenge-1": request.quality.challenges[1].code
  };
  for (const [role, code] of Object.entries(codes)) {
    await admit(role, code);
    const row = rows.get(job.state.workflow.compiled[role].receiptId);
    assert.equal(row.summary.subject.role, role);
    assert.equal(row.summary.subject.source, crypto.createHash("sha256").update(code).digest("hex"));
    assert.equal(row.summary.item.binary, row.summary.subject.source);
    assert.equal(row.summary.item.timeMs, 1);
    assert.equal(row.summary.item.memoryBytes, 1024);
    assert.equal(row.summary.item.steps, 1);
    assert.equal(row.outcome, "pass");
    assert.equal(row.fresh, 1);
    assert.ok(!JSON.stringify(row).includes(code));
  }
  assert.equal(fs.readdirSync(path.join(root, "ai-builds", job.id)).length, 8);
  assert.deepEqual(calls.compiled, Object.values(codes));
  assert.equal(await qualify(0), true);
  assert.equal(await qualify(1), true);
  const run = () => workflow.runSandbox(job, { ...request, ...buildPolicy(job) }, async () => {});
  const generated = await run();
  assert.equal(generated.execution.reuse.builds, 8);
  assert.equal(generated.execution.work.freshBuilds, 0);
  assert.equal(generated.execution.builds.items.length, 8);
  const before = structuredClone(rows);
  assert.equal((await run()).operation.result, "collected-again");
  assert.deepEqual(rows, before);
  assert.deepEqual(calls.compiled, Object.values(codes));
  assert.equal([...rows.values()].filter(r => r.kind === "operation").length, 11);
  const physical = [...rows.values()].filter(r => r.kind === "build" && r.fresh);
  assert.equal(physical.length, 8);
  assert.equal(physical.reduce((n, row) => n + row.summary.item.steps, 0), calls.compiled.length);
  assert.deepEqual(job.state.measuredWork.compilations, { fresh: 8, reused: 22 });
  const { visibleWorkflow } = require("./ai-evidence-view.ts");
  assert.ok(!JSON.stringify(visibleWorkflow(job.state)).includes("receiptId"));
});

test("diagnostics always compile fresh, while failed admission never creates or replaces a successful build", async t => {
  const { admit, workflow, job, rows, calls, root, request } = admissionFixture(t);
  const code = request.stdCode;
  const directory = path.join(root, "ai-builds", job.id);
  calls.failCompile = true;
  await assert.rejects(admit("std", code), error => error.code === "AI_ARTIFACT_COMPILE_FAILED");
  assert.ok(!fs.existsSync(directory));
  assert.equal(job.state.workflow.compiled.std, undefined);
  const failed = [...rows.values()].find(row => row.kind === "build");
  assert.equal(failed.outcome, "fail");
  assert.equal(failed.summary.item.binary, null);
  assert.equal(failed.summary.item.timeMs, 2);
  calls.failCompile = false;
  await admit("std", code);
  const admitted = rows.get(job.state.workflow.compiled.std.receiptId);
  const file = path.join(directory, "v2-" + admitted.subjectDigest);
  const inode = fs.statSync(file).ino;
  const replay = {
    operation: "replay", jobId: job.id, problemType: "Traditional", cases: [], profiles: request.profiles,
    buildReceipts: { version: 1 },
    replay: { check: "compile", repeat: 3, role: "std", files: {}, programs: { std: code } }
  };
  const diagnostic = await workflow.execution.replay(job, replay, []);
  assert.equal(diagnostic.execution.builds.items.length, 3);
  assert.ok(diagnostic.execution.builds.items.every(item => !item.reused && item.key === admitted.subjectDigest));
  assert.equal(fs.statSync(file).ino, inode);
  await admit("std", code);
  assert.equal(calls.compiled.length, 5);
  const reused = rows.get(job.state.workflow.compiled.std.receiptId);
  assert.equal(reused.fresh, 0);
  assert.equal(reused.summary.operationKey, admitted.summary.operationKey);
  assert.notEqual(reused.attemptId, admitted.attemptId);
  assert.equal(rows.get(admitted.id).fresh, 1);
  fs.chmodSync(file, 0o600);
  fs.writeFileSync(file, "bad");
  await admit("std", code);
  assert.equal(calls.compiled.length, 6);
  await admit("std", source("revised"));
  assert.equal(calls.compiled.length, 7);
  assert.notEqual(rows.get(job.state.workflow.compiled.std.receiptId).subjectDigest, admitted.subjectDigest);
});

test("receipt collection rejects another operation, changed subject, bad counts, omitted and conflicting evidence", async t => {
  const { request, job, calls, admit, rows, manager } = admissionFixture(t);
  const { executionReceipts, storeExecutionReceipts } = require("./ai-execution-receipts.ts");
  await admit("std", request.stdCode);
  const emitted = calls.events.find(event => event.type === "complete");
  const replay = {
    operation: "replay", jobId: job.id, profiles: request.profiles, buildReceipts: { version: 1, admission: true },
    replay: { role: "std", programs: { std: request.stdCode }, check: "compile", repeat: 1 }
  };
  const { operationKey } = emitted.execution.builds;
  const invalid = error => error.code === "INVALID_SANDBOX_RESPONSE";
  for (const change of [
    r => delete r.builds,
    r => r.builds.items.push(r.builds.items[0]),
    r => r.builds.items[0].key = "0".repeat(64),
    r => r.builds.items[0].binary = null,
    r => r.builds.items[0].role = "make",
    r => r.builds.items[0].memoryBytes = -1,
    r => r.builds.items[0].steps = 2,
    r => r.builds.testlib = "0".repeat(64),
    r => r.builds.operationKey = "f".repeat(64),
    r => r.runtime.arch = "arm64",
    r => r.work.freshBuilds = 0
  ]) {
    const result = structuredClone(emitted);
    change(result.execution);
    assert.throws(() => executionReceipts(replay, operationKey, result), invalid);
  }
  const original = structuredClone(rows);
  const conflicting = structuredClone(emitted);
  conflicting.execution.builds.items[0].timeMs++;
  await assert.rejects(storeExecutionReceipts(manager, executionReceipts(replay, operationKey, conflicting)), invalid);
  assert.deepEqual(rows, original);
});

test("legacy jobs and older judges retain fresh compile replay and cannot grant a build receipt", async t => {
  const { job, calls, rows, admit } = admissionFixture(t);
  const current = protocol.AI_RUNNER_CAPABILITIES;
  const old = { ...current };
  delete old.buildReceipts;
  assert.equal(protocol.currentRunnerCapabilities(old), true);
  job.state.workflow.contract.available = [old];
  await admit("make", source("old"));
  job.state.workflow.contract.available = [current];
  await admit("make", source("old"));
  delete job.input.features.buildReceipts;
  delete job.state.buildReceiptVersion;
  await admit("make", source("old"));
  assert.equal(calls.compiled.length, 3);
  assert.equal(rows.size, 0);
  assert.equal(job.state.workflow.compiled.make.receiptId, undefined);
});

test("build compatibility follows exact role, headers, ABI, grader, profile, options and worker runtime", async t => {
  const { request, job, workflow, calls } = admissionFixture(t);
  const shared = {
    operation: "replay", jobId: job.id, problemType: "Communication", cases: [],
    buildReceipts: { version: 1, admission: true }, profiles: request.profiles,
    extraSourceFiles: { "public.h": "int entry();", "extra.h": "// synthetic" },
    graderCode: "int entry(); int main(){return entry();}",
    taskContract: {
      version: 1, mode: "sequential_communication", lifetime: "two_fresh_processes",
      scoring: { scope: "case", reduction: "binary", metric: "accepted" },
      interface: {
        headers: [{ name: "public.h", identity: "first" }],
        functions: [{ name: "entry", role: "entry", signature: "int entry()", owner: "contestant" }]
      }
    },
    replay: { role: "std", programs: { std: "int entry(){return 0;}" }, check: "compile", repeat: 1, files: {} }
  };
  const build = async input => (await workflow.execution.replay(job, input, [])).execution.builds.items[0];
  const initial = await build(shared);
  assert.equal(initial.steps, 4);
  assert.equal(initial.timeMs, 4);
  assert.equal(initial.memoryBytes, 1024);
  assert.equal((await build({ ...shared, extraSourceFiles: Object.fromEntries(Object.entries(shared.extraSourceFiles).reverse()) })).reused, true);
  for (const change of [
    r => r.extraSourceFiles["public.h"] += "\n",
    r => r.taskContract.interface.headers[0].identity = "second",
    r => r.taskContract.interface.functions[0].signature = "long entry()",
    r => r.graderCode += "\n",
    r => r.profiles.roles.std.compileAndRunOptions.std = "c++20",
    r => r.profiles.roles.std.timeLimitMs++,
    r => r.profiles.roles.std.testlib = false,
    r => r.profiles.roles.std.extraSources = false
  ]) {
    const modified = structuredClone(shared);
    change(modified);
    const next = await build(modified);
    assert.equal(next.reused, false);
    assert.notEqual(next.key, initial.key);
  }
  for (const runtime of [{ cpu: "other-cpu" }, { judgeProgram: "b".repeat(64) }, { arch: "arm64" }, { sandboxImage: "next-image" }]) {
    calls.runtime = runtime;
    assert.equal((await build(shared)).reused, false);
  }
  calls.runtime = {};
  assert.equal((await build(shared)).reused, true);
  const challenge = role => build({ ...shared, graderCode: undefined, replay: { ...shared.replay, role, programs: { [role]: source("same") } } });
  const first = await challenge("quality-challenge-0");
  const second = await challenge("quality-challenge-1");
  assert.notEqual(first.key, second.key);
  assert.equal(second.reused, false);
});

test("concurrent remote assignments for one job wait for the same build and get separate observations", async t => {
  const { runner, layout, calls } = runnerFixture(t);
  const base = requestFor("generate");
  const replay = {
    jobId: base.jobId, operation: "replay", operationKey: "a".repeat(64), profiles: base.profiles, cases: [],
    buildReceipts: { version: 1, admission: true },
    replay: { role: "std", check: "compile", repeat: 1, programs: { std: base.stdCode }, files: {} }
  };
  const completed = [];
  await Promise.all([0, 1].map(async () => {
    const task = structuredClone(replay);
    runner.validate(task);
    await runner.runGeneration(task, event => {
      if (event.type === "complete") completed.push(event.execution);
    }, () => false, layout, crypto.randomUUID());
  }));
  assert.equal(calls.compiled.length, 1);
  assert.equal(completed.length, 2);
  assert.notEqual(completed[0].attemptId, completed[1].attemptId);
  assert.deepEqual(completed.map(r => r.reuse.builds).sort(), [0, 1]);
  assert.equal(completed[0].builds.items[0].key, completed[1].builds.items[0].key);
  assert.throws(() => runner.validate({ ...replay, replay: { ...replay.replay, repeat: 2 } }), /Invalid build admission/);
  assert.throws(() => runner.validate({ ...replay, buildReceipts: { version: 2 } }), /Invalid build policy/);
});

test("a remote verification failure preserves completed builds without granting successful operation evidence", async t => {
  const { runner, request, root, job, workflow, rows, calls } = admissionFixture(t);
  const { aiOperationKey } = require("./ai-operation.ts");
  const { buildPolicy } = require("./ai-execution-receipts.ts");
  const loadWorker = require("../../../judge/src/task/ai-execution/ai-execution-worker.fixture.cjs");
  const worker = loadWorker({
    winston: esm({ error() {}, warn() {} }),
    "../../config": esm({ dataStore: root }),
    "../../rpc": esm({
      ensureNotCanceled() {}, isCanceled: () => false, onCancel: () => () => {},
      requestUploads: async ({ files }) => files.map(({ name }) => ({ name }))
    }),
    "../../error": { CanceledError: class extends Error {} },
    "../../aiRunner": runner,
    "../../file": {
      ensureFiles: async () => {},
      hashFileAtPath: async file => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex")
    },
    "../../utils": { safelyJoinPath: path.join, uploadWithForm: async () => {} }
  });
  const keyed = { ...request, ...buildPolicy(job), samples: [{ input: "5\n", output: "incorrect\n" }] };
  keyed.operationKey = aiOperationKey(job.id, keyed);
  let failed;
  await worker({
    taskId: crypto.randomUUID(), type: "AiExecution", extraInfo: { request: keyed },
    reportProgressRaw: progress => { if (progress.finished) failed = progress; }
  });
  assert.equal(failed.status, "Failed");
  assert.equal(failed.result, undefined);
  assert.equal(failed.partialExecution.builds.items.length, 8);
  await workflow.execution.confirmPartial(job, keyed, failed.partialExecution);
  assert.equal(rows.size, 9);
  const operation = [...rows.values()].find(row => row.kind === "operation");
  assert.equal(operation.outcome, "inconclusive");
  assert.equal(operation.summary.counters.freshBuilds, calls.compiled.length);
  assert.equal(operation.summary.counters.freshBuilds, 8);
  await assert.rejects(
    workflow.execution.confirmPartial(job, { ...keyed, operationKey: "b".repeat(64) }, failed.partialExecution),
    error => error.code === "INVALID_SANDBOX_RESPONSE"
  );
});

test("loss of a negotiated build capability blocks a new workflow attempt before dispatch", async t => {
  const { workflow, job, calls } = admissionFixture(t);
  const { buildPolicy } = require("./ai-execution-receipts.ts");
  const { batchTaskContract } = require("./ai-task-contract.ts");
  const old = { ...protocol.AI_RUNNER_CAPABILITIES, buildReceipts: undefined };
  const flow = job.state.workflow;
  flow.contract.available = [old, protocol.AI_RUNNER_CAPABILITIES];
  flow.contract.value = batchTaskContract();
  assert.equal(buildPolicy(job).buildReceipts.version, 1);
  workflow.execution.availableCapabilities = async () => [old];
  await assert.rejects(
    workflow.ensureTaskContract(job, {}, { type: "Traditional" }, { type: "Traditional", statements: [], samples: [], judgeInfo: {} }),
    error => error.code === "AI_TASK_NEEDS_CONFIGURATION"
  );
  assert.ok(flow.blocking.missing.includes("buildReceipts:1"));
  assert.equal(job.state.buildReceiptVersion, 1);
  assert.deepEqual(calls.compiled, []);
});

test("shared qualification certifies one cohort, reuses confirmed checks, and merges only matching boundary obligations", async t => {
  const { qualify, request, workflow, calls, job, rows } = admissionFixture(t, true);
  const { sharedQualification } = require("./ai-qualification.ts");
  assert.equal(sharedQualification(job, true), true);
  assert.equal(await qualify([0, 1]), true);
  assert.deepEqual(
    job.state.workflow.candidates.map(row => [row.id, row.status]),
    [
      ["boundary", "qualified"],
      ["other", "qualified"]
    ]
  );
  const signed = [...rows.values()].filter(row => row.kind === "operation");
  const op = signed.at(-1);
  assert.equal(op.summary.counters.generatedWitnesses, 64);
  assert.equal(op.summary.counters.programLaunches, calls.executed.length);
  assert.equal(op.summary.counters.isolatedComparisons, calls.checker);
  assert.equal(calls.checker, 0);
  assert.equal(op.summary.counters.comparisons, 4 + 64 * 5);
  assert.equal(op.summary.preparation.builds, 8);
  assert.equal(op.summary.preparation.inputs, 1 + 64 * 2);
  assert.equal(op.summary.preparation.comparisons, 0);
  const credited = [...rows.values()].filter(row => row.summary.credit);
  assert.deepEqual(new Set(credited.map(row => row.summary.observation)), new Set(credited.map(row => row.id)));
  const expected = new Set();
  const roles = ["std", "quality-alt-0", "quality-challenge-0", "quality-challenge-1"];
  const digest = value => crypto.createHash("sha256").update(value).digest("hex");
  for (const n of [2, ...Array.from({ length: 64 }, (_, i) => 4107 + i)]) {
    const input = digest(n + "\n");
    expected.add("run validator " + input);
    for (const role of n === 2 ? roles : [...roles, "quality-oracle"]) {
      expected.add("run " + role + " " + input);
      expected.add("comparison " + role + " " + input);
    }
  }
  const observed = credited
    .filter(row => row.summary.item.role !== "quality-small-make")
    .map(row => [row.kind, row.summary.item.role, row.summary.item.input].join(" "));
  assert.deepEqual(new Set(observed), expected);
  assert.equal(observed.length, expected.size);
  const before = calls.executed.length;
  assert.equal(await qualify([0, 1]), true);
  assert.equal(calls.executed.length, before);
  const generate = () => workflow.runSandbox(job, { ...request, sharedQualification: 1 }, async () => {});
  const final = await generate();
  const checks = final.execution.verification.checks;
  assert.equal(checks.filter(item => item.phase === "holdout" && item.role === "std" && !item.basis).length, 5);
  assert.equal(final.validation.boundariesPassed, 2);
  assert.equal(checks.filter(item => item.phase === "boundary").length, 0);
  assert.ok(
    checks
      .filter(item => item.phase === "sample")
      .every(item => item.origin && item.timeMs === undefined && item.memoryBytes === undefined)
  );
  assert.ok(checks.filter(item => item.phase !== "sample").every(item => !item.origin));
  assert.equal(final.execution.receipts.reusedTiming, 0);
  const reported = structuredClone(final);
  reported.execution.receipts.reusedTiming = 1;
  const wire = calls.requests.at(-1);
  assert.throws(() => require("./ai-execution-receipts.ts").executionReceipts(wire, wire.operationKey, reported),
    /INVALID_SANDBOX_RESPONSE/);
  assert.ok(final.corpus.every(item => !op.summary.inputs.includes(item.input.sha256)));
  const size = rows.size;
  assert.equal((await generate()).operation.result, "collected-again");
  assert.equal(rows.size, size);
});

test("a failing reference aborts shared qualification before challenges and gives no rejection", async t => {
  const { calls, job, qualify } = admissionFixture(t, true);
  calls.transform = (name, output) => (name === "std" ? "incorrect" : output);
  const error = await qualify([0, 1]).then(
    () => null,
    error => error
  );
  assert.match(error.message, /Qualification baseline failed \(std\)/);
  assert.equal(error.failure.observations[0].role, "std");
  assert.equal(error.candidateFailure, false);
  assert.deepEqual(calls.executed, ["validator", "std"]);
  assert.deepEqual(
    job.state.workflow.candidates.map(c => c.status),
    ["compiled", "compiled"]
  );
});

test("a failed slow candidate keeps its sibling's confirmed evidence and only its changed program reruns", async t => {
  const { calls, job, qualify, request, rows } = admissionFixture(t, true);
  const candidate = request.quality.challenges[0];
  candidate.kind = "slow";
  const normal = calls.transform;
  calls.transform = (role, data, input) =>
    role === "quality-challenge-0" && Number(input) > 4096 ? "bad" : normal(role, data, input);
  await assert.rejects(qualify([0, 1]), /TESTDATA_QUALITY_GATE_FAILED/);
  assert.equal([...rows.values()].at(-1).outcome, "fail");
  assert.deepEqual(
    job.state.workflow.candidates.map(c => c.status),
    ["rejected", "qualified"]
  );
  const sibling = [...rows.values()].filter(
    r => r.summary.item?.role === "quality-challenge-1" && r.kind === "comparison"
  );
  assert.equal(sibling.length, 65);
  candidate.code = source("slow fixed");
  calls.transform = normal;
  calls.executed.length = 0;
  assert.equal(await qualify([0, 1]), true);
  assert.deepEqual(new Set(calls.executed), new Set(["quality-challenge-0"]));
  const hits = [...rows.values()].filter(
    r => r.kind === "comparison" && r.summary.item.role === "quality-challenge-1" && !r.fresh
  );
  assert.deepEqual(new Set(hits.map(r => r.summary.observation)), new Set(sibling.map(r => r.id)));
  assert.ok(hits.every(row => row.summary.credit === null));
});

test("partial qualification reuses only individually confirmed successes and never an interrupted observation", async t => {
  for (const confirmed of [true, false]) {
    const { calls, job, qualify, workflow, rows } = admissionFixture(t, true);
    const normal = calls.transform;
    calls.transform = (name, output, input) => {
      if (name === "quality-challenge-1" && Number(input) === 4110) throw new Error("unconfirmed process");
      return normal(name, output, input);
    };
    const error = await qualify([0, 1]).then(
      () => null,
      error => error
    );
    assert.match(error.message, /unconfirmed process/);
    const partial = error.partialExecution;
    const interrupted = partial.verification.checks.filter(c => c.outcome === "unknown");
    assert.equal(interrupted.length, 1);
    const [unfinished] = interrupted;
    assert.equal(unfinished.role, "quality-challenge-1");
    assert.equal(unfinished.input, crypto.createHash("sha256").update("4110\n").digest("hex"));
    // The preceding candidate's comparison still settles after the failed launch.
    assert(
      partial.verification.checks
        .slice(partial.verification.checks.indexOf(unfinished) + 1)
        .some(
          c =>
            c.input === unfinished.input &&
            c.role === "quality-challenge-0" &&
            c.basis === "candidate_oracle" &&
            c.outcome === "pass"
        )
    );
    if (confirmed) await workflow.execution.confirmPartial(job, calls.requests.at(-1), partial);
    const good = [...rows.values()].filter(row => row.summary.credit);
    const bad = [...rows.values()].filter(row => row.summary.item?.outcome === "unknown");
    assert.equal(bad.length, Number(confirmed));
    calls.transform = normal;
    await qualify([0, 1]);
    const uses = [...rows.values()].filter(row => !row.fresh && ["comparison", "run"].includes(row.kind));
    assert.deepEqual(new Set(uses.map(row => row.summary.observation)), new Set(good.map(row => row.id)));
    assert.ok(uses.every(row => row.summary.item.timeMs === undefined && row.summary.credit === null));
    const completed = calls.events.filter(e => e.type === "complete").at(-1).execution.verification.checks;
    assert.ok(
      completed.some(
        item =>
          item.input === unfinished.input && item.role === unfinished.role && item.outcome === "pass" && !item.origin
      )
    );
  }
});

test("fixed generators, overlapping samples, differential draws and replaced witnesses cannot enter a holdout twice", async t => {
  const { calls, workflow, job, request, qualify } = admissionFixture(t, true);
  await qualify([0, 1]);
  const normal = calls.transform;
  const generate = () => workflow.runSandbox(job, request, async () => {});
  for (const repeated of ["2\n", "4107\n", "11\n"]) {
    calls.transform = (role, out, input) => (role === "make" ? repeated : normal(role, out, input));
    await assert.rejects(generate(), /distinct legal input/);
  }
  calls.transform = (role, out, input) => {
    if (role === "make" && Number(input.split(" ")[1]) >= 1e9) return "103\n";
    if (role.startsWith("quality-challenge-")) return 2 * Number(input) + "\n";
    return normal(role, out, input);
  };
  request.quality.extraAttempts = 2;
  await assert.rejects(generate(), /distinct legal input/);
  calls.transform = (role, out, input) => {
    if (role === "make" && Number(input.split(" ")[1]) >= 1e9) return "201\n";
    if (role.startsWith("quality-challenge-")) return Number(input) === 201 ? "bad" : 2 * Number(input) + "\n";
    return normal(role, out, input);
  };
  const final = await generate();
  assert.deepEqual(
    final.corpus.map(c => c.origin),
    ["generated", "generated", "adversarial", "generated", "generated"]
  );
  const seen = new Set(final.corpus.map(c => c.input.sha256));
  assert.equal(seen.size, 5);
  const { executionReceipts } = require("./ai-execution-receipts.ts");
  const wire = calls.requests.at(-1);
  const credited = executionReceipts(wire, wire.operationKey, final).filter(
    row => row.summary.credit && ["holdout", "search"].includes(row.summary.item.phase)
  );
  assert.deepEqual(new Set(credited.map(row => row.summary.item.input)), seen);
  const altered = structuredClone(final);
  altered.corpus[2].input = altered.corpus[0].input;
  assert.throws(() => executionReceipts(wire, wire.operationKey, altered), /INVALID_SANDBOX_RESPONSE/);
});

test("an explicit complete small domain is enumerated once, with every case validated and no synthetic repetitions", async t => {
  const { finiteDomains, allocateFiniteDomains, verificationPolicy } = require("./ai-qualification.ts");
  const { allocateAiTestcases } = require("./ai-case-allocation.ts");
  const { request, workflow, job, calls, snapshot, qualify } = admissionFixture(t, true);
  const section = { type: "Text", sectionTitle: "Input", text: "One integer n (1 <= n <= 4)." };
  snapshot.statements = [{ contentSections: [section] }];
  const domains = finiteDomains(job, snapshot);
  assert.deepEqual(domains, [{ subtask: 1, inputs: ["1\n", "2\n", "3\n", "4\n"] }]);
  job.state.caseAllocation = allocateFiniteDomains(allocateAiTestcases([{ id: 1, points: 100 }], 10), domains);
  request.cases = job.state.caseAllocation.cases;
  request.boundaryCases = [];
  request.quality.fuzzCases = [];
  Object.assign(request, verificationPolicy(job, domains));
  calls.transform = (role, out, input) =>
    role.startsWith("quality-challenge-") && Number(input) === 4 ? "wrong" : out;
  await qualify([0, 1]);
  const final = await workflow.runSandbox(job, request, async () => {});
  assert.deepEqual(final.validation.exhaustive, [
    { subtask: 1, count: 4, digest: protocol.aiContractDigest(domains[0].inputs) }
  ]);
  assert.deepEqual(
    final.corpus.map(c => c.input.sha256),
    domains[0].inputs.map(text => crypto.createHash("sha256").update(text).digest("hex"))
  );
  assert.equal(calls.executed.filter(name => name === "quality-oracle").length, 4);
  assert.equal(calls.executed.filter(name => name === "std").length, 4, "the sample was already checked");
  assert.equal(calls.executed.filter(name => name === "validator").length, 5, "sample arguments differ");
  assert.ok(!calls.executed.some(name => name.endsWith("make")));
  section.text = "An integer with unknown bounds.";
  assert.deepEqual(finiteDomains(job, snapshot), []);
});

test("a resource witness and its confirmation are distinct fresh observations even with separate qualification", async t => {
  const { request, job, workflow, calls } = admissionFixture(t, true);
  request.quality.challenges[1].kind = "slow";
  calls.timeout = (role, input) => role === "quality-challenge-1" && Number(input) === 101;
  const generate = () => workflow.runSandbox(job, request, async () => {});
  const final = await generate();
  const checks = final.execution.verification.checks;
  const timeouts = checks.filter(c => c.outcome === "TLE");
  assert.deepEqual(
    timeouts.map(c => c.phase),
    ["holdout", "confirmation"]
  );
  assert.ok(timeouts.every(c => !c.origin && c.timeMs === 1000));
  assert.equal(timeouts[0].input, timeouts[1].input);
  const { executionReceipts } = require("./ai-execution-receipts.ts");
  const wire = calls.requests.at(-1);
  const corrupted = structuredClone(final);
  corrupted.execution.verification.checks.splice(checks.indexOf(timeouts[1]), 1);
  assert.throws(() => executionReceipts(wire, wire.operationKey, corrupted), /INVALID_SANDBOX_RESPONSE/);
  timeouts[1].origin = { attempt: final.execution.attemptId, ordinal: checks.indexOf(timeouts[0]) };
  assert.equal(currentExecution(final), null);
});

test("repair reuses exact sample checks, while explicit replay, changed dependencies and failed predicates cannot grant a hit", async t => {
  const { calls, request, job, qualify, workflow, rows, layout } = admissionFixture(t, true);
  await qualify([0, 1]);
  layout.sampleDirectory = path.join(layout.sampleDirectory, job.id);
  const execution = workflow.execution;
  execution.coordinator = { assertReplayAccess: async () => {} };
  const files = { input: "2\n", expected: "4\n" };
  execution.fileService = {
    downloadFileToPath: async (name, dest) => {
      fs.writeFileSync(dest, files[name]);
      return Buffer.byteLength(files[name]);
    }
  };
  const replay = {
    operation: "replay",
    jobId: job.id,
    problemType: "Traditional",
    cases: [],
    profiles: request.profiles,
    checker: request.checker,
    buildReceipts: { version: 1 },
    verification: { ...request.verification, repair: true },
    replay: {
      check: "compare",
      role: "std",
      against: "expected",
      files: { input: "replay.input", expected: "replay.expected" },
      repeat: 1,
      programs: { std: request.stdCode }
    }
  };
  const run = async (value = replay) => {
    const result = await execution.replay(
      job,
      value,
      Object.entries(files).map(([key, bytes]) => ({
        name: "replay." + key,
        object: key,
        size: Buffer.byteLength(bytes),
        sha256: crypto.createHash("sha256").update(bytes).digest("hex")
      }))
    );
    return result.execution.verification.checks;
  };
  const before = [calls.executed.length, calls.checker];
  const hit = await run();
  assert.deepEqual(
    hit.map(c => [c.role, c.basis, !!c.origin]),
    [
      ["std", undefined, true],
      ["std", "official_sample", true]
    ]
  );
  assert.deepEqual([calls.executed.length, calls.checker], before);
  const diagnostic = await run({
    ...replay,
    verification: request.verification,
    replay: { ...replay.replay, repeat: 3 }
  });
  assert.equal(diagnostic.length, 6);
  assert.ok(diagnostic.every(item => !item.origin && item.phase === "diagnostic"));
  const options = await run({ ...replay, checker: { type: "lines", caseSensitive: false } });
  assert.deepEqual(
    options.map(item => !!item.origin),
    [true, false]
  );
  const changed = structuredClone(replay);
  changed.profiles.roles.std.timeLimitMs++;
  assert.ok((await run(changed)).every(c => !c.origin));
  files.expected = "5\n";
  for (let i = 0; i < 2; i++) {
    const failure = await run();
    assert.equal(failure[1].outcome, "WA");
    assert.equal(failure[1].origin, undefined);
    const attempt = [...rows.values()].at(-1).attemptId;
    assert.deepEqual(
      [...rows.values()].filter(r => r.attemptId === attempt && r.summary.credit),
      []
    );
  }
  files.expected = "4\n";
  files.input = "4\n";
  const other = await run();
  assert.equal(other[0].origin, undefined);
  assert.equal(other[1].origin, undefined);
});

test("named file references and isolated custom checkers share a cohort and bind the helper executable", async t => {
  const { job, qualify, calls, rows } = admissionFixture(t, true);
  const { sharedQualification } = require("./ai-qualification.ts");
  job.state.stdFileIo = { inputFilename: "data.in", outputFilename: "data.out" };
  job.state.plan.needsSpj = true;
  job.state.checkerCode = source("checker");
  assert.equal(sharedQualification(job, true), true);
  assert.equal(await qualify([0, 1]), true);
  const old = [...rows.values()].find(row => row.kind === "comparison").subjectDigest;
  const checks = calls.events.filter(e => e.type === "complete").at(-1).execution.verification.checks;
  assert.equal(calls.executed.filter(name => name === "checker").length, checks.filter(c => c.basis).length);
  assert.equal(checks.filter(c => c.basis === "checker_probe" && c.outcome === "WA").length, 1);
  const corrupt = structuredClone(calls.events.filter(e => e.type === "complete").at(-1));
  const wire = calls.requests.at(-1);
  corrupt.execution.verification.checks.find(c=>c.basis==="checker_probe").expected = "0".repeat(64);
  assert.throws(()=>require("./ai-execution-receipts.ts").executionReceipts(wire,wire.operationKey,corrupt),
    /INVALID_SANDBOX_RESPONSE/);
  assert.equal(calls.checker, 0);
  calls.executed.length = 0;
  job.state.checkerCode = source("different checker");
  await qualify([0, 1]);
  assert.deepEqual(new Set(calls.executed), new Set(["checker"]));
  const latest = [...rows.values()].at(-1);
  const first = [...rows.values()].find(row => row.kind === "comparison" && row.attemptId === latest.attemptId);
  assert.notEqual(first.subjectDigest, old);
  assert.equal(first.fresh, 1);
});

test("a verified job pins its selected path across retries and keeps unsupported and old jobs on their original contracts", t => {
  const { sharedQualification } = require("./ai-qualification.ts");
  const { executionCapabilityGaps, buildPolicy } = require("./ai-execution-receipts.ts");
  const { batchTaskContract } = require("./ai-task-contract.ts");
  const { job } = admissionFixture(t, true);
  assert.equal(sharedQualification(job, true), true);
  assert.equal(sharedQualification(job, false), false);
  const older = { ...protocol.AI_RUNNER_CAPABILITIES, verificationReceipts: undefined, sharedQualification: undefined };
  job.state.workflow.contract.available = [older];
  assert.equal(sharedQualification(job, true), true);
  assert.ok(executionCapabilityGaps(job, batchTaskContract(), older).includes("verificationReceipts:1"));
  delete job.state.sharedQualificationEnabled;
  delete job.state.verificationVersion;
  buildPolicy(job);
  assert.equal(sharedQualification(job, true), false);
  job.state.workflow.contract.available = [protocol.AI_RUNNER_CAPABILITIES];
  assert.equal(sharedQualification(job, true), false);
  delete job.input.features.verificationReceipts;
  delete job.state.sharedQualificationEnabled;
  job.input.features.sharedQualification = 0;
  assert.equal(sharedQualification(job, true), false);
});

test("changing the expected basis reuses runs but keeps the necessary comparisons and validator arguments", async t => {
  const { job, workflow, request, calls, qualify, rows } = admissionFixture(t, true);
  const normal = calls.transform;
  calls.transform = (role, out, input) => {
    if (role === "quality-small-make" && input === "1 4097\n") return "2\n";
    if (role === "make" && input === "1 8\n") return "2\n";
    return normal(role, out, input);
  };
  await qualify([0, 1]);
  request.boundaryCases.push({ subtask: 1, seed: 8, family: "other" });
  const final = await workflow.runSandbox(job, request, async () => {});
  const input = crypto.createHash("sha256").update("2\n").digest("hex");
  const matching = [...rows.values()].filter(row => row.summary.item?.input === input);
  const standard = matching.filter(r => r.summary.item.role === "std");
  assert.deepEqual(
    standard.filter(r => r.kind === "run").map(r => r.fresh),
    [1, 0, 0, 0]
  );
  assert.deepEqual(
    standard.filter(r => r.kind === "comparison" && r.fresh).map(r => r.summary.item.basis),
    ["official_sample", "candidate_oracle", "reference_output"]
  );
  assert.deepEqual(
    matching.filter(r => r.summary.item.role === "validator" && r.fresh).map(r => r.summary.item.args),
    [
      ["0", "1"],
      ["1", "4097"],
      ["1", "8"]
    ]
  );
  assert.equal(standard.filter(row => row.summary.credit).length, 4);
  const { executionReceipts } = require("./ai-execution-receipts.ts");
  const wire = calls.requests.at(-1);
  const missing = structuredClone(final);
  missing.execution.verification.checks = missing.execution.verification.checks.filter(
    c => !(c.phase === "boundary" && c.basis && c.role === "std")
  );
  assert.throws(() => executionReceipts(wire, wire.operationKey, missing), /INVALID_SANDBOX_RESPONSE/);
  const duplicate = structuredClone(final);
  const item = duplicate.execution.verification.checks.find(c => c.phase === "boundary" && c.basis && c.role === "std");
  duplicate.execution.verification.checks.push({ ...item });
  const evidence = executionReceipts(wire, wire.operationKey, duplicate);
  assert.equal(
    evidence.filter(row => row.summary.credit && row.summary.item.role === "std" && row.summary.item.input === input)
      .length,
    1
  );
});

test("an admitted tutorial reference carries its sample checks forward under the same profile", async t => {
  const { job, workflow, request, qualify, calls } = admissionFixture(t, true);
  const validation = { ...request, operation: "validate-reference", cases: [] };
  delete validation.quality;
  delete validation.boundaryCases;
  const first = await workflow.runSandbox(job, validation, async () => {});
  const expected = first.execution.verification.checks;
  assert.deepEqual(expected.map(item => item.role), ["validator", "std", "std"]);
  await qualify([0, 1]);
  const second = calls.events.filter(event => event.type === "complete").at(-1).execution;
  assert.deepEqual(
    second.verification.checks.filter(item => item.origin).map(item => item.origin),
    expected.map((_, ordinal) => ({ attempt: first.execution.attemptId, ordinal }))
  );
});

for (const [description, values] of [
  ["one", ["1\n"]],
  ["three", ["1\n", "2\n", "3\n"]],
  ["fourteen", Array.from({ length: 14 }, (_, i) => i + 1 + "\n")],
  ["binary arrays", [1, 2, 3].flatMap(n => Array.from({ length: 2 ** n }, (_, i) =>
    n + "\n" + i.toString(2).padStart(n, "0").split("").join(" ") + "\n"))]
]) test(`validator closure for prose with ${description} legal inputs`, async t => {
  const { finiteDomains, verificationPolicy } = require("./ai-qualification.ts");
  const { allocateAiTestcases } = require("./ai-case-allocation.ts");
  const { request, workflow, job, calls, snapshot, qualify, rows } = admissionFixture(t, true);
  snapshot.statements = [{ contentSections: [{ type: "Text", sectionTitle: "Input", text: "Here n <= 3 in the small subtask." }] }];
  job.state.caseAllocation = allocateAiTestcases([{ id: 1, points: 100 }], 10);
  calls.legal = (input, subtask) => subtask === "0" || values.includes(input);
  calls.transform = (role, output, input) => {
    if (role === "quality-small-make") return values[(Number(input.split(" ")[1]) - 4097) % values.length];
    if (role.startsWith("quality-challenge-")) return input === values.at(-1) ? "bad" : 2 * Number(input) + "\n";
    return output;
  };
  await qualify([0, 1]);
  const domains = finiteDomains(job, snapshot);
  assert.deepEqual(domains[0].inputs, values);
  const { proof } = domains[0];
  assert.equal(proof.draws, values.length + 8);
  assert.equal(proof.distinct, values.length);
  assert.ok(proof.neighbours > 0);
  assert.deepEqual(proof.bound, protocol.AI_DOMAIN_LIMIT);
  const probes = [...rows.values()].filter(row => row.summary.item?.phase === "domain");
  assert.equal(probes.length, proof.distinct + proof.neighbours);
  assert.ok(probes.every(row => row.summary.credit === null && row.fresh === 1));
  assert.deepEqual([...rows.values()].find(row => row.summary.discovery).summary.discovery.proof, proof);
  const { executionReceipts } = require("./ai-execution-receipts.ts");
  const wire = calls.requests.find(r => r.operation === "qualify");
  const partial = calls.discovered;
  const confirm = () => executionReceipts(wire, wire.operationKey, { execution: partial }, true);
  assert.doesNotThrow(confirm);
  const last = partial.verification.checks.pop();
  assert.throws(confirm, /INVALID_SANDBOX_RESPONSE/);
  partial.verification.checks.push({ ...last, outcome: "pass", output: "0".repeat(64) });
  assert.throws(confirm, /INVALID_SANDBOX_RESPONSE/);
  partial.verification.checks[partial.verification.checks.length - 1] = last;
  partial.verification.discovery.proof.draws++;
  assert.throws(confirm, /INVALID_SANDBOX_RESPONSE/);
  request.cases = job.state.caseAllocation.cases;
  request.boundaryCases = [];
  request.quality.fuzzCases = [];
  Object.assign(request, verificationPolicy(job, domains));
  {
    const final = await workflow.runSandbox(job, request, async () => {});
    assert.deepEqual(final.validation.exhaustive[0].proof, proof);
    assert.deepEqual(final.corpus.map(c => c.input.sha256), values.map(value => crypto.createHash("sha256").update(value).digest("hex")));
  }
  job.state.validatorCode += " changed";
  assert.deepEqual(finiteDomains(job, snapshot), []);
});

test("a seed-blind generator gets the missing legal neighbour and the responsible role", async t => {
  const { calls, qualify } = admissionFixture(t, true);
  calls.legal = input => ["1\n", "2\n", "3\n"].includes(input);
  calls.transform = (role, output) => role === "quality-small-make" ? "1\n" : output;
  await assert.rejects(qualify([0, 1]), error => {
    assert.match(error.message, /Subtask 1, 1 distinct inputs in 9 draws.*Generator too narrow.*2\\n/);
    const observation = error.failure.observations[0];
    assert.equal(observation.kind, "generator_too_narrow");
    assert.equal(observation.role, "quality-small-make");
    const { generatorFeedback } = require("./ai-check-receipts.ts");
    const wire = calls.requests.at(-1);
    const feedback = generatorFeedback(wire, error.partialExecution, observation);
    assert.match(feedback, /subtask 1.*1 distinct inputs in 9 draws.*2\\n/);
    const blocked = structuredClone(wire);
    blocked.verification.exclude = ["2\n", "3\n"].map(value => crypto.createHash("sha256").update(value).digest("hex"));
    assert.doesNotMatch(generatorFeedback(blocked, error.partialExecution, observation), /legal input never generated/);
    return true;
  });
});

test("a permissive validator never establishes closure and respects the exploration budget", async t => {
  const { calls, qualify } = admissionFixture(t, true);
  calls.transform = (role, output) => role === "quality-small-make" ? "1\n" : output;
  await assert.rejects(qualify([0, 1]), error => {
    assert.match(error.message, /validator exploration bound/);
    const { routingFailure } = require("./ai-evidence-policy.ts");
    assert.equal(routingFailure(error.failure.observations[0]).subject, "Validator exploration reached its bound");
    const probes = error.partialExecution.verification.checks.filter(item => item.phase === "domain");
    assert.equal(probes.length, protocol.AI_DOMAIN_LIMIT.members + 1);
    assert.ok(probes.length <= protocol.AI_DOMAIN_LIMIT.validations);
    assert.equal(error.partialExecution.verification.discovery, undefined);
    return true;
  });
});

test("development runs stage one read-only stdin per input and report stable order under reversed completion", async t => {
  const results = [];
  for (const late of ["std", "quality-alt-0"]) {
    const { calls, qualify, request, workflow, job } = admissionFixture(t, true);
    const seen = new Map(), binaries = new Map(), orders = [];
    let active = 0, peak = 0, both, first;
    const ready = new Promise(resolve => { both = resolve; });
    const done = new Promise(resolve => { first = resolve; });
    calls.slots = 2;
    calls.onLaunch = async (name, input, options, outside) => {
      const mount = file => options.extraMounts.find(item => file.startsWith(item.mappedPath.inside + "/"));
      assert.equal(mount(options.executable).readOnly, true);
      assert.equal(mount(options.stdin).readOnly, true);
      const inode = file => fs.statSync(outside(file)).ino;
      const remember = (map, key, file) => {
        if (map.has(key)) assert.equal(map.get(key), inode(file));
        else map.set(key, inode(file));
      };
      remember(seen, input, options.stdin);
      remember(binaries, name, options.executable);
      active++;
      peak = Math.max(peak, active);
      if (Number(input) === 4107 && ["std", "quality-alt-0"].includes(name)) {
        if (active === 2) both();
        await ready;
        if (name === late) await done;
        orders.push(name);
        if (name !== late) first();
      }
      active--;
    };
    await qualify([0, 1]);
    assert.equal(peak, 2);
    assert.equal(orders.at(-1), late);
    assert.equal(binaries.size, 7);
    const checks = calls.events.find(e => e.type === "complete").execution.verification.checks;
    results.push(checks.map(({ phase, role, input, basis, outcome, inProcess }) => [phase, role, input, basis, outcome, inProcess]));
    assert.equal(calls.inProcess, 324);
    if (late === "std") {
      let maximum = 0, official = 0, unblock;
      const barrier = new Promise(resolve => { unblock=resolve; });
      calls.onLaunch = async (role,input) => {
        active++;
        maximum = Math.max(maximum, active);
        if (Number(input) >= 101) official = Math.max(official,active);
        if (input === "11\n" && ["std","quality-alt-0"].includes(role)) {
          if (active === 2) unblock();
          await barrier;
        }
        await new Promise(resolve => setImmediate(resolve));
        active--;
      };
      await workflow.runSandbox(job, request, async () => {});
      assert.equal(maximum, 2, "the independent differential checks use both slots");
      assert.equal(official, 1, "official cases remain serial");
    }
  }
  assert.deepEqual(results[0], results[1]);
});

test("failure and cancellation wait for every started sibling and launch no more programs", async t => {
  for (const cancel of [false, true]) {
    const { calls, qualify, layout } = admissionFixture(t, true);
    const settled = [];
    let release;
    const started = new Promise(resolve => { release = resolve; });
    calls.onLaunch = async (role, input) => {
      if (Number(input) !== 4107 || !["std", "quality-alt-0"].includes(role)) return;
      if (role === "std") {
        await started;
        if (cancel) calls.canceled = true;
        else throw new Error("reference interrupted");
      } else {
        release();
        await new Promise(resolve => setTimeout(resolve, 30));
      }
      settled.push(role);
    };
    await assert.rejects(qualify([0, 1]), cancel ? /Generation canceled/ : /reference interrupted/);
    assert.ok(settled.includes("quality-alt-0"));
    assert.deepEqual(new Set(calls.executed.slice(-2)), new Set(["std", "quality-alt-0"]));
    assert.ok(!fs.readdirSync(layout.outputRoot).some(name => name.startsWith(".reference-")));
  }
});

test("a one-slot assignment never overlaps development launches and oversized comparisons stay isolated", async t => {
  const { calls, qualify } = admissionFixture(t, true);
  calls.slots = 1;
  let running = 0;
  calls.onLaunch = async () => {
    assert.equal(running++, 0);
    await new Promise(resolve => setImmediate(resolve));
    running--;
  };
  const normal = calls.transform;
  calls.transform = (name, out, input) => Number(input) === 4107 && name !== "validator" ? "1 ".repeat(9000) : normal(name, out, input);
  await qualify([0, 1]);
  const report = calls.events.find(e => e.type === "complete").execution.verification;
  assert.equal(report.preparation.comparisons, 10);
  assert.equal(report.checks.filter(item => item.basis && !item.inProcess).length, 5);
  assert.equal(calls.checker, 5);
});

test("a validator timeout during exploration cannot reject a neighbour or establish a finite domain", async t => {
  const { calls, qualify, job } = admissionFixture(t, true);
  calls.transform = (name, out) => name === "quality-small-make" ? "1\n" : out;
  calls.timeout = (role, input) => role === "validator" && input === "0\n";
  await assert.rejects(qualify([0, 1]), error => {
    assert.equal(error.failure.observations[0].kind, "time_limit");
    assert.equal(error.partialExecution.verification.discovery, undefined);
    return true;
  });
  assert.equal(job.state.discoveredDomains, undefined);
});

test("a missing counted array is a legal neighbour only when its size and its elements change together", async t => {
  const { calls, qualify } = admissionFixture(t, true);
  const inputs = ["1\n0\n", "2\n0 0\n", "3\n0 0 0\n"];
  calls.legal = (input, subtask) => subtask === "0" || inputs.includes(input);
  calls.transform = (role, out) => role === "quality-small-make" ? inputs[0] : out;
  await assert.rejects(qualify([0, 1]), error => {
    assert.equal(error.failure.observations[0].kind, "generator_too_narrow");
    assert.ok(error.message.includes(JSON.stringify(inputs[1])));
    return true;
  });
});

test("a domain first exhausted at the final boundary starts with the validated development members", async t => {
  const { calls, qualify, job, workflow, request } = admissionFixture(t, true);
  const values = Array.from({length:64}, (_, i) => i + 1 + "\n");
  calls.legal = input => values.includes(input);
  calls.transform = (role, output, input) => {
    if (role === "quality-small-make") return values[(Number(input.split(" ")[1]) - 1) % 64];
    return output;
  };
  await qualify([0, 1]);
  const first = calls.events.find(e => e.type === "complete");
  assert.deepEqual(first.execution.verification.development.map(member => member.input), values);
  const wire = calls.requests[0];
  const { executionReceipts } = require("./ai-execution-receipts.ts");
  const forged = structuredClone(first);
  forged.execution.verification.development[0].input = "65\n";
  assert.throws(() => executionReceipts(wire, wire.operationKey, forged), /INVALID_SANDBOX_RESPONSE/);
  await assert.rejects(workflow.runSandbox(job, request, async () => {}), error => {
    assert.deepEqual(error.discoveredDomain?.inputs, values);
    assert.equal(error.discoveredDomain.proof.draws, 72);
    return true;
  });
  assert.deepEqual(calls.requests.at(-1).verification.development, first.execution.verification.development);
});

test("decimal-looking words retain leading zeros and width in validator exploration", async t => {
  const { calls, qualify } = admissionFixture(t, true);
  const tried = new Set();
  calls.legal = (input, subtask) => {
    if (subtask === "0") return true;
    tried.add(input);
    return /^[01]{3}\n$/.test(input);
  };
  calls.transform = (name, out, input) => name === "quality-small-make"
    ? Number(input.split(" ")[1]) % 2 ? "100\n" : "101\n" : out;
  await assert.rejects(qualify([0, 1]), error => {
    assert.equal(error.failure?.observations[0].kind, "generator_too_narrow");
    return true;
  });
  for (const text of ["000\n", "001\n", "110\n", "111\n", "099\n", "010\n"]) assert.ok(tried.has(text), text);
  // The shared iterator refuses a partial proof at the combined probe limit.
  const probes = protocol.closureProbes(Array.from({length: 100}, (_, i) => String(i * 11111).padStart(8,"0")));
  let end, count = 0;
  while (!(end = probes.next()).done) count++;
  assert.equal(end.value, false);
  assert.equal(count + 100, protocol.AI_DOMAIN_LIMIT.validations);
});

test("an enumerated case too slow for a challenge rejects it in both the runner and receipt reader", async t => {
  const { verificationPolicy } = require("./ai-qualification.ts");
  const { executionReceipts } = require("./ai-execution-receipts.ts");
  const { request, workflow, job, calls } = admissionFixture(t, true);
  const values = ["1\n", "2\n", "3\n"];
  request.cases = values.map((_, i) => ({ subtask: 1, seed: i + 1 }));
  request.boundaryCases = [];
  request.quality.fuzzCases = [];
  calls.transform = (name, out, input) => name === "quality-challenge-1" && input === "3\n" ? "wrong" : out;
  Object.assign(request, verificationPolicy(job, [{ subtask: 1, inputs: values }]));
  calls.timeout = (name, input) => name === "quality-challenge-0" && input === "3\n";
  const final = await workflow.runSandbox(job, request, async () => {});
  assert.equal(final.validation.quality.challengeResults[0].verdict, "TLE");
  const wire = calls.requests.at(-1);
  executionReceipts(wire, wire.operationKey, final);
  // Same program and confirmed result, now claimed as a complexity witness.
  wire.quality.challenges[0].kind = "slow";
  assert.throws(() => executionReceipts(wire, wire.operationKey, final), /INVALID_SANDBOX_RESPONSE/);
  request.quality.challenges[0].kind = "slow";
  await assert.rejects(workflow.runSandbox(job, request, async () => {}), error => {
    assert.equal(error.failure?.observations[0].kind, "invalid_challenge", error.stack);
    assert.match(error.message, /small enumerated case/);
    return true;
  });
});

test("a decimal generator cannot certify a hexadecimal domain, including uppercase letters", async t => {
  const { calls, qualify } = admissionFixture(t, true);
  const tried = new Set();
  calls.legal = (input, subtask) => {
    if (subtask === "0") return true;
    tried.add(input);
    return /^[0-9A-F]\n$/.test(input);
  };
  calls.transform = (name, out, input) => name === "quality-small-make"
    ? (Number(input.split(" ")[1]) - 4097) % 10 + "\n" : out;
  await assert.rejects(qualify([0, 1]), error => {
    assert.equal(error.failure?.observations[0].kind, "generator_too_narrow");
    assert.match(error.message, /"A\\n"/);
    const { generatorFeedback } = require("./ai-check-receipts.ts");
    const wire = calls.requests.at(-1);
    const observation = error.failure.observations[0];
    const feedback = generatorFeedback(wire, error.partialExecution, observation);
    assert.match(feedback, /10 distinct inputs in 18 draws.*"A\\n"/);
    const blocked = structuredClone(wire);
    blocked.verification.exclude = [..."ABCDEF"].map(d => crypto.createHash("sha256").update(d + "\n").digest("hex"));
    assert.doesNotMatch(generatorFeedback(blocked, error.partialExecution, observation), /legal input never generated/);
    return true;
  });
  for (let code = 33; code <= 126; code++) assert.ok(tried.has(String.fromCharCode(code) + "\n"));
  assert.ok([...protocol.domainNeighbours("-1\n")].includes("A1\n"));
  assert.ok([...protocol.domainNeighbours("010\n")].includes("0~0\n"));
});

test("full substitutions on short numeric words cannot certify a partially explored neighbourhood", () => {
  const members = Array.from({length: 5}, (_, i) => String(i + 1).repeat(12) + "\n");
  const probes = protocol.closureProbes(members);
  let end, count = members.length;
  while (!(end = probes.next()).done) count++;
  assert.equal(count, protocol.AI_DOMAIN_LIMIT.validations);
  assert.equal(end.value, false);
});

test("a wrong candidate without a small pass exhausts exactly 256 rows and reports its original role", async t => {
  const { calls, job, qualify, request } = admissionFixture(t, true);
  job.input.features.developmentCases = 16;
  const normal = calls.transform;
  calls.transform = (role, output, input) =>
    role === "quality-challenge-0" && Number(input) >= 4107 ? "wrong\n" : normal(role, output, input);
  await assert.rejects(qualify([1]), error => {
    assert.equal(error.code, "TESTDATA_QUALITY_GATE_FAILED");
    assert.equal(error.failure.kind, "invalid_challenge");
    assert.equal(error.failure.role, "quality-challenge-1");
    assert.equal(error.failure.candidate, request.quality.challenges[1].id);
    assert.deepEqual(error.failure.artifacts, []);
    return true;
  });
  const result = calls.events.filter(event => event.type === "complete").at(-1);
  assert.equal(result.qualification.fuzzPassed, 256);
  assert.deepEqual(result.qualification.rejected, [request.quality.challenges[1].id]);
  const checks = result.execution.verification.checks.filter(item => item.phase === "differential" && !item.basis);
  for (const role of ["validator", "quality-oracle", "quality-challenge-1"])
    assert.equal(checks.filter(item => item.role === role).length, 256);
  for (const role of ["std", "quality-alt-0"]) assert.equal(checks.filter(item => item.role === role).length, 64);
});

test("GCC diagnostics never quote a problem header in admission, generation, replay, tools or repair evidence", async t => {
  const execFile = require("node:util").promisify(require("node:child_process").execFile);
  const { failureContext } = require("./ai-repair.ts");
  const { visibleReport } = require("./tools/development.ts");
  const { root, calls, request, admit, job, workflow } = admissionFixture(t);
  const marker = "PrivateDetail" + crypto.randomUUID().replaceAll("-", "");
  const header = "internal_" + marker + ".hpp";
  const own = protocol.aiCompilerDiagnostic("main.cpp:4:2: error: expected ';' before return\n    4 | return 0;");
  assert.equal(own, "main.cpp:4:2: error: expected ';' before return");
  for (const [kind, body, code] of [
    ["header", "#error " + marker, "return 0;"],
    ["macro", "#define ACCESS(x) x." + marker, "int n = 0; return ACCESS(n);"],
    ["template", "template<class T> void f(T x) { x." + marker + "(); }", "f(1);"],
    ["chain", "#error " + marker, "return 1;"]
  ]) {
    const files =
      kind === "chain"
        ? { "entry.h": '#include "second.h"', "second.h": '#include "' + header + '"', [header]: body }
        : { "entry.h": body };
    const codeText = '#include "entry.h"\nint main(){ ' + code + " }\n";
    for (const [filename, text] of Object.entries({ ...files, "main.cpp": codeText }))
      fs.writeFileSync(path.join(root, filename), text);
    const message = await execFile("g++", ["-std=c++17", "-fsyntax-only", "main.cpp"], {
      cwd: root,
      timeout: 10000,
      env: { ...process.env, LC_ALL: "C" }
    }).then(
      () => assert.fail("the broken header compiled"),
      e => e.stderr
    );
    assert(message.includes(marker), kind);
    const safe = (...values) => {
      const projected = JSON.stringify(values);
      assert.doesNotMatch(projected, /entry\.h|second\.h|ACCESS|#include|#error/);
      assert(!projected.includes(marker), kind);
      assert.match(projected, /main\.cpp:[12]/);
      assert.match(projected, /private header of the problem/);
    };
    job.state.stdCode = codeText;
    job.state.protocolExtraSourceFiles = files;
    calls.linkError = source => source === codeText && message;
    const failure = await admit("std", codeText).then(
      () => null,
      e => e
    );
    assert.equal(failure.code, "AI_ARTIFACT_COMPILE_FAILED");
    safe(failure.row.observation.summary, job.state.compileFailure.diagnostics);
    const replay = { ...calls.requests.at(-1), operationKey: undefined };
    const replayed = await workflow.execution.replay(job, replay, []);
    safe(replayed.replay.runs);
    const old = [{ outcome: "failed", kind: "compile_error", summary: message }];
    safe(protocol.parseAiReplayRuns(old, 1, replay));
    const reported = await workflow
      .runSandbox(job, { ...request, stdCode: codeText, extraSourceFiles: files }, async () => {})
      .then(
        () => null,
        e => e.failure
      );
    safe(reported.observations[0].summary, reported.observations[0].artifacts[0].preview);
    const observation = {
      ...failure.row.observation,
      summary: message,
      artifacts: [{ role: "diagnostics", classification: "author-private", preview: message }]
    };
    safe(failureContext(observation, message, "private", replay));
    safe(visibleReport({ failure: { verdict: "compile", diagnostic: message } }));
  }
});
