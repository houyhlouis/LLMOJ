// Run with: node --test packages/frontend/test/request-browser.test.cjs (needs Chrome or Chromium)
// The API clients in a real browser: a request that the page no longer needs really ends, a change whose answer got
// lost is reported as one that may have been made, and the browser's console learns nothing about its content.
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { skip, launchChrome } = require("./helpers/chrome.cjs");
const { LOST, startPhoneSite } = require("./helpers/phone-site.cjs");
const { byText, fill, openTab, received, tap } = require("./helpers/site-tab.cjs");

const options = { skip, timeout: 300000 };

test("a search that another one replaces ends in the browser too", options, async t => {
  const found = title => ({
    result: [{ meta: { id: 1, displayId: 1001, type: "Traditional", isPublic: true }, title, resultLocale: "en_US" }],
    count: 1,
    permissions: {}
  });
  const [site, browser] = await Promise.all([
    startPhoneSite(t, {
      "problem/queryProblemSet": (_state, body) =>
        body.keyword === "gra" ? new Promise(() => {}) : found("Shortest path")
    }),
    launchChrome(t)
  ]);
  const tab = await openTab(browser, site, "en_US", { touch: false });
  await tab.resize(1280, 900, false);
  await tab.visit("/", /Latest Problems/);
  const box = `[...document.querySelectorAll(".ui.search input")].find(element => element.checkVisibility())`;
  await fill(tab, box, "gra");
  const slow = await received(site, ({ name, body }) => name === "problem/queryProblemSet" && body.keyword === "gra");
  assert.match(slow.headers["x-request-id"], /^[0-9a-f-]{36}$/);
  assert.equal(slow.givenUp, false);
  await fill(tab, box, "graph");
  await tab.until(`/Shortest path/.test(document.querySelector(".ui.search .results")?.innerText)`, true);
  for (let i = 0; i < 50 && !slow.givenUp; i++) await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(slow.givenUp, true);
  assert.deepEqual(await tab.evaluate("pageErrors"), []);
});

for (const [locale, save, message] of [
  ["en_US", "Submit", "The server's confirmation didn't arrive, so this change may already have been made."],
  ["zh_CN", "提交", "没有收到服务器的确认，这次更改可能已经生效。"]
])
  test(
    `a change whose answer got lost may have been made, and the console stays silent about it (${locale})`,
    options,
    async t => {
      const [site, browser] = await Promise.all([
        startPhoneSite(t, { "homepage/updateHomepageSettings": () => LOST }),
        launchChrome(t)
      ]);
      const tab = await openTab(browser, site, locale);
      const lines = [];
      tab.on("Runtime.consoleAPICalled", ({ type, args }) => lines.push(JSON.stringify([type, args])));
      await tab.resize(390, 844);
      await tab.visit("/homepage-settings", /Announcements|公告/);
      await tap(tab, byText("button", save));
      const said = JSON.stringify(message);
      await tab.until(
        `[...document.querySelectorAll(".noty_body")].some(element => element.innerText.includes(${said}))`,
        true
      );
      const change = site.requests.find(({ name }) => name === "homepage/updateHomepageSettings");
      // The page did send the site's settings, and its session travels with them
      assert.match(JSON.stringify(change.body), /quotes\.example\.com/);
      const about = lines.filter(line => line.includes("homepage/updateHomepageSettings"));
      assert.equal(about.length, 1);
      assert.match(about[0], /API request failed/);
      assert.doesNotMatch(lines.join("\n"), /quotes\.example\.com|cookie:test|"Authorization|AxiosError/);
    }
  );
