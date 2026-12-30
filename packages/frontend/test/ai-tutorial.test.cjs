// Run: node --test packages/frontend/test/ai-tutorial.test.cjs
// An AI job's tutorials and what their code passed, for the job's owner and for the tutorial's readers (review Part
// III, H08): real component code; the AI API and widgets are mocked.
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

function deps(answers = {}, calls = []) {
  return aiModules((method, body) => {
    calls.push({ method, body });
    return answers[method] || {};
  });
}
const page = "pages/ai/AiTutorialBinding.tsx";
const job = (tutorials, tutorialCorrection) => ({
  id: "11111111-2222-4333-8444-555555555555",
  action: "all",
  status: "completed",
  progress: 100,
  step: "testdata",
  result: { warnings: [], tutorials, ...(tutorialCorrection ? { tutorialCorrection } : {}) }
});

test("the owner sees what each tutorial's code passed, and can have it replaced by the reference solution", async () => {
  let corrected = 0;
  const h = componentHarness(page, {
    deps: deps(),
    props: {
      job: job(
        [
          {
            discussionId: 7,
            locale: "zh_CN",
            status: "rejected",
            samplesPassed: 1,
            kind: "wrong_answer",
            subject: "sample 1",
            reason: "Output mismatch",
            observationId: "o"
          },
          { discussionId: 8, locale: "en_US", status: "superseded" }
        ],
        "available"
      ),
      busy: false,
      onCorrect: () => corrected++
    }
  });
  const lines = h.all(node => node.type === "p").map(text);
  assert.deepEqual(lines, [
    "题解-AI Code rejected · its code failed an official sample check (sample 1: Output mismatch), so the test data doesn't use it (see Failure details)",
    "Tutorial-AI Superseded · the test data in use was made with another reference solution; its code wasn't checked as the reference",
    "Code tests do not prove the explanation."
  ]);
  const button = h.find("Button");
  assert.equal(text(button), "Use the reference solution's code in the tutorials");
  const click = async node => {
    node.props.onClick();
    await h.settle();
  };
  await click(button);
  assert.equal(corrected, 0, "it is asked first");
  assert.match(text(h.all(node => node.type === "p")), /preserving each discussion and its visibility\./);
  const [yes, no] = h.all(node => node.type?.name === "Button");
  assert.deepEqual([text(yes), text(no)], ["Correct the tutorials", "Cancel"]);
  await click(no);
  assert.equal(h.all(node => node.type?.name === "Button").length, 1);
  await click(h.find("Button"));
  await click(h.find("Button"));
  assert.equal(corrected, 1);
});

test("each status reads as what the code passed; a corrected tutorial says so; no button when there's nothing to do", () => {
  for (const [view, shown] of [
    [{ status: "qualified" }, /its code is the reference solution that the test data in use was made and checked with/],
    [
      { status: "passed-samples", samplesPassed: 2 },
      /passed the 2 official samples; it isn't verified with the test data in use/
    ],
    [{ status: "unchecked" }, /its code hasn't been checked/],
    [{ status: "no-code" }, /shows no C\+\+ program the job could run/],
    [{ status: "qualified", corrected: "2026-11-05T10:00:00.000Z" }, /code replaced by the reference solution on/]
  ]) {
    const h = componentHarness(page, {
      deps: deps(),
      props: { job: job([{ discussionId: 7, locale: "en_US", ...view }]), busy: false, onCorrect() {} }
    });
    assert.match(text(h.all(node => node.type === "p")), shown);
    assert.equal(h.all(node => node.type?.name === "Button").length, 0);
  }
  const files = componentHarness(page, {
    deps: deps(),
    props: {
      job: job([{ discussionId: 7, locale: "en_US", status: "rejected" }], "FILE_IO"),
      busy: false,
      onCorrect() {}
    }
  });
  assert.match(text(files.all(node => node.type === "p")), /reads and writes named files/);
  assert.equal(files.all(node => node.type?.name === "Button").length, 0);
  const none = componentHarness(page, { deps: deps(), props: { job: job(undefined), busy: false, onCorrect() {} } });
  assert.equal(text(none.all(() => true)[0]), "");
});

test("a tutorial's readers see how far its code is tested, never that its proof is verified", async () => {
  for (const [tutorial, shown, kind] of [
    // From before the assurance was kept
    [{ status: "qualified" }, "Active reference", "info"],
    [{ status: "passed-samples" }, "Code passed samples", "info"],
    [{ status: "rejected" }, "Code rejected", "warning"],
    [{ status: "superseded" }, "Superseded", "warning"],
    [{ status: "unchecked" }, "Code untested", "warning"],
    [{ status: "no-code" }, "No code", "warning"],
    // What the server says about it goes first
    [
      { status: "passed-samples", assurance: "independently-verified" },
      "Code independently verified, awaiting activation",
      "info"
    ],
    [{ status: "qualified", assurance: "data-tested" }, "Active reference, not independently verified", "info"],
    [{ status: "passed-samples", assurance: "superseded" }, "Superseded", "warning"]
  ]) {
    const calls = [];
    const h = componentHarness(page, {
      component: "AiTutorialStatus",
      deps: deps({ tutorialStatus: { tutorial } }, calls),
      props: { discussionId: 7 }
    });
    await h.settle();
    assert.deepEqual(JSON.parse(JSON.stringify(calls)), [{ method: "tutorialStatus", body: { discussionId: 7 } }]);
    const message = h.find("Message");
    assert.equal(text(message), `AI-written tutorial ${shown} Code tests do not prove the explanation.`);
    assert.equal(message.props[kind], true);
  }
  // Not an AI job's tutorial (or not readable): nothing
  const h = componentHarness(page, {
    component: "AiTutorialStatus",
    deps: deps({ tutorialStatus: { tutorial: null } }),
    props: { discussionId: 9 }
  });
  await h.settle();
  assert.equal(h.all(node => node.type?.name === "Message").length, 0);
});
