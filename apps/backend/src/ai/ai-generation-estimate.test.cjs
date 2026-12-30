const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const path = require("node:path");
const { test } = require("node:test");
const { load, workflow } = require("../../../../deploy/benchmark/ai/offline.cjs");
const api = load(path.resolve(__dirname, "../../../.."));
const { AiError } = require("./ai.types.ts");
const { aiImportPreflight } = require("./ai-import-preflight.ts");
const { AI_ACTIONS } = require("./ai.entity.ts");

function checkDispatches(estimate, announced, roles, extras) {
  const counts = new Map(estimate.contingencies.map(item => [item.step, item.max]));
  let ordinary = 0;
  let contracts = 0;
  const used = new Map();
  for (const role of roles) {
    assert(announced.includes(role), "Unannounced model step " + role);
    const refresh = role === "testdata.contract" && contracts++ > 0;
    if (!extras.has(role) && !refresh) ordinary++;
    else used.set(role, (used.get(role) || 0) + 1);
  }
  const detail = JSON.stringify({ estimate, roles });
  for (const [role, n] of used) assert(n <= counts.get(role), role + " " + detail);
  assert(ordinary >= estimate.ordinary.min && ordinary <= estimate.ordinary.max, detail);
  assert(roles.length - ordinary <= estimate.contingent.max, detail);
  assert(roles.length <= estimate.maximum, detail);
  assert.equal(estimate.min, estimate.ordinary.min);
  assert.equal(estimate.max, estimate.maximum);
  assert.equal(estimate.contingent.min, 0);
}

const compileAndRunOptions = { compiler: "g++", std: "c++17", O: "2", m: "64" };
const interactive = {
  version: 1,
  mode: "interactive_stdio",
  lifetime: "single_session",
  interface: { headers: [], functions: [] },
  roles: [{ name: "contestant", permittedInformation: ["visible replies"] }],
  framing: "Flush each complete query.",
  scoring: { scope: "case", reduction: "binary", metric: "accepted" }
};
const communication = {
  ...interactive,
  mode: "sequential_communication",
  lifetime: "two_fresh_processes",
  roles: [...interactive.roles, { name: "receiver", permittedInformation: ["one encoded message"] }],
  interface: {
    headers: [{ name: "public.h", identity: "one" }],
    functions: [{ name: "Encode", signature: "int Encode(int n)", owner: "contestant", role: "contestant" }]
  }
};

function forceRepairs(svc, total) {
  let failed = 0;
  const run = svc.runSandbox;
  const rows = new Map();
  svc.keptFailure = async (_job, id) => rows.get(id);
  svc.testKeptFailure = async () => "passed";
  svc.runSandbox = async (job, request, progress) => {
    if (request.operation || failed >= total) return run(job, request, progress);
    const role = ["quality-alt-0", "quality-oracle", "quality-small-make"][failed++];
    const error = new AiError("SANDBOX_GENERATION_FAILED");
    error.failure = {
      kind: "compile_error",
      fatal: true,
      phase: "compile-" + role,
      role,
      artifacts: [],
      summary: "compile"
    };
    error.observationId = randomUUID();
    rows.set(error.observationId, { id: error.observationId, observation: error.failure });
    throw error;
  };
}

async function record(options) {
  const action = options.action || "import";
  const create = action === "import";
  const type = options.type || "Traditional";
  const mode = options.mode || "default";
  const extras = new Set([
    "testdata.field-repair",
    "testdata.compiler-fix",
    "testdata.repair",
    "source.review",
    "import.file-io",
    "testdata.checker"
  ]);
  if (create ? mode !== "qualify_first" : type === "Traditional") extras.add("testdata.std");
  const role = options.retryFrom === "repair" ? "std" : undefined;
  if (role) extras.delete("testdata.compiler-fix");
  if (options.retryFrom) extras.delete("testdata.std");
  let preflight, preview, final;
  const result = await workflow(api, { ...options, create }, async fixture => {
    const { svc, source, job, config, problem, plan, responses, stop, quality, code, calls } = fixture;
    const extracted = responses[0][1];
    config.llm.apiKey = randomUUID();
    config.modelPolicies = {
      metadata: { model: "metadata" },
      compiler_fix: { model: "compiler" },
      schema_repair: { model: "editor" }
    };
    config.sourcePolicy = options.search || "off";
    if (options.search && !options.missingSearch) config.search.apiKey = randomUUID();
    Object.assign(job, { action, status: "failed", step: "queued", error: "INTERRUPTED" });
    job.input.workflow = mode;
    source.type = problem.type = extracted.problemType = type;
    if (options.explicit) job.input.problemType = type;
    if (options.image) job.input.image = "data:image/png;base64,YQ==";
    if (options.markdown) job.input.markdown = options.markdown;
    if (options.fixedRating) problem.originalProblem = "https://codeforces.com/problemset/problem/4/A";
    if (options.bilingual) source.statements = api.snapshot("bilingual").statements;
    if (options.policyOff) job.input.features.prompts = 0;
    if (options.field) quality.targets[0].kind = "wrong or slow";
    if (options.repair) forceRepairs(svc, options.repair);
    if (options.checkerSetting) source.judgeInfo.checker = options.checkerSetting;
    if (type !== "Traditional") {
      plan.protocolInputFormat = "One hidden integer";
      plan.protocolDescription = "Flush after every value";
      if (type === "Communication") {
        extracted.communicationMode = options.grader ? "grader" : "run-twice";
        if (options.explicit) job.input.communicationMode = extracted.communicationMode;
        if (options.grader) plan.publicInterface = "int Encode(int n);";
      }
    }
    if (options.helper) {
      const role = type === "Interaction" ? "interactor" : "manager";
      source.judgeInfo[role] = {
        filename: role + ".cpp",
        language: "cpp",
        compileAndRunOptions,
        interface: role === "manager" ? "run-twice" : "stdio"
      };
      if (options.grader) source.judgeInfo.grader = { filename: "grader.cpp" };
    }
    if (options.helper || options.checkerSetting?.type === "custom")
      svc.readExistingAiHelpers = async () =>
        options.helper
          ? {
              [type === "Interaction" ? "interactorCode" : "managerCode"]: code,
              ...(options.grader ? { graderCode: code, extraSourceFiles: { "public.h": "int Encode(int n);" } } : {})
            }
          : { checkerCode: code };
    const original = "https://qoj.ac/problem/19013";
    const core = "Read exactly two signed integers and output the exact integer sum of both inputs.";
    const limits = "Each operand is between minus one billion and one billion inclusive.";
    svc.references = async () =>
      JSON.stringify({ results: [{ url: original, title: "Combining signed values", content: core + " " + limits }] });
    if (options.saved) {
      job.state = { ...structuredClone(options.saved), completed: [] };
      job.step = "testdata.validate-samples";
      job.error = "sample mismatch";
      if (role || options.retryFrom === "regenerate") {
        const failure = { kind: "compile_error", role: "std", phase: "compile-std", artifacts: [] };
        const observationId = randomUUID();
        job.error = "AI_REPAIR_REVIEW_REQUIRED";
        job.state.repair.review = { roles: ["std"], kind: failure.kind, observationId };
        svc.keptFailure = async () => ({ id: observationId, observation: failure });
        svc.testKeptFailure = async () => "passed";
      }
    }
    const snapshot = create ? undefined : await svc.snapshot(problem);
    const before = structuredClone(job);
    if (create) preflight = aiImportPreflight({ ...job.input, action }, config);
    preview = svc.previewRetryState(job, options.retryFrom, role, snapshot, config);
    assert.deepEqual(job, before);
    assert.equal(calls.length, 0);
    // Preserve the real admission, compilation, qualification and generation loop. Stop at storage.
    const data = svc.testdata;
    svc.testdata = async (...args) => assert.rejects(data(...args), error => error === stop);
    svc.acknowledgeRuns = async () => {};
    let fixes = 0;
    let review = 0;
    return {
      execute: async () => {
        job.state = svc.retryState(job, options.retryFrom, role);
        await svc.execute(job);
        final = job.state;
      },
      reply: (role, prompt, selected) => {
        const announced = preflight?.phases.find(step => step.action === role);
        if (announced) assert.equal(announced.model, selected.model);
        switch (role) {
          case "testdata.contract":
            return type === "Interaction" ? interactive : communication;
          case "import.file-io":
            return { kind: "unspecified", evidence: "" };
          case "source.review":
            if (options.fullSearch && ++review < 3)
              return { candidates: [], queries: ["distinct sum query " + review] };
            if (prompt.startsWith("Independently verify"))
              return {
                sameProblem: true,
                pageType: "problem",
                originalTitle: "Combining signed values",
                matches: [
                  { aspect: "core", quote: core },
                  { aspect: "constraints", quote: limits }
                ],
                contradictions: [],
                reason: "Both signed bounds and the addition rule agree."
              };
            return { candidates: [{ url: original, title: "Combining signed values" }], queries: [] };
          case "testdata.grader":
            return {
              graderCode: code,
              extraSourceFiles: [{ filename: "public.h", code: "int Encode(int n);" }]
            };
          case "testdata.std":
            return options.grader ? '#include "public.h"\nint Encode(int n) { return n; }' : code;
          case "testdata.field-repair":
            return {
              hash: job.state.planProposal.hash,
              replacements: [{ path: "targets[0].kind", value: "wrong" }]
            };
          case "testdata.compiler-fix":
            return "int main(){return " + ++fixes + ";}";
        }
      }
    };
  });
  const roles = result.calls.map(row => row.role);
  if (preflight)
    checkDispatches(
      preflight.estimatedGenerations,
      preflight.phases.map(p => p.action),
      roles,
      extras
    );
  checkDispatches(
    preview.newGenerations,
    preview.repeats.map(r => r.step),
    roles,
    extras
  );
  return { roles, preflight, preview, final };
}

for (const action of AI_ACTIONS) {
  for (const mode of ["default", "qualify_first", "metadata_only"]) {
    test("logical model dispatches match the retry and import estimates for " + action + " / " + mode, async () => {
      const { roles } = await record({ action, mode, one: true, tutorial: true });
      if (mode === "metadata_only") assert(!roles.some(role => role.startsWith("testdata.")));
      if (action === "all" && mode === "qualify_first") assert.equal(roles[0], "testdata.plan");
    });
  }
}

test("the four-target text import with a custom checker reaches eighteen before repairs", async () => {
  const { roles, preflight } = await record({ four: true, checker: true, explicit: true });
  assert.equal(roles.length, 18);
  assert.equal(roles.filter(role => role === "testdata.challenge").length, 4);
  assert(roles.includes("testdata.checker") && roles.includes("testdata.std"));
  assert.deepEqual(preflight.estimatedGenerations.ordinary, { min: 12, max: 16 });
  assert.equal(preflight.estimatedGenerations.maximum, 22);
});

test("one field repair and the full automatic program repair budget fit a single attempt", async () => {
  const { roles, preflight, final } = await record({ four: true, checker: true, field: true, repair: 3 });
  assert.equal(final.repair.automatic, 3);
  assert.equal(roles.filter(role => role === "testdata.compiler-fix").length, 3);
  assert.equal(roles.length, 22);
  assert.equal(roles.length, preflight.estimatedGenerations.maximum);
});

for (const type of ["Interaction", "Communication"]) {
  for (const grader of type === "Interaction" ? [false] : [false, true]) {
    const helper = type === "Interaction" ? "testdata.interactor" : "testdata.manager";
    test("automatic protocol detection and retained helpers for " + type + (grader ? " with grader" : ""), async () => {
      const detected = await record({ type, grader, image: true });
      assert(detected.roles.includes("testdata.contract"));
      const phases = detected.preflight.phases.map(step => step.action);
      assert(phases.indexOf("testdata.contract") < phases.indexOf("testdata.plan"));
      assert(phases.indexOf(helper) < phases.indexOf("testdata.std"));
      assert(detected.roles.includes(helper));
      assert.equal(detected.roles.includes("testdata.grader"), grader);
      assert(!detected.roles.includes("testdata.checker") && !detected.roles.includes("import.file-io"));
      const kept = await record({ action: "testdata", type, grader, helper: true });
      assert(!kept.roles.includes(helper) && !kept.roles.includes("testdata.grader"));
      assert(kept.preview.reuses.some(item => item.step === helper));
      const explicit = await record({ type, grader, explicit: true, mode: "qualify_first" });
      assert(!explicit.preflight.phases.some(item => item.action === "testdata.quality-plan"));
    });
  }
}

test("configured helpers, ratings and translated text are reused", async () => {
  for (const checkerSetting of [
    { type: "tokens", caseSensitive: true },
    { type: "custom", language: "cpp", compileAndRunOptions, filename: "author.cpp", interface: "testlib" }
  ]) {
    const { roles } = await record({
      action: "all",
      checker: true,
      checkerSetting,
      bilingual: true,
      fixedRating: true
    });
    for (const step of ["testdata.checker", "difficulty", "translate"]) assert(!roles.includes(step), step);
  }
});

test("verified provenance, optional search, missing search and image evidence select only announced steps", async () => {
  for (const search of ["required", "optional"]) {
    const { roles } = await record({ search, image: true, mode: "qualify_first" });
    assert(roles.includes("source.review") && roles.includes("import.file-io"));
    assert.equal(roles.indexOf("source.review") < roles.indexOf("testdata.plan"), search === "required");
  }
  const missing = await record({ image: true, markdown: "File IO: stdio", search: "optional", missingSearch: true });
  assert(!missing.roles.includes("source.review") && !missing.roles.includes("import.file-io"));
  assert(!missing.preflight.phases.some(p => p.action === "import.file-io"));
  const required = await record({ action: "testdata", search: "required" });
  assert.equal(required.roles[0], "source.review");
});

test("legacy protocol prompts refresh the contract after the translated statement changes", async () => {
  const { roles, preview } = await record({ type: "Interaction", policyOff: true });
  assert.equal(roles.filter(role => role === "testdata.contract").length, 2);
  assert(preview.newGenerations.contingencies.some(step => step.step === "testdata.contract" && step.max === 1));
});

test("a full source review budget and image check can accompany all traditional contingencies", async () => {
  const { roles, preflight } = await record({
    search: "required",
    fullSearch: true,
    image: true,
    checker: true,
    four: true,
    field: true,
    repair: 3
  });
  assert.equal(roles.filter(role => role === "source.review").length, 4);
  assert.equal(roles.length, 27);
  assert.equal(preflight.estimatedGenerations.maximum, roles.length);
});

test("real retries recompile retained programs and spend only on newly selected work", async () => {
  const { final: saved } = await record({ action: "testdata" });
  for (const retryFrom of ["validate-samples", "std", "repair", "regenerate"]) {
    const { roles, preview, final } = await record({ action: "testdata", retryFrom, saved });
    if (retryFrom === "validate-samples") assert.deepEqual(roles, []);
    if (retryFrom === "repair") {
      assert.deepEqual(roles, ["testdata.compiler-fix"]);
      assert.equal(final.repair.revisions.at(-1).by, "owner");
      assert.equal(final.repair.revisions.at(-1).role, "std");
      assert.equal(preview.newGenerations.ordinary.min, 1);
    }
    if (retryFrom === "std") assert(roles.includes("testdata.std"));
    if (retryFrom === "regenerate") assert(roles.includes("testdata.quality-plan"));
    assert(!roles.includes("testdata.plan"));
  }
});
