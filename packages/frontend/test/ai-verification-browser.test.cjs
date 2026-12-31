// Run with: node --test packages/frontend/test/ai-verification-browser.test.cjs (needs Chrome or Chromium)
// Verified test data and helper programs in a real browser: what somebody agrees to, examples that are sent exactly as
// they were typed, and a report that never counts something untested as passed.
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { skip, launchChrome } = require("./helpers/chrome.cjs");
const { JOB_ID, LOST, jobDetail, jobRoute, jobStatus, startPhoneSite } = require("./helpers/phone-site.cjs");
const { fits, openTab, received } = require("./helpers/site-tab.cjs");
const options = { skip, timeout: 120000 };

const PAGE = `/ai/jobs/${JOB_ID}`;

/** What the server says about a request, as ai/verification/goals-plan.ts makes it */
const estimateOf = ({ goal, count, controls = [], repair }, changes = {}) => {
  const helper = ["validator", "checker"].includes(repair?.artifact ?? goal);
  const roles = helper ? ["validator", "oracle"] : ["solution", "oracle", "alternative"];
  return {
    ...{ version: 1, goal, problemId: 1, expectedOwnerId: 7, expectedRevision: "1", scopeDigest: "e".repeat(64) },
    ...{ engine: "hybrid", review: helper ? "private" : "candidate", permissions: ["site", "ai", "modify"] },
    ...{ obligations: ["plan", "validator", "controls"], cases: helper ? 0 : (count ?? 34), samples: 1 },
    models: roles.map(role => ({
      ...{ role, model: "a-provider/a-model-with-a-long-name", mode: "action", reasoning: null, retention: "none" },
      outputTokens: 8192
    })),
    ...{ context: 49152, execution: "judges", retentionDays: 30, requires: ["semanticControls", "a-new-capability"] },
    generations: { minimum: 3, ordinary: 3, maximum: 6 },
    budget: { version: 1, wallMs: 1800000, modelTurns: 12, tools: 40, sessions: 3, repairs: 3, costMicros: null },
    ...{ price: null, baseline: null, existingHelper: false, reviewedSubtasks: controls.map(row => row.subtask) },
    ...changes
  };
};

const obligation = (id, outcome = "pass", evidence = ["samples", "derived"]) => ({ id, outcome, evidence });
const reportOf = (changes = {}, fields = {}) => ({
  ...{ version: 1, id: JOB_ID, revision: 62, goal: "strengthen" },
  report: {
    ...{ state: "inconclusive", similar: false },
    obligations: [
      obligation("legality"),
      obligation("validatorControls", "pass", ["samples", "derived", "independent", "reviewed"]),
      { ...obligation("witnesses", "inconclusive", []), missing: "alternative" },
      { ...obligation("validatorControls", "inconclusive", ["independent"]), missing: "subtask-2-illegal" },
      { ...obligation("challenge", "fail", ["derived"]), missing: "quality-challenge-1-near-constant-output" },
      obligation("a-new-check", "fail", [])
    ],
    coverage: [
      { id: 1, cases: 12, distinct: 11 },
      { id: 2, cases: 22, distinct: 22 }
    ],
    targets: [
      { family: "endpoint", kind: "wrong", applicable: 34, tested: 34, unknown: 0, kills: 9 },
      { family: "complexity", kind: "slow", applicable: 22, tested: 20, unknown: 2, kills: 0 },
      { family: "duplicates", kind: "wrong", applicable: 34, tested: 34, unknown: 0, kills: 3, familyVerified: false }
    ],
    changes: {
      ...{ added: [31, 32, 33, 34], removed: [], replaced: [7, 9], newlyDetected: [3], surviving: [2], lost: [1] },
      unknown: 2
    },
    ...{ helper: null, uncoveredFamilies: ["graph", "stability"] },
    mutations: [{ family: "endpoint", tested: 6, rejected: 5, unknown: 1 }],
    ...changes
  },
  repairs: [],
  ...fields
});
const job = (fields = {}) =>
  jobStatus({
    ...{ action: "testdata", goal: "strengthen", engine: "hybrid", status: "failed", phase: "failed", revision: 62 },
    ...{ obligation: "qualification", blocker: "review", publication: { state: "none", activated: 0 }, solution: null },
    counters: { planned: 34, generated: 34, qualified: null, models: 0, judges: 0 },
    ...fields
  });

async function open(t, { page = PAGE, locale = "en_US", status = job(), report, answers = {} } = {}) {
  const detail = jobDetail(false);
  const [site, browser] = await Promise.all([
    startPhoneSite(t, {
      "ai/jobDetail": () => ({
        ...{ ...detail, revision: status.revision, errorCode: null },
        summary: { ...detail.summary, state: status.status, revision: status.revision }
      }),
      [jobRoute()]: () => status,
      [jobRoute("/verification-report")]: () => report,
      "ai/v2/estimate": (_site, body) => estimateOf(body),
      "ai/v2/jobs": () => ({ id: JOB_ID, revision: 1 }),
      ...answers
    }),
    launchChrome(t)
  ]);
  const tab = await openTab(browser, site, locale, { touch: true });
  await tab.resize(390, 844, true);
  await tab.open(site.origin + page);
  tab.sees = text => tab.until(`document.body.innerText.includes(${JSON.stringify(text)})`, true);
  tab.button = name =>
    `[...document.querySelectorAll("button, [role='option'], summary")].find(b => b.innerText.trim() === ${JSON.stringify(name)} && b.checkVisibility())`;
  tab.click = async name => {
    await tab.until(`!!${tab.button(name)} && !${tab.button(name)}.disabled`, true);
    await tab.evaluate(`${tab.button(name)}.click()`);
  };
  tab.type = (id, text) =>
    tab.evaluate(`(() => {
      const field = document.getElementById(${JSON.stringify(id)});
      const kind = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement : HTMLInputElement;
      Object.getOwnPropertyDescriptor(kind.prototype, "value").set.call(field, ${JSON.stringify(text)});
      field.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
  const sent = name => site.requests.filter(request => request.name === name).map(({ body }) => body);
  return { tab, site, sent };
}
const menu = async (tab, item) => {
  await tab.until(`!!document.querySelector('[aria-label="Run an AI step"]')`, true);
  await tab.evaluate(`document.querySelector('[aria-label="Run an AI step"]').click()`);
  await tab.click(item);
};

test(
  "existing data is strengthened from a statement alone, or with somebody's own examples as typed",
  options,
  async t => {
    let lost = true;
    const { tab, sent } = await open(t, {
      page: "/p/1001/files",
      answers: { "ai/v2/jobs": () => (lost ? LOST : { id: JOB_ID, revision: 1 }) }
    });
    await menu(tab, "Strengthen existing data");
    await tab.sees("34 test cases");
    await tab.sees("Expect 3 generations. Up to 6.");
    const plain = { goal: "strengthen", problemId: 1, expectedOwnerId: 7 };
    const [first] = sent("ai/v2/estimate");
    assert.deepEqual({ ...first, expectedRevision: undefined }, { ...plain, expectedRevision: undefined });
    assert.equal(await tab.evaluate(`document.getElementById("ai-work-count").placeholder`), "34");

    await tab.click("Examples you have checked (optional)");
    await tab.click("Add examples for a subtask");
    await tab.sees("Fill in every field of these examples or remove them.");
    assert.equal(await tab.evaluate(`${tab.button("Start strengthening")}.disabled`), true);
    const texts = {
      ...{ input: "0\n", boundary: "100\r\n", answer: "0\n", alternative: "0  \n", invalidOutput: "" },
      invalidInput: "101\n"
    };
    for (const [key, text] of Object.entries(texts)) await tab.type(`ai-example-0-${key}`, text);
    await tab.type("ai-example-0-subtask", "2");
    await tab.type("ai-work-submissions", "12, #15");
    await tab.sees("Your examples for 1 subtask");
    await tab.click("Start strengthening");
    await tab.sees("Checking whether the job was created.");
    lost = false;
    await tab.click("Check creation");
    await tab.until("location.pathname", PAGE);
    const [one, ...again] = sent("ai/v2/jobs");
    assert.ok(again.length);
    for (const same of again) assert.deepEqual(same, one, "a lost answer is asked for with the very same request");
    const { expectedRevision, clientOperationId, ...body } = one;
    assert.match(clientOperationId, /^[0-9a-f-]{36}$/);
    // A text field has no carriage returns of its own
    const controls = [{ subtask: 2, whitespace: "tokens", ...texts, boundary: "100\n" }];
    assert.deepEqual(body, {
      ...{ ...plain, controls, candidateSubmissionIds: [12, 15], optIn: true, scopeDigest: "e".repeat(64) }
    });
    assert.deepEqual(await tab.evaluate("pageErrors"), []);
  }
);

test("a refused program is repaired by a new job that names only where it failed", options, async t => {
  const report = reportOf(
    { state: "fail", changes: null, helper: { role: "validator", source: "<img src=x>" } },
    { goal: "validator", repairs: ["validator"] }
  );
  const { tab, site, sent } = await open(t, { status: job({ goal: "validator" }), report });
  await tab.sees("Verification failed");
  await tab.sees("Draft: Input validator");
  await tab.click("View source");
  await tab.sees("<img src=x>");
  assert.equal(await tab.evaluate(`document.querySelectorAll('img[src="x"]').length`), 0, "a program is only text");
  await tab.click("Repair: Input validator");
  await tab.sees("Repair this file: Input validator");
  await tab.sees("Written from the statement and checked.");
  await tab.click("Start the repair");
  // The fixture returns the same job URL, so its pathname cannot signal a completed request.
  await received(site, ({ name }) => name === "ai/v2/jobs");
  const [{ expectedRevision, clientOperationId, ...body }] = sent("ai/v2/jobs");
  assert.deepEqual(body, {
    ...{ goal: "repair", problemId: 1, expectedOwnerId: 7, optIn: true, scopeDigest: "e".repeat(64) },
    repair: { id: JOB_ID, revision: 62, artifact: "validator" }
  });
});

for (const [locale, words] of [
  [
    "en_US",
    [
      "Insufficient evidence. Review required",
      "present data is unchanged",
      "Lost detection\nEndpoints",
      "Untested combinations\n2",
      "Added cases\n31–34",
      "Replaced cases\n7, 9",
      "Missing: Second solution",
      "disagree on an example of subtask 2. Please check: invalid input",
      "Not covered, for want of a realistic wrong solution: Graph assumptions, Numeric stability",
      "Wrong solution (type of defect not confirmed)",
      "Incorrect solution 2 is unsuitable: it nearly always gives the same answer"
    ]
  ],
  [
    "zh_CN",
    [
      "证据不足，需要复核",
      "数据没有变更",
      "不再检出\n边界",
      "未测试的组合\n2",
      "新增测试点\n31–34",
      "缺少：另一份解法",
      "子任务 2 的样例有争议，请核对：非法输入",
      "未覆盖：图的假设、数值稳定性",
      "错误解法（缺陷类型未确认）",
      "需要更合适的错误解法（第 2 个）：几乎总是输出同一个答案"
    ]
  ]
])
  test(`a report says what isn't known, and fits phones and wide screens (${locale})`, options, async t => {
    const { tab } = await open(t, { locale, report: reportOf() });
    for (const text of words) await tab.sees(text);
    const shown = await tab.evaluate(`document.getElementById("root").innerText`);
    assert.doesNotMatch(shown, /undefined|null|NaN|\[object/);
    assert.ok(shown.indexOf(words[2]) < shown.indexOf(words[4]), "what gets worse comes first");
    // A program that fails says nothing about its type of defect until that is confirmed on its own
    const defects = `[...document.querySelectorAll("tr")].filter(row => row.cells.length === 4 && row.querySelector("td small"))`;
    assert.deepEqual(await tab.evaluate(`${defects}.map(row => row.cells[1].dataset.outcome)`), [
      "pass",
      "fail",
      "inconclusive"
    ]);
    if (locale === "zh_CN") assert.doesNotMatch(shown, /\b(Detected|Subtask|Passed|Validator|Repair)\b/);
    // Checks that passed are a closed list below those that need a look
    const passed = `[...document.querySelectorAll("details")].find(d => /check.* passed|项检查已通过/.test(d.innerText))`;
    assert.equal(await tab.evaluate(`${passed}.open`), false);
    assert.deepEqual(
      await tab.evaluate(`[...${passed}.querySelectorAll("td[data-outcome]")].map(cell => cell.dataset.outcome)`),
      reportOf()
        .report.obligations.map(check => check.outcome)
        .filter(outcome => outcome === "pass")
    );
    for (const [width, height] of [
      [320, 568],
      [390, 844],
      [844, 390],
      [1280, 800]
    ]) {
      await tab.resize(width, height);
      fits(await tab.settled(), `${width}x${height}`);
      const lines = `cell => { const range = document.createRange(); range.selectNodeContents(cell); return new Set([...range.getClientRects()].map(r => Math.round(r.top))).size; }`;
      const headings = `[...document.querySelectorAll("th")].filter(cell => cell.checkVisibility()).map(${lines})`;
      assert.ok(
        (await tab.evaluate(headings)).every(count => count === 1),
        `a heading breaks at ${width}`
      );
    }
    assert.deepEqual(await tab.evaluate("pageErrors"), []);
  });

test("a job that is still checking claims no result", options, async t => {
  const { tab } = await open(t, {
    status: job({ status: "running", phase: "verify", blocker: null, canCancel: true }),
    report: { ...reportOf(), report: null }
  });
  await tab.sees("Verifying. No result yet.");
});
