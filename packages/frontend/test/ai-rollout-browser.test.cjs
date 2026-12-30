// Run with: node --test packages/frontend/test/ai-rollout-browser.test.cjs (needs Chrome or Chromium)
// Who gets the graph engine and the agent, in a real browser: rules are sent whole and only by whoever saw the newest
// ones, a stop says why it happened, and an incident is reported only after a question.
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { skip, launchChrome } = require("./helpers/chrome.cjs");
const { refused, startPhoneSite } = require("./helpers/phone-site.cjs");
const { fits, openTab } = require("./helpers/site-tab.cjs");
const options = { skip, timeout: 120000 };

const legacy = { engine: "legacy", agent: false };
const rule = (work, fields = {}) => ({
  ...{ work, enabled: false, administrators: null, accountIds: [], listed: null, share: 0, sample: legacy },
  review: false,
  ...fields
});
const rolloutOf = (fields = {}) => ({
  ...{ revision: "r1", paused: false, stopAgent: false, stopGraph: false },
  rules: ["import", "tutorial", "data", "solve", "protocol"].map(work => rule(work)),
  stops: [],
  signals: [
    {
      ...{ target: "graph", reason: "errors", count: 1, total: 12, minimum: 20, percent: 25, windowSeconds: 900 },
      ...{ excluded: 4, accounts: 1, minimumAccounts: 3 }
    },
    { target: "agent", reason: "cost", count: 0, total: 0, minimum: 20, percent: 25, windowSeconds: 900 }
  ],
  limits: {
    ...{ engine: "legacy", agent: false, turns: null, toolCalls: 200, context: null, workspaceBytes: 67108864 },
    ...{ verification: "default", jobSeconds: 3600, artifactDays: 30, traceDays: 14, execution: "judges" },
    ...{ providerRetention: "none", jobRequests: 0 },
    tasks: ["data", "solve", "complete"].map(task => ({
      ...{ task, turns: 12, toolCalls: 40, wallSeconds: 1800, tokens: 180000, outputTokens: 98304, cost: null }
    }))
  },
  ...fields
});

async function open(t, { locale = "en_US", rollout = rolloutOf(), answers = {} } = {}) {
  const state = { rollout };
  const [site, browser] = await Promise.all([
    startPhoneSite(t, {
      "site-management/getSettings": () => ({
        ...{ registrationMode: "open", configuredRegistrationMode: "open", usesOverride: false }
      }),
      "site-management/getAiPolicy": () => ({
        ...{ paused: false, userDailyTokens: 0, userDailyRequests: 0, jobRequests: 500, concurrentRequests: 16 }
      }),
      "site-management/getAiRollout": () => state.rollout,
      "site-management/updateAiRollout": (_site, body) =>
        (state.rollout = { ...state.rollout, ...body, revision: "r2" }),
      ...answers
    }),
    launchChrome(t)
  ]);
  const tab = await openTab(browser, site, locale, { touch: true });
  await tab.resize(390, 844, true);
  await tab.open(`${site.origin}/site-management`);
  await tab.until(`!!document.getElementById("ai-rollout-data-enabled")`, true);
  tab.sees = text => tab.until(`document.body.innerText.includes(${JSON.stringify(text)})`, true);
  // The buttons of this panel only: others on the page have the same names
  tab.button = name =>
    `[...document.getElementById("ai-rollout-data-enabled").closest("section").querySelectorAll("button, summary")].find(b => b.innerText.trim() === ${JSON.stringify(name)})`;
  tab.click = async name => {
    await tab.until(`!!${tab.button(name)} && !${tab.button(name)}.disabled`, true);
    await tab.evaluate(`${tab.button(name)}.click()`);
  };
  tab.set = (id, value) =>
    tab.evaluate(`(() => {
      const field = document.getElementById(${JSON.stringify(id)});
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value").set.call(field, ${JSON.stringify(value)});
      field.dispatchEvent(new Event(field.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
    })()`);
  const sent = name =>
    site.requests.filter(request => request.name === `site-management/${name}`).map(({ body }) => body);
  return { tab, site, state, sent };
}

test("a rule is changed and sent with all the others", options, async t => {
  const { tab, sent } = await open(t);
  assert.equal(await tab.evaluate(`${tab.button("Save")}.disabled`), true);
  await tab.evaluate(`document.getElementById("ai-rollout-data-enabled").click()`);
  await tab.until(`!!document.getElementById("ai-rollout-data-administrators")`, true);
  await tab.set("ai-rollout-data-administrators", "graph-agent");
  await tab.set("ai-rollout-data-listed", "graph");
  await tab.until(`!!document.getElementById("ai-rollout-data-accounts")`, true);
  await tab.set("ai-rollout-data-accounts", "27, x");
  await tab.click("Save");
  await tab.sees("Check the account IDs.");
  assert.equal(await tab.evaluate("document.activeElement.id"), "ai-rollout-data-accounts");
  assert.equal(sent("updateAiRollout").length, 0);
  await tab.set("ai-rollout-data-accounts", "27, 51");
  await tab.set("ai-rollout-data-share", "5");
  await tab.until(`!!document.getElementById("ai-rollout-data-sample")`, true);
  await tab.set("ai-rollout-data-sample", "graph");
  await tab.evaluate(`document.getElementById("ai-rollout-data-review").click()`);
  await tab.click("Save");
  await tab.sees("Saved. New jobs follow these settings.");
  const [body] = sent("updateAiRollout");
  const graph = { engine: "graph", agent: false };
  assert.deepEqual(body, {
    ...{ revision: "r1", paused: false, stopAgent: false, stopGraph: false },
    rules: [
      rule("import"),
      rule("tutorial"),
      rule("data", {
        ...{ enabled: true, administrators: { engine: "graph", agent: true }, accountIds: [27, 51], listed: graph },
        ...{ share: 5, sample: graph, review: true }
      }),
      rule("solve"),
      rule("protocol")
    ]
  });
  assert.equal(await tab.evaluate(`${tab.button("Save")}.disabled`), true);
});

test("what somebody else has changed is never overwritten", options, async t => {
  const { tab, state, sent } = await open(t, {
    answers: {
      "site-management/updateAiRollout": () =>
        refused(409, {
          statusCode: 409,
          error: "AI_ROLLOUT_CHANGED",
          requestId: "00000000-0000-4000-8000-000000000001"
        })
    }
  });
  await tab.evaluate(`document.getElementById("ai-rollout-stopAgent").click()`);
  state.rollout = rolloutOf({ revision: "r9", stopGraph: true });
  await tab.click("Save");
  await tab.sees("The settings were changed in the meantime.");
  await tab.until(`${tab.button("Save")}.disabled`, true);
  assert.equal(await tab.evaluate(`document.getElementById("ai-rollout-stopAgent").checked`), true, "the draft stays");
  await tab.click("Reload and discard my changes");
  await tab.until(`document.getElementById("ai-rollout-stopGraph").checked`, true);
  assert.equal(await tab.evaluate(`document.getElementById("ai-rollout-stopAgent").checked`), false);
  assert.equal(sent("updateAiRollout").length, 1);
});

test("an incident stops new work of both kinds, after a question", options, async t => {
  const at = "2026-12-27T10:00:00.000Z";
  const { tab, sent } = await open(t, {
    answers: {
      "site-management/reportAiIncident": (_site, { reason }) =>
        rolloutOf({
          ...{ revision: "r3", stopAgent: true, stopGraph: true },
          stops: ["agent", "graph"].map(target => ({ target, at, reason }))
        })
    }
  });
  await tab.click("Report an incident");
  await tab.sees("Stop new jobs of the agent and the graph engine now?");
  assert.equal(sent("reportAiIncident").length, 0);
  await tab.set("ai-rollout-incident", "publicationCheck");
  await tab.click("Stop both now");
  await tab.sees("New agent jobs are stopped.");
  await tab.sees("A check failed after publication · ");
  assert.deepEqual(sent("reportAiIncident"), [{ revision: "r1", reason: "publicationCheck" }]);
  assert.equal(await tab.evaluate(`document.getElementById("ai-rollout-stopGraph").checked`), true);
});

for (const [locale, words] of [
  [
    "en_US",
    [
      "Signals of the last 15 minutes",
      "1 of 12",
      "No samples",
      "at least 20 samples, if at least 3 accounts are affected",
      "Not counted: 4 failures of providers and accounts"
    ]
  ],
  [
    "zh_CN",
    [
      "最近 15 分钟的信号",
      "12 个中有 1 个",
      "暂无样本",
      "占比达到 25% 时停止，且至少涉及 3 个账号",
      "另有 4 次服务商或账号自身的失败，不计入"
    ]
  ]
])
  test(`every rule, signal and limit fits phones and wide screens (${locale})`, options, async t => {
    const graph = { engine: "graph", agent: true };
    const { tab } = await open(t, {
      locale,
      rollout: rolloutOf({
        stops: [{ target: "graph", at: "2026-12-27T10:00:00.000Z", reason: "submissions" }],
        rules: ["import", "tutorial", "data", "solve", "protocol"].map(work =>
          rule(work, {
            ...{
              enabled: true,
              administrators: graph,
              accountIds: [27, 51],
              listed: { engine: "legacy", agent: true }
            },
            ...{ share: 25, sample: graph }
          })
        )
      })
    });
    for (const text of words) await tab.sees(text);
    await tab.evaluate(`document.querySelectorAll("#root details").forEach(element => (element.open = true))`);
    const shown = await tab.evaluate(`document.getElementById("ai-rollout-data-enabled").closest("section").innerText`);
    assert.doesNotMatch(shown, /undefined|null|NaN|\[object|\.rollout\./);
    if (locale === "zh_CN") assert.doesNotMatch(shown, /\b(Account|Engine|Agent|Limit|Stop)/i);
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
