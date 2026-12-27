// Run with: node --test packages/frontend/test/site-pages-browser.test.cjs (needs Chrome or Chromium)
// Pages that read things only when they're needed, on the real site: the details of the audit log, and what the judges
// can take.
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { skip, launchChrome } = require("./helpers/chrome.cjs");
const { LONG_NAME, startPhoneSite } = require("./helpers/phone-site.cjs");
const { press } = require("./helpers/site-tab.cjs");
const options = { skip, timeout: 120000 };

async function open(t, page, answers) {
  const [site, browser] = await Promise.all([startPhoneSite(t, answers), launchChrome(t)]);
  const tab = await browser.newTab();
  await tab.send("Page.addScriptToEvaluateOnNewDocument", {
    source: `if (location.protocol === "http:") localStorage.appState ||= ${JSON.stringify(
      JSON.stringify({ token: "cookie:test", locale: "en_US" })
    )};`
  });
  await tab.open(site.origin + page);
  const button = name =>
    `[...document.querySelectorAll("button")].find(b => b.innerText.trim() === ${JSON.stringify(name)})`;
  tab.press = async name => {
    await tab.until(`!!${button(name)} && !${button(name)}.disabled`, true);
    await tab.evaluate(`${button(name)}.click()`);
  };
  tab.sees = text => tab.until(`document.body.innerText.includes(${JSON.stringify(text)})`, true);
  return { tab, sent: name => site.requests.filter(request => request.name === name).map(({ body }) => body) };
}

test("an audit entry's details are read when it's opened, and the days go out as local midnights", options, async t => {
  const { tab, sent } = await open(t, `/u/${LONG_NAME}/edit/audit?from=2026-12-01&until=2026-12-02`);
  await tab.sees("View changes");
  const [list] = sent("user/queryAuditLogs");
  assert.equal(list.detailId, undefined);
  const zone = await tab.evaluate(`new Date(2026, 11, 1).toISOString() + " " + new Date(2026, 11, 3).toISOString()`);
  assert.equal(`${list.from} ${list.until}`, zone, "the last day is part of the range");
  await tab.press("View changes");
  await tab.sees("Before");
  await tab.sees("After");
  assert.deepEqual(
    sent("user/queryAuditLogs").map(({ detailId }) => detailId),
    [undefined, 1]
  );
  assert.equal(await tab.evaluate(`document.querySelectorAll("button[aria-expanded=true]").length`), 1);
  await tab.press("Close");
  await tab.until(`document.body.innerText.includes("Before")`, false);
});

test("an administrator sees first what no judge can take", options, async t => {
  const { tab } = await open(t, "/judge-machine");
  await tab.sees("Judge capacity");
  await tab.sees("No compatible judge");
  const first = await tab.evaluate(
    `[...document.querySelectorAll("h2")].find(h => h.innerText.includes("Judge capacity")).parentElement.parentElement.querySelector("tbody tr.negative").innerText`
  );
  assert.match(first, /AI execution[^]*32-bit[^]*No compatible judge/);
  await tab.sees("Check judge connections, task types, architecture and protocol versions.");
});

test("the days of an account's calendar can be read with the keyboard", options, async t => {
  const { tab } = await open(t, `/u/${LONG_NAME}`, {
    "user/getUserDetail": () => ({
      meta: { id: 2, username: LONG_NAME, nickname: "", bio: "", avatar: "gravatar:", rating: 1500 },
      information: { organization: "", location: "", url: "", telegram: "", qq: "", github: "" },
      ...{ rank: 1, hasPrivilege: false, activityAvailable: true },
      submissionCountPerDay: Array.from({ length: 377 }, (_, i) => i % 5)
    })
  });
  const graph = `document.querySelector('[role="group"][aria-label^="Submissions on each day"]')`;
  await tab.until(`!!${graph}`, true);
  const said = `document.querySelector('.visually-hidden[role="status"]')?.innerText.trim()`;
  await tab.evaluate(`${graph}.focus()`);
  await tab.until(`!!${said}`, true);
  const last = await tab.evaluate(said);
  assert.match(last, /submission|No submissions/);
  await tab.until(`document.querySelectorAll("[data-shown]").length`, 1);
  await press(tab, "ArrowUp", 38);
  await tab.until(`${said} !== ${JSON.stringify(last)}`, true);
  await press(tab, "ArrowDown", 40);
  await tab.until(said, last);
  // Never past the last day
  await press(tab, "ArrowRight", 39);
  await press(tab, "Home", 36);
  await tab.until(`${said} !== ${JSON.stringify(last)}`, true);
  await press(tab, "End", 35);
  await tab.until(said, last);
  await tab.evaluate(`${graph}.blur()`);
  await tab.until(`document.querySelectorAll("[data-shown]").length`, 0);
});
