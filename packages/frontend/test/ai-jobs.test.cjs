// The AI job list against a job table that answers like the backend's `jobsSummary`: sections, and pages that start
// after a cursor's values. Real component and paging; the DOM is mocked.
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { componentHarness } = require("./helpers/component-harness.cjs");

const AT = "2026-11-20T10:00:00.000000Z";
const uuid = n => `${String(n).padStart(8, "0")}-0000-4000-8000-000000000000`;

// `jobs` is the table; every change to it is seen by the next poll
function server(jobs) {
  let revision = 0;
  const sectionOf = {
    attention: job => job.attention || job.state === "failed",
    active: job => ["queued", "running"].includes(job.state),
    history: job => ["completed", "cancelled"].includes(job.state) && !job.attention
  };
  return {
    requests: [],
    // Held requests answer when the test says so
    hold: null,
    touch(job, values) {
      Object.assign(job, values, { revision: ++revision + 1000 });
    },
    async answer(method, body) {
      assert.equal(method, "jobsSummary");
      this.requests.push(body);
      assert.ok(body.limit >= 1 && body.limit <= 100, `limit ${body.limit}`);
      if (this.hold) await this.hold(body);
      const newestFirst = jobs
        .filter(sectionOf[body.section])
        .filter(job => !body.problemId || job.problem?.id === body.problemId)
        .sort((a, b) => (a.createdAt !== b.createdAt ? (a.createdAt < b.createdAt ? 1 : -1) : a.id < b.id ? 1 : -1));
      const version = JSON.stringify([body.section, body.limit, newestFirst.map(job => [job.id, job.revision])]);
      if (body.ifVersion === version) return { unchanged: true, version, section: body.section };
      const after = body.cursor && JSON.parse(body.cursor);
      const rest = newestFirst.filter(
        job => !after || job.createdAt < after.at || (job.createdAt === after.at && job.id < after.id)
      );
      const page = rest.slice(0, body.limit),
        last = page[page.length - 1];
      return {
        unchanged: false,
        version,
        section: body.section,
        total: newestFirst.length,
        paused: false,
        nextCursor: rest.length > page.length ? JSON.stringify({ at: last.createdAt, id: last.id }) : null,
        jobs: page.map(job => ({ ...job }))
      };
    }
  };
}

const job = (n, values = {}) => ({
  id: uuid(n),
  problem: null,
  action: "full",
  state: "completed",
  stage: { kind: "done", step: "done", startedAt: null, elapsedMs: null },
  attention: null,
  relevantAction: { kind: "details", jobId: uuid(n) },
  createdAt: AT,
  updatedAt: AT,
  revision: 1,
  ...values
});

function jobList(jobs, options = {}) {
  const api = server(jobs);
  let run;
  const completed = [];
  const h = componentHarness("pages/ai/AiJobs.tsx", {
    user: true,
    component: "AiJobList",
    ...options,
    props: { onCompleted: ({ id }) => completed.push(id), ...options.props },
    deps: {
      "./api": {
        aiCall: (method, body) => api.answer(method, body),
        aiText: (zh, en) => en,
        actionName: value => value,
        attentionText: attention => attention.code,
        stageKindName: value => value,
        stepText: value => value
      },
      "@/utils/hooks/usePoll": {
        usePoll(callback) {
          run = callback;
          return () => {};
        }
      }
    }
  });
  const button = label => h.all(node => node.type?.name === "Button" && node.props.children?.includes(label))[0];
  return {
    ...h,
    api,
    completed,
    async poll() {
      await run(new AbortController().signal);
      await h.settle();
    },
    startPoll: () => run(new AbortController().signal),
    ids: () => h.all(node => node.type === "li").map(node => node.props["data-job"]),
    has: label => !!button(label),
    start: label => button(label).props.onClick(),
    async press(label) {
      await button(label).props.onClick();
      await h.settle();
    }
  };
}
const OLDER = "Show older jobs",
  OLDER_ATTENTION = "Show older jobs that need your attention";
// The table's IDs, newest first, when all jobs were created at the same time
const newestFirst = jobs => jobs.map(j => j.id).sort((a, b) => (a < b ? 1 : -1));
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

test("every job of a long history can be reached, also among jobs of the same time", async () => {
  const jobs = range(1, 137).map(n => job(n));
  const h = jobList(jobs);
  await h.poll();
  assert.equal(h.ids().length, 10);

  let clicks = 0;
  while (h.has(OLDER)) {
    await h.press(OLDER);
    assert.ok(++clicks < 20);
  }
  assert.deepEqual(h.ids(), newestFirst(jobs));

  // An unchanged history isn't read again
  const before = h.api.requests.length;
  await h.poll();
  assert.equal(h.api.requests.length, before + 3);
  assert.deepEqual(h.ids(), newestFirst(jobs));
});

test("new and finishing jobs join the list without losing or repeating older ones", async () => {
  const jobs = [...range(1, 137).map(n => job(n)), job(200, { state: "running" })];
  const h = jobList(jobs);
  await h.poll();
  await h.press(OLDER);
  await h.press(OLDER);
  assert.equal(h.ids().length, 51);
  const before = h.ids();

  // The running job finishes, and another one, newer than everything, is started
  h.api.touch(jobs.at(-1), { state: "completed" });
  jobs.push(job(201, { state: "queued" }));
  await h.poll();
  assert.deepEqual(h.ids(), [uuid(201), ...before]);
  assert.equal(h.completed.length, 1);

  while (h.has(OLDER)) await h.press(OLDER);
  assert.deepEqual(h.ids(), newestFirst(jobs));
});

test("more new jobs than a first page holds leave no gap", async () => {
  const jobs = range(1, 60).map(n => job(n));
  const h = jobList(jobs);
  await h.poll();
  await h.press(OLDER);
  // Nothing was polled while the tab was in the background
  for (const n of range(61, 95)) jobs.push(job(n));
  await h.poll();
  assert.deepEqual(h.ids(), newestFirst(jobs).slice(0, 35 + 30));
  while (h.has(OLDER)) await h.press(OLDER);
  assert.deepEqual(h.ids(), newestFirst(jobs));
});

test("deleted jobs disappear, and what follows them is still reached once", async () => {
  const jobs = range(1, 80).map(n => job(n));
  const h = jobList(jobs);
  await h.poll();
  await h.press(OLDER);
  await h.press(OLDER);
  assert.equal(h.ids().length, 50);

  // Some shown ones, the one the next page starts after, and some not loaded yet
  for (const n of [80, 75, 40, 31, 30, 10])
    jobs.splice(
      jobs.findIndex(j => j.id === uuid(n)),
      1
    );
  await h.poll();
  assert.deepEqual(
    h.ids().filter(id => !jobs.some(j => j.id === id)),
    []
  );
  while (h.has(OLDER)) await h.press(OLDER);
  assert.deepEqual(h.ids(), newestFirst(jobs));
});

test("a page loaded while the list is being read again is kept", async () => {
  const jobs = range(1, 90).map(n => job(n));
  const h = jobList(jobs);
  await h.poll();
  await h.press(OLDER);

  // The poll reads the 20 loaded jobs again; meanwhile the owner asks for more
  jobs.push(job(91));
  const answer = Promise.withResolvers();
  h.api.hold = body =>
    body.cursor && body.limit < 20 + 10 && !h.api.held ? ((h.api.held = true), answer.promise) : null;
  const polling = h.startPoll();
  await h.settle();
  await h.press(OLDER);
  assert.equal(h.ids().length, 50);
  answer.resolve();
  await polling;
  await h.settle();
  assert.deepEqual(h.ids(), newestFirst(jobs).slice(0, 51));
  while (h.has(OLDER)) await h.press(OLDER);
  assert.deepEqual(h.ids(), newestFirst(jobs));
});

test("jobs that need attention have their own older pages", async () => {
  const failed = range(1, 130).map(n => job(n, { state: "failed", attention: { code: "REVIEW" } }));
  const jobs = [...failed, ...range(201, 215).map(n => job(n))];
  const h = jobList(jobs);
  await h.poll();
  assert.ok(h.has(OLDER_ATTENTION) && h.has(OLDER));

  await h.press(OLDER_ATTENTION);
  await h.press(OLDER_ATTENTION);
  assert.equal(h.has(OLDER_ATTENTION), false);
  const historyHead = newestFirst(jobs).slice(0, 10);
  assert.deepEqual(h.ids(), [...newestFirst(failed), ...historyHead]);

  // The sections' ends are independent
  await h.press(OLDER);
  assert.deepEqual(h.ids(), [...newestFirst(failed), ...newestFirst(jobs).slice(0, 15)]);
});

test("a job is listed once, with its newest state, while it moves between sections", async () => {
  const jobs = [job(1, { state: "running" }), job(2)];
  const h = jobList(jobs);
  await h.poll();
  // It finishes after the active section was read, and before the history was
  h.api.hold = async body => {
    if (body.section !== "history") return;
    await new Promise(resolve => setImmediate(resolve));
    h.api.touch(jobs[0], { state: "completed" });
  };
  await h.poll();
  assert.deepEqual(h.ids(), [uuid(1), uuid(2)]);
  const row = h.all(node => node.type === "li" && node.props["data-job"] === uuid(1))[0];
  assert.match(JSON.stringify(row), /"data-state":"completed"/);
  h.api.hold = null;
  await h.poll();
  assert.deepEqual(h.ids(), [uuid(2), uuid(1)]);
});

test("the filter for jobs that need attention ends with the last of them", async () => {
  const jobs = [job(1), job(2, { state: "failed", attention: { code: "REVIEW" } })];
  const h = jobList(jobs);
  await h.poll();
  await h.press("Show only these");
  assert.deepEqual(h.ids(), [uuid(2)]);
  assert.ok(h.has("Show all jobs"));
  await h.press("Show all jobs");
  assert.deepEqual(h.ids(), [uuid(2), uuid(1)]);

  // The owner watches the last one complete: the history is shown again, and stays shown for later ones
  await h.press("Show only these");
  h.api.touch(jobs[1], { state: "completed", attention: null });
  await h.poll();
  assert.deepEqual(h.ids(), [uuid(2), uuid(1)]);
  assert.equal(h.announcements.length, 1);
  h.api.touch(jobs[0], { attention: { code: "REVIEW" } });
  await h.poll();
  assert.deepEqual(h.ids(), [uuid(1), uuid(2)]);
  assert.ok(h.has("Show only these"));
});

test("a row says whether the data a job made judges submissions, and the page learns which job completed", async () => {
  const publication = (state, activated = 0) => ({ publication: { state, activated } });
  const jobs = [
    job(1, publication("active", 20)),
    job(2, publication("pending")),
    job(3, publication("superseded")),
    job(4, publication("unknown", null)),
    job(5, publication("none")),
    job(6),
    job(7, { state: "running", ...publication("none") })
  ];
  const h = jobList(jobs);
  await h.poll();
  const rows = Object.fromEntries(
    h
      .all(node => node.type === "li")
      .map(row => [row.props["data-job"], /Generated test data: ",?"?([^"]*)/.exec(JSON.stringify(row))?.[1]])
  );
  assert.deepEqual(
    [1, 2, 3, 4, 5, 6, 7].map(n => rows[uuid(n)]),
    [
      "used for judging now",
      "awaiting approval, not used for judging yet",
      "replaced by other data since",
      "it's unknown whether it is used for judging",
      undefined,
      undefined,
      undefined
    ]
  );
  h.api.touch(jobs[6], { state: "completed" });
  await h.poll();
  assert.deepEqual(h.completed, [uuid(7)]);
});

test("the focus goes to the first of the older jobs", async () => {
  const jobs = range(1, 12).map(n => job(n));
  const h = jobList(jobs);
  await h.poll();
  const focused = [];
  h.all(node => node.type === "div")[0].props.ref.current = {
    querySelectorAll: () =>
      h.ids().map(id => ({ dataset: { job: id }, querySelector: () => ({ focus: () => focused.push(id) }) }))
  };
  await h.press(OLDER);
  assert.equal(h.has(OLDER), false);
  assert.deepEqual(focused, [uuid(2)]);
  // Polls don't move it
  jobs.push(job(13));
  await h.poll();
  assert.deepEqual(focused, [uuid(2)]);
});

test("a failed page leaves the list, and can be asked for again", async () => {
  const jobs = range(1, 30).map(n => job(n));
  const h = jobList(jobs);
  await h.poll();
  h.api.hold = () => Promise.reject(new Error("offline"));
  await h.press(OLDER);
  assert.equal(h.ids().length, 10);
  assert.equal(h.all(node => node.type?.name === "Message" && node.props.negative).length, 1);

  // The same while jobs already shown are read again
  h.api.hold = null;
  await h.press(OLDER);
  jobs.push(job(31));
  h.api.hold = body => (body.cursor ? Promise.reject(new Error("offline")) : null);
  await h.poll();
  assert.equal(h.ids().length, 30);
  h.api.hold = null;
  await h.poll();
  assert.deepEqual(h.ids(), newestFirst(jobs).slice(0, 31));
});

test("another account's and another problem's jobs start again", () => {
  const view = (user, props) => {
    const h = componentHarness("pages/ai/AiJobs.tsx", {
      component: "default",
      props,
      deps: {
        "./api": {},
        "@/utils/hooks/usePoll": {},
        "@/appState": { appState: { currentUser: user && { id: user } } }
      }
    });
    return h.all(node => node.type?.name !== undefined || typeof node.type === "function")[0].props.key;
  };
  const keys = [view(1, {}), view(2, {}), view(1, { problemId: 5 }), view(null, {})];
  assert.equal(new Set(keys).size, 4);
  assert.equal(view(1, { problemId: 5, refreshKey: 3 }), keys[2]);
});
