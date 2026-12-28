/* Real judge completions through the backend contract, without fabricated execution records or native sandboxes. */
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
      target: filename.includes("/backend/") ? ts.ScriptTarget.ES2019 : ts.ScriptTarget.ES2022,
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
const { resolveAiProfiles } = require("./ai-judging-contract.ts");
const judgeDirectory = path.resolve(__dirname, "../../../judge/src");
const judgeRequire = createRequire(path.join(judgeDirectory, "aiRunner.ts"));
const esm = value => ({ __esModule: true, default: value });

// Load the entire runner and its real quality/checkpoint/receipt modules. Only native execution,
// compiler metadata, scheduling, configuration, and runtime discovery use test doubles.
function runnerFixture(t, configure) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "llmoj-runner-contract-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const outputRoot = path.join(root, "output");
  const sampleDirectory = path.join(root, "samples");
  fs.mkdirSync(outputRoot);
  fs.mkdirSync(sampleDirectory);
  const layout = { outputRoot, sampleDirectory, evidenceDirectory: path.join(root, "evidence") };
  const calls = { compiled: [], executed: [], events: [], requests: [], checker: 0, inProcess: 0, copies: [] };
  const status = { OK: 0, 0: "OK", TimeLimitExceeded: 1, 1: "TimeLimitExceeded",MemoryLimitExceeded:2,2:"MemoryLimitExceeded", RuntimeError:3, 3:"RuntimeError" };
  const SOURCE = "/sandbox/source",
    BINARY = "/sandbox/binary",
    WORKING = "/sandbox/working";
  // Count the actual runner writes, independent of its preparation counters.
  const recordedFiles = Object.create(fs);
  Object.defineProperty(recordedFiles, "promises", { value: {
    ...fs.promises,
    async writeFile(filename, data, ...args) {
      const result = await fs.promises.writeFile(filename, data, ...args);
      if (typeof filename === "string") {
        const folder = path.basename(path.dirname(filename));
        const kind = path.basename(filename) === "a.out" ? "builds" :
          folder.startsWith("comparison-") ? "comparisons" :
          folder === "working" || folder.startsWith(".stdin-") || (folder.startsWith("references-") &&
            path.basename(filename) === "stdin") ? "inputs" : null;
        if (kind) calls.copies.push({ kind, bytes: Buffer.byteLength(data) });
      }
      return result;
    }
  }});
  const pipes = new WeakMap();
  const stubs = {
    fs: recordedFiles,
    winston: esm({ warn(...args) { calls.logs?.push(args); }, error(...args) { calls.logs?.push(args); } }),
    "simple-sandbox": { SandboxStatus: status },
    "./config": esm({ dataStore: root, aiGeneratedDirectory: outputRoot }),
    "./runtimeIdentity": esm(async () => ({
      judgeProgram: "a".repeat(64),
      sandboxImage: "contract-fixture",
      arch: "x64",
      node: "test-node",
      os: "test-os",
      kernel: "test-kernel",
      cpu: "test-cpu",
      ...calls.runtime
    })),
    "./architecture": { cArchitectureUnavailable: () => null },
    "./languages": esm(() => require(path.join(judgeDirectory, "languages/cpp.ts")).languageConfig),
    "./executionScheduler": { COMPILE_RESERVATION: 512 },
    "./utils": { ensureDirectoryEmpty: directory => fs.promises.mkdir(directory, { recursive: true }) },
    "./taskQueue": {
      executionScheduler: { get aiSlots() { return calls.slots ?? 2; } },
      runTaskQueued: async (_reservation, run) => {
        const directory = await fs.promises.mkdtemp(path.join(root, "task-"));
        try {
          return await run(directory);
        } finally {
          await fs.promises.rm(directory, { recursive: true, force: true });
          calls.taskSettled?.(directory);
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
          await calls.compiler?.(source.toString(), options.parameters);
          if (calls.interrupted) return { status: status.RuntimeError, code: 9, termination: "signaled", time: 2000000, memory: 2048 };
          const diagnostic = calls.linkError?.(source.toString(), options.parameters);
          if (calls.failCompile || diagnostic) {
            fs.writeFileSync(outside(`${BINARY}/message.txt`), diagnostic || "synthetic compile error");
            return { status: status.OK, code: 1, termination: "exited", time: 2000000, memory: 2048 };
          }
          // An opaque synthetic binary: the real runner installs it and keys it by the real compile inputs.
          fs.writeFileSync(outside(`${BINARY}/a.out`), source);
        } else {
          const name = path.basename(path.dirname(outside(options.executable)));
          assert(fs.statSync(outside(options.executable)).isFile());
          const named = options.stdin === "/dev/null";
          const input = pipes.has(options.stdin) ? pipes.get(options.stdin).toString("utf8")
            : fs.readFileSync(outside(named ? WORKING + "/data.in" : options.stdin), "utf8");
          calls.executed.push(name);
          if (calls.onLaunch) await calls.onLaunch(name, input, options, outside);
          const result = calls.exit?.(name, input, options, outside, status);
          if (result) return result;
          if (name === "validator" && calls.legal && !calls.legal(input, ...options.parameters)) {
            fs.writeFileSync(outside(options.stderr), "invalid");
            return { status: status.OK, code: 1, termination: "exited", time: 1000000, memory: 1024 };
          }
          if (calls.timeout?.(name, input)) {
            if (options.stderr !== "/dev/null") fs.writeFileSync(outside(options.stderr), "");
            return {
              status: calls.memory ? status.MemoryLimitExceeded : status.TimeLimitExceeded,
              code: 1,
              termination: "signaled",
              time: 1000000000,
              memory: 1024
            };
          }
          if (name === "checker") {
            const [, actual, answer] = options.parameters.map(file => fs.readFileSync(outside(file)));
            const accepted = actual.equals(answer);
            fs.writeFileSync(outside(options.stderr), accepted ? "ok answer" : "wrong answer mismatch");
            return { status: status.OK, code: accepted ? 0 : 1, termination: "exited", time: 1000000, memory: 1024 };
          }
          let output;
          if (name === "make") output = `${100 + Number(options.parameters[1])}\n`;
          else if (name === "quality-small-make") output = `${1 + (Number(options.parameters[1]) % (calls.scenarios || 4))}\n`;
          else if (name === "validator") output = "";
          else if (name === "quality-challenge-0" && Number(input) > 10) output = "wrong\n";
          else output = `${2 * Number(input)}\n`;
          if (calls.transform) output = calls.transform(name, output, input);
          fs.writeFileSync(outside(named ? WORKING + "/data.out" : options.stdout), output);
          if (options.stderr !== "/dev/null") fs.writeFileSync(outside(options.stderr), "");
        }
        return { status: status.OK, code: 0, termination: "exited", time: 1000000, memory: 1024 };
      }
    },
    "./checkers/builtin": {
      runBuiltinChecker: async (actual, expected, checker) => {
        calls.checker++;
        if (calls.tokenChecker && checker.type === "tokens" && checker.caseSensitive) {
          const tokens = file => fs.readFileSync(file, "utf8").trim().split(/\s+/).join(" ");
          return { score: tokens(actual) === tokens(expected) ? 100 : 0 };
        }
        return { score: fs.readFileSync(actual).equals(fs.readFileSync(expected)) ? 100 : 0 };
      }
    },
    // These native adapters belong to other task types or the Unix socket listener, neither used here.
    "./posixUtils": { caseInputPipe: (_disposer, bytes) => {
      const descriptor = {};
      pipes.set(descriptor, bytes);
      return descriptor;
    } },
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
      if (name === "perf_hooks" && filename.endsWith("/checkers/builtinBatch.ts")) return { performance: { now: () => 0 } };
      if (filename.endsWith("/task/ai-execution/index.ts")) {
        if (name === "../../config") return stubs["./config"];
        if (name === "../../rpc")
          return esm({
            isCanceled: () => false,
            ensureNotCanceled() {},
            onCancel: () => () => {},
            requestUploads: async ({ files }) => files
          });
        if (name === "../../file")
          return {
            ensureFiles: async () => {},
            hashFileAtPath: async file => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex")
          };
        if (name === "../../utils")
          return {
            safelyJoinPath: path.join,
            uploadWithForm: async (target, bytes) => calls.uploads.push([target.name, Buffer.from(bytes)])
          };
      }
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
    if (filename.endsWith("/aiPreparation.ts")) {
      // The unprepared branch of execute still stages stdin per program.
      const proto = module.exports.AiPreparation.prototype;
      const input = proto.input;
      proto.input = async function (directory, bytes) {
        await calls.beforeInput?.(bytes.toString());
        return input.call(this, directory, bytes);
      };
      const map = module.exports.preparations;
      const original = map.get.bind(map);
      map.get = request => calls.beforeBatch ? undefined : original(request);
    }
    if (filename.endsWith("/checkers/builtinBatch.ts")) {
      const compare = module.exports.compareBuiltin;
      module.exports.compareBuiltin = (actual, answer, checker, fallback, used) =>
        calls.beforeBatch ? fallback() : compare(actual, answer, checker, fallback, () => { calls.inProcess++; used(); });
    }
    return module.exports;
  };
  configure?.(stubs, root, calls, file => load(path.join(judgeDirectory, file)));
  const runner = load(path.join(judgeDirectory, "aiRunner.ts"));
  const execution = Object.create(AiExecutionService.prototype);
  execution.mode = () => "local";
  execution.harvestLocal = async () => {};
  execution.runLocal = async (_job, request, progress, _check, localLayout = layout, localOperationId) => {
    calls.requests.push(structuredClone(request));
    if (!localOperationId) runner.validate(request);
    let complete;
    await runner
      .runGeneration(
        request,
        event => {
          calls.events.push(event);
          if (event.type === "complete") complete = event;
          else progress(event);
        },
        () => !!calls.canceled,
        localLayout,
        localOperationId ? request.jobId + "/" + localOperationId : request.jobId
      )
      .catch(async error => {
        if (!error.partialExecution?.verification?.discovery) throw error;
        calls.discovered = structuredClone(error.partialExecution);
        const { AiError } = require("./ai.types.ts");
        const response = new AiError("SANDBOX_GENERATION_FAILED");
        response.discoveredDomain = await execution.confirmPartial(_job, request, error.partialExecution);
        throw response;
      });
    assert(complete, "the real runner emitted a completion");
    return complete;
  };
  const workflow = Object.create(AiWorkflowService.prototype);
  workflow.execution = execution;
  workflow.coordinator = { checkpoint: async () => {}, assertJob: async () => {} };
  const remote = async (request, taskId = crypto.randomUUID(), extraInfo = {}) => {
    calls.uploads = [];
    const handler = load(path.join(judgeDirectory, "task/ai-execution/index.ts")).default;
    await handler({
      taskId,
      extraInfo: { ...extraInfo, request },
      reportProgressRaw: event => calls.events.push(event)
    });
    return calls.events.at(-1);
  };
  return { runner, layout, workflow, calls, root, remote };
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

async function provisionDataset(t, {root,job,manager}) {
  const {admitDataset}=require("./ai-dataset.ts");
  const previous=process.env.HYHOJ_AI_STATE_DIR;
  process.env.HYHOJ_AI_STATE_DIR=root;
  t.after(()=>{if(previous===undefined)delete process.env.HYHOJ_AI_STATE_DIR;else process.env.HYHOJ_AI_STATE_DIR=previous;});
  job.ownerId=7;
  job.runToken=crypto.randomUUID();
  job.input.features.datasetSeeds=1;
  const store=[];
  const receiptInsert=manager.insert.bind(manager);
  Object.assign(manager,{
    async exists(){return !!store.length;},
    async insert(entity,row){if(Array.isArray(row))return receiptInsert(entity,row);store.push(row);},
    async update(){return {affected:1};},
    async findOneBy(entity,where){return store.find(row=>Object.entries(where).every(([k,v])=>row[k]===v));}
  });
  const admit=()=>admitDataset({transaction:(_,fn)=>fn(manager)},job,async()=>({id:job.ownerId}));
  await admit();
  return {store,admit};
}

function admissionFixture(t, verified = false) {
  const fixture = runnerFixture(t);
  const previous = process.env.HYHOJ_AI_SAMPLE_INPUTS_DIR;
  process.env.HYHOJ_AI_SAMPLE_INPUTS_DIR = fixture.layout.sampleDirectory;
  t.after(() => {
    if (previous === undefined) delete process.env.HYHOJ_AI_SAMPLE_INPUTS_DIR;
    else process.env.HYHOJ_AI_SAMPLE_INPUTS_DIR = previous;
  });
  const { workflowState } = require("./ai-workflow-state.ts");
  const { aiJobFeatures } = require("./ai-job-options.ts");
  const request = requestFor("generate");
  request.quality.challenges.push({ ...request.quality.challenges[0], id: "other", code: source("other") });
  fixture.calls.transform = (name, output, input) =>
    name === "quality-challenge-1" && Number(input) > 10 ? "wrong\n" : output;
  const job = {
    id: request.jobId,
    input: { features: aiJobFeatures(verified ? {} : { LLMOJ_AI_VERIFICATION_RECEIPTS: "0" }) },
    state: {
      makeCode: request.makeCode,
      stdCode: request.stdCode,
      validatorCode: request.validatorCode,
      plan: { timeLimitMs: 1000, memoryLimitMiB: 64, subtasks: [{ id: 1 }] },
      qualityArtifacts: request.quality,
      qualityPlan: { targets: request.quality.challenges, oracleMethod: "direct", smallInputStrategy: "single" },
      caseAllocation: { cases: request.cases }
    }
  };
  // This fixture also exercises the previous admitted contract.
  delete job.input.features.developmentCases;
  delete job.input.features.datasetSeeds;
  delete job.input.features.wholeProgram;
  workflowState(job.state).contract = { available: [protocol.AI_RUNNER_CAPABILITIES] };
  const rows = new Map();
  const manager = {
    async transaction(isolation, write) {
      if (!write) write = isolation;
      return write(this);
    },
    async find(_entity, { where, skip=0, take=Infinity }) {
      return [...rows.values()].filter(row => row.jobId === where.jobId && row.kind === where.kind).slice(skip,skip+take);
    },
    async insert(_entity, batch) {
      if (batch.some(row => rows.has(row.id))) throw Object.assign(new Error("duplicate"), { code: "ER_DUP_ENTRY" });
      for (const row of batch) rows.set(row.id, structuredClone(row));
    },
    async findBy(_entity, where) {
      const ids = new Set(where.id.value);
      return [...rows.values()].filter(row => row.jobId === where.jobId && ids.has(row.id));
    }
  };
  const { workflow } = fixture;
  workflow.execution.connection = { manager };
  const problem = { type: request.problemType };
  const snapshot = {
    judgeInfo: { timeLimit: 1000, memoryLimit: 64 },
    samples: [{ inputData: "2\n", outputData: "4\n" }]
  };
  const admit = (role, code) => workflow.compileArtifact(job, problem, snapshot, role, code);
  const qualify = index => workflow.qualifyCandidate(job, problem, snapshot, index);
  if (verified) {
    const { buildPolicy } = require("./ai-execution-receipts.ts");
    const { verificationPolicy } = require("./ai-qualification.ts");
    const { allocateAiFuzzCases } = require("./ai-testdata-quality.ts");
    job.state.sharedQualificationOffset = 4096;
    Object.assign(request, buildPolicy(job), verificationPolicy(job), {
      checker: { type: "tokens", caseSensitive: true },
      boundaryCases: request.cases.slice(0, 2).map((row, index) => ({ ...row, family: index ? "maximum" : "minimum" }))
    });
    request.quality.fuzzCases = allocateAiFuzzCases(job.state.plan.subtasks);
    fixture.calls.transform = (name, output, input) => {
      if (name === "quality-small-make") return String(Number.parseInt(input.trim().split(" ")[1], 10) + 10) + "\n";
      if (name.startsWith("quality-challenge-"))
        return Number(input) >= 101 && Number(input) < 4096 ? "wrong\n" : 2 * Number(input) + "\n";
      return output;
    };
  }
  return { ...fixture, request, job, rows, manager, admit, qualify, snapshot, problem };
}

module.exports = { provisionDataset, runnerFixture, requestFor, admissionFixture, source, esm };
