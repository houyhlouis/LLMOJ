const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { randomBytes, randomUUID } = require("node:crypto");
const { authoring, markdown } = require("./ai-import-benchmark.fixture.cjs");
const { extractMarkdown, packageStatement } = require("./ai-import-extraction.ts");
const { stageMaterial, openMaterial } = require("./ai-import-material.ts");
const { SearchSessions } = require("./ai-search-session.ts");
const { AiJobCoordinator } = require("./ai-job-coordinator.service.ts");
const { discoverProblemSource } = require("./ai-source-search.ts");
const { inspectProviderData } = require("./ai-source-safety.ts");
const { explainReference } = require("./ai-tutorial-reference.ts");
const { tutorialAssurance } = require("./ai-tutorial-binding.ts");
const { ProblemTagService } = require("../problem/problem-tag.service.ts");
const { aiImportPreflight } = require("./ai-import-preflight.ts");
const { urlAuthoring, problemUrl, snapshot: urlSnapshot, install } = require("./ai-url-authoring.fixture.cjs");
const { statementDigest } = require("./url-import/statement.ts");
const { UrlImportError } = require("./url-import/types.ts");
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function refusal(promise, code) {
  return assert.rejects(promise, error => {
    assert.equal(error.getResponse?.().error ?? error.code, code, error.stack);
    return true;
  });
}

test("a URL is exclusive to new v2 estimates, checked before reading and never accepted as an internal field", async t => {
  const { user, state, estimate, api, start, controller } = urlAuthoring(t);
  const extras = {
    problemId: 4,
    expectedRevision: "rev",
    markdown,
    image: "picture",
    attachmentToken: "token",
    attachmentSelection: { digest: "a".repeat(64), publicFileIds: [] },
    materialHandle: "handle",
    problemType: "Traditional",
    communicationMode: "grader"
  };
  for (const goal of ["import", "metadata", "complete"]) {
    for (const [key, value] of Object.entries(extras))
      await assert.rejects(estimate({ problemUrl, [key]: value }, goal), e => e.getStatus() === 400);
    for (const value of ["", null, "x".repeat(2049), []])
      await refusal(estimate({ problemUrl: value }, goal), "INVALID_AI_CONTRACT");
    await refusal(estimate({ urlMaterial: state.page }, goal), "INVALID_AI_CONTRACT");
    await refusal(
      start({
        goal,
        problemUrl,
        materialHandle: "handle",
        expectedOwnerId: 1,
        clientOperationId: randomUUID(),
        scopeDigest: "a".repeat(64)
      }),
      "INVALID_AI_CONTRACT"
    );
  }
  await refusal(controller.estimate(null, { goal: "import", problemUrl }), "PERMISSION_DENIED");
  await refusal(estimate({ problemUrl, expectedOwnerId: 3 }), "PERMISSION_DENIED");
  for (const method of ["importPreflight", "start"]) {
    await refusal(api[method](user, { action: "import", problemUrl, stageMaterial: true }), "INVALID_IMPORT_MATERIAL");
    await refusal(
      api[method](user, { action: "import", urlMaterial: state.page, nativeStatement: state.page.statement }),
      "IMPORT_CONTENT_REQUIRED"
    );
  }
  for (const permission of ["ViewSite", "UseAi", "ImportProblem", "CreateProblem"]) {
    state.denied.add(permission);
    await refusal(estimate(), "PERMISSION_DENIED");
    state.denied.clear();
  }
  await refusal(estimate({ problemUrl }, "complete"), "LLM_NOT_CONFIGURED");
  state.config.llm = { ...state.config.llm, apiKey: randomUUID(), model: "model" };
  for (const permission of [
    "ViewProblem",
    "EditOwnProblem",
    "GenerateTestdata",
    "EditProblemData",
    "ManageProblemTags",
    "CreateDiscussion",
    "ReadProblemData"
  ]) {
    state.denied.add(permission);
    await refusal(estimate({ problemUrl }, "complete"), "PERMISSION_DENIED");
    state.denied.clear();
  }
  state.policy.jobRequests = 1;
  await refusal(estimate({ problemUrl }, "complete"), "AI_BUDGET_EXCEEDED");
  state.policy.jobRequests = 500;
  state.config.sourcePolicy = "required";
  await refusal(estimate({ problemUrl, metadataSteps: ["translate"] }, "metadata"), "SEARCH_NOT_CONFIGURED");
  state.policy.paused = true;
  await refusal(estimate(), "AI_PAUSED");
  state.policy.paused = false;
  process.env.LLMOJ_AI_URL_IMPORT_JUDGES = "luogu";
  await refusal(estimate(), "URL_UNSUPPORTED");
  assert.deepEqual([state.reads, state.bytes.size, state.jobs.length], [0, 0, 0]);
});

test("an interrupted or refused URL read never stages material or leaves a disconnect listener", async t => {
  const { EventEmitter } = require("node:events");
  const { state, estimate } = urlAuthoring(t);
  const res = new EventEmitter();
  state.read = async signal => {
    assert(!signal.aborted);
    res.emit("close");
    assert(signal.aborted);
    return state.page;
  };
  await refusal(estimate({ problemUrl }, "import", res), "URL_TIMEOUT");
  state.read = async () => {
    throw new UrlImportError("URL_INCOMPLETE", "sample_pairing", 3);
  };
  await refusal(estimate({ problemUrl }, "import", res), "URL_INCOMPLETE");
  assert.equal(res.listenerCount("close"), 0);
  assert.deepEqual([state.reads, state.bytes.size, state.jobs.length], [2, 0, 0]);
});

test("a signed URL review keeps its deadline and ownership across goals and refuses overrides, tampering and legacy routes", async t => {
  const { user, controller, api, state, estimate, confirm, start } = urlAuthoring(t);
  const review = await estimate();
  const { materialHandle, urlReview } = review;
  const initial = confirm(review);
  assert.deepEqual(review.sources, { kind: "url", attachment: false });
  assert.equal(review.extraction, "structured");
  assert.equal(review.estimatedGenerations.maximum, 0);
  assert.deepEqual(review.scope.requirements, ["ViewSite", "UseAi", "ImportProblem", "CreateProblem"]);
  assert(!("version" in urlReview || "parserVersion" in urlReview));
  assert.equal(urlReview.statementDigest, statementDigest(urlReview.statement));
  const reopen = extra => estimate({ materialHandle, ...extra });
  const wrongOwner = { id: 2 };
  await refusal(controller.estimate(wrongOwner, { goal: "import", materialHandle }), "INVALID_IMPORT_MATERIAL");
  await refusal(
    controller.start(wrongOwner, { ...initial, expectedOwnerId: wrongOwner.id }),
    "INVALID_IMPORT_MATERIAL"
  );
  await refusal(reopen({ materialHandle: materialHandle + "x" }), "INVALID_IMPORT_MATERIAL");
  for (const extra of [
    { problemType: "Traditional" },
    { communicationMode: "grader" },
    { attachmentSelection: { digest: "a".repeat(64), publicFileIds: [] } }
  ]) {
    await refusal(reopen(extra), "INVALID_IMPORT_MATERIAL");
    await refusal(start({ ...initial, ...extra }), "INVALID_IMPORT_MATERIAL");
  }
  const legacy = require("./ai-import-goals.ts").authoringRequest(initial, true);
  await refusal(api.importPreflight(user, legacy), "AI_SCOPE_CONFIRMATION_REQUIRED");
  await refusal(api.start(user, legacy), "AI_SCOPE_CONFIRMATION_REQUIRED");
  state.config.llm = { ...state.config.llm, model: "another", apiKey: randomUUID() };
  await refusal(start(initial), "AI_SCOPE_CHANGED");
  for (const goal of ["import", "metadata", "complete"]) {
    const plan = await estimate({ materialHandle }, goal);
    assert.deepEqual(plan.urlReview, urlReview);
    assert.equal(plan.materialExpiresAt, review.materialExpiresAt);
    assert.equal(plan.materialHandle, materialHandle);
    assert.equal(plan.extraction, "structured");
    assert(!plan.phases.some(p => p.action === "import.extract" && p.model));
    if (goal === "complete") await refusal(start({ ...confirm(plan), count: 12 }), "AI_SCOPE_CHANGED");
  }
  const changed = await estimate({ materialHandle, metadataSteps: ["translate"] }, "metadata");
  assert.deepEqual(changed.scope.actions, ["import", "translate"]);
  state.denied.add("EditOwnProblem");
  await refusal(start({ ...confirm(changed), metadataSteps: ["translate"] }), "PERMISSION_DENIED");
  state.denied.clear();
  const [stored] = state.bytes.values();
  stored[0] ^= 1;
  await refusal(start(initial), "INVALID_IMPORT_MATERIAL");
  stored[0] ^= 1;
  const now = Date.now;
  Date.now = () => Date.parse(review.materialExpiresAt) + 1;
  try {
    await refusal(reopen({}), "INVALID_IMPORT_MATERIAL");
    await refusal(start(initial), "INVALID_IMPORT_MATERIAL");
  } finally {
    Date.now = now;
  }
  assert.deepEqual([state.reads, state.bytes.size, state.jobs.length], [1, 1, 0]);
});

for (const engine of ["legacy", "graph"]) {
  test(
    engine + " confirms once and restores the exact URL draft across expiry, disablement and two restarts",
    async t => {
      const fixture = urlAuthoring(t, engine);
      const { state, estimate, confirm, start } = fixture;
      state.config.sourcePolicy = "required";
      state.page.sourceTags.push("", "a".repeat(81));
      state.denied = new Set(["EditProblemData", "EditOwnProblem", "GenerateTestdata"]);
      const review = await estimate();
      assert.equal(review.engine, engine);
      const request = confirm(review);
      state.page.statement.samples[0].inputData = "the remote page changed";
      process.env.LLMOJ_AI_URL_IMPORT_JUDGES = "";
      await refusal(start(request), "URL_UNSUPPORTED");
      process.env.LLMOJ_AI_URL_IMPORT_JUDGES = "atcoder";
      const receipt = await start(request);
      assert.deepEqual(await start(request), receipt);
      const legacy = require("./ai-import-goals.ts").authoringRequest(request, true);
      await refusal(fixture.api.start(fixture.user, legacy), "AI_SCOPE_CONFIRMATION_REQUIRED");
      assert.equal(state.jobs.length, 1);
      const [saved] = state.jobs;
      assert.equal(saved.input.packageImport, false);
      assert.equal(saved.input.materialHandle, undefined);
      assert.equal(saved.input.problemType, "Traditional");
      assert.equal(!!saved.input.urlMaterial, engine === "legacy");
      assert.equal(
        require("./ai-task-plan.ts").planAttempt({
          action: "import",
          input: saved.input,
          job: saved,
          config: state.config
        }).estimate.maximum,
        0
      );
      assert.deepEqual(saved.state.sourceHints, [problemUrl]);
      assert.equal(saved.state.importOrigin.statementDigest, review.urlReview.statementDigest);
      assert.equal(saved.state.importOrigin.parserVersion, "atcoder/1");
      assert(!JSON.stringify(saved.state).includes("Addition"));
      if (engine === "graph") assert(!JSON.stringify(saved.input).includes("Addition"));
      for (const id of state.bytes.keys())
        if (!state.artifacts.some(row => row.objectUuid === id)) state.bytes.delete(id);
      process.env.LLMOJ_AI_URL_IMPORT_JUDGES = "";
      const now = Date.now;
      Date.now = () => Date.parse(review.materialExpiresAt) + 1000;
      t.after(() => {
        Date.now = now;
      });
      const draft = await install(t, fixture);
      assert.equal(draft.isPublic, false);
      assert.equal(draft.type, "Traditional");
      const { problemTagIds, ...statement } = draft.statement;
      assert.deepEqual(problemTagIds, []);
      assert.deepEqual(statement.samples, [{ inputData: "1  2  \n\n", outputData: "3\n" }]);
      assert.deepEqual(statement, review.urlReview.statement);
      assert.equal(statementDigest({ ...statement, judgeInfo: draft.judgeInfo }), review.urlReview.statementDigest);
      assert.deepEqual(await start(request), receipt);
      const { coordinator, user } = fixture;
      await coordinator.assertJobAccess(user, saved, undefined, undefined, "progress");
      await assert.rejects(coordinator.editable(user, draft.id), /PERMISSION_DENIED/);
      await assert.rejects(coordinator.assertEvidenceAccess(user, saved), /PERMISSION_DENIED/);
      await assert.rejects(
        coordinator.assertJobAccess({ id: 2 }, saved, undefined, undefined, "progress"),
        /NO_SUCH_JOB/
      );
      for (const fields of [{ workflow: "metadata_only" }, { packageImport: true }, { attachmentToken: "zip" }]) {
        const guarded = { ...saved, input: { ...saved.input, ...fields } };
        state.createPurpose = fields.packageImport ? "package" : "ordinary";
        await assert.rejects(
          coordinator.assertJobAccess(user, guarded, undefined, undefined, "progress"),
          /PERMISSION_DENIED/
        );
        await assert.rejects(coordinator.assertJob(guarded), /PERMISSION_DENIED/);
      }
      state.createPurpose = "ordinary";
      state.denied.add("CreateProblem");
      await refusal(start(request), "PERMISSION_DENIED");
      state.denied.delete("CreateProblem");
      draft.ownerId = 2;
      await refusal(start(request), "PERMISSION_DENIED");
      await assert.rejects(coordinator.assertJob(saved), /PERMISSION_DENIED/);
      await refusal(start({ ...request, materialHandle: "another" }), "AI_OPERATION_CONFLICT");
      assert.deepEqual([state.reads, state.jobs.length, state.drafts.length], [1, 1, 1]);
    }
  );

  test(engine + " refuses a changed extraction checkpoint before any draft write", async t => {
    const fixture = urlAuthoring(t, engine);
    await fixture.start(fixture.confirm(await fixture.estimate()));
    await assert.rejects(install(t, fixture, { corrupt: true }), /INVALID_IMPORT_MATERIAL/);
    assert.equal(fixture.state.drafts.length, 0);
    assert.equal(fixture.state.reads, 1);
  });
}

test("URL snapshots reject mixed, unknown or stale variants without a model fallback", async t => {
  const { state, estimate } = urlAuthoring(t);
  const { deterministicStatement } = require("./ai-import-extraction.ts");
  for (const extra of [
    { version: 2 },
    { parserVersion: "atcoder/3" },
    { judge: "custom" },
    { canonicalUrl: "https://example.invalid/problems/different" },
    { html: "raw" },
    { statementDigest: "0".repeat(64) },
    { statement: undefined }
  ]) {
    state.page = { ...urlSnapshot(), ...extra };
    await refusal(estimate(), "INVALID_IMPORT_MATERIAL");
    assert.throws(() => deterministicStatement({ urlMaterial: state.page }), /INVALID_IMPORT_MATERIAL/);
  }
  const urlMaterial = urlSnapshot();
  for (const extra of [
    { markdown },
    { image: "photo" },
    { nativeStatement: urlMaterial.statement },
    { attachmentToken: "zip" }
  ])
    assert.throws(() => deterministicStatement({ urlMaterial, ...extra }), /INVALID_IMPORT_MATERIAL/);
  assert.equal(state.bytes.size, 0);
});

function graderPage(state) {
  state.page.statement.problemType = "Communication";
  state.page.statement.communicationMode = "grader";
  state.page.statementDigest = statementDigest(state.page.statement);
}

test("a URL draft carries its grader mode into a separate data plan without inventing a grader file", async t => {
  const { planAttempt } = require("./ai-task-plan.ts");
  const fixture = urlAuthoring(t, "graph");
  graderPage(fixture.state);
  await fixture.start(fixture.confirm(await fixture.estimate()));
  const draft = await install(t, fixture);
  assert(!draft.judgeInfo.grader);
  const grader = judgeInfo =>
    planAttempt({
      action: "testdata",
      input: { authoring: 1 },
      snapshot: { type: draft.type, judgeInfo, statements: [], samples: [] }
    }).phases.some(p => p.action === "testdata.grader");
  assert(grader(draft.judgeInfo));
  assert(!grader({}));
  assert(!grader({ grader: { filename: "old.cpp" } }));
});

test("a protocol goal cannot treat a reviewed grader problem as standard streams while its files are absent", async () => {
  const { prepareProtocolGoal } = require("./protocol/admission.ts");
  const snapshot = {
    type: "Communication",
    statements: urlSnapshot().statement.localizedContents,
    judgeInfo: { timeLimit: 1000, memoryLimit: 256, communicationMode: "grader" }
  };
  await assert.rejects(
    prepareProtocolGoal({ findBy: async () => [] }, { goal: "data", problemId: 12 }, snapshot),
    e => e.code === "INVALID_AI_PROTOCOL" && /grader/i.test(e.reason)
  );
});

test("URL previews enforce queue capacity and manifest availability before reading and again on confirmation", async t => {
  const { state, estimate, start, confirm } = urlAuthoring(t);
  const previous = process.env.LLMOJ_AI_TESTDATA_MANIFEST;
  t.after(() => {
    if (previous === undefined) delete process.env.LLMOJ_AI_TESTDATA_MANIFEST;
    else process.env.LLMOJ_AI_TESTDATA_MANIFEST = previous;
  });
  state.config.llm = { ...state.config.llm, model: "model", apiKey: randomUUID() };
  state.active = 100;
  await refusal(estimate(), "TOO_MANY_ACTIVE_JOBS");
  state.active = 99;
  process.env.LLMOJ_AI_TESTDATA_MANIFEST = "0";
  await refusal(estimate({ problemUrl }, "complete"), "AI_MANIFEST_DISABLED");
  assert.equal(state.reads, 0);
  const draft = await estimate();
  state.active = 100;
  await refusal(start(confirm(draft)), "TOO_MANY_ACTIVE_JOBS");
  state.active = 0;
  process.env.LLMOJ_AI_TESTDATA_MANIFEST = "1";
  const data = await estimate({ materialHandle: draft.materialHandle }, "complete");
  process.env.LLMOJ_AI_TESTDATA_MANIFEST = "0";
  await refusal(start(confirm(data)), "AI_MANIFEST_DISABLED");
  assert.deepEqual([state.reads, state.jobs.length], [1, 0]);
});

test("URL budget checks the unavoidable work before the read and the detected protocol after it", async t => {
  const { state, estimate, confirm, start } = urlAuthoring(t);
  state.config.llm = { ...state.config.llm, model: "model", apiKey: randomUUID() };
  const options = { metadataSteps: [], skipTutorial: true };
  const read = () => estimate({ problemUrl, ...options }, "complete");
  state.policy.jobRequests = 1;
  await refusal(read(), "AI_BUDGET_EXCEEDED");
  assert.equal(state.reads, 0);
  state.policy.jobRequests = 8;
  await refusal(read(), "AI_BUDGET_EXCEEDED");
  assert.deepEqual([state.reads, state.bytes.size], [1, 0]);
  graderPage(state);
  const plan = await read();
  assert(plan.estimatedGenerations.ordinary.max <= 8);
  await start({ ...confirm(plan), ...options });
  assert.deepEqual([state.reads, state.jobs.length], [2, 1]);
});

test("a staged URL review preserves source identity and requires explicit approval of overrides", async t => {
  const { state, estimate, start, confirm } = urlAuthoring(t);
  state.config.llm = { ...state.config.llm, model: "model", apiKey: randomUUID() };
  state.page.review = {
    limits: [{timeMs:1000,memoryMiB:256,count:3},{timeMs:3000,memoryMiB:256,count:2}],
    attachments:["author.zip"]
  };
  const view = await estimate({problemUrl},"complete");
  assert(view.scope.gaps.includes("AI_LIMIT_MAPPING_REQUIRED"));
  await refusal(start(confirm(view)),"AI_ATTACHMENT_CONFIRMATION_REQUIRED");
  const {materialHandle}=view;
  const judgeReview={sourceDigest:view.urlReview.statementDigest,timeLimit:3000,memoryLimit:256,scoring:"GroupMin",confirmed:true};
  const changed=await estimate({materialHandle,judgeReview},"complete");
  assert.deepEqual(changed.scope.gaps,[]);
  assert.equal(changed.urlReview.statement.judgeInfo.timeLimit,3000);
  assert.equal(changed.urlReview.review.sourceDigest,view.urlReview.statementDigest);
  assert.notEqual(changed.scopeDigest,view.scopeDigest);
  await refusal(estimate({materialHandle,judgeReview:{...judgeReview,sourceDigest:"0".repeat(64)}},"complete"),"AI_SCOPE_CHANGED");
  await refusal(start({...confirm(changed),judgeReview:{...judgeReview,timeLimit:4000}}),"AI_SCOPE_CHANGED");
  assert.equal((await estimate({materialHandle},"complete")).urlReview.statementDigest,view.urlReview.statementDigest);
  await start({...confirm(changed),judgeReview});
  assert.equal(state.reads,1);
  assert.equal(state.jobs[0].input.judgeReview.scoring,"GroupMin");
  assert.equal(state.jobs[0].input.urlMaterial.statement.judgeInfo.timeLimit,3000);
});

test("a multiple-answer URL selects a special judge and rejects exact comparison before dispatch", async t => {
  const { state, estimate, start, confirm } = urlAuthoring(t);
  state.config.llm = { ...state.config.llm, model: "model", apiKey: randomUUID() };
  state.page.statement.localizedContents[0].contentSections[0].text+=" Output any valid solution.";
  state.page.statementDigest=statementDigest(state.page.statement);
  const initial=await estimate({problemUrl},"complete");
  assert.equal(initial.judging.comparison,"constructive");
  const judgeReview={sourceDigest:initial.urlReview.statementDigest,checker:"exact",confirmed:true};
  const review=await estimate({materialHandle:initial.materialHandle,judgeReview},"complete");
  assert(review.scope.gaps.includes("AI_CHECKER_CONFLICT"));
  await refusal(start({...confirm(review),judgeReview}),"AI_CHECKER_CONFLICT");
  assert.equal(state.jobs.length,0);
});

test("a detected communication mode selects the same protocol plan at preview and admission", async t => {
  const { state, start, estimate, confirm } = urlAuthoring(t, "graph");
  const { statement } = state.page;
  statement.problemType = "Communication";
  statement.communicationMode = "grader";
  state.page.statementDigest = statementDigest(statement);
  state.config.llm = { ...state.config.llm, model: "model", apiKey: randomUUID() };
  const view = await estimate({ problemUrl }, "complete");
  assert.equal(view.engine, "legacy");
  assert.equal(view.urlReview.statement.communicationMode, "grader");
  assert(view.phases.some(p => p.action === "testdata.grader"));
  const again = await estimate({ materialHandle: view.materialHandle }, "complete");
  assert.equal(again.scopeDigest, view.scopeDigest);
  await start(confirm(again));
  const { input } = state.jobs[0];
  assert.equal(input.problemType, "Communication");
  assert.equal(input.communicationMode, "grader");
  assert.equal(input.settings.work, "protocol");
  assert.equal(state.reads, 1);
});

test("text including a link, images and explicit Markdown keep their original handle payloads and extraction plans", async t => {
  const { state, start, estimate, confirm } = urlAuthoring(t);
  state.config.llm = { ...state.config.llm, model: "model", apiKey: randomUUID() };
  const image = "data:image/png;base64," + Buffer.from("89504e470d0a1a0a", "hex").toString("base64");
  for (const [source, kind] of [
    [{ markdown: problemUrl }, "text"],
    [{ image }, "photo"],
    [{ markdown, image }, "photo"],
    [{ markdown }, "markdown"]
  ]) {
    const view = await estimate(source);
    assert.equal(view.sources.kind, kind);
    assert(!("urlReview" in view));
    assert.deepEqual(JSON.parse([...state.bytes.values()].at(-1)), source);
    assert.equal(view.extraction, kind === "markdown" ? "structured" : "model");
    await start(confirm(view));
    const saved = state.jobs.at(-1);
    assert.equal(saved.input.markdown, source.markdown);
    assert.equal(saved.input.image, source.image);
    assert(!saved.input.urlMaterial && !saved.state.importOrigin);
  }
  assert.equal(state.reads, 0);
});

test("staged archives and packages retain their original payload and cannot be combined with a URL", async () => {
  const key = randomBytes(32);
  const files = new Map();
  const storage = { uploadFile: async (id, bytes) => files.set(id, bytes), readObject: async id => files.get(id) };
  const attachmentToken = randomUUID();
  const review = "a".repeat(64);
  for (const material of [{ attachmentToken }, { markdown, attachmentToken }]) {
    const { materialHandle } = await stageMaterial(storage, key, 1, material, review);
    assert.deepEqual(await openMaterial(storage, key, 1, materialHandle), { ...material, review });
    await assert.rejects(
      stageMaterial(storage, key, 1, { ...material, urlMaterial: urlSnapshot() }),
      /INVALID_IMPORT_MATERIAL/
    );
  }
  assert.equal(files.size, 2);
});

for (const engine of ["legacy", "graph"]) {
  test(engine + " keeps retrieval separate from optional and mandatory source verification", async t => {
    const input = { markdown: undefined, urlMaterial: urlSnapshot() };
    const search = { type: "mcp", baseUrl: "https://example.invalid", apiKey: randomUUID() };
    for (const sourcePolicy of ["off", "optional", "required"]) {
      await t.test(sourcePolicy, async t => {
        const checkSource = ({ searches, source, calls, job }) => {
          assert(!calls.some(c => c.role.startsWith("import.")));
          assert.equal(job.state.importOrigin.canonicalUrl, problemUrl);
          if (sourcePolicy === "off") {
            assert.deepEqual(searches, []);
            assert(!source.originalProblem);
          } else {
            assert(searches[0].startsWith(problemUrl));
            assert.equal(source.originalProblem, "https://example.org/problems/456");
            assert.equal(job.state.workflow.provenance.status, "verified");
          }
          assert.deepEqual(source.samples, input.urlMaterial.statement.samples);
        };
        await authoring(t, "T8", engine, { input, config: { search, sourcePolicy }, checkSource });
      });
    }
    const config = { search, sourcePolicy: "required" };
    await t.test("conflict", async t =>
      assert.rejects(authoring(t, "T8", engine, { input, config, conflict: true }), /AI_PROVENANCE_POLICY/)
    );
    await t.test("author edit", async t =>
      assert.rejects(authoring(t, "T8", engine, { input, config, editAfterSource: true }), /PROBLEM_CHANGED_DURING_AI/)
    );
  });
}

test("source labels embedded in a URL statement are not extra provenance candidates", async () => {
  const { sourceStep } = require("./ai-task-steps.ts");
  const { importOrigin } = require("./ai-url-material.ts");
  const page = urlSnapshot();
  const prose = "https://example.org/problems/injected";
  page.statement.localizedContents[0].contentSections[0].text += "\nSource: " + prose;
  const snapshot = { statements: page.statement.localizedContents, samples: page.statement.samples };
  for (const origin of [undefined, importOrigin(page)]) {
    const { options } = sourceStep({}, { importOrigin: origin }, snapshot);
    const trace = await discoverProblemSource(
      snapshot,
      {
        model: async () => ({ candidates: [], queries: [] }),
        search: async () => '{"results":[]}'
      },
      options
    );
    const urls = trace.trace.searches
      .filter(item => item.strategy === "candidate_verification")
      .map(item => item.query.split(" ")[0]);
    assert.deepEqual(urls, [origin ? problemUrl : prose]);
  }
});

test("both engines execute structured drafts without a generation, full edits publish once", async t => {
  for (const engine of ["graph", "legacy"])
    for (const track of ["T1", "T8"]) {
      await t.test(engine + " " + track, async t => {
        const result = await authoring(t, track, engine);
        assert.equal(result.generations, track === "T1" ? 0 : 15);
        if (track === "T8") assert.equal(result.edits, engine === "graph" ? 1 : 3);
      });
    }
});
test("a stale revision rejects all grouped metadata before any update", async t => {
  await assert.rejects(authoring(t, "T8", "graph", { stale: true }), /PROBLEM_CHANGED_DURING_AI/);
});

test("native package reader retains both custom statements and no private assets or settings", async t => {
  const { judgeTypes } = require("../problem/archive-plan-harness.cjs");
  const { types } = judgeTypes();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "authoring-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const zip = path.join(dir, "original.zip");
  await fs.writeFile(
    zip,
    Buffer.from(
      await fs.readFile(path.join(__dirname, "../../test/fixtures/problem-package/traditional.zip.b64"), "ascii"),
      "base64"
    )
  );
  const result = await packageStatement(zip, types);
  assert.equal(result.localizedContents.length, 2);
  assert.equal(result.localizedContents[1].contentSections[1].sampleId, 0);
  assert(!result.files && !result.judgeInfo.subtasks && !result.judgeInfo.checker);
  assert(result.judgeInfo.memoryLimit <= 4096);
});

test("explicit statement is lossless for literals, duplicate or orphan sample pairs cannot reach a provider", () => {
  const raw = markdown
    .replace("## Input", "## Author note\nA *custom* field\n## Input")
    .replace("1 2\n", "1 2  \n\n")
    .replace("## Description", "Filename: sum\n## Description")
    .replaceAll("\n", "\r\n");
  const parsed = extractMarkdown(raw);
  assert.deepEqual(parsed.samples, [{ inputData: "1 2  \r\n\r\n", outputData: "3\r\n" }]);
  assert.deepEqual(parsed.judgeInfo, {
    timeLimit: 1000,
    memoryLimit: 256,
    fileIo: { inputFilename: "sum.in", outputFilename: "sum.out" }
  });
  assert.equal(parsed.localizedContents[0].contentSections[1].sectionTitle, "Author note");
  const estimate = aiImportPreflight(
    { action: "import", workflow: "draft_only", stageMaterial: true, markdown: raw },
    { llm: {}, search: {} }
  );
  assert.equal(estimate.estimatedGenerations.maximum, 0);
  assert.equal(extractMarkdown("# Ambiguous\nMaybe a table"), undefined);
  assert.throws(() => extractMarkdown(markdown.replace("Sample Output", "Sample Input")), /INVALID_AI_SAMPLE/);
  assert.throws(() => extractMarkdown(markdown.replace("Sample Output", "Sample Output 2")), /INVALID_AI_SAMPLE/);
  assert.throws(() => extractMarkdown(markdown + "\nTime limit: 1ms"), /RESOURCE/);
  assert.throws(() => extractMarkdown(markdown + "\0"), /STATEMENT/);
});

test("one staged image is owner, expiry and content bound even on another process", async () => {
  const key = randomBytes(32),
    body = { image: "data:image/png;base64," + randomBytes(600).toString("base64") };
  const saved = new Map();
  let reads = 0;
  const storage = {
    uploadFile: async (id, bytes) => saved.set(id, bytes),
    readObject: async id => {
      reads++;
      return saved.get(id);
    }
  };
  const staged = await stageMaterial(storage, key, 4, body);
  assert.equal(saved.size, 1);
  assert(!JSON.stringify(staged).includes(body.image));
  await assert.rejects(openMaterial(storage, key, 6, staged.materialHandle), /INVALID_IMPORT_MATERIAL/);
  await assert.rejects(openMaterial(storage, key, 4, staged.materialHandle + "A"), /INVALID_IMPORT_MATERIAL/);
  assert.equal(reads, 0);
  assert.deepEqual(await openMaterial({ ...storage }, key, 4, staged.materialHandle), body);
  const now = Date.now;
  try {
    Date.now = () => Date.parse(staged.materialExpiresAt) + 1;
    await assert.rejects(openMaterial(storage, key, 4, staged.materialHandle), /MATERIAL/);
  } finally {
    Date.now = now;
  }
  saved.values().next().value[0] ^= 1;
  await assert.rejects(openMaterial(storage, key, 4, staged.materialHandle), /INVALID_IMPORT_MATERIAL/);
});

test("expanded privileges are checked with the transaction before any work, and metadata needs no generation grant", async () => {
  const tx = {};
  const log = [];
  const coordinator = Object.assign(Object.create(AiJobCoordinator.prototype), {
    privileges: {
      userHasPrivilege: async (_owner, name, manager) => {
        assert.equal(manager, tx);
        log.push(name);
        return name !== "GenerateTestdata";
      },
      permissionDecision: async (_owner, name, _default, manager) => {
        assert.equal(manager, tx);
        log.push(name);
        return name !== "ManageProblemTags";
      }
    },
    workflow: {
      canDiscuss: async (_owner, manager) => {
        assert.equal(manager, tx);
        return false;
      }
    },
    problemAccess: { userHasCreateProblemPermission: async (_owner, manager) => manager === tx }
  });
  const owner = { id: 3 };
  const report = await coordinator.scope(owner, "import", { workflow: "metadata_only" }, tx, true);
  assert.deepEqual(report.unavailable, ["ManageProblemTags"]);
  assert(!log.includes("GenerateTestdata"));
  await coordinator.scope(owner, "import", { workflow: "metadata_only", metadataSteps: ["difficulty"] }, tx);
  await assert.rejects(coordinator.scope(owner, "import", { workflow: "metadata_only" }, tx), /PERMISSION_DENIED/);
  const full = await coordinator.scope(owner, "all", {}, tx, true);
  for (const permission of ["CreateDiscussion", "GenerateTestdata", "ManageProblemTags"])
    assert(full.unavailable.includes(permission));
});
test("two catalogs need two bulk name reads, including updated names in the writer transaction", async () => {
  const tags = Array.from({ length: 300 }, (_, id) => ({ id: id + 1 }));
  let count = 0;
  const tx = name => ({
    findBy: async (_type, condition) => {
      count++;
      assert.equal(condition.objectId.value.length, 300);
      return [{ objectId: 1, locale: "en_US", data: name }];
    }
  });
  const service = Object.assign(Object.create(ProblemTagService.prototype), { connection: { manager: tx("first") } });
  assert.equal((await service.tagCatalog(tags))[0].names.en_US, "first");
  assert.equal((await service.tagCatalog(tags, tx("current")))[0].names.en_US, "current");
  assert.equal(count, 2);
});

test("MCP reuses compatible sessions and negative results with a two-query ceiling and reconnects on expiry", async () => {
  const sessions = new SearchSessions();
  const config = { type: "mcp", baseUrl: "https://example.invalid/", apiKey: randomUUID() };
  let init = 0,
    lists = 0,
    started = 0,
    active = 0,
    peak = 0,
    expired = false,
    permission = true,
    closed = 0;
  const request = {
    check: async () => {
      if (!permission) throw Error("denied");
    },
    close: async () => {
      closed++;
    },
    rpc: async ({ method, id }, session) => {
      let result;
      if (method === "initialize")
        return { data: { id, result: { protocolVersion: "2025-03-26" } }, session: "s" + ++init };
      if (method === "tools/list") {
        lists++;
        result = { tools: [{ name: "search" }] };
      }
      if (method === "tools/call") {
        if (expired) {
          expired = false;
          throw Object.assign(Error(), { httpStatus: 404 });
        }
        started++;
        active++;
        peak = Math.max(peak, active);
        await sleep(3);
        active--;
        result = { content: [] };
      }
      return { data: { id, result }, session };
    }
  };
  const call = (q, owner = 3, cfg = config) => sessions.query(owner, cfg, q, request);
  await Promise.all(["a", "b", "c", "d", "a"].map(q => call(q)));
  assert.deepEqual([init, lists, peak, started], [1, 1, 2, 4]);
  assert.equal(await call("a"), "[]");
  assert.equal(started, 4);
  permission = false;
  await assert.rejects(call("a"), /denied/);
  permission = true;
  expired = true;
  await call("expired");
  assert.equal(init, 2);
  assert.equal(lists, 2);
  await call("a", 4);
  await call("a", 3, { ...config, baseUrl: config.baseUrl + "new" });
  await call("a", 3, { ...config, apiKey: randomUUID() });
  assert.equal(init, 5);
  await sessions.close();
  assert.equal(closed, 4);
});

test("an unacknowledged tool call is never automatically repeated and a failed handshake is evicted", async () => {
  const sessions = new SearchSessions(),
    config = { type: "mcp", apiKey: randomUUID() };
  let calls = 0,
    setups = 0;
  const query = () =>
    sessions.query(1, config, "hello", {
      check: async () => {},
      rpc: async ({ method, id }) => {
        if (method === "initialize" && ++setups === 1) throw Error("unavailable");
        if (method === "tools/call") {
          calls++;
          throw Object.assign(Error("lost"), { code: "PROVIDER_NETWORK_ERROR" });
        }
        return { data: { id, result: { tools: [{ name: "search" }] } } };
      }
    });
  await assert.rejects(query(), /unavailable/);
  await assert.rejects(query(), /lost/);
  assert.equal(calls, 1);
  assert.equal(setups, 2);
});
test("decoded secrets cannot enter a cached search or a nested model payload", async () => {
  const sessions = new SearchSessions(),
    key = randomUUID(),
    config = { type: "tavily", apiKey: key };
  const escaped = key.replaceAll("-", String.raw`\u002d`);
  const joined = [{ text: escaped.slice(0, 10) }, { text: escaped.slice(10) }];
  const value = { text: JSON.stringify({ content: [{ text: key.slice(0, 5) }, { text: key.slice(5) }] }) };
  assert.throws(() => inspectProviderData(value, key), /PROVIDER_DATA_BLOCKED/);
  assert.throws(
    () => inspectProviderData({ text: '{"value":"' + joined.map(x => x.text).join("") + '"}' }, key),
    /PROVIDER_DATA_BLOCKED/
  );
  const check = async () => {};
  await assert.rejects(
    sessions.query(1, config, "private", { check, direct: async () => JSON.stringify(value) }),
    /PROVIDER_DATA_BLOCKED/
  );
  assert.equal(await sessions.query(1, config, "private", { check, direct: async () => "[]" }), "[]");
});
test("parallel discovery still verifies provenance independently and never certifies empty evidence", async () => {
  let active = 0,
    peak = 0;
  const trace = [];
  const result = await discoverProblemSource(
    { statements: [{ title: "Addition", contentSections: [{ text: "Find the sum of the two input integers." }] }] },
    {
      search: async () => {
        active++;
        peak = Math.max(peak, active);
        await sleep(3);
        active--;
        return "[]";
      },
      model: async () => ({ candidates: [], queries: [] }),
      onProgress: async v => trace.push(v.trace.searchCount)
    },
    { concurrent: true, boundedReviews: true }
  );
  assert.equal(peak, 2);
  assert.equal(result.status, "not_found");
  assert.deepEqual(
    trace,
    [...trace].sort((a, b) => a - b)
  );
});

test("code is inserted into a translation of the accepted explanation and keeps a distinct assurance state", async () => {
  const source = "int main(){return 0;}",
    roles = [];
  const { contents, facts } = await explainReference(
    source,
    false,
    "zh_CN",
    "",
    { scoring: { currentSubtasks: [] }, source: {} },
    null,
    async (role, prompt) => {
      roles.push(role);
      if (role === "tutorial.translate") assert(prompt.includes("先计算总和"));
      return {
        text: (role === "tutorial" ? "先计算总和" : "First sum") + "\n<!-- REFERENCE SOLUTION -->",
        algorithm: "sum",
        complexity: "constant"
      };
    }
  );
  assert.deepEqual(roles, ["tutorial", "tutorial.translate"]);
  assert(contents.zh_CN.includes(source) && contents.en_US.includes(source));
  const binding = { sha256: facts.digest, normalized: facts.digest, reference: { source: facts.digest } };
  assert.equal(
    tutorialAssurance(binding, "unchecked", { publication: { state: "pending" } }),
    "independently-verified"
  );
  assert.equal(
    tutorialAssurance(binding, "qualified", { publication: { state: "active" }, reference: facts.digest }),
    "active"
  );
  assert.equal(tutorialAssurance(binding, "rejected"), "rejected");
  await assert.rejects(
    explainReference(source, false, "zh_CN", "", {}, null, async () => ({ text: "no placeholder" })),
    /INVALID_AI_TUTORIAL/
  );
});

test("required search is a real graph dependency, conflicting evidence blocks all affected publications", async t => {
  const config = {
    sourcePolicy: "required",
    search: { type: "mcp", baseUrl: "https://example.invalid", apiKey: randomUUID() }
  };
  await t.test("verified", async t => authoring(t, "T8", "graph", { config }));
  await t.test("conflict", async t =>
    assert.rejects(authoring(t, "T8", "graph", { config, conflict: true }), /AI_PROVENANCE_POLICY/)
  );
});

test("all authoring goals expand without granting unrelated work, and changed price limits or selections need confirmation", () => {
  const { authoringRequest, scopeDigest } = require("./ai-import-goals.ts");
  const { compileAiTask } = require("./ai-task-definition.ts");
  const policy = { jobRequests: 50 };
  const config = { llm: { type: "chat", model: "model", apiKey: randomUUID() }, sourcePolicy: "off" };
  for (const [goal, names] of Object.entries({
    import: ["import"],
    metadata: ["source", "translate", "tags", "difficulty"],
    translate: ["translate"],
    tutorial: ["tutorial"],
    complete: ["source", "translate", "tags", "difficulty", "tutorial", "testdata"]
  })) {
    const input = authoringRequest({ goal, ...(goal === "import" ? { markdown } : { problemId: 7 }) }, false);
    assert.deepEqual(
      compileAiTask(input.action, input, config).actions.map(s => s.name),
      names
    );
  }
  const args = { goal: "complete", materialHandle: randomUUID(), expectedOwnerId: 7, operationId: randomUUID() };
  assert.throws(() => authoringRequest(args, true), /CONFIRMATION_REQUIRED/);
  const chosen = authoringRequest(args, false);
  const approved = scopeDigest(7, chosen, config, policy);
  const start = authoringRequest({ ...args, scopeDigest: approved }, true);
  assert.equal(scopeDigest(7, start, config, policy), approved);
  assert.notEqual(scopeDigest(7, start, config, { jobRequests: 5 }), approved);
  assert.notEqual(scopeDigest(8, start, config, policy), approved);
  assert.notEqual(scopeDigest(7, { ...start, skipTutorial: true }, config, policy), approved);
});

test("the real preview and enqueue share a single upload and compare the current scope", async () => {
  const { AiService } = require("./ai.service.ts");
  const { authoringRequest } = require("./ai-import-goals.ts");
  const { AiStartController } = require("./agent/start.controller.ts");
  const user = { id: 7 },
    rows = [],
    files = new Map(),
    key = randomBytes(32);
  const storage = { uploadFile: async (id, bytes) => files.set(id, bytes), readObject: async id => files.get(id) };
  const config = { llm: { type: "chat", model: "unused" }, sourcePolicy: "off" };
  const configuration = { config: async () => config, loadKey: async () => key };
  const privileges = { permissionDecision: async () => true, userHasPrivilege: async () => true };
  const access = { userHasCreateProblemPermission: async () => true };
  const workflow = { retryOptions: () => [], repairRoles: () => [] };
  const repository = {
    findOne: async ({ where }) => rows.find(row => row.clientOperationId === where.clientOperationId),
    findOneBy: async ({ id, ownerId }) => rows.find(row => row.id === id && row.ownerId === ownerId),
    countBy: async () => 0,
    save: async job => {
      rows.push(job);
      return job;
    }
  };
  const receipts = new Map();
  const manager = {
    findOne: async (entity, { where }) =>
      entity.name === "CreateOperationEntity" ? receipts.get(where.operationId) : user,
    getRepository: () => repository,
    insert: async (entity, row) => receipts.set(row.operationId, row)
  };
  const coordinator = new AiJobCoordinator(
    { transaction: async (_, run) => run(manager) },
    repository,
    privileges,
    {},
    access,
    configuration
  );
  coordinator.registerWorkflow(workflow);
  coordinator.wake = () => {};
  const api = new AiService(repository, access, storage, configuration, coordinator, workflow);
  const controller = new AiStartController(undefined, api);
  const preview = await controller.estimate(user, { goal: "import", markdown });
  assert.equal(preview.goal, "import");
  assert.equal(preview.estimatedGenerations.maximum, 0);
  assert.deepEqual(preview.scope.actions, ["import"]);
  assert.equal(files.size, 1);
  const start = {
    goal: "import",
    scopeDigest: preview.scopeDigest,
    materialHandle: preview.materialHandle,
    expectedOwnerId: 7,
    operationId: randomUUID()
  };
  assert.equal(authoringRequest(start, true).markdown, undefined);
  const refused = (body, code, status) =>
    assert.rejects(controller.start(user, body), e => {
      assert.equal(e.getStatus?.(), status, e.stack);
      assert.deepEqual(e.getResponse(), { error: code, message: code });
      return true;
    });
  await refused({ ...start, goal: "metadata" }, "LLM_NOT_CONFIGURED", 400);
  await refused({ ...start, problemType: "Traditional" }, "AI_SCOPE_CHANGED", 409);
  await refused({ ...start, count: 75 }, "INVALID_AI_CONTRACT", 400);
  await refused({ ...start, optIn: true }, "INVALID_AI_CONTRACT", 400);
  await refused({ ...start, expectedOwnerId: 8 }, "PERMISSION_DENIED", 403);
  await refused({ ...start, markdown }, "INVALID_AI_CONTRACT", 400);
  await refused({ ...start, clientOperationId: randomUUID() }, "AI_OPERATION_CONFLICT", 409);
  assert.equal(rows.length, 0);
  const result = await controller.start(user, start);
  assert.deepEqual(result, { version: 1, id: rows[0].id, revision: 1 });
  assert.equal(rows[0].input.markdown, markdown);
  assert.equal(rows[0].input.confirmedSettings, require("./graph/admission.ts").workflowSettingsDigest(config));
  assert.equal(files.size, 1);
  files.clear();
  const { operationId, ...rest } = start;
  assert.deepEqual(await controller.start(user, { ...rest, clientOperationId: operationId }), result);
  await refused({ ...start, problemType: "Traditional" }, "AI_OPERATION_CONFLICT", 409);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].clientOperationId, operationId);
  assert.equal(rows[0].requestDigest, receipts.get(operationId).digest);
  assert.equal(receipts.size, 1);
});

test("one field repair leaves every accepted field, literal sample and header unchanged", async () => {
  const { repairExtractedField, validateImage } = require("./ai-import-fields.ts");
  const data = {
    localizedContents: [
      { locale: "en_US", title: "Title", description: "Read A", input: "int", limitsAndHints: "Rules" }
    ],
    samples: [{ inputData: "0\r\n", outputData: " 2" }]
  };
  const expected = structuredClone(data);
  expected.localizedContents[0].output = "Print B";
  await repairExtractedField(data, "### Output\nPrint B", async prompt => {
    assert(prompt.includes("field output"));
    return { value: "Print B" };
  });
  assert.deepEqual(data, expected);
  assert.throws(
    () => validateImage("data:image/jpeg;base64," + Buffer.from("invalid").toString("base64")),
    /INVALID_IMAGE/
  );
});

test("model usage before the terminal delta cannot settle a hold", () => {
  const { ModelStream } = require("./model/stream.ts");
  const frame = value => "data: " + JSON.stringify(value) + "\n\n";
  const read = (family, frames) => {
    const stream = new ModelStream(family, () => {});
    stream.write(Buffer.from(frames));
    return stream.finish();
  };
  const usage = { input_tokens: 110, output_tokens: 1 };
  const initial = frame({ type: "message_start", message: { role: "assistant", content: [], usage } });
  const stop = count => frame({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: count });
  const end = frame({ type: "message_stop" });
  const partial = read("anthropic", initial + stop() + end);
  assert.equal(partial.stop_reason, "end_turn");
  assert.deepEqual(partial.usage, { input_tokens: 110 });
  assert.deepEqual(read("anthropic", initial + stop({ output_tokens: 12 }) + end).usage, {
    input_tokens: 110,
    output_tokens: 12
  });
  const choice = finish_reason => [{ index: 0, delta: {}, finish_reason }];
  const stream = frame({ choices: choice(null), usage }) + frame({ choices: choice("stop") });
  const done = "data: [DONE]\n\n";
  assert.equal(read("chat", stream + done).usage, undefined);
  assert.deepEqual(read("chat", stream + frame({ choices: [], usage }) + done).usage, usage);
});
test("bilingual imports distinguish explicit standard streams from silence in either language", () => {
  const zh = "# 相加\n\n两个整数相加。\n## 输入格式\n整数。\n## 输出格式\n和。";
  const named = { inputFilename: "sum.in", outputFilename: "sum.out" };
  for (const [silent, standard, files] of [
    [markdown, markdown.replace("Two integers.", "Use standard input and output."), zh + "\nFilename: sum"],
    [zh, zh.replace("整数。", "使用标准输入和标准输出。"), markdown + "\nFilename: sum"]
  ]) {
    for (const join of [(a, b) => a + "\n" + b, (a, b) => b + "\n" + a]) {
      assert.throws(() => extractMarkdown(join(standard, files)), /UNVERIFIED_AI_FILE_IO/);
      assert.deepEqual(extractMarkdown(join(silent, files)).judgeInfo.fileIo, named);
    }
  }
});

test("a bilingual statement preserves author text and one shared literal pair", () => {
  const part = "# 相加\n\n两个整数相加。\n## 输入格式\n整数。\n## 输出格式\n和。\n## 数据范围与提示\n十亿。\n";
  const result = extractMarkdown(part + markdown);
  assert.deepEqual(
    result.localizedContents.map(x => x.locale),
    ["zh_CN", "en_US"]
  );
  assert.equal(result.localizedContents[0].contentSections[0].text, "两个整数相加。");
  assert.deepEqual(result.samples, [{ inputData: "1 2\n", outputData: "3\n" }]);
  assert.equal(result.judgeInfo.memoryLimit, 256);
});

// Ambiguous material is kept for review, with no zero-call promise.
test("structured statements require complete units, headers, adjacent pairs and nonempty sections in either language", () => {
  const { parseAiImportHints } = require("./ai-import-hints.ts");
  const zh = markdown.replace("# Addition", "# 求和").replace("## Description", "## 题目描述")
    .replace("## Input", "## 输入格式").replace("## Output", "## 输出格式")
    .replace("Sample Input", "样例输入").replace("Sample Output", "样例输出")
    .replace("Time limit: 1000 ms", "时间限制：1 秒").replace("Memory limit: 256 MiB", "内存限制：256 MB");
  for (const [raw, badge, output, unsupported] of [
    [markdown, "Filename: sum", "## Sample Output", ["Time limit: 1 minute", "Time limit: 3 seconds extra", "Memory limit: 64 bytes", "Memory limit: 1 MB/s"]],
    [zh, "文件名：sum", "## 样例输出", ["时间限制：1 分钟", "时间限制：2 秒钟每组", "空间限制：1 千字节", "内存限制：128"]]
  ]) {
    assert.deepEqual(extractMarkdown(raw + "\n" + badge).judgeInfo.fileIo,
      { inputFilename: "sum.in", outputFilename: "sum.out" });
    for (const line of unsupported) {
      assert.deepEqual(parseAiImportHints(line), {});
      const text = raw.replace(/(?:Time limit|时间限制)[^\n]+\n[^\n]+$/, line);
      const preview = aiImportPreflight({ action: "import", workflow: "draft_only", stageMaterial: true,
        markdown: text }, { llm: {model:"editor",apiKey:randomUUID()}, search: {} });
      assert.equal(preview.extraction, "model");
      assert(preview.estimatedGenerations.maximum > 0);
    }
    for (const empty of ["Two integers.", "The sum.", "Read two integers and add them."])
      assert.equal(extractMarkdown(raw.replace(empty, " ")), undefined);
    assert.throws(() => extractMarkdown(raw.replace(output, "## Explanation / 说明\nUnrelated\n" + output)), /INVALID_AI_SAMPLE/);
    assert.throws(() => extractMarkdown(raw.slice(0, raw.indexOf(output))), /INVALID_AI_SAMPLE/);
    assert.equal(extractMarkdown(raw.replace(/(?:Time limit|时间限制)[^\n]+\n[^\n]+$/, "## Samples")), undefined);
    assert.equal(extractMarkdown(raw + "\nFilename: partial name"), undefined);
  }
});

test("query and callback protocols never default to a batch problem or to run-twice", () => {
  for (const line of [
    "After each guess the judge returns one bit. Call `fflush(stdout)` after every guess.",
    "After each guess call `fflush(stdout)`.",
    "每次猜测后执行如下操作。\n```cpp\nstd::cout << std::flush;\n```",
    "Wait for the judge after each guess.\n~~~cpp\ncout << guess << endl;\n~~~",
    "用 `std::endl` 结束每轮猜测，再读取裁判给出的比特。",
    "实现以下接口。\n```cpp\nvoid encoder(int x);\n```",
    "Print a query to the judge, then flush and read its reply.",
    "The jury answers each query with a number.",
    "向评测机询问并刷新输出缓冲区。",
    "本题通过交互库调用回调函数。",
    "This is a communication task. Implement the callbacks for the grader.",
    "本题为通信题。实现 Alice 与 Bob 的回调函数。"
  ]) {
    const input = markdown.replace("Read two integers and add them.", line);
    assert.equal(extractMarkdown(input), undefined, line);
  }
  const input = markdown.replace(
    "Read two integers and add them.",
    "This is a communication task. Implement callbacks."
  );
  assert.equal(extractMarkdown(input, "Communication", "grader").communicationMode, "grader");
  assert.equal(
    extractMarkdown(markdown.replace("The sum.", "Print the sum with `std::endl`.")).problemType,
    "Traditional"
  );
});

test("an ambiguous MCP tool error after execution never resends the paid search", async () => {
  for (const message of ["timeout", "Session timeout while searching", "Expired session after results"]) {
    const sessions = new SearchSessions();
    let calls = 0;
    await assert.rejects(sessions.query(1, { type: "mcp", apiKey: randomUUID() }, "query", {
      check: async () => {},
      rpc: async ({method, id}) => {
        if (method === "tools/call") {
          calls++;
          return { data: {id, error: { code: -32001, message }} };
        }
        return { session: "abc", data: {id, result: { tools: [{ name: "search" }] }} };
      }
    }), /MCP_ERROR/);
    assert.equal(calls, 1);
  }
});

test("the confirmed settings bind both engines before execution and after a wait for dispatch", async () => {
  const { AiWorkflowService } = require("./ai-workflow.service.ts");
  const { workflowSettingsDigest } = require("./graph/admission.ts");
  const { checkLiveBinding } = require("./ai-source-safety.ts");
  const baseline = { llm: {type:"responses", model:"author", apiKey: randomUUID()},
    modelPolicies: { metadata: { model:"tags" } }, search:{type:"mcp", apiKey:randomUUID()},
    sourcePolicy:"required", providerRetention:"none" };
  for (const engine of ["legacy", "graph"]) {
    for (const alter of [
      c => c.llm.model = "changed", c => c.llm.baseUrl = "https://other.invalid",
      c => c.llm.apiKey = randomUUID(), c => c.modelPolicies.metadata.model = "changed",
      c => c.search.tool = "changed", c => c.providerRetention = "background", c => c.sourcePolicy = "off"
    ]) {
      const job = { ownerId: 1, input: {engine, confirmedSettings: workflowSettingsDigest(baseline)}, state:{} };
      const config = structuredClone(baseline);
      alter(config);
      let queued = 0, sent = 0;
      const service = Object.assign(Object.create(AiWorkflowService.prototype), {
        configuration: { config: async (_owner, _manager, includeRetention) => {
          assert.equal(includeRetention,true);
          return config;
        } },
        coordinator: { policy: async () => ({}) },
        runWorkflow: async () => { queued++; alter(config); await checkLiveBinding(); sent++; }
      });
      await assert.rejects(service.execute(job), /AI_SCOPE_CHANGED/);
      assert.equal(queued, 0);
      Object.assign(config, structuredClone(baseline));
      await assert.rejects(service.execute(job), /AI_SCOPE_CHANGED/);
      assert.equal(queued, 1);
      assert.equal(sent, 0);
    }
  }
});

test("a mandatory verdict follows the job's own writes but neither engine can carry it across an owner edit", async t => {
  const config = { sourcePolicy: "required", search: { type: "mcp", baseUrl: "https://example.invalid", apiKey: randomUUID() } };
  await t.test("legacy writes its translation, tags and rating", async t => authoring(t, "T8", "legacy", { config }));
  for (const engine of ["legacy", "graph"])
    await t.test(engine, t => assert.rejects(authoring(t, "T8", engine, { config, editAfterSource:true }), /PROBLEM_CHANGED_DURING_AI/));
});

test("an uncertain graph publication reloads the durable receipt before a failure can checkpoint over it", async t => {
  const { dataFixture } = require("./ai-job-graph.fixture.cjs");
  const { publishAuthoring } = require("./graph/authoring.ts");
  for (const [name, changes] of [
    ["create.draft", {draftRevision:"draft"}],
    ["apply.source", {sourceRevision:"verified", completed:["source"]}],
    ["apply.metadata", {completed:["tags","translate"], translationReview:{revision:"translated"}}],
    ["discuss.zh_cn", {discussionIds:{zh_CN:83}, tutorialBindings:[{discussionId:83}]}]
  ]) await t.test(name, async t => {
    const { service, graph, job, config } = await dataFixture(t);
    let durable;
    let reads = 0;
    service.coordinator.jobs = { findOne: async () => { reads++; return structuredClone(durable); } };
    service.coordinator.saveGraph = async row => { durable.state = structuredClone(row.state); };
    service.executeActions = () => publishAuthoring(name, [], async finish => {
      await finish({}, async () => {
        durable = { state: { ...structuredClone(job.state), ...changes }, runToken:job.runToken, status:"running", problemId:77 };
      });
      throw Error("lost commit reply");
    });
    await assert.rejects(service.runCaptured(job, config, graph), /lost commit reply/);
    assert.equal(reads,1);
    assert.equal(job.problemId,77);
    for (const [key,value] of Object.entries(changes)) {
      assert.deepEqual(job.state[key],value);
      assert.deepEqual(durable.state[key],value);
    }
  });
});

test("a refused graph explanation or translation rotates just that answer on confirmed retry", async t => {
  const { dataFixture } = require("./ai-job-graph.fixture.cjs");
  const { GraphRun } = require("./graph/engine.ts");
  for (const reason of ["tutorial", "tutorial.translate", "combined length"])
    await t.test(reason, async t => {
      const oversized = reason === "combined length";
      const refusal = oversized ? "tutorial.translate" : reason;
      let translationPrompt;
      const { service, job, runner } = await dataFixture(t);
      const calls = [];
      const read = () => {
        const graph = new GraphRun(runner);
        return graph.run(() =>
          explainReference(
            "int main(){return 0;}",
            false,
            "en_US",
            "Addition",
            { scoring: { currentSubtasks: [] }, source: {} },
            null,
            async (role, prompt) =>
              JSON.parse(
                await graph.text(role, prompt, async () => {
                  calls.push(role);
                  const refused = role === refusal && calls.filter(c => c === role).length === 1;
                  if (role === "tutorial.translate") translationPrompt = prompt;
                  return JSON.stringify({
                    text:
                      oversized && (role === "tutorial" || refused)
                        ? "A".repeat(251000) + "\n<!-- REFERENCE SOLUTION -->"
                        : refused
                          ? "Missing the line"
                          : "Add.\n<!-- REFERENCE SOLUTION -->",
                    algorithm: "sum",
                    complexity: "constant"
                  });
                })
              )
          )
        );
      };
      await assert.rejects(read(), /INVALID_AI_TUTORIAL/);
      await assert.rejects(read(), /INVALID_AI_TUTORIAL/);
      const initial = refusal === "tutorial" ? ["tutorial"] : ["tutorial", "tutorial.translate"];
      assert.deepEqual(calls, initial);
      assert.equal(job.state.graphRejectedTurns[refusal], job.state.graphLinks["turn." + refusal].ref.id);
      if (oversized) assert.match(translationPrompt, /248\d{3}.*500000/);
      job.state = service.retryState({ ...job, status: "failed", error: "INVALID_AI_TUTORIAL" });
      assert((await read()).contents.en_US.includes("int main"));
      assert.deepEqual(calls, [
        ...initial,
        ...(refusal === "tutorial" ? ["tutorial", "tutorial.translate"] : ["tutorial.translate"])
      ]);
    });
});

test("tutorial-only preview and generation use the active installation's named files", async () => {
  const { AiWorkflowService } = require("./ai-workflow.service.ts");
  const { createHash } = require("node:crypto");
  const reference = "int main(){return 0;}";
  const sha256 = createHash("sha256").update(reference).digest("hex");
  const fileIo = {inputFilename:"add.in", outputFilename:"add.out"};
  const manifest = {id:randomUUID(),jobId:randomUUID(),digest:"dataset",judgeInfo:{fileIo},
    evidence:{referenceAgreement:{agreed:4,total:4}}};
  const service = Object.assign(Object.create(AiWorkflowService.prototype), {
    db:{manager:{findOneBy: async type => type.name === "AiTestdataManifestEntity" ? manifest : {uuid:randomUUID(), sha256, size:reference.length}}},
    publications: async () => new Map([[manifest.jobId,{publication:{state:"active"},reference:sha256}]]),
    files:{readObject:async()=>Buffer.from(reference)},
    roleModel:async (_role,_config,prompt) => {
      assert(prompt.includes("add.in") && prompt.includes("add.out"));
      return {text:"Add.\n<!-- REFERENCE SOLUTION -->", algorithm:"sum",complexity:"constant"};
    }
  });
  const snapshot = {statements:[{locale:"en_US"}],judgeInfo:{fileIo}};
  assert.equal(await service.availableReference(4,snapshot),true);
  assert.equal(await service.availableReference(4,{judgeInfo:{}}),false);
  const job = {id:randomUUID(),problemId:4,state:{}};
  const contents = await service.verifiedTutorial(job,{id:4},snapshot,{},"problem",{scoring:{currentSubtasks:[]},source:{}},fileIo);
  assert(contents.en_US.includes(reference));
  assert.equal(job.state.tutorialReference.manifestId,manifest.id);
});

for (const protocolType of ["Interaction", "Communication"]) {
  for (const selected of ["legacy", "graph"])
    test(selected + " site completes import for " + protocolType + " and publishes both tutorials", async t => {
      const { withSettings, parseAiEnvironment } = require("./configuration/site.ts");
      const { jobRoute } = require("./configuration/job.ts");
      const site = parseAiEnvironment({ LLMOJ_AI_ENGINE: selected });
      const result = await withSettings(site, async () => {
        const route = await jobRoute(undefined, { id: 1 }, "import", protocolType, true);
        assert.equal(route.work, "protocol");
        return authoring(t, "T8", route.engine, { protocolType });
      });
      assert.equal(result.discussions, 2);
      assert.equal(result.activations, 1);
    });
}

for (const engine of ["legacy", "graph"]) {
  test(engine + " completes a traditional import without spending on a tutorial with incomplete agreement", async t => {
    const result = await authoring(t, "T8", engine, { agreement: { agreed: 9, total: 10 } });
    assert.equal(result.activations, 1);
    assert.equal(result.discussions, 0);
  });
}

async function installedTutorial(t, engine, type, action = "import") {
  const { dataFixture, hash } = require("./ai-job-graph.fixture.cjs");
  const { withAiRuntime } = require("./ai-runtime.ts");
  const grader = type === "Communication";
  const code = grader ? "int encode(int x) {return x;}" : "int main(){return 0;}";
  const f = await dataFixture(t, {
    engine,
    program: (_name, prompt) => {
      assert.match(prompt, /passed the installed problem data without independent verification/);
      if (prompt.startsWith("Write")) assert(prompt.includes(code));
      return JSON.stringify({
        text: "The implementation follows the interface.\n<!-- REFERENCE SOLUTION -->",
        algorithm: "direct",
        complexity: "constant"
      });
    }
  });
  const { job, source, service, config, graph } = f;
  const problem = { id: job.problemId, type, isPublic: false };
  const evidence = { publication: { state: "active", activated: 10 }, reference: hash(code) };
  const manifest = {
    id: randomUUID(),
    jobId: job.id,
    digest: hash("data"),
    state: "approved",
    installed: true,
    evidence: { referenceAgreement: { agreed: 0, total: 0 } },
    judgeInfo: grader ? { grader: { filename: "grader.cpp" } } : {}
  };
  const manager = {
    findOneBy: async (entity, where) => {
      if (entity.name === "AiTestdataManifestEntity") return manifest;
      assert.equal(entity.name, "AiManifestFileEntity");
      assert.equal(where.manifestId, manifest.id);
      assert.equal(where.filename, "std.cpp");
      return { uuid: "installed", size: code.length, sha256: hash(code) };
    },
    update: async () => {}
  };
  service.db = { manager };
  service.publications = async () => new Map([[job.id, evidence]]);
  service.files = {
    readObject: async uuid => {
      assert.equal(uuid, "installed");
      return Buffer.from(code);
    }
  };
  const snapshot = { ...source, type, judgeInfo: manifest.judgeInfo };
  const actor = { id: job.ownerId };
  const documents = [];
  const rights = [];
  Object.assign(service.coordinator, {
    editable: async () => problem,
    assertEvidenceRead: async (_user, tx) => rights.push(!!tx),
    saveInTransaction: async () => {}
  });
  Object.assign(service.publisher, {
    snapshot: async () => snapshot,
    lockProblemCommit: async () => ({ problem, user: actor })
  });
  service.discussions = {
    userHasCreateDiscussionPermission: async () => true,
    createDiscussion: async (_actor, _title, content, _problem, after, before) => {
      await before(manager);
      const row = { id: documents.length + 1, content };
      await after(row, manager);
      documents.push(row);
      return row;
    }
  };
  job.action = action;
  Object.assign(job.input, { authoring: 1, metadataSteps: [], workflow: "default" });
  if (action === "import")
    Object.assign(job.state, { completed: ["import", "testdata"], testdataManifestId: manifest.id });
  const execute = () => service.executeActions(job, config);
  const run = () =>
    withAiRuntime({ ownerId: job.ownerId, claimResponse: async () => {}, admit: async () => {} }, () =>
      engine === "graph" ? graph.run(execute) : execute()
    );
  return { ...f, run, evidence, documents, code, rights };
}

for (const engine of ["legacy", "graph"]) {
  for (const type of ["Interaction", "Communication"]) {
    test(engine + " resumes an installed " + type + " import at its tutorial without rerunning data", async t => {
      const f = await installedTutorial(t, engine, type);
      await f.run();
      await f.run();
      assert.equal(f.calls.length, 2);
      assert.equal(f.checks.length, 0);
      assert.equal(f.documents.length, 2);
      assert(f.documents.every(d => d.content.includes(f.code)));
      assert.deepEqual(f.rights, [false, true, true]);
      const { tutorialViews } = require("./ai-tutorial-binding.ts");
      assert.deepEqual(
        tutorialViews(f.job.state, f.evidence).map(view => view.assurance),
        ["data-tested", "data-tested"]
      );
      f.evidence.reference = "changed";
      assert(tutorialViews(f.job.state, f.evidence).every(view => view.assurance === "superseded"));
    });
  }
  test(engine + " refuses a standalone tutorial without independent traditional agreement before spending", async t => {
    const f = await installedTutorial(t, engine, "Traditional", "tutorial");
    await assert.rejects(f.run(), /TUTORIAL_CORRECTION_UNAVAILABLE/);
    assert.equal(f.calls.length, 0);
    assert.equal(f.documents.length, 0);
  });
}

test("one fact revision is shared by both languages, preserves the accepted text and never copies the rejected proposal", async () => {
  const { activeTutorialFacts } = require("./ai-tutorial-facts.ts");
  const facts = activeTutorialFacts(
    { subtasks: [{ scoringType: "Sum", points: 100, testcases: [{}, {}] }] },
    "active",
    {}
  );
  for (const failures of [[1], [2], [1, 2], [1, 3]]) {
    const roles = [],
      issues = [];
    const source = "int main(){return 0;}";
    const result = explainReference(
      source,
      false,
      "zh_CN",
      "",
      facts,
      null,
      async (role, prompt) => {
        roles.push(role);
        assert(!prompt.includes("rejected draft"));
        if (role === "tutorial.translate") assert(prompt.includes("已通过的解释"));
        return {
          text:
            (failures.includes(roles.length)
              ? "rejected draft. Subtask 1 is worth 92 points."
              : role === "tutorial"
                ? "已通过的解释"
                : "Accepted explanation.") + "\n<!-- REFERENCE SOLUTION -->",
          algorithm: "test",
          complexity: "constant"
        };
      },
      false,
      { revision: true, failed: issue => issues.push(issue) }
    );
    if (failures.length === 1) {
      const { contents } = await result;
      assert.equal(roles.length, 3);
      for (const text of Object.values(contents)) {
        assert(text.includes(source));
        assert(text.includes("| 1 | 100 | 2 |"));
      }
      assert.equal(issues.length, 0);
    } else {
      await assert.rejects(result, /SCORING_CONTRACT_CONTRADICTION/);
      assert.deepEqual(issues, [
        { locale: failures[1] === 2 ? "zh_CN" : "en_US", group: 1, reason: "SCORING_CONTRACT_CONTRADICTION" }
      ]);
      assert.equal(roles.length, failures[1]);
    }
  }
});
