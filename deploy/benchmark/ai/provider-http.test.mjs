import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { startProvider, scriptedModel } from "./provider.mjs";
import { problem } from "./fixtures/index.mjs";

const require = createRequire(new URL("../../../apps/backend/package.json", import.meta.url));
const { generateText, parseProviderResponse, searchWeb } = require("./dist/ai/ai-provider.js");
const { withAiRuntime } = require("./dist/ai/ai-runtime.js");
const fixture = problem("ledger");

test("production transports consume all three provider families and a frozen search", async t => {
  const provider = await startProvider({ fixture });
  t.after(() => provider.close());
  const apiKey = randomBytes(24).toString("hex");
  const records = [];
  const runtime = { allowPrivateNetwork: async () => true, record: async record => records.push(record) };
  await withAiRuntime(runtime, async () => {
    for (const type of ["responses", "anthropic", "chat"]) {
      const data = await generateText(
        { apiKey, type, baseUrl: provider.url, model: scriptedModel },
        "Return a program",
        "Generate ONLY std.cpp"
      );
      assert.equal(data, fixture.programs.std);
    }
    const results = await searchWeb({ type: "tavily", apiKey, baseUrl: provider.url }, "search");
    assert.deepEqual(JSON.parse(results), []);
  });
  assert.equal(records.length, 4);
  assert.equal(records[1].inputTokens, provider.log[1].input);
  assert.ok(!JSON.stringify(provider.log).includes(apiKey));
  assert.ok(!JSON.stringify(provider.log).includes("#include"));
  assert.ok(provider.log.every(entry => entry.elapsedMs >= 0));
});

test("Responses retries one throttled retrieval on the same handle", async t => {
  const provider = await startProvider({ fixture, failures: ["poll-429"] });
  t.after(() => provider.close());
  const runtime = { allowPrivateNetwork: async () => true, record: async () => {} };
  const text = await withAiRuntime(runtime, () =>
    generateText(
      {
        apiKey: randomBytes(16).toString("hex"),
        baseUrl: provider.url,
        type: "responses",
        responsesRecovery: "background",
        model: scriptedModel
      },
      "Respond",
      "Reply OK."
    )
  );
  assert.equal(text, "OK");
  assert.deepEqual(
    provider.log.map(r => [r.operation, r.status, r.generation]),
    [
      ["generate", 200, 1],
      ["poll", 429, 1],
      ["poll", 200, 1]
    ]
  );
});

test("HTTP streaming never acknowledges truncated output and a slow response times out", async t => {
  const provider = await startProvider({ fixture, failures: ["timeout", "truncated"], timing: { timeoutMs: 300 } });
  t.after(() => provider.close());
  const request = timeout =>
    fetch(provider.url + "/responses", {
      method: "POST",
      body: JSON.stringify({ input: "Reply OK.", stream: true }),
      signal: AbortSignal.timeout(timeout)
    });
  await assert.rejects(request(100), { name: "TimeoutError" });
  const broken = await request(5000);
  const body = await broken.text();
  assert.throws(() => parseProviderResponse(body, broken.headers.get("content-type")), /MODEL_OUTPUT_INCOMPLETE/);
  const complete = await request(5000);
  assert.equal(parseProviderResponse(await complete.text(), "text/event-stream").status, "completed");
});
