// Run: node --test packages/frontend/test/ai-blocking.test.cjs
// What stops a job: real component code; the AI API and widgets are mocked.
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { componentHarness } = require("./helpers/component-harness.cjs");
const { aiModules } = require("./helpers/transport.cjs");

const text = node =>
  node == null || typeof node === "boolean"
    ? ""
    : typeof node !== "object"
      ? String(node)
      : Array.isArray(node)
        ? node.map(text).join("")
        : text(node.props?.children);

const runner = { modes: ["batch"], lifetimes: ["single_process"], scoring: ["case:sum"] };
const required = { mode: "batch", lifetime: "single_process", scoring: { scope: "case", reduction: "sum" } };

function blocked(missing, contract = required) {
  const h = componentHarness("pages/ai/AiBlocking.tsx", {
    deps: aiModules(async () => ({})),
    props: { reason: { kind: "needs_configuration", required: contract, available: [runner], missing } }
  });
  return {
    header: text(h.all(node => node.type?.name === "Message.Header" || node.type === "Message.Header")[0]),
    said: h.all(node => node.type === "p").map(text),
    facts: h.all(node => node.type === "dd").map(text)
  };
}

test("judges that are only too old are to be updated, and what they lack has a name", () => {
  const { header, said, facts } = blocked(["smallGeneratorSearch:1", "targetMeanings:1"]);
  assert.match(header, /too old for this job's checks/);
  assert.deepEqual(said, ["Update the judges, then retry."]);
  assert.equal(facts.at(-1), "Search with new small inputs, Answers compared by meaning");
});

test("judges that can't run such programs at all are named as before", () => {
  const contract = { ...required, mode: "interactive_stdio" };
  const { header, said, facts } = blocked(["mode:interactive_stdio", "smallGeneratorSearch:1"], contract);
  assert.match(header, /^Unsupported by the judges: Interactive/);
  assert.match(said[0], /Retry once a capable judge is installed/);
  assert.equal(facts.at(-1), "mode:interactive_stdio, Search with new small inputs");
});

test("a wrong solution that every case accepts is named by its number", () => {
  const reason = { kind: "qualification_failed", role: "quality-challenge-0", failureKind: "challenge_survived" };
  const h = componentHarness("pages/ai/AiBlocking.tsx", {
    deps: aiModules(async () => ({})),
    props: { reason: { ...reason, replay: "pending" } }
  });
  const shown = text(h.all(node => node.type?.name === "Message.Header" || node.type === "Message.Header")[0]);
  assert.equal(shown, "No test case catches wrong or slow solution 1");
  assert.deepEqual(h.all(node => node.type === "dd").map(text), ["not replayed yet"]);
});
