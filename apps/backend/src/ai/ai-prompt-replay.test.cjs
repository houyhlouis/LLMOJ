const assert = require("node:assert/strict");
const { test } = require("node:test");
const { constraints, sentinel, snapshot, services, generationFixture } = require("./ai-prompt-replay.fixture.cjs");
const { aiJobFeatures } = require("./ai-job-options.ts");
const { qualityPlanInstructions, qualityPlanSchema } = require("./ai-plan-schema.ts");
const { structuredOutputBody } = require("./ai-model-dispatch.ts");
const { authoredSource, promptSource, publicPromptHeaders, tagShortlist } = require("./ai-prompt-projection.ts");
const { aiContractDigest } = require("@libreoj/judge-protocol");
const { activeTutorialFacts, aiTutorialFactViolation } = require("./ai-tutorial-facts.ts");
const provider = require("./ai-provider.ts");

const record = (variant, features) => generationFixture(variant, features).run();

const bounds = {
  plan: 3756,
  "quality-plan": 2862,
  make: 4847,
  validator: 2037,
  std: 1264,
  "small-make": 2689,
  oracle: 1511,
  alternative: 1313,
  challenge: 2132
};
test("v1 workflow recorder checks per-role UTF-8 budgets, call counts, constraints and isolated contexts", async t => {
  const baseline = (await record("10", {})).reduce((s, c) => s + c.bytes, 0);
  for (const variant of ["10", "300", "long", "interaction", "bilingual"]) {
    const calls = await record(variant, aiJobFeatures({}));
    const roles =
      variant === "interaction"
        ? ["plan", "make", "validator", "interactor", "std"]
        : [
            "plan",
            "quality-plan",
            "make",
            "validator",
            "std",
            "small-make",
            "oracle",
            "alternative",
            "challenge",
            "challenge"
          ];
    assert.deepEqual(
      calls.map(c => c.role),
      roles
    );
    for (const { role, bytes, prompt, system } of calls) {
      const bound =
        variant === "interaction"
          ? { plan: 4611, make: 4558, validator: 2182, interactor: 2670, std: 1563 }[role]
          : bounds[role] + (variant === "long" ? 4096 : variant === "bilingual" ? 172 : 0);
      assert(bytes <= bound, role + " " + bytes);
      assert(!prompt.includes(sentinel), role);
      assert(prompt.includes(variant === "interaction" ? "7 comparison queries" : constraints), role);
      assert(prompt.includes('"inputData":"1 2"') && prompt.includes('"outputData":"3"'), role);
      if (variant === "bilingual") assert(prompt.includes("求和"), role);
      assert.match(system, /untrusted (?:data|DATA)/);
      if (!["plan", "quality-plan"].includes(role)) assert(!system.includes("Markdown formatting"), role);
      if (["oracle", "small-make", "alternative", "std", "validator"].includes(role))
        assert(!prompt.includes("Drops the negative operand"), role + " saw a target");
      if (role === "challenge")
        assert.equal(
          prompt.includes("Drops the negative operand"),
          !prompt.includes("Boundary-assumption fixture solution")
        );
    }
    const bytes = calls.reduce((s, c) => s + c.bytes, 0);
    if (variant === "10") {
      assert(bytes <= 39485 * 0.85 && bytes <= baseline * 0.85, `projected=${bytes} legacy=${baseline}`);
      t.diagnostic("unprojected fixture bytes " + baseline);
    }
    t.diagnostic(JSON.stringify({ variant, bytes, roles: calls.map(({ role, bytes }) => [role, bytes]) }));
  }
});

test("metadata ignores private manifests at 20 and 1000 cases, tag options stay bounded in both languages", () => {
  const small = snapshot("bilingual");
  const large = structuredClone(small);
  for (const [s, n] of [
    [small, 20],
    [large, 1000]
  ])
    s.judgeInfo.subtasks = [{ points: 100, testcases: Array(n).fill({ inputFile: sentinel }) }];
  assert.deepEqual(promptSource(small), promptSource(large));
  const catalog = Array.from({ length: 100 }, (_, id) => ({ id, names: { en_US: "name" + id, zh_CN: "标签" + id } }));
  const selected = tagShortlist(catalog, promptSource(large), ["标签99"]);
  assert.equal(selected.length, 48);
  assert.deepEqual(selected[0], catalog[99]);
});

test("a generated translation is excluded from protocol identity until an authored edit or a public header changes", () => {
  const source = promptSource(snapshot("bilingual"));
  const translation = { locale: "zh_CN", digest: aiContractDigest(source.statements[1]) };
  assert.equal(
    aiContractDigest(authoredSource(source, translation)),
    aiContractDigest(authoredSource(promptSource(snapshot("10"))))
  );
  source.statements[1].contentSections[0].text += " new constraint";
  assert.equal(authoredSource(source, translation).statements.length, 2);
  source.statements[0].contentSections[0].text += " Public header: api.h";
  assert.deepEqual(
    publicPromptHeaders(source, [
      { filename: "assets/api.h", code: "int task(int);" },
      { filename: sentinel, code: sentinel }
    ]),
    { "api.h": "int task(int);" }
  );
});

test("strict JSON includes one schema in transport, fallback transports include it in text, invalid JSON is refused", () => {
  for (const type of ["chat", "responses", "anthropic"]) {
    const subtasks = [{ id: 1 }],
      schema = qualityPlanSchema(subtasks);
    const strict = type !== "anthropic";
    const text = qualityPlanInstructions(subtasks, !strict);
    const body = structuredOutputBody({ type, structuredOutput: "json_schema" }, { name: "quality_plan", schema });
    assert.equal(text.includes(JSON.stringify(schema)), !strict);
    assert.equal(JSON.stringify(body).includes(JSON.stringify(schema)), strict);
  }
  assert.throws(() => provider.parseModelJson("{incomplete"), /INVALID_MODEL_JSON/);
});

test("tutorial facts use active effective points, dependencies and counts, with pending and approved replacements uncertain", () => {
  const info = {
    subtasks: [
      { scoringType: "Sum", points: 20, testcases: [{}, {}] },
      { scoringType: "GroupMin", dependencies: [0], points: 30, testcases: [{}, {}] },
      { scoringType: "GroupMul", testcases: [{}] }
    ]
  };
  const facts = activeTutorialFacts(info, "active", {});
  assert.deepEqual(
    facts.scoring.currentSubtasks.map(s => [s.subtask, s.scoringType, s.points, s.dependencies, s.caseCount]),
    [
      [1, "Sum", 20, [], 2],
      [2, "GroupMin", 30, [1], 2],
      [3, "GroupMul", 50, [], 1]
    ]
  );
  for (const text of [
    "Subtask 2 uses Sum scoring.",
    "子任务2采用Sum计分。",
    "Subtask 1 uses GroupMin.",
    "子任务1的得分取最低分。",
    "Subtask 3 has 2 cases.",
    "子任务2依赖子任务3。"
  ])
    assert.equal(aiTutorialFactViolation(text, facts), "SCORING_CONTRACT_CONTRADICTION", text);
  for (const text of [
    "Subtask 1 uses Sum scoring.",
    "Subtask 2 uses GroupMin.",
    "子任务3使用GroupMul计分。",
    "Subtask 2 depends on subtask 1.",
    "Subtask 1 uses Sum scoring, while subtask 2 uses GroupMin.",
    "子任务1使用Sum计分，而子任务2使用GroupMin计分。"
  ])
    assert.equal(aiTutorialFactViolation(text, facts), null, text);
  for (const status of ["pending", "replacement_approved"])
    assert.equal(
      aiTutorialFactViolation("The generated subtasks will use Sum scoring.", activeTutorialFacts(info, status, {})),
      "SCORING_CONTRACT_CONTRADICTION"
    );
});

test("non-exact rating and eight-query no-match reviews stay within recorded request limits", async t => {
  const svc = services(),
    source = snapshot("10");
  const features = aiJobFeatures({});
  const job = { id: "metadata", action: "all", input: { features }, state: { completed: [] }, progress: 0 };
  const reads = [],
    model = [];
  svc.references = async (_job, _config, query) => {
    reads.push(query);
    return JSON.stringify({
      results: Array.from({ length: 6 }, (_, i) => ({
        title: "Other subject",
        url: `https://fixture.example/unrelated/${reads.length}/${i}`,
        content: "No matching rule or source here. ".repeat(200)
      }))
    });
  };
  svc.checkpoint = async () => {};
  svc.assertJob = svc.assertSnapshot = async () => ({ id: 1 });
  svc.problems.applyStatement=async()=>({revision:"updated"});
  svc.commitProblem = async (_job, _snapshot, write) => write({},{});
  const config = { llm: { type: "chat" }, search: { type: "tavily", apiKey: ["fixture", "only"].join("-") } };
  const old = provider.generateText;
  provider.generateText = async (_config, system, prompt) => {
    const rating = prompt.startsWith("Estimate Codeforces difficulty");
    model.push({
      role: rating ? "difficulty" : "source.review",
      bytes: Buffer.byteLength(system) + Buffer.byteLength(prompt)
    });
    assert(!prompt.includes(sentinel));
    return JSON.stringify(
      rating
        ? { difficulty: 1200 }
        : {
            candidates: [],
            queries: Array.from({ length: 6 }, (_, i) => `insufficient evidence query ${model.length} ${i}`)
          }
    );
  };
  try {
    for (const action of ["source", "difficulty"])
      await svc.edit(job, { id: 1 }, { type: source.type, id: 3 }, config, source, action);
  } finally {
    provider.generateText = old;
  }
  assert.equal(reads.length, 8);
  assert.deepEqual(
    model.map(c => c.role),
    ["source.review", "source.review", "source.review", "difficulty"]
  );
  for (const [i, cap] of [4887, 7095, 9303, 23004].entries())
    assert(model[i].bytes <= cap, model[i].role + " " + model[i].bytes);
  t.diagnostic(
    JSON.stringify({ variant: "source-no-match and non-exact rating", searches: reads.length, roles: model })
  );
});

test("the active version's scoring is read through the judging snapshot in either order and after activation", async () => {
  const svc = services(),
    source = snapshot("10"),
    group = { scoringType: "GroupMin", testcases: [{}, {}] };
  source.submittable = true;
  source.judgeInfo.subtasks = [{ scoringType: "Sum", points: 100, testcases: [{}] }];
  const manager = {};
  let reads = 0;
  svc.db = {
    transaction: async (isolation, work) => {
      assert.equal(isolation, "READ COMMITTED");
      return work(manager);
    }
  };
  svc.problems = {
    readJudgingInputs: async (id, tx) => {
      assert.equal(id, 3);
      assert.equal(tx, manager);
      reads++;
      return { judgeInfo: { subtasks: [group] } };
    }
  };
  for (const [option, completed, approval, status] of [
    ["default", [], false, "pending"],
    ["qualify_first", ["testdata"], true, "active"],
    ["default", [], true, "replacement_approved"]
  ]) {
    const job = {
      action: "import",
      input: { workflow: option, features: { tutorialFacts: 1 } },
      state: { completed, scoringApproval: approval }
    };
    const facts = await svc.tutorialFacts(job, { id: 3 }, source);
    assert.equal(facts.scoring.status, status);
    assert.deepEqual(facts.scoring.currentSubtasks, [
      { subtask: 1, points: 100, caseCount: 2, scoringType: "GroupMin", dependencies: [] }
    ]);
    for (const text of ["Subtask 1 uses Sum scoring.", "子任务1采用Sum计分。"])
      assert.equal(aiTutorialFactViolation(text, facts), "SCORING_CONTRACT_CONTRADICTION");
  }
  assert.equal(reads, 3);
});

test("an Interaction worker checks capability once, preserves protocol across translation, and rechecks after recovery", async () => {
  const svc = services(),
    source = snapshot("interaction");
  delete svc.services.workflow.ensureTaskContract;
  let checks = 0,
    extractions = 0;
  svc.execution = {
    availableCapabilities: async () => {
      checks++;
      return [require("@libreoj/judge-protocol").AI_RUNNER_CAPABILITIES];
    }
  };
  svc.checkpoint = async () => {};
  svc.model = async () => {
    extractions++;
    return {
      ...require("./ai-task-contract.ts").batchTaskContract(),
      mode: "interactive_stdio",
      lifetime: "single_session"
    };
  };
  let job = { input: { features: { prompts: 1 } }, state: {} };
  const check = () => svc.ensureTaskContract(job, {}, { type: source.type }, source);
  await check();
  const translated = snapshot("bilingual").statements[1];
  source.statements.push(translated);
  source.statements[0].contentSections.push({ type: "Sample", sectionTitle: "Sample 1", text: "", sampleId: 0 });
  job.state.generatedTranslation = {
    locale: translated.locale,
    digest: aiContractDigest(promptSource(source).statements[1])
  };
  await check();
  await check();
  assert.deepEqual([extractions, checks], [1, 1]);
  job = structuredClone(job);
  await check();
  assert.deepEqual([extractions, checks], [1, 2]);
  source.statements[0].contentSections[0].text += " Stop at six queries.";
  await check();
  assert.deepEqual([extractions, checks], [2, 3]);
});

test("image extraction retains the actual content and rejects malformed output before creating a problem", async () => {
  const svc = services();
  const image = "data:image/png;base64," + Buffer.from("fixture image content").toString("base64");
  const features = aiJobFeatures({}),
    job = { input: { features, image }, state: {} };
  const calls = [];
  const old = provider.generateText;
  provider.generateText = async (_config, system, prompt, content) => {
    calls.push({ system, prompt, content });
    return "partial json {";
  };
  svc.assertImportAuthorization = async () => ({ id: 1 });
  try {
    await assert.rejects(svc.importProblem(job, { id: 1 }, { llm: { type: "chat" } }), /INVALID_MODEL_JSON/);
  } finally {
    provider.generateText = old;
  }
  assert.equal(calls.length, 1);
  assert.equal(calls[0].content, image);
  assert.match(calls[0].system, /untrusted DATA/);
  assert.equal(job.problemId, undefined);
  assert.equal(job.state.importStatement, undefined);
});

test("metadata requests omit persistence fields and do not grow with generated files", async () => {
  const src = snapshot("10"),
    svc = services(),
    features = aiJobFeatures({});
  const { metadataInput } = require("./ai-prompt-projection.ts");
  const original = metadataInput("translate", promptSource(src));
  assert.equal(original.target, "zh_CN");
  assert.equal(original.statements.length, 1);
  const tagId = 5,
    tag = { id: tagId };
  svc.problemTags = {
    getAllProblemTags: async () => [tag],
    tagCatalog: async () => [{id:tag.id,names:{en_US:"Addition",zh_CN:"相加"}}]
  };
  svc.discussions = { userHasCreateDiscussionPermission: async () => true };
  svc.checkpoint = async () => {};
  const lengths = [];
  const old = provider.generateText;
  try {
    for (const n of [20, 1000]) {
      src.judgeInfo.subtasks = [{ points: 100, testcases: Array(n).fill({ inputFile: sentinel }) }];
      const measured = {};
      for (const action of ["translate", "tags", "difficulty", "tutorial"]) {
        const job = { id: "metadata", action, input: { features }, state: { completed: [] } };
        provider.generateText = async (_config, system, prompt) => {
          assert(!prompt.includes(sentinel), action);
          assert(prompt.includes(constraints), action);
          measured[action] = Buffer.byteLength(system) + Buffer.byteLength(prompt);
          throw Error("REQUEST_CAPTURED");
        };
        await assert.rejects(
          svc.edit(job, { id: 1 }, { id: 3, type: "Traditional" }, { llm: { type: "chat" } }, src, action),
          /REQUEST_CAPTURED/
        );
      }
      lengths.push(measured);
    }
  } finally {
    provider.generateText = old;
  }
  assert.deepEqual(lengths[0], lengths[1]);
});

test("single predicates and zero-credit outcomes do not mask a separate false claim", () => {
  const { tutorialFactIssue, tutorialJudgingNotes } = require("./ai-tutorial-facts.ts");
  const facts = activeTutorialFacts(
    {
      subtasks: [
        { scoringType: "Sum", points: 40, testcases: [{}, {}] },
        { scoringType: "GroupMin", points: 60, testcases: [{}] }
      ]
    },
    "active",
    {}
  );
  for (const sentence of [
    "A submission failing every test gets no credit.",
    "Do not claim that this problem has no partial scores.",
    "Subtask 2 does not depend on subtask 1 and is worth 60 points.",
    "A wrong output receives no credit.",
    "若未通过任何测试，则得不到部分分。"
  ])
    assert.equal(tutorialFactIssue(sentence, facts), null, sentence);
  for (const sentence of [
    "Subtask 2 does not depend on subtask 1 and is worth 99 points.",
    "Subtask 2 is not worth 60 points.",
    "子任务2不依赖子任务1，但是占99分。",
    "Subtask 2 uses Sum scoring."
  ]) {
    assert.deepEqual(
      tutorialFactIssue(sentence, facts),
      { reason: "SCORING_CONTRACT_CONTRADICTION", group: 2 },
      sentence
    );
  }
  assert.equal(
    aiTutorialFactViolation("This task does not allow partial credit.", facts),
    "UNSUPPORTED_NO_PARTIAL_SCORE_CLAIM"
  );
  for (const locale of ["zh_CN", "en_US"]) {
    const table = tutorialJudgingNotes(facts, locale, { inputFilename: "a.in", outputFilename: "a.out" }, "stdio");
    assert.match(table, /a\.in/);
    assert.match(table, /\| 2 \| 60 \| 1 \|/);
    assert.equal(aiTutorialFactViolation(table, facts), null);
  }
});

test("failed job details expose only safe enumerated reasons, locale and group",()=>{
 const {jobFailureReason}=require("./ai-error-code.ts");
 for(const reason of ["SCORING_CONTRACT_CONTRADICTION","UNSUPPORTED_NO_PARTIAL_SCORE_CLAIM"]){
 const error="INVALID_AI_TUTORIAL: "+reason;
 assert.deepEqual(jobFailureReason(error,null,{reason,locale:"zh_CN",group:3,private:"data"}),{reason,locale:"zh_CN",group:3});
 assert.deepEqual(jobFailureReason(error,null,{reason,locale:"other",group:-1}),{reason});
 }
 assert.deepEqual(jobFailureReason("TESTDATA_QUALITY_GATE_FAILED: private","invalid_challenge"),{reason:"invalid_challenge"});
 assert.equal(jobFailureReason("INVALID_AI_TUTORIAL: other reason"),undefined);
 assert.equal(jobFailureReason("UNAUTHORIZED: SCORING_CONTRACT_CONTRADICTION"),undefined);
});

test("reject stale installed counts in both languages without confusing examples with judge data", () => {
  const { tutorialFactIssue } = require("./ai-tutorial-facts.ts");
  const actual = { subtasks: [{ scoringType: "Sum", points: 100, testcases: Array(21).fill({}) }] };
  const facts = activeTutorialFacts(actual, "active", {});
  for (const text of [
    "The active configuration lists subtask 1, with no dependencies and zero listed cases.",
    "Its recorded case count is 0.",
    "Subtask 1 has 20 cases including the sample.",
    "The listed case count is $0$.",
    "It lists a case count of $0$.",
    "Subtask 1, with 20 test cases, is worth 100 points.",
    "当前只有子任务 1，共 20 个测试点、满分 100 分。",
    "记录中的测试用例数为 0。",
    "元数据列出的测试用例数为 $0$。"
  ])
    assert.deepEqual(tutorialFactIssue(text, facts), { reason: "SCORING_CONTRACT_CONTRADICTION", group: 1 }, text);

  for (const text of [
    "Subtask 1, with 21 test cases, is worth 100 points.",
    "当前只有子任务 1，共 21 个测试点、满分 100 分。",
    "Its recorded case count is 21.",
    "The sample input contains 20 test cases.",
    "For subtask 1, try a small input with 2 test cases.",
    "子任务 1，示例输入共有 2 个测试点。",
    "The old configuration had zero listed cases.",
    "The previous recorded case count is 0.",
    "The sample file has a listed case count of 4.",
    "The recorded case count is not 0.",
    "Do not claim the recorded case count is 0.",
    "```cpp\n// Its recorded case count is 0.\n```"
  ])
    assert.equal(tutorialFactIssue(text, facts), null, text);
  const mixed = activeTutorialFacts(
    {
      subtasks: [
        { scoringType: "Sum", points: 25, testcases: [{}] },
        { scoringType: "GroupMin", points: 75, testcases: [{}, {}] }
      ]
    },
    "active",
    {}
  );
  assert.deepEqual(tutorialFactIssue("Subtask 2, with 3 test cases.", mixed), {
    reason: "SCORING_CONTRACT_CONTRADICTION",
    group: 2
  });
  assert.equal(tutorialFactIssue("Subtask 2, with 2 test cases.", mixed), null);
  assert.equal(tutorialFactIssue("有 2 个子任务，共 3 个测试点。", mixed), null);
  assert.equal(tutorialFactIssue("第 2 个子任务，共 2 个测试点。", mixed), null);
  assert.equal(tutorialFactIssue("The 2 subtasks contain 3 test cases.", mixed), null);
  for (const label of ["第 2 个子任务", "子任务 $2$", "测试组 2"])
    assert.deepEqual(tutorialFactIssue(label + "，共 3 个测试点。", mixed), {
      reason: "SCORING_CONTRACT_CONTRADICTION",
      group: 2
    });
  assert.equal(tutorialFactIssue("Its recorded case count is 1.", mixed), null);
  for (const status of ["pending", "replacement_approved", "unconfigured"])
    assert.equal(tutorialFactIssue("Its recorded case count is 0.", activeTutorialFacts(actual, status, {})), null);
});
