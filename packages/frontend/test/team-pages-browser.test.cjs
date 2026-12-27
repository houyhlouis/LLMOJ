// Run with: node --test packages/frontend/test/team-pages-browser.test.cjs (needs Chrome or Chromium)
// A large team on the real site: the server searches and pages its members and lists, and the page still chooses,
// manages and assigns over all of them.
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { skip, launchChrome } = require("./helpers/chrome.cjs");
const { AT, startPhoneSite } = require("./helpers/phone-site.cjs");
const options = { skip, timeout: 120000 };

const PEOPLE = 230;
const person = i => ({
  userId: i,
  status: i % 50 === 0 ? "applicant" : "member",
  groupId: i % 2 ? 7 : null,
  permissions: [],
  note: `Class ${i % 4}`,
  application: "",
  joinedAt: AT,
  userMeta: { id: i, username: `member${i}` }
});
const matches = ({ search = "", status = "all", group = "all", userIds }) =>
  Array.from({ length: PEOPLE }, (_, i) => person(i + 1)).filter(
    ({ userMeta, note, groupId, ...member }) =>
      `${userMeta.username} ${note}`.includes(search) &&
      (!userIds || userIds.includes(userMeta.id)) &&
      (status === "all" || member.status === { active: "member", pending: "applicant" }[status]) &&
      (group === "all" || group === (groupId ?? "none"))
  );
const slice = (rows, page = 1, size) => rows.slice((page - 1) * size, page * size);

function team() {
  const groups = [{ id: 7, name: "Morning", archived: false }];
  const problems = Array.from({ length: 65 }, (_, i) => ({
    id: i + 1,
    resourceId: i + 1,
    title: `Problem ${i + 1}`,
    archived: i === 2,
    visibility: "team"
  }));
  return {
    "team/get": (_state, { resource, page = 1, search = "", archived }) => {
      const rows = (resource === "problems" ? problems : []).filter(
        row => (archived || !row.archived) && row.title.includes(search)
      );
      return {
        team: { id: 1, name: "A large team", ownerId: 1, memberCount: PEOPLE, joinPolicy: "public", archived: false },
        membership: { userId: 1, status: "member", permissions: [] },
        permissions: ["settings", "members", "problems", "contests", "assignments", "discussions", "files"],
        groups,
        page,
        pageSize: 30,
        resourceTotals: { [resource]: rows.length },
        resources: { [resource]: slice(rows, page, 30) }
      };
    },
    "team/members": (_state, request) => {
      const rows = matches(request);
      return {
        page: request.page ?? 1,
        pageSize: request.pageSize,
        total: rows.length,
        memberTotal: PEOPLE,
        members: slice(rows, request.page, request.pageSize),
        groups
      };
    },
    "team/invitations": () => ({ invitations: [] }),
    "team/manageMembers": () => ({}),
    "team/transfer": () => ({}),
    "team/saveAssignment": () => ({ id: 5 })
  };
}

async function open(t, page, answers = {}) {
  const [site, browser] = await Promise.all([startPhoneSite(t, { ...team(), ...answers }), launchChrome(t)]);
  const tab = await browser.newTab();
  await tab.send("Page.addScriptToEvaluateOnNewDocument", {
    source: `if (location.protocol === "http:") localStorage.appState ||= ${JSON.stringify(
      JSON.stringify({ token: "cookie:test", locale: "en_US" })
    )};
    window.type = (input, value) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    };
    window.field = label => {
      const found = [...document.querySelectorAll("label")].find(({ innerText }) => innerText.startsWith(label));
      return found && found.closest(".field").querySelector("input");
    };`
  });
  await tab.open(site.origin + page);
  const button = name =>
    `[...document.querySelectorAll("button")].find(b => b.innerText.trim().startsWith(${JSON.stringify(name)}))`;
  tab.press = async name => {
    await tab.until(`!!${button(name)} && !${button(name)}.disabled`, true);
    await tab.evaluate(`${button(name)}.click()`);
  };
  tab.sees = text => tab.until(`document.body.innerText.includes(${JSON.stringify(text)})`, true);
  tab.rows = () => tab.evaluate(`document.querySelectorAll("tbody")[0].rows.length`);
  return { tab, sent: name => site.requests.filter(request => request.name === name).map(({ body }) => body) };
}

test("members come page by page, are searched on the server, and all that match can be managed", options, async t => {
  const { tab, sent } = await open(t, "/teams/1?tab=members");
  await tab.sees("Page 1 of 5");
  assert.equal(await tab.rows(), 50);
  assert.deepEqual(sent("team/members"), [{ teamId: 1, page: 1, pageSize: 50, status: "all" }]);

  await tab.evaluate(`document.querySelector('a[value="5"]').click()`);
  await tab.sees("Page 5 of 5");
  await tab.sees("member230");
  assert.equal(await tab.rows(), 30);

  // A search starts on its first page, with one request for what was typed
  await tab.evaluate(`type(field("Search members"), "Class")`);
  await tab.evaluate(`type(field("Search members"), "Class 1")`);
  await tab.sees("Page 1 of 2");
  assert.deepEqual(
    sent("team/members")
      .slice(2)
      .map(({ search, page }) => [search, page]),
    [["Class 1", 1]]
  );

  // Everybody who matches, on all pages, with the state that decides what can be done with them
  await tab.press("Select all 58 matching members");
  await tab.sees("Selected 58");
  await tab.sees("Remove (57)");
  await tab.press("Set group");
  await tab.press("Save");
  await tab.until(`document.body.innerText.includes("Selected 0")`, true);
  const [change] = sent("team/manageMembers");
  assert.equal(change.action, "setGroup");
  assert.deepEqual(
    change.userIds,
    matches({ search: "Class 1", status: "active" }).map(({ userId }) => userId)
  );
});

test("a new owner is found by typing, and only among the active members", options, async t => {
  const { tab, sent } = await open(t, "/teams/1?tab=members");
  await tab.sees("Page 1 of 5");
  await tab.evaluate(
    `[...document.querySelectorAll("tbody tr:nth-child(3) .item")].find(i => i.innerText === "Transfer ownership" || i.textContent === "Transfer ownership").click()`
  );
  await tab.until(`!!field("New owner") && document.querySelector(".modal").innerText.includes("Class 3 (#3)")`, true);
  await tab.evaluate(`type(field("New owner"), "member20")`);
  await tab.until(`!!document.querySelector('.modal [role="option"]')?.innerText.includes("(#20)")`, true);
  const offered = await tab.evaluate(
    `[...document.querySelectorAll('.modal [role="option"]')].map(({ innerText }) => innerText.match(/#(\\d+)/)[1]).join()`
  );
  assert.equal(offered, "20,201,202,203,204,205,206,207,208,209,3", "200 only applied, 3 is chosen now");
  await tab.evaluate(`document.querySelectorAll('.modal [role="option"]')[1].click()`);
  await tab.evaluate(`document.querySelector('.modal input[type="checkbox"]').click()`);
  await tab.press("Save");
  await tab.until(`!document.querySelector(".modal")`, true);
  assert.equal(sent("team/transfer")[0].userId, 201);
});

test("a list reads only its own page, and says how many there are", options, async t => {
  const { tab, sent } = await open(t, "/teams/1?tab=problems");
  await tab.sees("Page 1 of 3");
  await tab.sees("64 in total");
  assert.equal(await tab.rows(), 30);
  assert.deepEqual(
    sent("team/get").map(({ resource, page, archived }) => [resource, page, archived]),
    [
      ["files", undefined, undefined],
      ["problems", 1, false]
    ]
  );
  await tab.evaluate(`document.querySelector('a[value="3"]').click()`);
  await tab.sees("Problem 65");
  await tab.evaluate(
    `[...document.querySelectorAll("label")].find(l => l.innerText === "Show archived").parentElement.querySelector("input").click()`
  );
  await tab.sees("65 in total");
  await tab.sees("Problem 3");
  assert.deepEqual(
    (({ page, archived }) => [page, archived])(sent("team/get").at(-1)),
    [1, true],
    "another filter starts on the first page"
  );
});

test("everybody who matches means the search it was asked for, not the next one", options, async t => {
  const api = team();
  let release;
  const held = new Promise(resolve => (release = resolve));
  const { tab, sent } = await open(t, "/teams/1?tab=members", {
    "team/members": async (state, request) => {
      if (request.pageSize === 100) await held;
      return api["team/members"](state, request);
    }
  });
  await tab.press("Select all 230 matching members");
  await tab.evaluate(`type(field("Search members"), "Class 1")`);
  await tab.sees("Page 1 of 2");
  release();
  await tab.until(
    `[...document.querySelectorAll("button")].some(b => b.innerText.includes("58 matching") && !b.disabled)`,
    true
  );
  await new Promise(resolve => setTimeout(resolve, 300));
  await tab.sees("Selected 0");
  assert.ok(sent("team/members").some(({ pageSize }) => pageSize === 100));
});

test("each of many groups can be chosen", options, async t => {
  const api = team();
  const groups = Array.from({ length: 450 }, (_, i) => ({ id: i + 1, name: `Group ${i + 1}`, archived: false }));
  const paged = ({ groupPage = 1, groupPageSize = 30 }) => ({
    ...{ groupPage, groupPageSize, groupTotal: groups.length },
    groups: slice(groups, groupPage, groupPageSize)
  });
  const { tab, sent } = await open(t, "/teams/1?tab=members", {
    "team/get": (state, request) => ({ ...api["team/get"](state, request), ...paged(request) }),
    "team/members": (state, request) => ({ ...api["team/members"](state, request), ...paged(request) })
  });
  await tab.sees("Page 1 of 5");
  await tab.sees("Group 450");
  assert.deepEqual(
    sent("team/members")
      .filter(({ groupPage }) => groupPage)
      .map(({ groupPage, pageSize }) => [groupPage, pageSize]),
    [
      [2, 1],
      [3, 1]
    ]
  );
});
