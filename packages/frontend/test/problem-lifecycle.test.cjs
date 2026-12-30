// Run with: node --test packages/frontend/test/problem-lifecycle.test.cjs
// Archiving, restoring and deleting a problem: the dialog shows what is linked to it before anything happens, deletion
// needs a second, typed confirmation, and managers find archived problems again in the problem set.
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { componentHarness } = require("./helpers/component-harness.cjs");

const summary = changes => ({
  isArchived: false,
  canDelete: true,
  contests: 0,
  retainedGrades: 0,
  keptVersions: 0,
  pendingWork: 0,
  practiceSubmissions: 4,
  hacks: 0,
  selfEvals: 0,
  selfEvalSets: 0,
  aiJobs: 0,
  teams: 0,
  studyLists: 2,
  discussions: 3,
  files: 8,
  ...changes
});

async function dialog(answers) {
  const events = [];
  const h = componentHarness("pages/problem/view/ProblemLifecycleDialog.tsx", {
    props: {
      problemId: 42,
      name: "#1001. A + B",
      confirmation: "1001",
      open: true,
      onClose: () => events.push("close"),
      onChanged: () => events.push("changed"),
      onDeleted: () => events.push("deleted")
    },
    api: (name, body) => {
      assert.deepEqual({ ...body }, { problemId: 42 });
      const answer = answers[name];
      return typeof answer === "function" ? answer() : answer;
    }
  });
  await h.settle();
  const buttons = () => h.all(node => node.type?.name === "Button").map(node => node.props.content);
  const press = content => h.click("Button", props => props.content === content);
  const messages = () => h.all(node => node.type?.name === "Message").map(node => node.props.content);
  const counts = () =>
    Object.fromEntries(
      h
        .all(node => node.type === "div" && node.props.children.some(child => child?.type === "dt"))
        .map(node => node.props.children.map(child => child.props.children[0]))
    );
  const called = () => h.calls.map(call => call.name);
  return { h, events, buttons, press, messages, counts, called };
}

test("the dialog shows every linked record, and archives without deleting anything", async () => {
  const view = await dialog({
    getProblemDeletionSummary: { response: { summary: summary() } },
    archiveProblem: { response: {} }
  });
  assert.deepEqual(view.counts(), {
    ".linked.contests": 0,
    ".linked.retainedGrades": 0,
    ".linked.keptVersions": 0,
    ".linked.pendingWork": 0,
    ".linked.practiceSubmissions": 4,
    ".linked.hacks": 0,
    ".linked.selfEvals": 0,
    ".linked.selfEvalSets": 0,
    ".linked.aiJobs": 0,
    ".linked.teams": 0,
    ".linked.studyLists": 2,
    ".linked.discussions": 3,
    ".linked.files": 8
  });
  assert.deepEqual(view.buttons(), [".delete", ".cancel", ".archive"]);
  await view.press(".archive");
  assert.deepEqual(view.called(), ["getProblemDeletionSummary", "archiveProblem"]);
  assert.deepEqual(view.events, ["close", "changed"]);
  assert.deepEqual(view.h.toasts, [".done.archive"]);
});

test("a problem that contests, grades, kept data or running work still need can only be archived", async () => {
  for (const linked of [{ contests: 1, retainedGrades: 12 }, { keptVersions: 1 }, { pendingWork: 2 }]) {
    const view = await dialog({
      getProblemDeletionSummary: { response: { summary: summary({ canDelete: false, ...linked }) } }
    });
    assert.deepEqual(view.buttons(), [".cancel", ".archive"]);
    assert.deepEqual(view.messages(), [".delete_blocked"]);
    for (const [name, count] of Object.entries(linked)) assert.equal(view.counts()[`.linked.${name}`], count);
  }
});

test("an archived problem can be restored", async () => {
  const view = await dialog({
    getProblemDeletionSummary: { response: { summary: summary({ isArchived: true, canDelete: false }) } },
    restoreProblem: { response: {} }
  });
  assert.deepEqual(view.buttons(), [".cancel", ".restore"]);
  await view.press(".restore");
  assert.deepEqual(view.events, ["close", "changed"]);
});

test("deletion asks again and needs the problem's number", async () => {
  const view = await dialog({
    getProblemDeletionSummary: { response: { summary: summary() } },
    deleteProblem: { response: {} }
  });
  await view.press(".delete");
  assert.deepEqual(view.buttons(), [".cancel", ".delete"]);
  const type = async value => {
    view.h.find("Form.Input").props.onChange(null, { value });
    await view.h.settle();
  };
  const blocked = () => view.h.find("Button", props => props.content === ".delete").props.disabled;
  assert.equal(blocked(), true);
  await type("100");
  assert.equal(blocked(), true);
  // Enter in the field does nothing: it isn't in a form that could be submitted, and it has no key handler
  assert.equal(view.h.find("Form").props.as, "div");
  assert.equal(view.h.find("Form.Input").props.onKeyPress, undefined);
  await type(" #1001 ");
  assert.equal(blocked(), false);
  assert.deepEqual(view.called(), ["getProblemDeletionSummary"], "nothing was deleted so far");
  await view.press(".cancel");
  assert.deepEqual(view.buttons(), [".delete", ".cancel", ".archive"], "back to the first step");
  assert.deepEqual(view.events, []);
  await view.press(".delete");
  assert.equal(blocked(), true, "the number has to be typed again");
  await type("1001");
  await view.press(".delete");
  assert.deepEqual(view.called(), ["getProblemDeletionSummary", "deleteProblem"]);
  assert.deepEqual(view.events, ["close", "deleted"]);
});

test("records linked since the dialog opened stop the deletion and are shown", async () => {
  const view = await dialog({
    getProblemDeletionSummary: { response: { summary: summary() } },
    deleteProblem: { response: { error: "PROBLEM_IN_USE", summary: summary({ canDelete: false, contests: 1 }) } }
  });
  await view.press(".delete");
  view.h.find("Form.Input").props.onChange(null, { value: "1001" });
  await view.h.settle();
  await view.press(".delete");
  assert.equal(view.counts()[".linked.contests"], 1);
  assert.deepEqual(view.messages(), [".changed", ".delete_blocked"]);
  assert.deepEqual(view.buttons(), [".cancel", ".archive"]);
  assert.deepEqual(view.events, []);
});

test("without a summary nothing can be done but trying again", async () => {
  let replies = 0;
  const view = await dialog({
    getProblemDeletionSummary: () =>
      replies++ ? { response: { summary: summary() } } : { requestError: () => "network", requestErrorStatus: 503 }
  });
  assert.deepEqual(view.messages(), [".load_failed"]);
  assert.equal(view.h.find("Message").props.role, "alert");
  assert.deepEqual(view.buttons(), [".retry", ".cancel"]);
  await view.press(".retry");
  assert.deepEqual(view.buttons(), [".delete", ".cancel", ".archive"]);
});

const stub = name => ({ __esModule: true, default: { name }, [name]: { name } });
const problem = (id, meta) => ({
  meta: { id, displayId: 1000 + id, isPublic: true, ...meta },
  title: `Problem ${id}`,
  tags: []
});

async function problemSet({ query = {}, permissions = {}, userId = 7, result = [] } = {}) {
  const requests = [];
  let route, page;
  const options = props => ({
    props,
    api: (name, body) => {
      requests.push(JSON.parse(JSON.stringify(body)));
      return { response: { count: result.length, result, permissions } };
    },
    deps: {
      "@/AppRouter": { defineRoute: value => (route = value), RouteError: Error },
      "@/appState": {
        appState: {
          locale: "en_US",
          currentUser: userId ? { id: userId } : null,
          currentUserHasPrivilege: () => false,
          enterNewPage() {},
          serverPreference: { pagination: { problemSet: 100 } }
        }
      },
      "../problemTag": { sortTags: tags => tags, sortTagColors: colors => colors },
      "../utils": {
        getProblemDisplayName: (_, title) => title,
        getProblemIdString: String,
        getProblemUrl: () => "/p/1"
      },
      "../package/ImportPackageDialog": stub("ImportPackageDialog"),
      "./ProblemTagManager": stub("ProblemTagManager"),
      "./problemSetPreferences": { problemSetPreferences: { showTags: false } },
      "@/components/DifficultyRating": stub("DifficultyRating"),
      "@/components/Pagination": stub("Pagination"),
      "@/components/ProblemSearch": stub("ProblemSearch"),
      "@/components/StatusText": stub("StatusIcon"),
      "@/components/EmojiRenderer": stub("EmojiRenderer"),
      "@/components/UserSearch": stub("UserSearch")
    }
  });
  // The route parses the address and asks for the list; the page then shows what came back
  const empty = {
    searchQuery: { keyword: "", tagIds: [] },
    currentPage: 1,
    response: { count: 0, result: [], permissions }
  };
  componentHarness("pages/problem/problem-set/ProblemSetPage.tsx", options(empty));
  page = await route({ query });
  const h = componentHarness("pages/problem/problem-set/ProblemSetPage.tsx", options(page.props));
  await h.settle();
  const filter = () => h.all(node => node.type?.name === "Menu.Item" && node.props.icon === "archive")[0];
  const target = () => ({ ...h.calls.filter(call => call.name === "navigate").at(-1)?.body.query });
  const labels = () =>
    h.all(node => node.type?.name === "Label").map(node => node.props.content ?? node.props.children);
  return { h, requests, filter, target, labels };
}

test("archived problems are listed only when asked for, and keep the other filters", async () => {
  const active = await problemSet({ query: { keyword: "graph", page: "3" }, permissions: { filterArchived: true } });
  assert.equal("archived" in active.requests[0], false);
  active.filter().props.onClick();
  await active.h.settle();
  assert.deepEqual(active.target(), { keyword: "graph", archived: "" }, "back to the first page");

  const archived = await problemSet({
    query: { archived: "", keyword: "graph" },
    permissions: { filterArchived: true },
    result: [problem(1, { isArchived: true })]
  });
  assert.equal(archived.requests[0].archived, true);
  assert.equal(archived.requests[0].keyword, "graph");
  assert.ok(archived.labels().includes(".archived"), "marked in its row");
});

test("without the privilege, only one's own archived problems can be listed", async () => {
  assert.equal((await problemSet({ userId: null })).filter(), undefined);
  assert.equal((await problemSet({})).filter(), undefined);
  const own = await problemSet({ query: { ownerId: "7" } });
  own.filter().props.onClick();
  await own.h.settle();
  assert.deepEqual(own.target(), { ownerId: "7", archived: "" });
});
