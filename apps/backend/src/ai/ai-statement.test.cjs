/* Pure service regression tests; no database, runner, real credentials or external API. */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const ts = require("typescript");
require("reflect-metadata");
require.extensions[".ts"] = (module, filename) =>
  module._compile(
    ts.transpileModule(fs.readFileSync(filename, "utf8"), {
      compilerOptions: {
        target: ts.ScriptTarget.ES2019,
        module: ts.ModuleKind.CommonJS,
        esModuleInterop: true,
        experimentalDecorators: true,
        emitDecoratorMetadata: true
      }
    }).outputText,
    filename
  );
const { aiServices, bareAiServices } = require("./ai-test-services.cjs");
const { qualityState } = require("./ai-quality.fixture.cjs");
const { resolveAiFileIo, detectAiFileIo } = require("./ai-file-io.ts");
const importedIo = (contents, proposal) => detectAiFileIo(contents, proposal).fileIo;
const { ProblemLocalizedContentDto } = require("../problem/dto/problem-statement.dto.ts");
const {
  UpdateProblemRequestUpdatingLocalizedContentDto
} = require("../problem/dto/update-problem-statement-request.dto.ts");
const { plainToInstance } = require("class-transformer");
const { validateSync } = require("class-validator");
const text = (sectionTitle = "Description", value = "Task") => ({ sectionTitle, type: "Text", text: value });
const localized = (locale = "en_US", contentSections = [text()]) => ({ locale, title: "Fixture", contentSections });
const sample = { inputData: "1\n", outputData: "1\n" };
const service = () => aiServices({}, {}, {}, {}, {}, {}, {});

test("normalization keeps section order and existing labels, deduplicates references and fills both languages", () => {
  const first = { sectionTitle: "Original sample label", type: "Sample", sampleId: 1, text: "" };
  const input = {
    localizedContents: [localized("en_US", [text("Before"), first, text("After"), { ...first }]), localized("zh_CN")],
    samples: [sample, sample, sample]
  };
  const saved = JSON.stringify(input),
    svc = service(),
    result = svc.normalizeStatement(input);
  assert.equal(JSON.stringify(input), saved, "input snapshot must remain unchanged");
  assert.deepEqual(
    result.localizedContents[0].contentSections.map(x => x.sectionTitle),
    ["Before", "Original sample label", "After", "Sample 1", "Sample 3"]
  );
  for (const content of result.localizedContents)
    assert.deepEqual(
      content.contentSections
        .filter(x => x.type === "Sample")
        .map(x => x.sampleId)
        .sort(),
      [0, 1, 2]
    );
  assert.equal(result.localizedContents[1].contentSections.at(-1).sectionTitle, "样例 3");
  assert.deepEqual(svc.normalizeStatement(result), result, "normalization must be idempotent");
});

test("100 samples plus 20 text sections remain valid for both normal editor DTOs", () => {
  const svc = service();
  const result = svc.normalizeStatement({
    localizedContents: [
      localized(
        "zh_CN",
        Array.from({ length: 20 }, (_, i) => text("Section " + i))
      )
    ],
    samples: Array(100).fill(sample)
  });
  assert.equal(result.localizedContents[0].contentSections.length, 120);
  assert.doesNotThrow(() => svc.validateStatement(result));
  for (const dto of [ProblemLocalizedContentDto, UpdateProblemRequestUpdatingLocalizedContentDto]) {
    assert.deepEqual(validateSync(plainToInstance(dto, result.localizedContents[0])), []);
    assert(validateSync(plainToInstance(dto, localized("en_US", Array(21).fill(text())))).length > 0);
    const excessiveSamples = Array(101).fill({ sectionTitle: "Sample", type: "Sample", sampleId: 0 });
    assert(validateSync(plainToInstance(dto, localized("en_US", excessiveSamples))).length > 0);
  }
  assert.throws(
    () => svc.normalizeStatement({ localizedContents: [localized()], samples: Array(101).fill(sample) }),
    /INVALID_AI_SAMPLE/
  );
  assert.throws(
    () => svc.normalizeStatement({ localizedContents: [localized("en_US", Array(21).fill(text()))], samples: [] }),
    /INVALID_AI_STATEMENT/
  );
});

test("normalization never silently drops illegal sample IDs", () => {
  for (const sampleId of [-1, 1, 0.5, "0", null, undefined])
    assert.throws(
      () =>
        service().normalizeStatement({
          localizedContents: [localized("en_US", [text(), { sectionTitle: "Sample", type: "Sample", sampleId }])],
          samples: [sample]
        }),
      /INVALID_AI_SAMPLE/
    );
});

test("complete bilingual statements need neither generation nor a normalization write",async()=>{
  const svc=service();
  svc.model=async()=>assert.fail("unexpected model call");
  svc.commitProblem=async()=>assert.fail("unexpected write");
  const snapshot={statements:[localized(),localized("zh_CN")],samples:[sample],tagIds:[7]};
  const before=structuredClone(snapshot);
  await svc.edit({input:{}},{id:1},{id:9},{},snapshot,"translate");
  assert.deepEqual(snapshot,before);
});

test("import persists normalized sample references before its durable checkpoint", async () => {
  let created, checkpoint;
  const svc = aiServices(
    {},
    {},
    {},
    { userHasPrivilege: async () => true },
    {
      userHasCreateProblemPermission: async () => true,
      createProblem: async (_user, _type, value) => {
        created = value;
        return { id: 20 };
      }
    },
    {},
    {}
  );
  svc.assertJob = async () => ({ id: 1 });
  svc.checkpoint = async job => {
    checkpoint = job.state.importStatement;
  };
  const job = {
    state: { importStatement: { localizedContents: [localized()], samples: [sample] } },
    input: {},
    progress: 0
  };
  await svc.importProblem(job, { id: 1 }, {});
  const sections = created.localizedContents[0].contentSections;
  assert.equal(sections.find(x => x.type === "Sample").sampleId, 0);
  assert.equal(sections.at(-1).sectionTitle, "Limits And Hints");
  assert.deepEqual(checkpoint.localizedContents, created.localizedContents);
});

const named = (input = "homework.in", output = "homework.out") => [
  localized("en_US", [
    text("Input", `Input file: \`${input}\`\nRead N scores.`),
    text("Output", `Output file: \`${output}\`\nPrint K.`)
  ])
];
test("file I/O uses explicit bilingual declarations, including underscores, and configured filenames take priority", () => {
  assert.deepEqual(importedIo(named()), { inputFilename: "homework.in", outputFilename: "homework.out" });
  assert.deepEqual(
    importedIo([localized("zh_CN", [text("输入文件", "data_in.txt"), text("输出文件", "data_out.txt")])]),
    { inputFilename: "data_in.txt", outputFilename: "data_out.txt" }
  );
  assert.deepEqual(
    importedIo([
      localized("en_US", [
        text("INPUT FORMAT (file in.dat)", "N integers"),
        text("OUTPUT FORMAT (file out.dat)", "Answer")
      ])
    ]),
    { inputFilename: "in.dat", outputFilename: "out.dat" }
  );
  const configured = { inputFilename: "configured.in", outputFilename: "configured.out" };
  assert.deepEqual(
    resolveAiFileIo({ fileIo: configured }, named(), { inputFilename: "guessed.in", outputFilename: "guessed.out" }),
    configured
  );
});

test("file I/O cannot be guessed from the original site or arbitrary filenames and honors explicit standard I/O", () => {
  assert.equal(
    importedIo([
      localized("en_US", [
        text("Description", "USACO homework.in homework.out https://usaco.org/homework.in"),
        text("Input", "N integers"),
        text("Output", "The answer")
      ])
    ]),
    null
  );
  assert.throws(
    () => importedIo([localized()], { inputFilename: "homework.in", outputFilename: "homework.out" }),
    /UNVERIFIED_AI_FILE_IO/
  );
  assert.equal(
    importedIo([...named(), localized("zh_CN", [text("适配说明", "本题使用标准输入和标准输出。")])]),
    null
  );
  assert.equal(
    importedIo([
      localized("en_US", [text("Input: N integers", "Then the array"), text("Output: answer", "The answer")])
    ]),
    null
  );
});

test("file I/O rejects invalid paths, ambiguity, same-file truncation and guessed names", () => {
  for (const inputFilename of ["../input", "bad/input", "", "a\n.in", "x".repeat(256)])
    assert.throws(
      () => resolveAiFileIo({ fileIo: { inputFilename, outputFilename: "out" } }, []),
      /INVALID_AI_FILE_IO/
    );
  assert.throws(
    () => resolveAiFileIo({ fileIo: { inputFilename: "same", outputFilename: "same" } }, []),
    /INVALID_AI_FILE_IO/
  );
  assert.throws(() => importedIo([...named(), ...named("different.in")]), /INVALID_AI_FILE_IO/);
  assert.throws(
    () => importedIo(named(), { inputFilename: "guess.in", outputFilename: "homework.out" }),
    /UNVERIFIED_AI_FILE_IO/
  );
});

test("case-insensitive token equality selects the equivalent builtin comparator before the runner", async () => {
  for (const statement of ["Letter case is ignored.", "Output is case-insensitive.", "答案不区分大小写。", ""]) {
    const svc = aiServices(
      {},
      {},
      {},
      { userHasPrivilege: async () => true, permissionDecision: async () => true },
      {},
      {},
      {}
    );
    svc.checkpoint = async () => {};
    let payload;
    svc.runSandbox = async (_job, value) => {
      payload = value;
      throw new Error("MOCK_STOP");
    };
    const job = {
      id: "unused",
      input: { count: 5 },
      state: {
        plan: { subtasks: [{ id: 1, points: 100 }], needsSpj: false, caseSensitive: !!statement },
        makeCode: "int main(){}",
        stdCode: "int main(){}",
        validatorCode: "int main(){}",
        checkerCode: "int main(){}"
      }
    };
    const snapshot = { statements: [localized("en_US", [text("Output", statement)])], judgeInfo: {}, samples: [] };
    Object.assign(job.state, qualityState(job.state.plan.subtasks.map(item => item.id)));
    job.state.testdataSnapshotHash = svc.testdataFingerprint(snapshot);
    await assert.rejects(svc.testdata(job, { id: 1 }, { type: "Traditional" }, {}, snapshot, 0, 100), /MOCK_STOP/);
    assert.equal(job.state.plan.needsSpj, false);
    assert.equal(job.state.plan.caseSensitive, false);
    assert.equal(payload.checkerCode, undefined);
    assert.deepEqual(payload.checker, { type: "tokens", caseSensitive: false });
  }
});

test("invalid I/O and malformed plan retries clear generated code without duplicating committed tutorial", () => {
  const state = {
    completed: ["tutorial"],
    discussionId: 8,
    plan: {},
    makeCode: "make",
    stdCode: "std",
    validatorCode: "validator",
    checkerCode: "checker"
  };
  for (const error of ["INVALID_AI_FILE_IO", "UNVERIFIED_AI_FILE_IO", "INVALID_TEST_PLAN"]) {
    const next = service().retryState({ state, error });
    for (const name of ["plan", "makeCode", "stdCode", "validatorCode", "checkerCode"])
      assert.equal(next[name], undefined);
    assert.equal(next.discussionId, 8);
    assert.deepEqual(next.completed, ["tutorial"]);
  }
});

test("file-I/O discovery never confuses freopen arguments with standard-I/O requirements", () => {
  assert.deepEqual(
    importedIo([
      ...named(),
      localized("zh_CN", [
        text("代码示意", 'freopen("homework.in", "r", stdin); freopen("homework.out", "w", stdout);')
      ])
    ]),
    { inputFilename: "homework.in", outputFilename: "homework.out" }
  );
  assert.throws(
    () => importedIo([localized("en_US", [text("Input file", "data.in")])]),
    /UNVERIFIED_AI_FILE_IO/
  );
});

test("omitted I/O on an established problem keeps streams when resuming old plans and rejects stale tutorial I/O", async () => {
  const svc = aiServices(
    {},
    {},
    {},
    { userHasPrivilege: async () => true, permissionDecision: async () => true },
    {},
    {},
    {}
  );
  svc.checkpoint = async () => {};
  const job = {
    id: "unused",
    input: { count: 5 },
    state: {
      plan: { subtasks: [{ id: 1, points: 100 }], needsSpj: false },
      makeCode: "int main(){}",
      stdCode: "int main(){}",
      validatorCode: "int main(){}"
    }
  };
  const snapshot = { statements: named(), samples: [sample], judgeInfo: {} };
  Object.assign(job.state, qualityState(job.state.plan.subtasks.map(item => item.id)));
  job.state.testdataSnapshotHash = svc.testdataFingerprint(snapshot);
  let payload;
  svc.runSandbox = async (_job, value) => {
    payload = value;
    throw new Error("MOCK_STOP");
  };
  await assert.rejects(svc.testdata(job, { id: 1 }, { type: "Traditional" }, {}, snapshot, 0, 100), /MOCK_STOP/);
  assert.equal(job.state.plan.fileIo, null);
  assert.equal(payload.stdFileIo, null);
  assert.equal(resolveAiFileIo({}, named()), null);
  assert.deepEqual(payload.samples, [{ input: sample.inputData, output: sample.outputData }]);
  assert.equal(payload.fileIo, undefined, "make/std/validator harness still uses isolated stdin/stdout");
  assert.equal(job.state.plan.caseSensitive, true, "old plans retain a compatible default");
  job.state.stdFileIo = { inputFilename: "homework.in", outputFilename: "homework.out" };
  await assert.rejects(svc.testdata(job, { id: 1 }, { type: "Traditional" }, {}, snapshot, 0, 100), /INVALID_AI_FILE_IO/);
  const retry = svc.retryState({ ...job, status: "failed", error: "INVALID_AI_FILE_IO" });
  assert.equal(retry.stdFileIo, undefined);
  assert.equal(retry.stdCode, undefined);
  delete job.state.stdFileIo;
  job.state.plan.caseSensitive = "false";
  await assert.rejects(
    svc.testdata(job, { id: 1 }, { type: "Traditional" }, {}, snapshot, 0, 100),
    /INVALID_TEST_PLAN/
  );
});

test("tutorial instructions use effective judging I/O and reject implicit machine-integer bounds", async () => {
  let prompt;
  const svc = aiServices(
    {},
    {},
    {},
    {},
    {},
    {
      userHasCreateDiscussionPermission: async () => true,
      createDiscussion: async () => ({ id: 30 })
    },
    {}
  );
  svc.assertSnapshot = async () => ({ id: 1 });
  svc.checkpoint = async () => {};
  svc.model = async (_config, text) => {
    prompt = text;
    return { zh_CN: "题解", en_US: "Tutorial" };
  };
  const configured = { inputFilename: "configured.in", outputFilename: "configured.out" };
  await svc.edit(
    { state: {} },
    { id: 1 },
    { id: 1 },
    {},
    { statements: named(), judgeInfo: { fileIo: configured }, samples: [] },
    "tutorial"
  );
  assert(prompt.includes(JSON.stringify(configured)));
  assert.match(prompt, /Escape code exactly once for JSON serialization/);
  assert.match(prompt, /prefer std::endl/);
  assert.match(prompt, /Do not assume an int or int64 bound/);
  assert.match(prompt, /saturation at a proved task-relevant cutoff/);
  await svc.edit(
    { state: {} },
    { id: 1 },
    { id: 1 },
    {},
    { statements: named(), judgeInfo: {}, samples: [] },
    "tutorial"
  );
  assert.match(prompt, /effective judging I\/O is null/);
});

test("testdata checkpoints each current model stage before dispatch and persists its output afterward", async () => {
  const http = require("node:http");
  const privateReference = "PRIVATE_OPTIMIZED_REFERENCE_SOURCE";
  const job = { id: "stage-fixture", input: { count: 5 },
    state: { attachmentContext: { referenceCode: privateReference } }, step: "testdata", progress: 10 };
  const fields = { plan: "plan", "quality-plan": "qualityPlan", make: "makeCode", checker: "checkerCode",
    validator: "validatorCode", std: "stdCode", "small-make": "smallMakeCode", oracle: "oracleCode",
    alternative: "alternatives", challenge: "challenges" };
  const fractions = { plan: 0.1, "quality-plan": 0.15, make: 0.2, std: 0.44, checker: 0.4, validator: 0.43,
    "small-make": 0.442, oracle: 0.443, alternative: 0.444, challenge: 0.445 };
  const artifactExists = (state, stage) => {
    if (["small-make", "oracle"].includes(stage)) return !!state.qualityArtifacts?.[fields[stage]];
    if (["alternative", "challenge"].includes(stage)) return !!state.qualityArtifacts?.[fields[stage]]?.length;
    return !!state[fields[stage]];
  };
  const requests = [],
    checkpoints = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const prompt = JSON.parse(Buffer.concat(chunks).toString()).messages.at(-1).content;
    const stage = prompt.startsWith("Design a test-data plan")
      ? "plan"
      : prompt.startsWith("Independently analyze this programming problem")
        ? "quality-plan"
        : prompt.match(/^Generate ONLY (make|std|checker|validator|small-make|oracle|alternative|challenge)\.cpp/)?.[1];
    requests.push({ stage, prompt, step: job.step, progress: job.progress, artifactExists: artifactExists(job.state, stage), dispatch: structuredClone(job.state.workflow?.stages.find(s => s.stage === `testdata.${stage}` && s.status === "running")) });
    const output =
      stage === "plan"
        ? JSON.stringify({
            subtasks: [{ id: 1, points: 100, constraints: "1<=n<=10", coverage: ["minimum", "maximum"] }],
            needsSpj: true,
            spjReason: "Multiple outputs",
            caseSensitive: true,
            timeLimitMs: 1000,
            memoryLimitMiB: 128
          })
        : stage === "quality-plan"
          ? JSON.stringify(qualityState().qualityPlan)
          : "int main(){return 0;}";
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: output } }] }));
  });
  const oldHosts = process.env.HYHOJ_AI_PRIVATE_HOSTS;
  process.env.HYHOJ_AI_PRIVATE_HOSTS = "127.0.0.1";
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const svc = aiServices(
      {},
      {},
      {},
      { userHasPrivilege: async () => true, permissionDecision: async () => true },
      {},
      {},
      {}
    );
    svc.checkpoint = async (current, step, progress) => {
      current.step = step;
      current.progress = progress;
      const stage = step.split(".")[1];
      checkpoints.push({ stage, artifactExists: artifactExists(current.state, stage) });
    };
    svc.runSandbox = async () => {
      throw new Error("STOP_BEFORE_SANDBOX");
    };
    const config = {
      llm: {
        type: "chat",
        baseUrl: `http://127.0.0.1:${server.address().port}`,
        apiKey: "stage-fixture-only",
        model: "fixture",
        maxTokens: 4096
      }
    };
    await assert.rejects(
      require("./ai-model-policy.ts").withWorkflowModels(job, config, () => svc.checkpoint(job, job.step, job.progress), () => svc.testdata(
        job,
        { id: 1 },
        { type: "Traditional" },
        config,
        { statements: [localized()], samples: [], judgeInfo: {} },
        10,
        60
      )),
      /STOP_BEFORE_SANDBOX/
    );
    assert.deepEqual(
      requests.map(x => x.stage),
      Object.keys(fields)
    );
    for (const request of requests) {
      if (["quality-plan", "small-make", "oracle", "alternative", "challenge"].includes(request.stage))
        assert(!request.prompt.includes(privateReference), `${request.stage} must independently derive its method without attached solution code`);
      if (request.stage === "make")
        assert(!request.prompt.includes(privateReference), "batch generators receive the mathematical context, without unrelated solution sources");
      assert.equal(request.dispatch?.stage, `testdata.${request.stage}`);
      assert.match(request.dispatch.id, /^[a-f0-9-]{36}$/);
      assert.equal(request.dispatch.status, "running", "immutable attempt is durable before HTTP dispatch");
      assert.equal(request.artifactExists, false, "stage starts before its model output exists");
      assert(checkpoints.some(x => x.stage === request.stage && x.artifactExists), "output is checkpointed");
      assert.equal(job.state.workflow.stages.find(s => s.id === request.dispatch.id).status, "completed");
    }
  } finally {
    await new Promise(resolve => server.close(resolve));
    if (oldHosts === undefined) delete process.env.HYHOJ_AI_PRIVATE_HOSTS;
    else process.env.HYHOJ_AI_PRIVATE_HOSTS = oldHosts;
  }
});

test("cached archive-derived I/O cannot override the current standard-input judging contract", async () => {
  const svc = aiServices({}, {}, {}, { userHasPrivilege: async () => true, permissionDecision: async () => true }, {}, {}, {});
  svc.checkpoint = async () => {};
  const snapshot = { statements: [localized("en_US", [text("Input", "The first line of the input file contains n."), text("Output", "The output file contains the answer.")])], samples: [sample], judgeInfo: { fileIo: null } };
  const job = { id: "archive-io", input: { count: 5 }, state: {
    plan: { subtasks: [{ id: 1, points: 100 }], needsSpj: false, fileIo: { inputFilename: "sample.in", outputFilename: "sample.out" } },
    makeCode: "int main(){}", stdCode: "int main(){}", validatorCode: "int main(){}"
  } };
  Object.assign(job.state, qualityState(job.state.plan.subtasks.map(item => item.id)));
  job.state.testdataSnapshotHash = svc.testdataFingerprint(snapshot);
  svc.runSandbox = async () => { throw Error("STOP_BEFORE_SANDBOX"); };
  await assert.rejects(svc.testdata(job, { id: 1 }, { type: "Traditional" }, {}, snapshot, 0, 100), /STOP_BEFORE_SANDBOX/);
  assert.equal(job.state.plan.fileIo, null);
});

test("a fresh model plan cannot replace manually configured named I/O with attachment basenames", async () => {
  const svc = aiServices({}, {}, {}, { userHasPrivilege: async () => true, permissionDecision: async () => true }, {}, {}, {});
  svc.checkpoint = async () => {};
  const actual = { inputFilename: "a.in", outputFilename: "a.out" };
  const snapshot = { statements: [localized()], samples: [], judgeInfo: { fileIo: actual } };
  const job = { id: "fresh-archive-io", input: { count: 5 }, state: {} };
  svc.model = async (_config, prompt) => {
    if (prompt.startsWith("Independently analyze this programming problem")) return qualityState().qualityPlan;
    assert(prompt.startsWith("Design a test-data plan"));
    assert(prompt.includes(JSON.stringify(actual)));
    return { subtasks: [{ id: 1, points: 100, constraints: "1<=n<=10", coverage: ["maximum"] }], needsSpj: false,
      timeLimitMs: 1000, memoryLimitMiB: 128, fileIo: { inputFilename: "sample.in", outputFilename: "sample.out" } };
  };
  svc.checkpoint = async (_job, step) => { if (step === "testdata.make") throw Error("STOP_AFTER_PLAN"); };
  await assert.rejects(svc.testdata(job, { id: 1 }, { type: "Traditional" }, {}, snapshot, 0, 100), /STOP_AFTER_PLAN/);
  assert.deepEqual(job.state.plan.fileIo, actual);
});

const { translationPlan,translateFragments }=require("./ai-translation.ts");
const {statementTemplate}=require("@libreoj/judge-protocol");
const {StartAiJobDto}=require("./ai.dto.ts");
const outline=(locale,count)=>({locale,title:"",contentSections:statementTemplate(locale,count).map(({id,...section})=>({...section,text:""}))});

function translator(statements,reply,input={},samples=[sample]){
  let calls=0,writes=0,checkpoints=0;
  const snapshot={statements:structuredClone(statements),statementRevision:"r1",samples,tagIds:[4],judgeInfo:{}};
  const job={id:"j",ownerId:1,problemId:7,action:"translate",state:{},input:{features:{prompts:1},...input}};
  const tx={};
  const svc=aiServices({}, {}, {}, {}, {
    applyStatement:async(manager,problem,edit,actor)=>{
      assert.equal(manager,tx);assert.equal(actor,job.ownerId);
      assert.equal(edit.revision,snapshot.statementRevision);
      assert.deepEqual(edit.problemTagIds,[4]);
      assert.equal(edit.samples,undefined);
      snapshot.statements=structuredClone(edit.localizedContents);
      snapshot.statementRevision="r"+(++writes+1);
      return {revision:snapshot.statementRevision};
    },
    invalidateStatement:async()=>{}
  },{}, {});
  svc.assertSnapshot=async()=>({id:1});
  svc.authorizeTestdataCommit=async()=>{};
  svc.commitProblem=async(_job,_snapshot,write)=>write(tx,{id:7});
  svc.saveInTransaction=async(manager,job,{state})=>{
    assert.equal(manager,tx);
    assert.equal(state.translationReview.revision,snapshot.statementRevision);
    checkpoints++;
  };
  svc.model=async(_config,prompt)=>{calls++;return typeof reply==="function"?reply(prompt):reply;};
  return {job,snapshot,counts:()=>[calls,writes,checkpoints],run:()=>svc.edit(job,{id:1},{id:7},{},structuredClone(snapshot),"translate")};
}

test("translation target and review mode are validated at admission",()=>{
  const errors=patch=>validateSync(plainToInstance(StartAiJobDto,{problemId:1,action:"translate",...patch}),{whitelist:true,forbidNonWhitelisted:true});
  assert.equal(errors({translationMode:"review",translationTarget:"zh_CN"}).length,0);
  assert.ok(errors({translationTarget:"ar"}).length);
  assert.ok(errors({translationMode:"replace"}).length);
});

test("translation in both directions uses fresh shared templates, without rewriting the source or sample bytes",async()=>{
  for(const [locale,target] of [["en_US","zh_CN"],["zh_CN","en_US"]]) for(const count of [0,1,3]){
    const source=localized(locale,[text("Description","   A\r\n"),text("Personal heading","  untouched\r\n")]);
    const samples=Array.from({length:count},(_,i)=>({inputData:"  "+i+"\r\n",outputData:"\n"}));
    const f=translator([source],{locale:target,title:"Other title",description:"Translated"},{},samples);
    await f.run();
    assert.equal(f.job.state.translationReview.state,"absent");
    assert.equal(f.job.state.translationReceipt.before,"r1");
    assert.equal(f.job.state.translationReceipt.after,"r2");
    assert.deepEqual(f.snapshot.statements[0],source);
    assert.deepEqual(f.snapshot.samples,samples);
    assert.deepEqual(f.snapshot.statements[1].contentSections.map(x=>x.sectionTitle),statementTemplate(target,count).map(x=>x.sectionTitle));
    await f.run();
    assert.deepEqual(f.counts(),[1,1,1]);
  }
});

test("counted translation fills a saved blank preset with shared links exactly once", async()=>{
  for(const [from,to] of [["zh_CN","en_US"],["en_US","zh_CN"]]){
    const source=localized(from,[text("Description","Rules"),{type:"Sample",sampleId:0,sectionTitle:"Sample",text:"Explain"}]);
    const preset=outline(to,1);
    const f=translator([source,preset],{locale:to,title:"New",description:"Translated",sampleExplanations:[{sampleId:0,text:"Example"}]});
    await f.run();
    assert.equal(f.job.state.translationReview.state,"untouched");
    assert.deepEqual(f.snapshot.statements[0],source);
    const target=f.snapshot.statements[1];
    assert.equal(target.title,"New");
    assert.equal(target.contentSections.length,5);
    assert.equal(target.contentSections[0].text,"Translated");
    assert.deepEqual(target.contentSections.filter(x=>x.type==="Sample"),[{...preset.contentSections[3],text:"Example"}]);
    await f.run();
    assert.deepEqual(f.counts(),[1,1,1]);
  }
});

test("titleless outlines and partial translations fill gaps without replacing the authored text or duplicating explanations",async()=>{
  const source=localized("zh_CN",[text("描述","任务"),text("输入","输入 n"),{type:"Sample",sampleId:0,sectionTitle:"样例",text:"解释"}]);
  const target=outline("en_US",1);
  assert.equal(translationPlan([target,source],1).state,"untouched");
  target.contentSections[0].text="  Saved\r\n";
  target.contentSections[3].text="My explanation.";
  target.contentSections.splice(1,1,text("Manual heading","   "));
  const f=translator([target,source],prompt=>{
    assert.match(prompt,/into en_US/);
    assert.doesNotMatch(prompt,/My explanation/);
    return {locale:"en_US",title:"Title",description:"Replacement",input:"Read n.",sampleExplanations:[{sampleId:0,text:"Another explanation."}]};
  });
  await f.run();
  const [translated,original]=f.snapshot.statements;
  assert.deepEqual(original,source);
  assert.equal(translated.title,"Title");
  assert.deepEqual(translated.contentSections.filter(s=>s.sectionTitle!=="Input"),target.contentSections);
  assert.equal(translated.contentSections.filter(s=>s.type==="Sample").length,1);
  assert.equal(translated.contentSections.find(s=>s.sectionTitle==="Input").text,"Read n.");
  assert.deepEqual(f.job.state.translationReview,{locale:"en_US",state:"partial",revision:"r2",changes:[
    {field:"text",sectionIndex:0,current:"  Saved\r\n",proposed:"Replacement"},
    {field:"text",sectionIndex:4,current:"My explanation.",proposed:"Another explanation."}
  ]});
  await f.run();
  assert.deepEqual(f.counts(),[1,1,1]);
});

test("review is bound to the current indices and never commits replacements, even for a complete target",async()=>{
  const source=localized(),target=localized("zh_CN",[text("描述","  原文\r\n")]);
  const f=translator([source,target],{locale:"zh_CN",title:"新标题",description:"翻译"},{translationTarget:"zh_CN",translationMode:"review"});
  await f.run();
  assert.deepEqual(f.counts(),[1,0,1]);
  assert.deepEqual(f.snapshot.statements,[source,target]);
  assert.deepEqual(f.job.state.translationReview,{locale:"zh_CN",state:"complete",revision:"r1",changes:[
    {field:"title",current:"Fixture",proposed:"新标题"},{field:"text",sectionIndex:0,current:"  原文\r\n",proposed:"翻译"}
  ]});
});

test("translation rejects bad fragments and illegal or duplicate links independently of manual draft validation",()=>{
  const source=localized("zh_CN",[text(),{type:"Sample",sampleId:0,sectionTitle:"样例",text:"说明"}]);
  const plan=translationPlan([source,outline("en_US",1)],1);
  const explanation={sampleId:0,text:"One."};
  for(const patch of [{locale:"zh_CN"},{title:"x".repeat(121)},{description:4},{contentSections:[]},
    {sampleExplanations:[explanation,explanation]},{sampleExplanations:[{...explanation,sampleId:1}]}])
    assert.throws(()=>translateFragments(plan,{locale:"en_US",title:"Translated",...patch}),/INVALID_AI_TRANSLATION/);
  assert.throws(()=>translateFragments(plan,{locale:"en_US",title:" ",description:""}),/MODEL_OUTPUT_INCOMPLETE/);
  const saved=translateFragments(plan,{locale:"en_US",title:"Title",description:"Task",sampleExplanations:[explanation]}).content;
  assert.equal(saved.contentSections[3].text,"One.");
  assert.equal(translationPlan([source,saved],1),undefined);
});

test("each requested translation fragment must be present before a write, review or success", async()=>{
  const source=localized("zh_CN",[text("描述","任务"),text("输入","读入"),text("输出","结果"),text("数据范围与提示","限制"),
    {type:"Sample",sampleId:0,sectionTitle:"样例",text:"说明"}]);
  const complete={locale:"en_US",title:"Title",description:"Task",input:"Read",output:"Print",limitsAndHints:"Bounds",
    sampleExplanations:[{sampleId:0,text:"Example"}]};
  for(const field of ["title","description","input","output","limitsAndHints","sampleExplanations"]) {
    for(const missing of [true,false]) {
      const reply=structuredClone(complete);
      if(missing) delete reply[field];
      else if(field==="sampleExplanations") reply[field][0].text=" \n\t ";
      else reply[field]="   ";
      const preset=outline("en_US",1);
      let answer=reply;
      const f=translator([source,preset],()=>answer,{translationTarget:"en_US"});
      const before=structuredClone(f.snapshot);
      await assert.rejects(f.run(),/MODEL_OUTPUT_INCOMPLETE/,field);
      assert.deepEqual(f.counts(),[1,0,0]);
      assert.deepEqual(f.snapshot,before);
      assert.equal(f.job.state.translationReceipt,undefined);
      assert.equal(f.job.state.translationReview,undefined);
      answer=complete;
      await f.run();
      assert.deepEqual(f.counts(),[2,1,1]);
      const review=translator(f.snapshot.statements,reply,{translationTarget:"en_US",translationMode:"review"});
      await assert.rejects(review.run(),/MODEL_OUTPUT_INCOMPLETE/,field);
      assert.deepEqual(review.counts(),[1,0,0]);
    }
  }
});

test("translation requires Luogu hints, combines source notes and binds separate sample explanations",()=>{
  const {translationPrompt}=require("./ai-translation.ts");
  const sample={type:"Sample",sectionTitle:"Sample 1",sampleId:0,text:""};
  for(const [from,to,hints] of [["zh_CN","en_US",["说明/提示"]],["en_US","zh_CN",["Notes","Constraints"]]]) {
    const source=localized(from,[text("Description","Task"),...hints.map((title,i)=>text(title,"Table "+i)),
      sample,text("Sample Explanation 1","Example"),text("Sample Explanation 2","Orphan")]);
    const before=structuredClone(source);
    const plan=translationPlan([source],1,to);
    assert.deepEqual(plan.fields,["description","limitsAndHints","sample:0"]);
    assert.deepEqual(plan.fragments.get("limitsAndHints"),hints.map((_,i)=>1+i));
    assert.ok(translationPrompt(plan,"{}").includes(JSON.stringify({"limitsAndHints":[1]}).slice(1,-1)) || hints.length===2);
    const reply={locale:to,title:"Title",description:"Task",sampleExplanations:[{sampleId:0,text:"Explanation"}]};
    assert.throws(()=>translateFragments(plan,reply),/MODEL_OUTPUT_INCOMPLETE/);
    const {content}=translateFragments(plan,{...reply,limitsAndHints:"All bounds"});
    assert.equal(content.contentSections.at(-1).text,"All bounds");
    assert.equal(content.contentSections[3].text,"Explanation");
    assert.equal(translationPlan([source,content],1,to),undefined);
    assert.deepEqual(source,before);
    const reverse=translationPlan([source,content],1,from);
    assert.equal(reverse?.fields.includes("sample:0") ?? false,false);
    const blank=structuredClone(source);
    blank.contentSections.find(s=>s.sectionTitle==="Sample Explanation 1").text="";
    assert.equal(translationPlan([blank,content],1,from).fields.includes("sample:0"),true);
    content.contentSections.at(-1).text="";
    const fill=translationPlan([source,content],1,to);
    assert.deepEqual(fill.fields,["limitsAndHints"]);
    const repaired=translateFragments(fill,{locale:to,limitsAndHints:"Restored"}).content;
    assert.equal(repaired.contentSections.at(-1).text,"Restored");
    assert.deepEqual(repaired.contentSections.slice(0,-1),content.contentSections.slice(0,-1));
  }
});

test("AtCoder points and the local maximum are shown once for both new and blank targets",()=>{
  const {sourceScoreHeading,localizedContestPoints,contestPoints}=require("./ai-contest-points.ts");
  const score=localizedContestPoints("1100","en_US");
  assert.equal(score.sectionTitle,sourceScoreHeading);
  assert.match(score.text,/1100.*\n\n.*100 points/);
  assert.equal(contestPoints([score]),"1100");
  for (const target of [undefined,outline("zh_CN",0)]) {
    const source=localized("en_US",[score,text("Description","Task"),text("Constraints","n <= 9")]);
    const plan=translationPlan([source,target].filter(Boolean),0,"zh_CN");
    const {content}=translateFragments(plan,{locale:"zh_CN",title:"标题",description:"题目",limitsAndHints:"n <= 9"});
    const translated=content.contentSections.map(s=>s.text).join("\n");
    assert.equal(translated.split("原比赛满分为 1100 分。本站满分为 100 分。").length,2);
    assert.equal(translationPlan([source,content],0,"zh_CN"),undefined);
  }
});
