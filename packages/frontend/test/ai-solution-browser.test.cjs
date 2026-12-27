// Run with: node --test packages/frontend/test/ai-solution-browser.test.cjs (needs Chrome or Chromium)
// Having a solution written or checked, in a real browser: nothing starts before somebody has seen what it's about and
// agreed to it, the same agreement never makes two jobs, and the result says what it was checked against.
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { skip, launchChrome } = require("./helpers/chrome.cjs");
const { JOB_ID, LOST, jobDetail, jobRoute, jobStatus, refused, startPhoneSite } = require("./helpers/phone-site.cjs");
const { fits, openTab, press } = require("./helpers/site-tab.cjs");
const options = { skip, timeout: 120000 };

const PAGE = `/ai/jobs/${JOB_ID}`;
const DIGEST = "4529c39f583b56134342d62a8ba5708673bde83305762e235d383fea610b01a4";
const none = { state: "none", activated: 0 };

/** What the server says about a request, as ai/agent/estimate.ts makes it */
const estimateOf = ({ goal, independent = true, limits = {}, count }, changes = {}) => ({
  ...{ version: 1, goal, problemId: 1, expectedOwnerId: 7, expectedRevision: "1" },
  ...{ scopeDigest: "e".repeat(64), engine: goal === "data" ? "graph" : "hybrid" },
  ...{ review: goal === "data" ? "candidate" : "private", permissions: ["site", "ai", "modify", "readEvidence"] },
  obligations: ["snapshot", "solution", "compile", "samples", "oracle", "differential", "seal"],
  ...{ samples: 1, cases: goal === "data" ? count : independent ? 16 : 0 },
  assurance: goal === "data" ? "official-candidate" : independent ? "independent-small" : "samples",
  models: (goal === "data" ? ["data"] : independent ? ["solver", "verifier"] : ["solver"]).map(role => ({
    ...{ role, model: "a-provider/a-model-with-a-long-name", mode: goal === "data" ? "graph" : "action" },
    ...{ reasoning: null, retention: "none", outputTokens: 8192 }
  })),
  ...{ context: 49152, retentionDays: 30, execution: "judges", requires: ["buildReceipts", "wholeProgram"] },
  generations: { minimum: 2, ordinary: 4, maximum: limits.turns ?? 12 },
  budget: {
    ...{ version: 1, wallMs: (limits.wallSeconds ?? 900) * 1000, modelTurns: limits.turns ?? 12, tools: 40 },
    ...{ sessions: 2, repairs: 3, cpuMs: 1200000, networkBytes: 67108864, storedBytes: 268435456, artifacts: 512 },
    ...{ cases: 2000, outputTokens: 98304, totalTokens: 180000, repeatedFailures: 2, costMicros: null }
  },
  price: { currency: "USD", date: "2026-12-01", maximumMicros: 412000 },
  ...changes
});

const check = fields => ({
  ...{ phase: "final", kind: "differential_test", subject: "solution", current: true, requested: 16, passed: 16 },
  ...{ cases: 16, comparisons: 16, outcome: "pass", failure: null },
  ...fields
});
const witness = fields => ({
  ...{ verdict: "mismatch", input: "2\n1 2", expected: "3", actual: "4", diagnostic: null },
  ...{ truncated: false, withheld: false },
  ...fields
});
const passed = {
  ...{ verdict: "passed", reason: null, assurance: "independent-small", digest: DIGEST },
  ...{ explanation: "Adds both numbers.", complexity: "O(1)", explanationCurrent: true, samples: 1, confirmations: 2 },
  differential: { checked: 16, distinct: 14, compared: 16 },
  checks: [
    check({
      ...{ kind: "run_samples", phase: "admission", current: false, requested: 1, passed: 0, cases: 1 },
      ...{ outcome: "fail", failure: witness({ input: "1 2" }) }
    }),
    check({ kind: "compile", phase: "preflight", requested: 1, passed: 1, cases: 0 }),
    check({ kind: "run_samples", requested: 1, passed: 1, cases: 1 }),
    check({ subject: "validator", kind: "validate_cases" }),
    check({})
  ],
  repairs: [
    {
      ...{ before: "a".repeat(64), after: DIGEST, check: 0, added: 1, removed: 1, truncated: false },
      diff: "@@ -3,1 +3,1 @@\n-  std::cout << a - b;\n+  std::cout << a + b;"
    }
  ]
};
const resources = {
  ...{ assignments: 9, wallMs: 91000, cpuMs: 42500, cases: 260, comparisons: 33, launches: 71, bytes: 1048576 },
  ...{ storedBytes: 524288, artifacts: 14, costMicros: 1240, currency: "USD" }
};
/** The state of a job, and its report as the server tells it */
const solved = (report, fields = {}) =>
  jobStatus({
    ...{ action: "solve", goal: "solve", engine: "hybrid", publication: none, revision: 65 },
    counters: { planned: null, generated: null, qualified: null, models: 0, judges: 0 },
    milestones: ["admitted", "develop", "verify"].map(phase => ({ phase, at: "2026-12-27T00:00:00.000Z" })),
    solution: {
      ...{ sessions: 2, turns: 3, tools: 3, operations: 14, maxOperations: 40, checks: 8, repairs: 1 },
      ...{ plannedCases: 16, compiled: true, samples: 1, differential: 16, error: null },
      result: report && { verdict: report.verdict, assurance: report.assurance }
    },
    ...fields
  });
const verificationOf = (job, report, expired = false) => ({
  ...{ version: 1, id: JOB_ID, revision: job.revision, obligations: ["solution"], publication: none },
  coverage: { planned: null, generated: null, qualified: null, differential: null, targets: null, detected: null },
  ...{ agreement: "unknown", receipts: [], evidence: { retained: 0, expired: 0 }, expired, resources },
  solution: expired ? null : report
});

async function open(
  t,
  page,
  { job, report, expired, locale = "en_US", size = [1200, 900], touch = false, answers = {} } = {}
) {
  const [site, browser] = await Promise.all([
    startPhoneSite(t, {
      "ai/list": () => ({ jobs: [], nextCursor: null, revision: 1, unchanged: false, counts: {} }),
      "ai/v2/estimate": (_state, body) => estimateOf(body),
      "ai/v2/jobs": () => refused(201, { version: 1, id: JOB_ID, revision: 1 }),
      "ai/jobDetail": () => {
        const detail = jobDetail(false);
        const { action, status: state, revision } = job ?? solved(passed);
        return { ...detail, revision, summary: { ...detail.summary, action, state, revision }, job: null };
      },
      [jobRoute()]: () => job ?? solved(passed),
      [jobRoute("/events")]: () => refused(429, { error: "STREAM_LIMIT" }),
      [jobRoute("/verification")]: () => verificationOf(job ?? solved(passed), report ?? passed, expired),
      ...answers
    }),
    launchChrome(t)
  ]);
  const tab = await openTab(browser, site, locale, { touch });
  await tab.resize(...size, touch);
  await tab.open(site.origin + page);
  const root = page === PAGE ? "document.body" : "document.body";
  tab.sees = text => tab.until(`${root}.innerText.includes(${JSON.stringify(text)})`, true);
  tab.misses = text => tab.until(`${root}.innerText.includes(${JSON.stringify(text)})`, false);
  const button = name =>
    `[...document.querySelectorAll("button, .item")].findLast(b => b.checkVisibility() && b.innerText.trim() === ${JSON.stringify(name)})`;
  tab.click = async name => {
    await tab.until(`!!${button(name)} && !${button(name)}.disabled`, true);
    await tab.evaluate(`${button(name)}.click()`);
  };
  tab.isOff = name => tab.evaluate(`!${button(name)} || ${button(name)}.disabled`);
  tab.type = (id, text) =>
    tab.evaluate(`{
      const field = document.getElementById(${JSON.stringify(id)});
      const { set } = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value");
      set.call(field, ${JSON.stringify(text)});
      field.dispatchEvent(new Event("input", { bubbles: true }));
    }`);
  tab.choose = async name => {
    await tab.until(`!!document.querySelector('[aria-label="Run an AI step"]')`, true);
    await tab.evaluate(`document.querySelector('[aria-label="Run an AI step"]').click()`);
    await tab.click(name);
  };
  const sent = name => site.requests.filter(request => request.name === name).map(({ body }) => body);
  return { tab, site, sent };
}

test("a solution is written once somebody has seen what it takes and agreed", options, async t => {
  const { tab, sent } = await open(t, "/p/1001/files");
  await tab.choose("Solve and verify");
  await tab.sees("1 public sample · 16 independent comparisons");
  await tab.sees("Expect 2–4 generations. Up to 12.");
  await tab.sees("At current prices, up to 0.412 USD.");
  await tab.sees("The provider receives the statement and public samples.");
  assert.equal(sent("ai/v2/jobs").length, 0, "an estimate starts nothing");
  // Another scope is another estimate, and only the last one can be agreed to
  await tab.evaluate(`document.querySelector(".ui.modal details").open = true`);
  await tab.evaluate(`document.getElementById("ai-work-samples").click()`);
  await tab.sees("Only 1 public sample will be checked.");
  await tab.sees("Independent comparisons will be skipped.");
  await tab.type("ai-work-turns", "6");
  await tab.type("ai-work-minutes", "10");
  await tab.type("ai-work-cost", "0.25");
  await tab.sees("Up to 6.");
  await tab.click("Start solving");
  await tab.until("location.pathname", PAGE);
  const [body, ...others] = sent("ai/v2/jobs");
  assert.equal(others.length, 0);
  const { clientOperationId, ...rest } = body;
  assert.match(clientOperationId, /^[0-9a-f]{8}-[0-9a-f]{4}-7/);
  assert.deepEqual(rest, {
    ...{ goal: "solve", problemId: 1, expectedOwnerId: 7, expectedRevision: "1", independent: false },
    ...{ limits: { turns: 6, wallSeconds: 600, costMicros: 250000 }, optIn: true, scopeDigest: "e".repeat(64) }
  });
});

test("after a lost answer the same request is sent again, and never a second one", options, async t => {
  let lost = true;
  const { tab, sent } = await open(t, "/p/1001/files", {
    answers: { "ai/v2/jobs": () => (lost ? LOST : refused(201, { version: 1, id: JOB_ID, revision: 1 })) }
  });
  await tab.choose("Solve and verify");
  await tab.click("Start solving");
  await tab.sees("Checking whether the job was created.");
  assert.equal(await tab.isOff("Start solving"), true);
  lost = false;
  await tab.click("Check creation");
  await tab.until("location.pathname", PAGE);
  const bodies = sent("ai/v2/jobs").map(body => JSON.stringify(body));
  assert.equal(new Set(bodies).size, 1);
  assert.ok(bodies.length > 1);
});

test("what changed since is shown, and agreed to anew", options, async t => {
  let changed = false;
  const { tab, sent } = await open(t, "/p/1001/files", {
    answers: {
      "ai/v2/estimate": (_state, body) =>
        estimateOf(body, changed ? { scopeDigest: "f".repeat(64), price: null } : undefined),
      "ai/v2/jobs": () => {
        if (changed) return refused(201, { version: 1, id: JOB_ID, revision: 1 });
        changed = true;
        return refused(409, { error: "AI_SCOPE_CHANGED", message: "internal text" });
      }
    }
  });
  await tab.choose("Solve and verify");
  await tab.click("Start solving");
  await tab.sees("The problem, solution or settings changed after they were confirmed.");
  await tab.sees("Cost unknown. Provider charges may apply.");
  await tab.sees("Before: At current prices, up to 0.412 USD.");
  assert.equal(sent("ai/v2/jobs").length, 1, "nothing goes on by itself");
  await tab.click("Start solving");
  await tab.until("location.pathname", PAGE);
  const [first, second] = sent("ai/v2/jobs");
  assert.notEqual(first.clientOperationId, second.clientOperationId);
  assert.equal(second.scopeDigest, "f".repeat(64));
});

test("a site that refuses the work says why, and starts nothing", options, async t => {
  const { tab, sent } = await open(t, "/p/1001/files", {
    answers: { "ai/v2/estimate": () => refused(409, { error: "AI_CAPABILITY_UNSUPPORTED", message: "internal text" }) }
  });
  await tab.choose("Solve and verify");
  await tab.sees("No judge currently supports these checks.");
  assert.equal(await tab.isOff("Start solving"), true);
  await tab.misses("internal text");
  // The keyboard leaves the dialog, back to where it came from
  await press(tab, "Escape", 27);
  await tab.until(`!!document.querySelector(".ui.modal.visible")`, false);
  assert.equal(sent("ai/v2/jobs").length, 0);
});

test("one's own code is sent as it is, after an estimate somebody asked for", options, async t => {
  const { tab, sent } = await open(t, "/p/1001/files");
  await tab.choose("Verify existing solution");
  await tab.sees("The judge runs your code. The model never receives it.");
  assert.equal(await tab.isOff("Estimate usage"), true);
  const file = text =>
    tab.evaluate(`{
      const input = document.getElementById("ai-work-file"), files = new DataTransfer();
      files.items.add(new File([${text}], "main.cpp"));
      input.files = files.files;
      input.dispatchEvent(new Event("change", { bubbles: true }));
    }`);
  await file(`new Uint8Array([0xff, 0xfe, 0x00])`);
  await tab.sees("Choose nonempty UTF-8 source up to 256 KiB.");
  const code = "#include <iostream>\r\nint main() {\r\n\tint x; // é\r\n}\n";
  await file(JSON.stringify(code));
  await tab.click("Estimate usage");
  await tab.sees("A compile or sample failure may need no model call.");
  // Another file doesn't replace the code unasked
  await file(JSON.stringify("int main() {}"));
  await tab.sees("Replace the code above with the file's?");
  await tab.click("Keep mine");
  await tab.click("Start checking");
  await tab.until("location.pathname", PAGE);
  const [body] = sent("ai/v2/jobs");
  assert.equal(body.goal, "verify");
  assert.equal(body.independent, undefined);
  assert.equal(body.source, code);
  assert.equal(sent("ai/v2/estimate").length, 1);
});

test("a checked solution can be downloaded, and becomes test data only after another agreement", options, async t => {
  const { tab, sent } = await open(t, PAGE, {
    answers: { [jobRoute("/solution")]: (_state, _body, query) => ({ digest: query.get("digest") }) }
  });
  await tab.sees("Solution passed the selected checks");
  await tab.sees("Passed independent small-case checks");
  await tab.sees("Official data was not checked. Errors may remain.");
  await tab.evaluate(
    `window.saved = []; HTMLAnchorElement.prototype.click = function () { saved.push(this.download); }`
  );
  await tab.click("Download solution");
  await tab.until("saved.join()", "solution.cpp");
  await tab.click("View checks");
  await tab.sees("16 cases checked · 14 distinct inputs");
  await tab.sees("Model-written, unproven.");
  const unfold = () => tab.evaluate(`document.querySelectorAll("details").forEach(section => (section.open = true))`);
  await unfold();
  await tab.sees("Solution changes");
  await unfold();
  await tab.sees("Earlier checks");
  await tab.sees("Answers differ");
  await tab.sees("After check 1: 1 line added · 1 removed");
  await tab.sees("std::cout << a + b;");
  await tab.sees("0.00124 USD");
  assert.equal(sent("ai/candidate").length, 0);
  await tab.click("Use as reference and generate data");
  await tab.sees("Prepare candidate data first. The reference and data take effect together only after approval.");
  await tab.sees("20 test cases");
  await tab.type("ai-work-count", "50");
  await tab.sees("50 test cases");
  await tab.click("Generate candidate data");
  await tab.until(`!document.querySelector(".ui.modal.visible")`, true);
  const [body] = sent("ai/v2/jobs");
  assert.deepEqual(
    [body.goal, body.count, body.fromSolution, body.source, body.limits],
    ["data", 50, { id: JOB_ID, revision: 65, digest: DIGEST }, undefined, undefined]
  );
});

test("a download that ends after its session isn't saved for whoever is there then", options, async t => {
  let release;
  const { tab } = await open(t, PAGE, {
    answers: {
      [jobRoute("/solution")]: () => async response => {
        await new Promise(resolve => (release = resolve));
        response.writeHead(200, { "Content-Type": "application/octet-stream" });
        response.end("int main() {}");
      },
      [jobRoute()]: () =>
        release
          ? response => {
              response.writeHead(403, { "Content-Type": "application/json", "X-Session-Ended": "1" });
              response.end(JSON.stringify({ error: "PERMISSION_DENIED" }));
            }
          : solved(passed)
    }
  });
  await tab.evaluate(
    `window.saved = []; HTMLAnchorElement.prototype.click = function () { saved.push(this.download); }`
  );
  await tab.click("Download solution");
  for (let i = 0; i < 100 && !release; i++) await new Promise(resolve => setTimeout(resolve, 50));
  // The page looks again when the tab is shown again, and learns that nobody is signed in any more
  await tab.evaluate(`document.dispatchEvent(new Event("visibilitychange"))`);
  await tab.misses("Solution passed the selected checks");
  release();
  await new Promise(resolve => setTimeout(resolve, 500));
  assert.deepEqual(await tab.evaluate("saved"), []);
});

for (const [name, report, texts, missing] of [
  [
    "a counterexample is a finding, with its input and both outputs",
    {
      ...passed,
      ...{ verdict: "counterexample", assurance: "none", digest: null, explanation: null, complexity: null },
      ...{ differential: null, repairs: [] },
      checks: [
        check({ passed: 11, outcome: "fail", failure: witness({ input: "a large input" }) }),
        check({
          kind: "minimize_failure",
          passed: 0,
          outcome: "fail",
          failure: witness({ input: "1 1", actual: "\u202e3" })
        })
      ]
    },
    ["Counterexample found", "Answers differ", "1 1", "Expected output", "Actual output"],
    ["Download solution", "Other output", "Errors may remain", "a large input"]
  ],
  [
    "when two solutions disagree, neither is called wrong",
    {
      ...passed,
      ...{ verdict: "review", reason: "attribution", assurance: "none", digest: null, differential: null, repairs: [] },
      checks: [check({ passed: 11, outcome: "fail", failure: witness({ withheld: true }) })]
    },
    [
      "Your review is needed",
      "The two solutions could not confirm each other. Check the answers.",
      ...["Other output", "Protected details hidden"]
    ],
    ["Download solution", "Expected output"]
  ]
])
  test(name, options, async t => {
    const { tab } = await open(t, PAGE, {
      ...{ report, job: solved(report, { action: "verify", goal: "verify" }) }
    });
    for (const text of texts) await tab.sees(text);
    for (const text of missing)
      assert.equal(await tab.evaluate(`document.body.innerText.includes(${JSON.stringify(text)})`), false, text);
  });

test("an unclear statement is decided by its owner, and only a new job goes on from there", options, async t => {
  const report = {
    ...passed,
    ...{ verdict: "review", reason: "request", assurance: "none", digest: null, differential: null, repairs: [] },
    decision: { question: "Is the output one line or n lines?", alternatives: ["One line.", "One number per line."] },
    ...{ reading: null, checks: [] }
  };
  const { tab, sent } = await open(t, PAGE, { report, job: solved(report) });
  await tab.sees("Is the output one line or n lines?");
  assert.equal(await tab.evaluate(`document.querySelectorAll('[name="ai-solution-reading"]:checked').length`), 0);
  assert.equal(await tab.isOff("Solve again with this reading"), true);
  await tab.evaluate(`document.querySelectorAll('[name="ai-solution-reading"]')[1].click()`);
  await tab.click("Solve again with this reading");
  await tab.sees("The models will receive this reading.");
  await tab.type("ai-work-reading", "");
  await tab.sees("Enter a reading of up to 512 characters.");
  assert.equal(sent("ai/v2/jobs").length, 0);
  await tab.type("ai-work-reading", "One number per line, no spaces.");
  await tab.click("Start solving");
  await tab.until(`!document.querySelector(".ui.modal.visible")`, true);
  const [body] = sent("ai/v2/jobs");
  assert.deepEqual([body.goal, body.reading, body.source], ["solve", "One number per line, no spaces.", undefined]);
  assert.equal(sent("ai/v2/estimate").at(-1).reading, body.reading);
});

test("an expired result keeps its summary only", options, async t => {
  const { tab } = await open(t, PAGE, { expired: true });
  await tab.sees("Solution passed the selected checks");
  await tab.sees("Working files expired. Only the result summary remains.");
  assert.equal(await tab.isOff("Download solution"), true);
});

test("a job at work shows its three steps and what was counted", options, async t => {
  const job = solved(null, { status: "running", phase: "develop", obligation: "differential", canCancel: true });
  Object.assign(job.solution, { differential: 9 });
  const { tab } = await open(t, PAGE, { job });
  await tab.sees("3 turns · 3 tool calls · 8 checks");
  await tab.sees("Independent comparisons 9 / 16");
  assert.deepEqual(
    await tab.evaluate(
      `[...document.querySelectorAll("ol li[data-state]")].map(li => [li.innerText.split("\\n")[0], li.dataset.state, li.ariaCurrent])`
    ),
    [
      ["Write solution", "done", null],
      ["Compile and check samples", "done", null],
      ["Check answers independently", "current", "step"]
    ]
  );
  await tab.click("Cancel job");
  await tab.sees("You cannot resume this job after cancellation. Sent requests may be billed.");
  await tab.misses("Active data stays in use.");
});

for (const [locale, start, back] of [
  ["en_US", "Verify existing solution", "Back"],
  ["zh_CN", "验证已有解法", "返回"]
])
  test(`the dialog and the result fit a phone, in ${locale}`, options, async t => {
    const { tab, site } = await open(t, "/p/1001/files", { locale, size: [360, 740], touch: true });
    const menu = `[...document.querySelectorAll(".ui.dropdown.button")].at(-1)`;
    await tab.until(`!!${menu}`, true);
    await tab.evaluate(
      `document.querySelector('[aria-label="${locale === "zh_CN" ? "单步执行 AI 功能" : "Run an AI step"}"]').click()`
    );
    await tab.click(start);
    await tab.until(`!!document.getElementById("ai-work-source")`, true);
    await tab.type("ai-work-source", `int main() { ${"long_name ".repeat(40)} }`);
    await tab.evaluate(`document.querySelector(".ui.modal details").open = true`);
    fits(await tab.settled(), `${locale}: dialog`);
    await tab.click(back);
    await tab.open(site.origin + PAGE);
    await tab.until(`!!document.querySelector("[data-verdict]")`, true);
    await tab.evaluate(`document.querySelectorAll("details").forEach(section => (section.open = true))`);
    await tab.until(`document.body.innerText.includes("0.00124 USD")`, true);
    fits(await tab.settled(), `${locale}: result`);
  });
