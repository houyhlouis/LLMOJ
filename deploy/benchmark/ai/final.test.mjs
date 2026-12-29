import assert from "node:assert/strict";
import { test } from "node:test";
import { createRequire } from "node:module";
import { plan, part, table, minimumParts, partTiming, project } from "./final.mjs";
import { digest, settingsFor } from "./arms.mjs";
import { answerFor, responder } from "./provider.mjs";
import { problems } from "./fixtures/index.mjs";
import { bankCounts } from "./evaluate.mjs";
import { beginGoal, finishGoal } from "./goals.mjs";
const require = createRequire(import.meta.url);
require("../../../apps/backend/src/ai/ai-runner-contract.fixture.cjs");
const { batchProposal } = require("../../../apps/backend/src/ai/verification/batch.ts");
const { examples, labelQuestions } = require("../../../apps/backend/src/ai/verification/examples.ts");

test("the principal comparison includes all traditional problems with five pairs per timing and bounded independent parts", () => {
  const all = plan();
  assert.equal(new Set(all.map(x => x.problem)).size, 12);
  assert.deepEqual(new Set(all.map(x => x.track)), new Set(["T2", "T4", "T5", "T6", "T7", "T8"]));
  assert(all.some(r => r.category === "protocol") && all.some(r => r.category === "checker"));
  for (const p of problems.filter(p => p.type === "Traditional"))
    for (const timing of ["realistic", "fast"])
      for (const arm of ["B0", "defaults", "agent"])
        assert.equal(
          all.filter(x => x.principal && x.problem === p.id && x.timing === timing && x.arm === arm).length,
          5
        );
  assert.equal(all.length, 488);
  assert.equal(minimumParts, 120);
  const defaults = Array.from({ length: minimumParts }, (_, i) => part(i + 1 + "/" + minimumParts));
  assert.deepEqual(defaults.flat(), all);
  assert(defaults.every(p => p.length * partTiming(p.length).force < 45 * 60 * 1000));
  const n = Math.ceil(all.length / 4);
  const pieces = Array.from({ length: n }, (_, i) => part(i + 1 + "/" + n));
  assert.deepEqual(pieces.flat(), all);
  assert(pieces.every(p => p.length <= 4));
  assert.throws(() => part("1/1"));
  assert.equal(settingsFor("agent", {}).LLMOJ_AI_AGENT_ENABLED, "1");
  assert.deepEqual(settingsFor("defaults", {}), {});
});

test("joining parts keeps failed jobs, missing usage, ratios and distinct problem clusters", () => {
  const selected = plan().filter(
    x =>
      x.principal && ["ledger", "pairs"].includes(x.problem) && x.timing === "fast" && ["B0", "agent"].includes(x.arm)
  );
  const rows = selected.map(x => ({
    ...x,
    plan: table([]).plan,
    verified: true,
    latency: x.arm === "B0" ? 100 : 50,
    cost: 1,
    automatic: 1
  }));
  const failed = rows.find(x => x.arm === "agent");
  Object.assign(failed, { verified: false, automatic: 0 });
  const report = table(rows);
  assert.equal(report.failed, 1);
  const latency = report.table.find(x => x.metric === "Traditional official data");
  assert.equal(latency.attempts, 10);
  assert.equal(latency.measured, 9);
  assert.equal(latency.failed, 1);
  assert.equal(latency.pairedMedianRatio, 0.5);
  assert.deepEqual(latency.paired95, [0.5, 0.5]);
  assert.equal(report.table.find(x => x.metric === "Cost per verified job").value, 1.11111);
  assert.equal(report.table.find(x => x.metric === "Total provider tokens").value, "not measured");
  assert.throws(() => table([...rows, failed]));
  assert.throws(() => table([{ ...failed, problem: "foreign" }]));
});

test("a critical compile error stays unknown and skipped cells do not become passes", () => {
  const result = bankCounts(
    [
      { kind: "wrong", critical: true, rejected: null, evaluated: 0 },
      { kind: "wrong", critical: true, rejected: true, evaluated: 1 },
      { kind: "correct", rejected: false, evaluated: 4 }
    ],
    4
  );
  assert.equal(result.critical, 2);
  assert.equal(result.criticalDetected, 1);
  assert.equal(result.evaluated, 1);
  assert.equal(result.unknownCells, 7);
  assert.equal(result.unknown, 1);
});

test("agent scripting covers every traditional pilot with bounded public-only proposals, a one-file fix and byte charges", () => {
  for (const fixture of problems.filter(p => p.type === "Traditional")) {
    const provider = responder({ fixture, failures: ["broken"] });
    const send = (name, extra = "") => {
      const messages = [
        { role: "system", content: "Verification proposal " + name + "." },
        {
          role: "user",
          content: JSON.stringify({
            role: name === "solution" ? "solver" : "verifier",
            workspaceHead: "b".repeat(64),
            goal: "data"
          })
        }
      ];
      if (extra) messages.push({ role: "user", content: extra });
      const { status, data } = provider.request("POST", "/chat/completions", { messages });
      assert.equal(status, 200, fixture.id);
      const reply = data.choices[0].message.content;
      assert.equal(provider.log.at(-1).input, Math.ceil(Buffer.byteLength(JSON.stringify({ messages })) / 4));
      assert.equal(provider.log.at(-1).visibleOutput, Math.ceil(Buffer.byteLength(reply) / 4));
      return batchProposal.parse(JSON.parse(reply).args);
    };
    const main = send("solution");
    assert.match(main.files.find(f => f.name === "make").code, /missing_symbol/);
    const edit = send("solution", JSON.stringify({ replaceOnly: "make" }));
    assert.deepEqual(
      edit.files.map(f => f.name),
      ["make"]
    );
    assert.match(edit.files[0].code, /registerGen/);
    const oracle = send("oracle");
    if (fixture.id === "ledger") {
      const repaired = send(
        "oracle",
        JSON.stringify({
          replaceOnly: "quality-challenge-0",
          obligations: { repair: ["challenge"], reason: "missing-small-pass" }
        })
      );
      assert.deepEqual(
        repaired.files.map(f => f.name),
        ["quality-challenge-0"]
      );
      assert.match(repaired.files[0].code, /i\+=2/);
      assert.notEqual(repaired.files[0].code, fixture.wrong[0].source);
    }
    assert(!oracle.files.some(f => f.code === fixture.programs.std));
    const alt = send(
      "alternative",
      JSON.stringify({
        classify: labelQuestions(
          oracle.cases,
          { goal: "data" },
          main.subtasks.length === 1 ? fixture.samples[0]?.inputData : undefined
        ).map(x => x.question)
      })
    );
    assert.equal(alt.files[0].code, fixture.programs.alternative);
    const controls = examples({
      choice: { goal: "data" },
      scope: fixture.programs.checker
        ? { checkerCode: fixture.programs.checker }
        : { checker: { type: "tokens", caseSensitive: true } },
      subtasks: main.subtasks.map(t => t.id),
      samples: fixture.samples,
      independent: oracle.cases,
      alternative: fixture.programs.alternative,
      labels: alt.labels,
      std: fixture.programs.std,
      oracle: fixture.programs.oracle
    });
    assert.equal(controls.controlCases.length, main.subtasks.length);
  }
});

test("the start request contains no labels and approval needs the private report and candidate digest", async () => {
  let posted;
  const reading = ["auth/getSessionInfo", "ai/v2/jobs/id/verification-report", "ai/v2/jobs/id/review"];
  const api = async (key, value, { method = "POST" } = {}) => {
    assert.equal(method, reading.includes(key) ? "GET" : "POST", key);
    if (key === "auth/getSessionInfo") return { userMeta: { id: 1 } };
    if (key === "problem/getProblem") return { statementRevision: "pinned" };
    if (key === "ai/v2/estimate") return { scopeDigest: "pin", goal: "strengthen", engine: "hybrid" };
    if (key === "ai/v2/jobs") {
      posted = value;
      return { id: "id" };
    }
    if (key.endsWith("/verification-report")) return { report: { state: "pass", targets: [{ kills: 1 }] } };
    if (key.endsWith("/review")) return { candidate: { state: "pending", digest: digest("manifest") } };
    if (key.endsWith("/approve")) {
      assert.equal(value.digest, digest("manifest"));
      return { candidate: { state: "approved" } };
    }
    assert.fail(key);
  };
  const id = await beginGoal(api, { problemId: 1, count: 10 }, { track: "T6" });
  assert.equal(posted.goal, "strengthen");
  assert(!("controls" in posted));
  await finishGoal(api, {}, { id }, { track: "T6" }, {});
});

test("T2 counts only charges through the same verified solution milestone", async () => {
  const { testedSolution, solutionMetrics } = await import("./run.mjs");
  const { project } = await import("./final.mjs");
  const log = [20, 80].map((startMs, i) => ({
    startMs,
    elapsedMs: 2,
    operation: "generate",
    generation: i + 1,
    input: 4,
    output: 6,
    cachedInput: 0,
    cacheWrites: 0,
    status: 200
  }));
  const solutionScope = testedSolution(10, 40, log, "responses");
  const result = solutionMetrics({ elapsedMs: 90, verified: false, tokens: 20, generations: 2, solutionScope });
  assert.equal(result.elapsedMs, 30);
  assert.equal(result.tokens, 10);
  assert.equal(result.workflowTotals.elapsedMs, 90);
  assert.equal(result.verified, true);
  assert.equal(solutionMetrics({ elapsedMs: 90, verified: true }).verified, null);
  for (const arm of ["agent", "B0", "defaults"]) {
    const item = { arm, track: "T2" };
    const row = project(item, { solutionScope, verified: false, elapsedMs: 90, tokens: 20, generations: 2 });
    assert.equal(row.tested, 30);
    assert.equal(row.latency, 30);
    assert.equal(row.tokens, 10);
    assert.equal(row.calls, 1);
    assert.equal(row.verified, true);
    for (const referenceRun of [
      { verdict: "WrongAnswer", score: 0 },
      { verdict: "Accepted", score: 80 },
      ...["RuntimeError", "TimeLimitExceeded", "MemoryLimitExceeded", "PartiallyCorrect"].map(verdict => ({ verdict }))
    ]) {
      const failed = solutionMetrics({ solutionScope, quality: { referenceRun }, verified: false });
      assert.equal(failed.verified, false);
      assert.equal(failed.elapsedMs, null);
      const refused = project(item, failed);
      assert.equal(refused.verified, false);
      assert.equal(refused.tested, null);
      assert.equal(refused.automatic, 0);
      assert.equal(refused.calls, 1);
      assert.equal(refused.failure, "VERIFICATION_FAILED");
      assert.equal(project(item, { quality: { referenceRun } }).verified, false);
    }
    for (const referenceRun of [
      ...["SystemError", "JudgementFailed", "Canceled", "Cancelled", "CompilationError", "Unknown"].map(verdict => ({
        verdict
      })),
      { verdict: "WrongAnswer", statuses: ["JudgementFailed"] },
      { verdict: "TimeLimitExceeded", helperFailure: true },
      { verdict: "Accepted", score: 100, helperFailure: true }
    ]) {
      const unknown = project(item, { solutionScope, quality: { referenceRun } });
      assert.equal(unknown.reference, "inconclusive");
      assert.equal(unknown.invalidReference, null);
      assert.equal(unknown.verified, null);
      assert.equal(unknown.tested, null);
      assert.equal(unknown.failure, "GRADING_INCONCLUSIVE");
    }
    const missing = project(item, { verified: true, tokens: 20, elapsedMs: 90 });
    assert.equal(missing.verified, null);
    assert.equal(missing.cost, null);
    assert.equal(missing.latency, null);
  }
});

test("protocol agent pilot uses the same public fixtures for a separate simulator and the solution", async () => {
  const { declaration, authoringFixture, submittedSource } = await import("./protocol.mjs");
  const { protocolEstimate } = require("../../../apps/backend/src/ai/protocol/schema.ts");
  const { proposal } = require("../../../apps/backend/src/ai/protocol/tools.ts");
  for (const fixture of problems.filter(p => p.type !== "Traditional")) {
    const primary = authoringFixture(fixture);
    const role = fixture.type === "Interaction" ? "interactor" : "manager";
    for (const track of ["T2", "T4"]) {
      assert(plan().some(p => p.arm === "agent" && p.track === track && p.problem === fixture.id));
      const goal = track === "T2" ? "solve" : "data";
      const protocol = declaration(fixture);
      protocolEstimate.parse({ goal, problemId: 1, expectedOwnerId: 1, expectedRevision: "1", protocol });
      const provider = responder({ fixture });
      const ask = (by, extra = "") => {
        const messages = [
          { role: "system", content: "Protocol goal " + goal + ". " + extra },
          { role: "user", content: JSON.stringify({ goal, role: by, workspaceHead: "f".repeat(64) }) }
        ];
        const result = provider.request("POST", "/chat/completions", { messages });
        assert.equal(result.status, 200);
        return proposal.parse(JSON.parse(result.data.choices[0].message.content).args);
      };
      const solver = ask("solver");
      const simulator = ask("verifier", "Independently implement a second simulator");
      assert.equal(solver.files[0].code, submittedSource(fixture));
      assert.equal(simulator.files[0].name, role);
      assert.notEqual(simulator.files[0].code, primary.programs[role]);
      for (const code of [primary.programs[role], simulator.files[0].code]) {
        const wait = Number(code.match(/poll\(&\w+,1,(\d+)\)/)?.[1]);
        assert(wait > fixture.judgeInfo.timeLimit);
        assert(wait * 0.4 < fixture.judgeInfo.timeLimit);
      }
      assert(!JSON.stringify(simulator).includes(fixture.programs.std));
      if (goal === "data") {
        const make = solver.files.find(f => f.name === "make").code;
        assert.match(make, /registerGen/);
        if (fixture.type === "Interaction")
          assert.equal(make, answerFor(fixture, "Generate ONLY make.cpp private 64-character case value").value);
        assert(simulator.controls.length);
        if (fixture.id === "relay") assert(!solver.files.find(f => f.name === "make").code.includes("32767\\n"));
      }
    }
  }
});

test("the comparison counts physical compilers on every arm and separates missing from inconclusive grading", async () => {
  const { project } = await import("./final.mjs");
  for (const item of plan()) {
    const declared = project(item, {
      physical: { compilers: 7 },
      freshBuilds: 123,
      solutionScope: { compilers: 3, elapsedMs: 10 }
    });
    assert.equal(declared.compiles, item.track === "T2" ? 3 : 7);
    if (item.track === "T2") {
      assert.equal(declared.workflowCompiles, 7);
      assert.equal(project(item, { physical: { compilers: 7 } }).compiles, null);
    }
    assert.equal(project(item, { freshBuilds: 123 }).compiles, null);
  }
  const rows = plan()
    .filter(i => i.track === "T2" && i.arm === "agent" && i.timing === "fast" && i.category !== "protocol")
    .map((item, i) =>
      project(item, {
        solutionScope: { elapsedMs: 4 },
        quality: { referenceRun: i ? { verdict: "SystemError" } : null }
      })
    );
  const result = table(rows).table.find(row => row.metric === "Tested solution");
  assert.equal(result.failed, 0);
  assert.equal(result.unmeasured, rows.length);
  assert.equal(result.gradingInconclusive, rows.length - 1);
  assert.equal(result.gradingMissing, 1);
});

test("full authoring latency uses verified T8 attempts of both timings and both problems", () => {
  const full = plan().filter(t => t.track === "T8");
  assert.equal(full.length, 12);
  for (const timing of ["fast", "realistic"])
    for (const problem of ["weave", "transit"])
      assert.deepEqual(
        full
          .filter(t => t.problem === problem && t.timing === timing && t.repetition === 1)
          .map(t => t.arm)
          .sort(),
        ["B0", "defaults", "graph"]
      );
  const rows = full.map(item => {
    const pass = item.arm !== "graph" || item.problem !== "transit";
    return project(item, {
      verified: pass,
      completed: true,
      elapsedMs: item.arm === "B0" ? 100 : pass ? 55 : 1,
      ...(!pass && { quality: { referenceRun: null } })
    });
  });
  const data = table(rows).table.filter(x => x.metric === "Full authoring latency");
  assert.equal(data.length, 4);
  for (const row of data) {
    assert.equal(row.track, "T8");
    assert.equal(row.target, "≤55%");
    assert.equal(row.attempts, 2);
    assert.equal(row.measured, row.arm === "graph" ? 1 : 2);
    assert.equal(row.failed, row.arm === "graph" ? 1 : 0);
    assert.equal(row.ratio, 0.55);
    assert.equal(row.value, 55);
  }
});
