import assert from "node:assert/strict";
import { test } from "node:test";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { problems, problem } from "./fixtures/index.mjs";
import { frames, responder, answerFor } from "./provider.mjs";
import { statementOf } from "./site.mjs";

const require = createRequire(new URL("../../../apps/backend/src/ai/ai-prompt-replay.fixture.cjs", import.meta.url));
const { services } = require("./ai-prompt-replay.fixture.cjs");
const { aiJobFeatures } = require("./ai-job-options.ts");
const { AI_RUNNER_CAPABILITIES } = require("@libreoj/judge-protocol");
const { qualityPlanSchema } = require("./ai-plan-definition.ts");
const { structuredOutputBody } = require("./ai-model-dispatch.ts");
const provider = require("./ai-provider.ts");
const fixture = problem("ledger");
const endpoints = { chat: "/chat/completions", responses: "/responses", anthropic: "/messages" };

function request(adapter, prompt) {
  if (adapter === "responses") return { input: [{ role: "user", content: [{ type: "input_text", text: prompt }] }] };
  return { messages: [{ role: "user", content: adapter === "chat" ? prompt : [{ type: "text", text: prompt }] }] };
}

test("every pilot problem drives the production quality prompts and task contract up to final judge dispatch", async () => {
  const previous = process.env.HYHOJ_AI_STATE_DIR;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-provider-"));
  process.env.HYHOJ_AI_STATE_DIR = root;
  const saved = provider.generateText;
  try {
    for (const fixture of problems) {
      const script = responder({ fixture });
      const svc = services();
      const snapshot = {
        id: 1,
        type: fixture.type,
        samples: fixture.samples,
        statements: statementOf(fixture).localizedContents,
        // Exercise ordinary private problem defaults without the benchmark draft initializer.
        submittable: true,
        judgeInfo: { ...fixture.judgeInfo, subtasks: null }
      };
      const job = {
        id: randomUUID(),
        ownerId: 1,
        runToken: randomUUID(),
        input: { count: 10, features: aiJobFeatures({}) },
        state: { completed: [], communicationMode: fixture.communicationMode },
        progress: 0
      };
      const manager = {
        findOneBy: async () => null,
        insert: async () => {},
        update: async () => ({ affected: 1 }),
        exists: async () => false
      };
      svc.services.workflow.db.transaction = async (_, work) => work(manager);
      svc.assertJob = async () => ({ id: 1 });
      delete svc.services.workflow.ensureTaskContract;
      svc.execution = { availableCapabilities: async () => [AI_RUNNER_CAPABILITIES], mode: () => "local" };
      svc.checkpoint = async (job, step, progress) => Object.assign(job, { step, progress });
      svc.prepareSampleFiles = async () => ({ files: [], directory: null });
      let final;
      svc.runGenerationSandbox = async (_job, _config, _problem, _snapshot, body) => {
        final = body;
        throw new Error("DISPATCH_RECORDED");
      };
      provider.generateText = async (_config, _system, prompt) => {
        const result = script.request("POST", endpoints.chat, request("chat", prompt));
        assert.equal(result.status, 200, fixture.id + " " + result.data?.error?.code);
        return result.data.choices[0].message.content;
      };
      const config = { llm: { type: "chat", structuredOutput: "json_schema" } };
      const target = { id: 1, type: fixture.type };
      await svc.ensureTaskContract(job, config, target, snapshot);
      await assert.rejects(svc.testdata(job, { id: 1 }, target, config, snapshot, 0, 100), /DISPATCH_RECORDED/);
      assert.match(job.state.allocationBaseline, /^[a-f0-9]{64}$/);
      assert.equal(job.state.allocationReview, undefined);
      assert.match(final.makeCode, /registerGen/);
      assert.doesNotMatch(final.makeCode, /random_device/);
      assert.equal(final.stdCode, fixture.programs.std.trim(), fixture.id);
      if (fixture.type === "Traditional") {
        assert.deepEqual(
          final.quality.challenges.map(c => c.code),
          fixture.wrong.map(c => c.source.trim()),
          fixture.id
        );
        assert.ok(final.quality.fuzzCases.length >= 64);
      } else {
        assert.deepEqual(final.taskContract, fixture.contract);
        assert.ok(final.managerCode || final.interactorCode);
        if (fixture.grader) assert.equal(final.graderCode, fixture.grader.graderCode.trim());
      }
      if (fixture.programs.checker) assert.equal(final.checkerCode, fixture.programs.checker.trim());
    }
  } finally {
    if (previous === undefined) delete process.env.HYHOJ_AI_STATE_DIR;
    else process.env.HYHOJ_AI_STATE_DIR = previous;
    fs.rmSync(root, { recursive: true, force: true });
    provider.generateText = saved;
  }
});

for (const [adapter, endpoint] of Object.entries(endpoints)) {
  test(adapter + " uses the same artifacts, strict shape, token partition and stream terminal", () => {
    const script = responder({ fixture });
    const strict = structuredOutputBody(
      { type: adapter, structuredOutput: "json_schema" },
      { name: "quality_plan", schema: qualityPlanSchema(fixture.plan.subtasks) }
    );
    const prompt = "Independently analyze this programming problem";
    const result = script.request("POST", endpoint, { ...request(adapter, prompt), ...strict, stream: true });
    assert.equal(result.status, 200);
    assert.ok(result.row.cachedInput > 0);
    assert.equal(result.row.output, Math.ceil(Buffer.byteLength(JSON.stringify(fixture.qualityPlan)) / 4));
    assert.equal(result.waitMs, 15 + Math.ceil(result.row.output / 10));
    const usage = result.data.usage;
    if (adapter === "anthropic") {
      assert.ok(usage.cache_creation_input_tokens > 0);
      assert.equal(
        usage.input_tokens + usage.cache_creation_input_tokens + usage.cache_read_input_tokens,
        result.row.input
      );
    }
    const stream = frames(adapter, result.data).join("");
    if (adapter === "responses")
      assert.deepEqual(provider.parseProviderResponse(stream, "text/event-stream"), result.data);
    else assert.match(stream, adapter === "chat" ? /\[DONE\]/ : /message_stop/);
    const invalid = script.request("POST", endpoint, {
      ...request(adapter, prompt),
      text: { format: { schema: { type: "boolean" } } }
    });
    assert.equal(invalid.data.error.code, "SCHEMA_MISMATCH");
  });

  test(adapter + " emits complete tool calls with stable call IDs and multiple argument deltas", () => {
    const script = responder({ fixture, toolScript: [{ name: "compile", args: { role: "std" } }] });
    const schema = { type: "object", properties: { role: { type: "string" } }, required: ["role"] };
    const tool = { name: "compile", parameters: schema };
    const definition =
      adapter === "chat"
        ? { type: "function", function: tool }
        : adapter === "anthropic"
          ? { name: "compile", input_schema: schema }
          : { type: "function", ...tool };
    const result = script.request("POST", endpoint, {
      ...request(adapter, "Call the tool"),
      tools: [definition],
      stream: true
    });
    const stream = frames(adapter, result.data).join("");
    assert.match(stream, /call_resp_1_0/);
    assert.match(stream, /compile/);
    assert.ok((stream.match(/arguments|partial_json/g) ?? []).length >= 2);
  });
}

test("provider failures are single-use, recovery retrieves the same result, logs cannot include a prompt or source", () => {
  const script = responder({ fixture, failures: ["429", "timeout", "broken", "truncated"] });
  const marker = randomUUID();
  const send = () => script.request("POST", endpoints.chat, request("chat", "Generate ONLY make.cpp " + marker));
  assert.equal(send().status, 429);
  assert.equal(send().status, 408);
  assert.match(send().data.choices[0].message.content, /missing_symbol/);
  assert.equal(send().row.injected, "truncated");
  assert.equal(send().data.choices[0].message.content, fixture.programs.make);
  assert.ok(!JSON.stringify(script.log).includes(marker));
  assert.ok(!JSON.stringify(script.log).includes("#include"));
  const polling = responder({ fixture, failures: ["poll-429"] });
  const first = polling.request("POST", endpoints.responses, { input: "Reply OK.", background: true });
  assert.equal(first.data.status, "queued");
  const poll = () => polling.request("GET", endpoints.responses + "/" + first.data.id);
  assert.equal(poll().status, 429);
  const final = poll();
  assert.equal(final.data.status, "completed");
  assert.deepEqual(final.data, poll().data);
  assert.deepEqual(
    polling.log.map(row => row.generation),
    [1, 1, 1, 1]
  );
});

test("import, translation and search replies include only the selected public fixture", () => {
  for (const fixture of problems) {
    assert.deepEqual(answerFor(fixture, "Extract this programming problem").value, fixture.extraction);
    for (const locale of ["zh_CN", "en_US"])
      assert.equal(answerFor(fixture, "Translate the statement into " + locale).value.locale, locale);
    assert.deepEqual(answerFor(fixture, "Identify candidate original programming problems").value.candidates, []);
    assert.deepEqual(answerFor(fixture, "Classify the algorithms").value.tags, fixture.tags);
    assert.deepEqual(answerFor(fixture, "Write an original").value, fixture.tutorial);
    assert.throws(() => answerFor(fixture, "Anything else"), /UNKNOWN_PROMPT/);
  }
});

test("translation replies work with both the original full statement and requested fragments", () => {
  const { canonicalizeAiEditorStatement } = require("./ai-editor-template.ts");
  const { translationPlan, translationPrompt, translateFragments } = require("./ai-translation.ts");
  for (const item of problems) {
    for (const locale of ["zh_CN", "en_US"]) {
      const opposite = locale === "zh_CN" ? "en_US" : "zh_CN";
      const original = answerFor(item, "Translate the statement into " + locale).value;
      const single = reply => canonicalizeAiEditorStatement({ localizedContents: [reply], samples: item.samples });
      assert.equal(single(original).localizedContents[0].title, original.title);
      const plan = translationPlan(single(item.translation[opposite]).localizedContents, item.samples.length, locale);
      const reply = answerFor(item, translationPrompt(plan, "fixture")).value;
      const { content, changed } = translateFragments(plan, reply);
      assert.equal(changed, true);
      assert.equal(content.locale, locale);
      assert.equal(content.title, original.title);
      assert(content.contentSections.some(section => section.text === original.description));
    }
  }
});

test("real import validates every extracted statement and metadata hint before draft creation", async () => {
  const saved = provider.generateText;
  try {
    for (const fixture of problems) {
      const svc = services();
      svc.assertImportAuthorization = async () => ({ id: 1 });
      svc.problems = {
        createProblem: async () => {
          throw new Error("DRAFT_READY");
        }
      };
      svc.checkpoint = async () => {};
      provider.generateText = async (_config, _system, prompt) => JSON.stringify(answerFor(fixture, prompt).value);
      const job = {
        input: {
          features: aiJobFeatures({}),
          problemType: fixture.type,
          communicationMode: fixture.communicationMode,
          markdown: fixture.markdown
        },
        state: {}
      };
      await assert.rejects(svc.importProblem(job, { id: 1 }, { llm: { type: "chat" } }), /DRAFT_READY/);
      assert.equal(job.state.importStatement.problemType, fixture.type);
      assert.deepEqual(job.state.importStatement.samples, fixture.samples);
      assert.equal(job.state.importStatement.localizedContents.length, fixture.statements.length);
    }
  } finally {
    provider.generateText = saved;
  }
});

test("every scripted role has finite fast and realistic timings, including translated tutorials", async () => {
  const { default: config } = await import("./arms.json", { with: { type: "json" } });
  const seen = new Set();
  const both = (fixture, body) => {
    const rows = ["fast", "realistic"].map(timingPreset => {
      const reply = responder({ fixture, timingPreset }).request("POST", endpoints.chat, body);
      assert.equal(reply.status, 200, reply.row.role);
      assert(Number.isFinite(reply.waitMs) && reply.waitMs > 0);
      seen.add(reply.row.role);
      return reply.row;
    });
    assert.equal(rows[0].visibleOutput, rows[1].visibleOutput);
  };
  for (const item of problems) {
    const prompts = [
      "Extract this programming problem",
      "Translate the statement into en_US",
      "Write a rigorous original tutorial in en_US",
      "Translate this accepted explanation from en_US to zh_CN",
      "Classify the algorithms",
      "Estimate Codeforces",
      "Write an original",
      "Design a test-data plan",
      "Independently analyze this programming problem",
      "Identify candidate original",
      "Reply OK."
    ];
    if (item.contract) prompts.push("Extract the exact PUBLIC task contract");
    if (item.grader) prompts.push("Generate a GCC 14 C++17 communication grader");
    for (const [name, program] of Object.entries(item.programs)) {
      if (!program) continue;
      if (name === "challenge") {
        if (item.wrong.length)
          prompts.push("Generate ONLY challenge.cpp " + JSON.stringify(item.qualityPlan.targets[0]));
      } else prompts.push("Generate ONLY " + name + ".cpp");
    }
    for (const prompt of prompts) both(item, request("chat", prompt));
  }
  for (const role of ["user", "tool"])
    both(fixture, { messages: [{ role, content: "OK" }], tools: [{ name: "read" }] });
  assert.deepEqual([...seen].sort(), Object.keys(config.scripted.timingPresets.realistic.reasoningFactor).sort());
});

test("realistic timing charges hidden work once, uses input cache categories and leaves visible output unchanged", async () => {
  const { scriptedUsage } = await import("./run.mjs");
  const { priceTable } = await import("./arms.mjs");
  const { requestAccounting } = require("./observability/accounting.ts");
  for (const [adapter, endpoint] of Object.entries(endpoints)) {
    const body = { ...request(adapter, "Generate ONLY std.cpp " + "字".repeat(1024)), stream: true };
    const issue = (difficulty, timeScale) => {
      const script = responder({ fixture: { ...fixture, difficulty }, timingPreset: "realistic", timeScale });
      return script.request("POST", endpoint, body);
    };
    const ordinary = issue("ordinary", 1);
    const accelerated = issue("ordinary", 30);
    const difficult = issue("difficult", 1);
    const fast = responder({ fixture }).request("POST", endpoint, body);
    const { row } = ordinary;
    const visible = Math.ceil(Buffer.byteLength(fixture.programs.std) / 4);
    assert.equal(fast.row.output, visible);
    assert.equal(fast.row.reasoning, 0);
    assert.equal(row.visibleOutput, visible);
    assert.equal(row.reasoning, 2 * visible);
    assert.equal(row.output, 3 * visible);
    assert.equal(difficult.row.reasoning, 4 * visible);
    assert.equal(row.firstTokenMs, 1200 + (150 * (row.input - row.cachedInput) + 20 * row.cachedInput) / 1000);
    assert.equal(row.decodeMs, Math.ceil((1000 * row.output) / 90));
    assert.equal(ordinary.waitMs, row.firstTokenMs + row.decodeMs);
    assert.ok(Math.abs(ordinary.waitMs / 30 - accelerated.waitMs) < 1e-8);
    assert.equal(accelerated.firstTokenMs, row.firstTokenMs / 30);
    assert.deepEqual(ordinary.data, accelerated.data);
    assert.deepEqual({ ...ordinary.data, usage: null }, { ...fast.data, usage: null });
    assert.equal(JSON.stringify(ordinary.data).includes("thinking"), false);
    const usage = requestAccounting(
      ordinary.data,
      { provider: adapter, model: ordinary.data.model, target: "llm" },
      JSON.stringify(priceTable(adapter))
    );
    assert.equal(usage.normalized.input, row.input);
    assert.equal(usage.normalized.output, row.output);
    if (adapter !== "anthropic") assert.equal(usage.normalized.reasoning, row.reasoning);
    const billed = scriptedUsage([row], adapter);
    assert.equal(billed.cost, usage.cost);
    assert.equal(billed.tokens, row.input + row.visibleOutput + row.reasoning);
  }
});

test("a scaled preset covers search, timeout and recovery, with per-role reasoning factors", () => {
  const script = responder({ fixture, timingPreset: "realistic", timeScale: 10, failures: ["timeout", "poll-429"] });
  assert.equal(script.request("POST", "/search", {}).waitMs, 120);
  assert.equal(script.request("POST", "/responses", { input: "Reply OK." }).waitMs, 500);
  const first = script.request("POST", "/responses", { input: "Classify the algorithms", background: true });
  const poll = () => script.request("GET", "/responses/" + first.data.id);
  assert.equal(poll().status, 429);
  const restored = poll();
  assert.equal(restored.row.reasoning, Math.ceil(restored.row.visibleOutput * 0.25));
  assert.equal(restored.waitMs, restored.row.firstTokenMs + restored.row.decodeMs);
  const plan = script.request("POST", "/responses", { input: "Design a test-data plan" });
  assert.equal(plan.row.reasoning, Math.ceil(plan.row.visibleOutput * 1.5));
  assert.equal(script.timing.timingPreset, "realistic");
  assert.equal(script.timing.timeScale, 10);
  assert.throws(() => responder({ fixture, timeScale: 0 }), /INVALID_PROVIDER_TIMING/);
});
