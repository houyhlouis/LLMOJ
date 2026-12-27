// Run with: node --test packages/frontend/test/contest-pages-browser.test.cjs (needs Chrome or Chromium)
// The contest pages of the real site while others change what they show: contests are added and removed, a manager
// stops being one, a session ends.
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { skip, launchChrome } = require("./helpers/chrome.cjs");
const { AT, refused, startPhoneSite } = require("./helpers/phone-site.cjs");
const options = { skip, timeout: 120000 };

const contest = { id: 1, title: "Contest 1", rule: "acm", description: "", startTime: AT, endTime: AT, isPublic: true };
const detail = {
  ...{ contest, started: true, ended: false, registered: true, canRank: true, manager: false, problems: [] },
  ...{ serverTime: AT, clarifications: { unread: 0 } }
};

async function open(t, page, answers) {
  const [site, browser] = await Promise.all([startPhoneSite(t, answers), launchChrome(t)]);
  const tab = await browser.newTab();
  await tab.send("Page.addScriptToEvaluateOnNewDocument", {
    source: `if (location.protocol === "http:") localStorage.appState ||= ${JSON.stringify(
      JSON.stringify({ token: "cookie:test", locale: "en_US" })
    )};
    // Whether something was ever on the page, if only for a moment
    window.secrets = 0;
    new MutationObserver(() => document.body?.innerText.includes("SECRET") && window.secrets++).observe(document, {
      ...{ subtree: true, childList: true, characterData: true }
    });`
  });
  await tab.open(site.origin + page);
  tab.sees = text => tab.until(`document.body.innerText.includes(${JSON.stringify(text)})`, true);
  tab.gone = text => tab.until(`document.body.innerText.includes(${JSON.stringify(text)})`, false);
  tab.press = async name => {
    const button = `[...document.querySelectorAll("button")].find(b => b.innerText.trim() === ${JSON.stringify(name)})`;
    await tab.until(`!!${button} && !${button}.disabled`, true);
    await tab.evaluate(`${button}.click()`);
  };
  return { tab, site };
}

test("every contest can be reached page by page while some are added and removed", options, async t => {
  let ids = Array.from({ length: 61 }, (_, i) => 61 - i);
  const { tab } = await open(t, "/contests", {
    "contest/list": (_state, { page, cursor }) => {
      const [, before, id] = /^(before:)?(\d+)$/.exec(cursor ?? "") ?? [];
      const shown = before
        ? ids.filter(other => other > id).slice(-30)
        : id
          ? ids.filter(other => other < id).slice(0, 30)
          : ids.slice(30 * (page - 1), 30 * page);
      return {
        contests: shown.map(other => ({ ...contest, id: other, title: `Contest no. ${other}.` })),
        ...{ total: ids.length, canCreate: false },
        nextCursor: ids.at(-1) < shown.at(-1) ? String(shown.at(-1)) : null,
        previousCursor: ids[0] > shown[0] ? `before:${shown[0]}` : null
      };
    }
  });
  const shown = () => tab.evaluate(`document.body.innerText.match(/Contest no\\. \\d+/g).map(x => +x.split(" ")[2])`);
  const arrow = name => `document.querySelector('.pagination [aria-label="${name}"]')`;
  const follow = async (name, first) => {
    assert.equal(await tab.evaluate(`${arrow(name)}.classList.contains("disabled")`), false, name);
    await tab.evaluate(`${arrow(name)}.click()`);
    await tab.until(`(document.body.innerText.match(/Contest no\\. (\\d+)/) ?? [])[1]`, String(first));
  };
  const isDisabled = name => tab.evaluate(`${arrow(name)}.classList.contains("disabled")`);

  await tab.sees("Contest no. 61.");
  assert.equal(await isDisabled("Previous page"), true);
  // Sixty are left, two pages by their number
  ids = ids.filter(id => id !== 50);
  await follow("Next page", 31);
  await follow("Next page", 1);
  assert.deepEqual(await shown(), [1]);
  assert.equal(await isDisabled("Next page"), true);
  await follow("Previous page", 31);
  // Two new ones: the first page of before, and the way to what is new
  ids = [63, 62, ...ids];
  await follow("Previous page", 62);
  assert.equal((await shown()).at(-1), 32);
  await follow("To the top of the list", 63);
  assert.equal(await isDisabled("Previous page"), true);
  assert.equal(await tab.evaluate("location.search"), "");
});

test("the end of the list isn't shown once more on a page behind it", options, async t => {
  let total = 60;
  const { tab } = await open(t, "/contests", {
    "contest/list": (_state, { cursor }) => ({
      contests: Array.from({ length: 30 }, (_, i) => ({ ...contest, id: i + 1, title: `No. ${cursor ?? "top"}/${i}` })),
      ...{ total, canCreate: false, nextCursor: cursor ? null : "next", previousCursor: cursor ? "before:31" : null }
    })
  });
  await tab.sees("No. top/0");
  // By their number there would be a third page now
  total = 61;
  await tab.evaluate(`document.querySelector('.pagination [aria-label="Next page"]').click()`);
  await tab.sees("No. next/0");
  assert.equal(
    await tab.evaluate(`[...document.querySelectorAll(".pagination")].at(-1).innerText.replace(/\\s+/g, " ").trim()`),
    "1 2"
  );
});

test("a list that only counts its pages has its first page, too", options, async t => {
  const { tab } = await open(t, "/p", {
    "problem/queryProblemSet": (_state, { skipCount }) => ({
      result: [1, 2, 3].map(id => ({
        meta: { id: skipCount + id, displayId: skipCount + id, type: "Traditional", isPublic: true, ownerId: 7 },
        title: `Problem no. ${skipCount + id}.`,
        tags: []
      })),
      ...{ count: 120, permissions: {} }
    })
  });
  await tab.sees("Problem no. 1.");
  const arrow = name => `document.querySelector('.pagination [aria-label="${name}"]')`;
  assert.equal(await tab.evaluate(`${arrow("Previous page")}.classList.contains("disabled")`), true);
  await tab.evaluate(`${arrow("Next page")}.click()`);
  await tab.sees("Problem no. 51.");
  await tab.evaluate(`${arrow("Previous page")}.click()`);
  await tab.sees("Problem no. 1.");
});

test("questions that only the jury may see go with the right to answer them", options, async t => {
  let manager = true,
    denied = false,
    broken = false;
  const list = Array.from({ length: 120 }, (_, i) => 120 - i);
  const { tab, site } = await open(t, "/contest/1/clarifications", {
    "contest/detail": () => ({ ...detail, manager }),
    "contest/clarifications": (_state, { cursor }) => {
      if (denied) return refused(403);
      if (broken && cursor) return refused(500);
      // Every fourth one was answered for everybody
      const visible = list.filter(id => (manager || id % 4 === 0) && (!cursor || id < Number(cursor)));
      const page = visible.slice(0, 50);
      return {
        clarifications: page.map(id => ({
          ...{ id, kind: "question", problemId: null, author: null, answer: null, hidden: false, unread: false },
          content: id % 4 ? `Private ${id}!` : `Public ${id}!`,
          createdAt: AT
        })),
        nextCursor: visible.length > 50 ? String(page.at(-1)) : null,
        ...{ canAsk: true, canAnswer: manager, unread: 0 }
      };
    }
  });
  await tab.sees("Private 71!");
  await tab.press("More");
  await tab.sees("Private 21!");
  assert.equal(await tab.evaluate(`document.body.innerText.includes("Private 71!")`), true, "after the first ones");
  await tab.sees("Manage");
  // Somebody else has taken the contest over. The next page is asked for before this page knows, and doesn't come.
  manager = false;
  broken = true;
  list.unshift(...Array.from({ length: 200 }, (_, i) => 1000 - i));
  await tab.press("More");
  await tab.gone("Private");
  await tab.sees("Request failed. Please try again later.");
  broken = false;
  list.splice(0, 200);
  await tab.evaluate(`document.dispatchEvent(new Event("visibilitychange"))`);
  await tab.sees("Public 4!");
  await tab.gone("Manage");
  assert.equal(await tab.evaluate(`document.body.innerText.match(/Public \\d+!/g).length`), 30, "each of them once");
  // And in the end the contest is closed to them
  denied = true;
  await tab.evaluate(`document.dispatchEvent(new Event("visibilitychange"))`);
  await tab.gone("Public");
  assert.ok(site.requests.length > 6);
});

test("a source that arrives after its session has ended isn't shown to a visitor", options, async t => {
  let sent = 0;
  const { tab } = await open(t, "/contest/1/submission/5", {
    "contest/submission": () =>
      sent++
        ? refused(403)
        : {
            submission: { id: 5, status: "Accepted", score: 100, submitTime: AT, codeLanguage: "cpp" },
            content: { code: "SECRET" }
          },
    "contest/detail": async () => {
      if (sent > 1) return detail;
      // The source is on its way when another answer says that nobody is signed in any more
      await new Promise(resolve => setTimeout(resolve, 300));
      return response => {
        response.writeHead(200, { "Content-Type": "application/json", "X-Session-Ended": "1" });
        response.end(JSON.stringify(detail));
      };
    }
  });
  await tab.sees("You do not have permission to access this content or perform this action.");
  assert.ok(sent > 1, "asked again for whoever is here now");
  assert.equal(await tab.evaluate("window.secrets"), 0);
});
