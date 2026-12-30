// Run with: node --test packages/frontend/test/ai-model-settings.test.cjs (all but the first test need Chrome or Chromium)
// The AI settings beyond the basic form, on the real page: nothing that costs money starts by itself or twice, only
// what the owner chose is saved, and edits survive a conflict.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");
const ts = require("typescript");
const { skip, launchChrome } = require("./helpers/chrome.cjs");
const {
  aiConfiguration,
  LOST,
  modelLimits,
  modelRole,
  modelSettings,
  startPhoneSite
} = require("./helpers/phone-site.cjs");

const plain = value => JSON.parse(JSON.stringify(value));

function calculations() {
  const module = { exports: {} };
  const source = fs.readFileSync(path.join(__dirname, "../src/pages/ai/modelSettings.ts"), "utf8");
  vm.runInNewContext(
    ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } })
      .outputText,
    {
      module,
      exports: module.exports,
      require: name => ({ "@/appState": { appState: { locale: "en_US" } }, "./api": { aiText: (_zh, en) => en } })[name]
    }
  );
  return module.exports;
}

test("limits as typed, amounts and preferences keep what is meant and nothing else", () => {
  const { parseLimit, formatMoney, formatCount, cleanPreferences, allowedRetentions } = calculations();
  assert.equal(parseLimit("turns", " 6 "), 6);
  assert.equal(parseLimit("turns", "0"), 0, "zero is a limit");
  assert.equal(parseLimit("turns", ""), undefined, "empty inherits");
  for (const text of ["6.5", "-1", "six", "2000000000", "1e99"]) assert.equal(parseLimit("turns", text), null, text);
  assert.equal(parseLimit("cost", "0.75"), 0.75);
  assert.match(formatMoney(0.000123, "USD"), /^0[.,]000123 USD$/, "a small cost doesn't look like none");
  assert.equal(formatMoney(0, "USD"), "0 USD");
  assert.match(formatMoney(null, "USD"), /Unknown|未知/);
  assert.match(formatCount(null), /Unknown|未知/);
  assert.deepEqual(plain(allowedRetentions("continuation")), ["none", "continuation"]);
  assert.deepEqual(
    plain(
      cleanPreferences({
        currency: "USD",
        roles: { solver: { model: " m ", reasoning: "" }, checker: { model: " " } },
        budgets: { solve: { turns: 0, tokens: undefined }, data: {} }
      })
    ),
    { roles: { solver: { model: "m" } }, budgets: { solve: { turns: 0 } } },
    "no currency without a spending limit"
  );
});

const PREVIEW = {
  confirmation: "one-time-token",
  expiresAt: 1798340000000,
  plan: {
    provider: "chat",
    endpoint: "https://provider.example.com/v1",
    model: "a-model",
    reasoning: "high",
    retention: "background",
    background: true,
    budget: { generations: 14, inputTokens: 24576, outputTokens: 1792, seconds: 60 },
    sends: ["fixedPrompts", "syntheticTool", "syntheticPixel", "syntheticResult", "providerContinuation"],
    estimate: { date: "2026-12-24", currency: "USD", cost: 0.0951 },
    capabilities: ["text"],
    revision: 1,
    validDays: 7
  }
};
const unchecked = () => modelSettings({ preferences: {}, roles: [modelRole("default"), modelRole("solver")] });
const options = { skip, timeout: 120000 };

async function open(t, answers) {
  const [site, browser] = await Promise.all([startPhoneSite(t, answers), launchChrome(t)]);
  const tab = await browser.newTab();
  await tab.send("Page.addScriptToEvaluateOnNewDocument", {
    source: `if (location.protocol === "http:") localStorage.appState ||= ${JSON.stringify(
      JSON.stringify({ token: "cookie:test", locale: "en_US" })
    )};`
  });
  await tab.open(`${site.origin}/ai/configuration`);
  tab.button = name =>
    `[...document.querySelectorAll("button")].find(b => b.innerText.trim() === ${JSON.stringify(name)})`;
  tab.press = async name => {
    await tab.until(`!!${tab.button(name)} && !${tab.button(name)}.disabled`, true);
    await tab.evaluate(`${tab.button(name)}.click()`);
  };
  tab.sees = text => tab.until(`document.body.innerText.includes(${JSON.stringify(text)})`, true);
  // As a person types: React listens to the input event
  tab.type = (label, value) =>
    tab.evaluate(`{
      const input = [...document.querySelectorAll("input")].find(i => (i.getAttribute("aria-label") || i.labels?.[0]?.innerText || "").includes(${JSON.stringify(label)}));
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, ${JSON.stringify(value)});
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }`);
  tab.unfold = name =>
    tab.evaluate(
      `[...document.querySelectorAll("summary")].find(s => s.innerText.startsWith(${JSON.stringify(name)})).click()`
    );
  const sent = name => site.requests.filter(request => request.name === name);
  return { site, tab, sent };
}

test(
  "a check starts only after its preview is confirmed, once, with exactly the shown confirmation",
  options,
  async t => {
    let checked = false;
    const { tab, sent } = await open(t, {
      "ai/modelSettings": () => (checked ? modelSettings() : unchecked()),
      "ai/previewModelCheck": () => PREVIEW,
      "ai/checkModel": () => {
        checked = true;
        return modelSettings().roles[0].check;
      }
    });
    await tab.sees("Ready to use.");
    assert.equal(sent("ai/previewModelCheck").length, 0, "opening the page asks for nothing");
    await tab.press("Check compatibility");
    await tab.sees("Up to 14 generations in 60 seconds.");
    for (const text of ["https://provider.example.com/v1", "one-pixel image", "temporarily store", "0.0951 USD"])
      await tab.sees(text);
    assert.equal(await tab.evaluate(`document.activeElement.innerText.trim()`), "Cancel", "Enter must not spend money");
    assert.equal(sent("ai/checkModel").length, 0);
    await tab.press("Run check · may incur charges");
    await tab.sees("8 capabilities verified");
    assert.deepEqual(
      sent("ai/checkModel").map(({ body }) => body),
      [{ role: "default", confirmation: PREVIEW.confirmation, expiresAt: PREVIEW.expiresAt }]
    );
    await tab.unfold("View results");
    await tab.sees("Disabled by retention settings");
  }
);

test("after a lost answer the page says that it doesn't know, and starts no second check", options, async t => {
  const { tab, sent } = await open(t, {
    "ai/modelSettings": unchecked,
    "ai/previewModelCheck": () => ({ ...PREVIEW, plan: { ...PREVIEW.plan, estimate: null } }),
    "ai/checkModel": () => LOST
  });
  await tab.press("Check compatibility");
  await tab.sees("Cost unknown. A price is missing.");
  await tab.press("Run check · may incur charges");
  await tab.sees("Check status unknown. Refresh before starting another paid check.");
  // The browser itself repeats a request whose connection broke. That can't start a second check: the confirmation is
  // the same, and the server takes it once
  const first = sent("ai/checkModel").map(({ body }) => JSON.stringify(body));
  assert.equal(new Set(first).size, 1);
  assert.equal(await tab.evaluate(`!!${tab.button("Run check · may incur charges")}`), false);
  await tab.press("Refresh");
  await tab.sees("Up to 14 generations in 60 seconds.");
  assert.equal(sent("ai/checkModel").length, first.length, "a new check needs a new click");
});

test("saving sends the revision and only what was chosen; a conflict keeps the edits", options, async t => {
  const revisions = ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"];
  let current = 0,
    refuse = true;
  const saved = [];
  const { tab } = await open(t, {
    "ai/modelSettings": () => ({ ...unchecked(), revision: revisions[current] }),
    "ai/saveModelSettings": (_state, body) => {
      saved.push(body);
      if (refuse) {
        refuse = false;
        current = 1;
        return { error: "MODEL_SETTINGS_CHANGED", message: "MODEL_SETTINGS_CHANGED" };
      }
      return { ...unchecked(), revision: revisions[1], preferences: body.preferences };
    }
  });
  await tab.sees("Ready to use.");
  await tab.unfold("Advanced");
  assert.equal(await tab.evaluate(`${tab.button("Save advanced settings")}.disabled`), true, "nothing to save yet");
  await tab.type("My limit: Maximum turns", "6.5");
  await tab.sees("Enter a whole number from 0 up.");
  await tab.type("My limit: Maximum turns", "6");
  await tab.type("My limit: Spending limit (USD)", "0.75");
  await tab.sees("Unsaved changes");
  await tab.sees("Site default: Also allow background generation");
  await tab.press("Save advanced settings");
  await tab.sees("Settings changed. Reload and review your edits.");
  await tab.press("Reload");
  await tab.until(`[...document.querySelectorAll("input")].some(i => i.value === "0.75")`, true);
  await tab.press("Save advanced settings");
  await tab.sees("Settings saved.");
  const preferences = { currency: "USD", budgets: { solve: { turns: 6, cost: 0.75 } } };
  assert.deepEqual(saved, [
    { revision: revisions[0], preferences },
    { revision: revisions[1], preferences }
  ]);
});

test("roles whose model another provider doesn't have are named, and never sent back", options, async t => {
  const own = { solver: { model: "old-solver" }, tutorial: { model: "a-model" } };
  let changed = false;
  const saved = [];
  const { tab } = await open(t, {
    "ai/modelSettings": () =>
      changed
        ? { ...unchecked(), preferences: { roles: { tutorial: own.tutorial } }, resetRoles: ["solver", "verifier"] }
        : { ...unchecked(), preferences: { roles: own } },
    "ai/saveConfiguration": () => aiConfiguration,
    "ai/saveModelSettings": (_state, { preferences }) => {
      saved.push(preferences);
      return { ...unchecked(), preferences, resetRoles: [] };
    }
  });
  await tab.sees("Ready to use.");
  await tab.unfold("Advanced");
  await tab.sees("old-solver");
  // An edit that isn't saved yet when the provider changes
  await tab.type("My limit: Maximum turns", "6");
  await tab.sees("Unsaved changes");
  changed = true;
  await tab.press("Save");
  await tab.sees("Solution, Independent verification now use the default model.");
  await tab.until(`document.body.innerText.includes("old-solver")`, false);
  await tab.unfold("Advanced");
  await tab.press("View models by role");
  assert.equal(await tab.evaluate("document.activeElement.innerText.trim()"), "Models by role");
  assert.equal(await tab.evaluate(`document.activeElement.closest("details").open`), true);
  await tab.press("Save advanced settings");
  await tab.sees("Settings saved.");
  await tab.until(`document.body.innerText.includes("now use the default model")`, false);
  assert.deepEqual(saved, [{ roles: { tutorial: own.tutorial }, budgets: { solve: { turns: 6 } } }]);
});

test("without prices a spending limit can't be set, but an old one can be cleared", options, async t => {
  const settings = {
    ...modelSettings({
      preferences: { currency: "USD", budgets: { solve: { cost: 1 } } },
      roles: [modelRole("default", { prices: null })]
    }),
    budgets: ["solve", "data"].map(task => ({ task, site: modelLimits(), effective: modelLimits() }))
  };
  const { tab } = await open(t, { "ai/modelSettings": () => settings });
  await tab.sees("Ready to use.");
  await tab.unfold("Advanced");
  await tab.sees("No complete price table.");
  const cost = `[...document.querySelectorAll("input")].find(i => (i.getAttribute("aria-label") || "").startsWith("My limit: Spending limit"))`;
  assert.deepEqual(await tab.evaluate(`({ value: ${cost}.value, disabled: ${cost}.disabled })`), {
    value: "1",
    disabled: false
  });
});
