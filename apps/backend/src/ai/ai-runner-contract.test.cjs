/* Real judge completions through the backend contract, without fabricated execution records or native sandboxes. */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createRequire } = require("node:module");
const ts = require("typescript");

require("reflect-metadata");
const compile = filename =>
  ts.transpileModule(fs.readFileSync(filename, "utf8"), {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      esModuleInterop: true,
      experimentalDecorators: true,
      emitDecoratorMetadata: true
    }
  }).outputText;
require.extensions[".ts"] = (module, filename) => module._compile(compile(filename), filename);
const protocol = require("@libreoj/judge-protocol");
const { AiExecutionService } = require("./ai-execution.service.ts");
const { AiWorkflowService } = require("./ai-workflow.service.ts");
const { currentExecution } = require("./ai-operation.ts");
const { resolveAiProfiles } = require("./ai-judging-contract.ts");
const judgeDirectory = path.resolve(__dirname, "../../../judge/src");
const judgeRequire = createRequire(path.join(judgeDirectory, "aiRunner.ts"));
const esm = value => ({ __esModule: true, default: value });

// Load the entire runner and its real quality/checkpoint/receipt modules. Only native execution,
// compiler metadata, scheduling, configuration, and runtime discovery use test doubles.
function runnerFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "llmoj-runner-contract-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const outputRoot = path.join(root, "output");
  const sampleDirectory = path.join(root, "samples");
  fs.mkdirSync(outputRoot);
  fs.mkdirSync(sampleDirectory);
  const layout = { outputRoot, sampleDirectory, evidenceDirectory: path.join(root, "evidence") };
  const calls = { compiled: [], executed: [], events: [], checker: 0 };
  const status = { OK: 0, 0: "OK" };
  const SOURCE = "/sandbox/source",
    BINARY = "/sandbox/binary",
    WORKING = "/sandbox/working";
  const stubs = {
    winston: esm({ warn() {} }),
    "simple-sandbox": { SandboxStatus: status },
    "./config": esm({ dataStore: root, aiGeneratedDirectory: outputRoot }),
    "./runtimeIdentity": esm(async () => ({
      judgeProgram: "a".repeat(64),
      sandboxImage: "contract-fixture",
      arch: "x64",
      node: "test-node",
      os: "test-os",
      kernel: "test-kernel",
      cpu: "test-cpu"
    })),
    "./architecture": { cArchitectureUnavailable: () => null },
    "./languages": esm(() => ({
      compile: () => ({
        executable: "/usr/bin/fixture-cxx",
        parameters: [`${SOURCE}/main.cpp`, "-o", `${BINARY}/a.out`]
      })
    })),
    "./executionScheduler": { COMPILE_RESERVATION: 512 },
    "./utils": { ensureDirectoryEmpty: directory => fs.promises.mkdir(directory, { recursive: true }) },
    "./taskQueue": {
      runTaskQueued: async (_reservation, run) => {
        const directory = await fs.promises.mkdtemp(path.join(root, "task-"));
        try {
          return await run(directory);
        } finally {
          await fs.promises.rm(directory, { recursive: true, force: true });
        }
      }
    },
    "./sandbox": {
      CpuAffinityStrategy: { Compiler: "Compiler" },
      SANDBOX_INSIDE_PATH_SOURCE: SOURCE,
      SANDBOX_INSIDE_PATH_BINARY: BINARY,
      SANDBOX_INSIDE_PATH_WORKING: WORKING,
      runSandbox: async (_task, options) => {
        const outside = inside => {
          const mount = options.extraMounts.find(item => inside.startsWith(`${item.mappedPath.inside}/`));
          assert(mount, `No mount for ${inside}`);
          return path.join(mount.mappedPath.outside, inside.slice(mount.mappedPath.inside.length + 1));
        };
        if (options.cpuAffinity === "Compiler") {
          const source = fs.readFileSync(outside(`${SOURCE}/main.cpp`));
          calls.compiled.push(source.toString());
          // An opaque synthetic binary: the real runner installs it and keys it by the real compile inputs.
          fs.writeFileSync(outside(`${BINARY}/a.out`), source);
        } else {
          const name = path.basename(path.dirname(outside(options.executable)));
          assert(fs.statSync(outside(options.executable)).isFile());
          const input = fs.readFileSync(outside(options.stdin), "utf8");
          calls.executed.push(name);
          let output;
          if (name === "make") output = `${100 + Number(options.parameters[1])}\n`;
          else if (name === "quality-small-make") output = `${1 + (Number(options.parameters[1]) % 4)}\n`;
          else if (name === "validator") output = "";
          else if (name === "quality-challenge-0" && Number(input) > 10) output = "wrong\n";
          else output = `${2 * Number(input)}\n`;
          fs.writeFileSync(outside(options.stdout), output);
          fs.writeFileSync(outside(options.stderr), "");
        }
        return { status: status.OK, code: 0, termination: "exited", time: 1000000, memory: 1024 };
      }
    },
    "./checkers/builtin": {
      runBuiltinChecker: async (actual, expected) => {
        calls.checker++;
        return { score: fs.readFileSync(actual).equals(fs.readFileSync(expected)) ? 100 : 0 };
      }
    },
    // These native adapters belong to other task types or the Unix socket listener, neither used here.
    "./posixUtils": {},
    "./compile": {},
    "./task/submission/interaction": {},
    "./launcherClient": {},
    "./launcher/protocol": {},
    "./launcher/native": {}
  };
  const modules = new Map();
  const load = filename => {
    if (modules.has(filename)) return modules.get(filename).exports;
    const module = { exports: {} };
    modules.set(filename, module);
    const localRequire = name => {
      if (Object.hasOwn(stubs, name)) return stubs[name];
      if (!name.startsWith(".")) {
        if (name === "bindings") throw new Error(`Unexpected native import from ${filename}`);
        return judgeRequire(name);
      }
      const resolved = path.resolve(path.dirname(filename), name);
      return load(fs.existsSync(`${resolved}.ts`) ? `${resolved}.ts` : path.join(resolved, "index.ts"));
    };
    new Function("require", "module", "exports", "__dirname", `${compile(filename)}\n//# sourceURL=${filename}`)(
      localRequire,
      module,
      module.exports,
      path.dirname(filename)
    );
    return module.exports;
  };
  const runner = load(path.join(judgeDirectory, "aiRunner.ts"));
  const execution = Object.create(AiExecutionService.prototype);
  execution.mode = () => "local";
  execution.harvestLocal = async () => {};
  execution.runLocal = async (_job, request, progress) => {
    runner.validate(request);
    let complete;
    await runner.runGeneration(
      request,
      event => {
        calls.events.push(event);
        if (event.type === "complete") complete = event;
        else progress(event);
      },
      () => false,
      layout
    );
    assert(complete, "the real runner emitted a completion");
    return complete;
  };
  const workflow = Object.create(AiWorkflowService.prototype);
  workflow.execution = execution;
  workflow.coordinator = { checkpoint: async () => {}, assertJob: async () => {} };
  return { runner, layout, workflow, calls, root };
}

const source = role => `int main() { return 0; } // synthetic ${role}`;
function requestFor(operation) {
  const request = {
    operation,
    jobId: crypto.randomUUID(),
    problemType: "Traditional",
    makeCode: source("make"),
    stdCode: source("std"),
    validatorCode: source("validator"),
    cases: Array.from({ length: 5 }, (_, i) => ({ subtask: 1, seed: i + 1 })),
    samples: [{ input: "2\n", output: "4\n" }],
    profiles: resolveAiProfiles({
      problemType: "Traditional",
      judgeInfo: { timeLimit: 1000, memoryLimit: 64 },
      timeLimitMs: 1000,
      memoryLimitMiB: 64,
      checker: false
    }),
    quality: {
      version: 1,
      smallMakeCode: source("small-make"),
      oracleCode: source("oracle"),
      alternatives: [{ id: "alternate", code: source("alternate") }],
      challenges: [{ id: "boundary", code: source("boundary"), kind: "wrong", subtasks: [1], reason: "boundary" }],
      fuzzCases: Array.from({ length: 64 }, (_, seed) => ({ subtask: 1, seed })),
      extraAttempts: 0
    }
  };
  if (["validate-reference", "replay"].includes(operation)) {
    request.cases = [];
    delete request.quality;
  }
  if (operation === "replay")
    request.replay = {
      check: "run",
      role: "std",
      files: { input: "replay.input" },
      repeat: 3,
      programs: { std: request.stdCode }
    };
  return request;
}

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
