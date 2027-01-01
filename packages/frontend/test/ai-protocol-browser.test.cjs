// Run with: node --test packages/frontend/test/ai-protocol-browser.test.cjs (needs Chrome or Chromium)
// Interactive and communication problems in a real browser: nothing about the protocol has to be declared, what is
// declared is sent as it was meant, and the report says who did what, and what nobody has checked.
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { skip, launchChrome } = require("./helpers/chrome.cjs");
const { JOB_ID, jobDetail, jobRoute, jobStatus, startPhoneSite } = require("./helpers/phone-site.cjs");
const { byText, fits, openTab, received, tap } = require("./helpers/site-tab.cjs");
const options = { skip, timeout: 120000 };

const PAGE = `/ai/jobs/${JOB_ID}`;

/** What the server says about a request, as ai/protocol/admission.ts makes it */
const estimateOf = ({ goal, protocol, count }) => ({
  ...{ version: 1, goal, problemId: 1, expectedOwnerId: 7, expectedRevision: "1", scopeDigest: "e".repeat(64) },
  ...{ engine: "hybrid", review: goal === "data" ? "candidate" : "private", permissions: ["site", "ai", "modify"] },
  ...{ obligations: ["compile", "controls"], samples: 1, cases: goal === "data" ? count : 0, assurance: "protocol" },
  models: [...(protocol ? [] : ["contract"]), "solution", "oracle"].map(role => ({
    ...{ role, model: "a-provider/a-model-with-a-long-name", mode: role === "contract" ? "graph" : "action" },
    ...{ reasoning: null, retention: "none", outputTokens: 8192 }
  })),
  ...{ context: 49152, retentionDays: 30, execution: "judges", requires: ["buildReceipts", "protocolExecution"] },
  generations: { minimum: 3, ordinary: 3, maximum: 12 },
  budget: { version: 1, wallMs: 1800000, modelTurns: 12, tools: 40, sessions: 3, repairs: 3, costMicros: null },
  ...{ price: null, existingHelper: true, unchecked: protocol ? [] : ["information_flow", "excess_queries"] }
});

const row = (direction, atMs, bytes, frame, stage = 1) => ({ stage, direction, atMs, bytes, frame });
const checked = (kind, fields = {}) => ({
  ...{ kind, simulator: "author", example: null, fault: null, stage: null, status: "passed", diagnosis: null },
  ...{ truncated: false, transcript: [] },
  ...fields
});
// Both programs of the second example, and one of the third
const UNFIT = ["malformed.2.1", "malformed.2.2", "malformed.3.1"];
const protocol = {
  ...{
    version: 1,
    pin: "a".repeat(64),
    unchecked: ["information_flow", "out_of_range", ...UNFIT],
    roles: ["contestant"]
  },
  ...{ assurance: "none", agreement: "disagree", omitted: 2 },
  checks: [
    checked("link", { simulator: "none" }),
    checked("malformed", { fault: "broken_pipe" }),
    checked("simulate", {
      ...{ simulator: "independent", example: 1, stage: 1, status: "failed", truncated: true },
      diagnosis: { role: "std", cause: "excess_queries" },
      transcript: [
        row("to_solution", 0, 2, "message"),
        row("to_helper", 3, 4, "query"),
        row("to_solution", 5, 2, "answer")
      ]
    })
  ]
};

async function open(t, { type = "Interaction", locale = "en_US", page = "/p/1001/files", status, answers = {} } = {}) {
  const detail = jobDetail(false);
  const [site, browser] = await Promise.all([
    startPhoneSite(t, {
      "ai/v2/estimate": (_site, body) => estimateOf(body),
      "ai/v2/jobs": () => ({ id: JOB_ID, revision: 1 }),
      ...(status
        ? {
            "ai/jobDetail": () => ({
              ...{ ...detail, revision: status.revision, errorCode: null },
              summary: { ...detail.summary, state: status.status, revision: status.revision }
            }),
            [jobRoute()]: () => status
          }
        : {}),
      ...answers
    }),
    launchChrome(t)
  ]);
  site.state.problemType = type;
  const tab = await openTab(browser, site, locale, { touch: true });
  await tab.resize(390, 844, true);
  await tab.open(site.origin + page);
  tab.sees = text => tab.until(`document.body.innerText.includes(${JSON.stringify(text)})`, true);
  const button = name =>
    `[...document.querySelectorAll("button, [role='option'], summary")].find(b => b.innerText.trim() === ${JSON.stringify(name)} && b.checkVisibility())`;
  tab.isOff = name => tab.evaluate(`!${button(name)} || !!${button(name)}.disabled`);
  tab.click = async name => {
    await tab.until(`!!${button(name)} && !${button(name)}.disabled`, true);
    await tab.evaluate(`${button(name)}.click()`);
  };
  tab.type = (id, text) =>
    tab.evaluate(`(() => {
      const field = document.getElementById(${JSON.stringify(id)});
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value").set.call(field, ${JSON.stringify(text)});
      field.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
  const sent = name => site.requests.filter(request => request.name === name).map(({ body }) => body);
  return { tab, site, sent };
}
const menu = async tab => {
  await tab.until(`!!document.querySelector('[aria-label="Run an AI step"]')`, true);
  await tab.evaluate(`document.querySelector('[aria-label="Run an AI step"]').click()`);
};

test(
  "an interactive problem is solved without declaring anything, or with what its author declares",
  options,
  async t => {
    const { tab, sent } = await open(t);
    await menu(tab);
    await tab.sees("Check or draft the helper");
    const items = await tab.evaluate(
      `[...document.querySelectorAll("[role='option']")].map(item => item.innerText.trim())`
    );
    assert.equal(items.includes("Strengthen existing data"), false, "that's for problems with plain output");
    await tab.click("Solve and verify");
    await tab.sees("Extracting the protocol uses one generation.");
    await tab.sees("Not checked: information flow, number of queries");
    const plain = { goal: "solve", problemId: 1, expectedOwnerId: 7, expectedRevision: "1" };
    assert.deepEqual(sent("ai/v2/estimate"), [plain]);

    await tab.click("Protocol details (optional)");
    await tab.type("ai-protocol-0-queries", "many");
    await tab.sees("Check the numbers and lengths above.");
    assert.equal(await tab.isOff("Start solving"), true);
    await tab.type("ai-protocol-0-queries", "3");
    await tab.type("ai-protocol-0-min", "1");
    await tab.type("ai-protocol-0-max", "8");
    await tab.type("ai-protocol-0-incoming", "8\n0 | 1\n\n0 | 1");
    await tab.click("Start solving");
    await tab.until("location.pathname", PAGE);
    const [{ clientOperationId, ...body }] = sent("ai/v2/jobs");
    const either = { oneOf: ["0\n", "1\n"] };
    assert.deepEqual(body, {
      ...{ ...plain, optIn: true, scopeDigest: "e".repeat(64) },
      protocol: {
        stages: [{ integer: { min: 1, max: 8 }, queries: { max: 3 }, incoming: [{ oneOf: ["8\n"] }, either, either] }]
      }
    });
  }
);

for (const [locale, order, words] of [
  [
    ...["en_US", "Solve and verify"],
    [
      "There's no example to run. Only compiling with the problem's interface is checked.",
      "Nothing is simulated or verified independently.",
      "Not checked: information flow"
    ]
  ],
  ["zh_CN", "求解并验证", ["没有可运行的样例", "不会模拟运行，也无法独立核验。", "未检查：信息泄露"]]
])
  test(`without an example to run, the page says so before anything is spent (${locale})`, options, async t => {
    const answers = {
      "ai/v2/estimate": (_site, body) => ({
        ...{ ...estimateOf(body), samples: 0, unchecked: ["information_flow", "simulation", "independence"] }
      })
    };
    const { tab, sent } = await open(t, { locale, answers });
    await tab.until(`!!document.querySelector('[aria-label="Run an AI step"], [aria-label="单步执行 AI 功能"]')`, true);
    await tab.evaluate(
      `document.querySelector('[aria-label="Run an AI step"], [aria-label="单步执行 AI 功能"]').click()`
    );
    await tab.click(order);
    for (const text of words) await tab.sees(text);
    assert.equal(await tab.evaluate(`document.body.innerText.includes("simulator that a separate")`), false);
    assert.equal(sent("ai/v2/jobs").length, 0);
  });

test("the two programs of a communication problem are declared apart", options, async t => {
  const { tab, sent } = await open(t, { type: "Communication" });
  await menu(tab);
  await tab.click("Generate official data");
  await tab.sees("20 test cases");
  await tab.click("Protocol details (optional)");
  await tab.type("ai-protocol-1-payloadBytes", "64");
  await tab.until(`!!document.getElementById("ai-protocol-0-payloadBytes")`, true);
  await tab.click("Start generating");
  await tab.until("location.pathname", PAGE);
  const [body] = sent("ai/v2/jobs");
  assert.deepEqual([body.goal, body.count, body.protocol], ["data", 20, { stages: [{}, { payloadBytes: 64 }] }]);
  for (const key of ["controls", "independent", "limits", "candidateSubmissionIds"])
    assert.equal(key in body, false, key);
});

for (const [locale, words] of [
  [
    "en_US",
    [
      "The simulators disagree. Review the protocol.",
      "Solution: Too many queries",
      "Not checked: information flow, numbers out of range, malformed messages in 2 examples",
      "Solution → helper",
      "Some messages aren't shown."
    ]
  ],
  [
    "zh_CN",
    [
      "两个模拟器的结论不同，请核对协议。",
      "解法：询问次数过多",
      "未检查：信息泄露、超出范围的数值、2 个样例的异常消息",
      "解法 → 交互程序",
      "仅显示部分记录。"
    ]
  ]
])
  test(`the report names cause and side, fits phones and wide screens (${locale})`, options, async t => {
    const status = jobStatus({
      ...{ action: "helper", goal: "helper", engine: "hybrid", status: "failed", phase: "failed", revision: 62 },
      ...{ obligation: "controls", blocker: "review", publication: { state: "none", activated: 0 }, solution: null },
      counters: { planned: null, generated: null, qualified: null, models: 0, judges: 0 }
    });
    const report = {
      ...{ state: "fail", similar: false, obligations: [], coverage: [], targets: [], changes: null, protocol },
      helper: { role: "interactor", source: "int main() {}" }
    };
    const { tab } = await open(t, {
      ...{ locale, page: PAGE, status },
      answers: {
        [jobRoute("/verification-report")]: () => ({
          version: 1,
          id: JOB_ID,
          revision: 62,
          goal: "helper",
          report,
          repairs: []
        })
      }
    });
    for (const text of words) await tab.sees(text);
    // What passed is a closed list below the failures
    const read = () => tab.evaluate(`document.getElementById("root").innerText`);
    const broken = locale === "en_US" ? "broken connection" : "连接中断";
    assert.equal((await read()).includes(broken), false);
    await tab.click(locale === "en_US" ? "2 protocol checks passed" : "2 项协议检查已通过");
    await tab.sees(broken);
    const shown = await read();
    assert.doesNotMatch(shown, /undefined|null|NaN|\[object/);
    assert.ok(shown.indexOf(words[1]) < shown.indexOf(broken), "failures first");
    if (locale === "zh_CN") assert.doesNotMatch(shown, /\b(Passed|Failed|Query|Answer|Simulation|helper)\b/);
    for (const [width, height] of [
      [320, 568],
      [390, 844],
      [844, 390],
      [1280, 800]
    ]) {
      await tab.resize(width, height);
      fits(await tab.settled(), `${width}x${height}`);
    }
    assert.deepEqual(await tab.evaluate("pageErrors"), []);
  });

for (const [type, locale, instructions] of [
  ["Interaction", "en_US", "Submit the required C++ function without main"],
  ["Communication", "zh_CN", "请提交同时实现双方通信函数"]
])
  test(`${type} readers can get the public header and submit functions (${locale})`, options, async t => {
    const meta = { id: 1, displayId: 1001, type, isPublic: true, ownerId: 8, locales: [locale] };
    const statement = {
      meta,
      localizedContentsOfLocale: {
        locale,
        title: "Callbacks",
        contentSections: [{ sectionTitle: "API", type: "Text", text: "Use the supplied header." }]
      },
      judgeInfo: {
        timeLimit: 3000,
        memoryLimit: 1024,
        grader: {},
        extraSourceFiles: { cpp: { "api.hpp": "api.hpp" } },
        subtasks: [{ testcases: [{}] }]
      },
      tagsOfLocale: [],
      samples: [],
      submittable: true,
      permissionOfCurrentUser: ["View"],
      lastSubmission: {}
    };
    const { tab, site, sent } = await open(t, {
      type,
      locale,
      page: "/p/1001",
      answers: {
        "problem/getProblem": (_state, body) =>
          body.additionalFiles
            ? {
                additionalFiles: ["api.hpp", "notes.h", "example.cpp"].map(filename => ({
                  filename,
                  uuid: filename,
                  size: 42
                }))
              }
            : statement,
        "problem/downloadProblemFiles": () => ({
          downloadInfo: [{ filename: "api.hpp", downloadUrl: "/api/example/api.hpp" }]
        }),
        "example/api.hpp": () => response => {
          response.writeHead(200, { "Content-Disposition": 'attachment; filename="api.hpp"' });
          response.end("int solve();");
        }
      }
    });
    await tab.sees("api.hpp");
    assert.doesNotMatch(await tab.evaluate("document.body.innerText"), /notes\.h|example\.cpp/);
    assert.equal(
      sent("problem/getProblem").some(body => body.testData),
      false
    );
    await tab.resize(1280, 600, false);
    await tab.settled();
    assert.equal(await tab.evaluate("document.documentElement.scrollWidth - document.documentElement.clientWidth"), 0);
    await tab.resize(390, 844);
    fits(await tab.settled(), type);
    await tab.send("Page.setDownloadBehavior", { behavior: "deny" });
    await tap(tab, byText("button", "api.hpp"));
    const { body } = await received(site, request => request.name === "problem/downloadProblemFiles");
    assert.deepEqual(body, { problemId: 1, type: "AdditionalFile", filenameList: ["api.hpp"] });
    await received(site, request => request.name === "example/api.hpp");
    await tap(tab, "document.querySelector('[data-problem-action=\"submit\"]')");
    await tab.sees(instructions);
    assert.deepEqual(await tab.evaluate("pageErrors"), []);
  });
