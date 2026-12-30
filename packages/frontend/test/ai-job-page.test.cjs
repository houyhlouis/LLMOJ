// Run: node --test packages/frontend/test/ai-job-page.test.cjs
// What an AI job's page asks for and shows when answers overlap: real page code; the API and widgets are mocked.
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { componentHarness } = require("./helpers/component-harness.cjs");

const ID = "11111111-2222-4333-8444-555555555555";
const detail = (revision, state = "running") => ({
  unchanged: false,
  id: ID,
  revision,
  summary: { id: ID, action: "testdata", state, stage: { kind: "x", step: "x" }, updatedAt: "2026-12-24T00:00:00Z" },
  retry: { options: [], reuses: [], invalidates: [] },
  counters: { cases: {} },
  planIssues: [],
  usage: { limitations: [] },
  providerCancellation: { generations: [] },
  job: null
});
const plain = value => JSON.parse(JSON.stringify(value));
const deferred = () => {
  const result = {};
  result.promise = new Promise((resolve, reject) => Object.assign(result, { resolve, reject }));
  return result;
};
const stub = name => ({ __esModule: true, default: { name }, [name]: { name } });
const text = node =>
  node == null || typeof node === "boolean"
    ? ""
    : typeof node !== "object"
      ? String(node)
      : Array.isArray(node)
        ? node.map(text).join("")
        : typeof node.type === "function"
          ? text(node.type(node.props))
          : text(node.props?.children);

/** What the feed knows of the job that `detail` describes */
const status = (fields = {}) => ({
  ...{ id: ID, revision: 5, action: "testdata", goal: "data", status: "running", phase: "develop", attempt: 1 },
  ...{ engine: "graph", obligation: null, blocker: null, paused: false, milestones: [], cancellation: null },
  publication: { state: "none", activated: 0 },
  counters: { planned: null, generated: null, qualified: null, models: 0, judges: 0 },
  ...{ budget: {}, canCancel: true, resume: [], cursor: "0", updatedAt: "2026-12-24T00:00:00Z" },
  ...fields
});

function jobPage(answer, job = status()) {
  let run,
    interval,
    asked = 0;
  const feed = { status: job, counts: new Map(), behind: false, checking: false, denied: null, reads: 0 };
  const follows = [];
  const requests = [];
  const h = componentHarness("pages/ai/AiJobPage.tsx", {
    user: true,
    props: { id: ID },
    deps: {
      "./api": {
        aiCall: (method, body) => {
          requests.push({ method, ...plain(body) });
          return answer(method, body);
        },
        aiText: (zh, en) => en,
        actionName: value => value,
        aiError: value => value,
        attentionText: value => value.code,
        stageKindName: value => value,
        stepText: value => value
      },
      "./useAiPoll": {
        useAiPoll(callback, _dependencies, intervalMs) {
          run = callback;
          interval = intervalMs;
          return () => asked++;
        }
      },
      "./jobFeed": {
        useJobFeed(id, enabled) {
          follows.push(enabled);
          const known = enabled ? feed : { ...feed, status: null, denied: null };
          return { ...known, refresh: () => feed.reads++ };
        }
      },
      "./AiJobs": { elapsedText: String, problemLabel: () => "" },
      "./AiJobProgress": { ...stub("JobProgress"), awaitsReview: ({ phase }) => phase === "review" },
      "./AiJobDecision": stub("JobDecision"),
      "./AiJobHistory": { ProviderCancellations: { name: "ProviderCancellations" }, Timeline: { name: "Timeline" } },
      "./AiJobPanels": {
        ...Object.fromEntries(
          ["ChecksPanel", "Disclosure", "FilesPanel", "JobBudget", "ReceiptsPanel", "StopFacts"].map(name => [
            name,
            { name }
          ])
        ),
        useJobPart: () => ({ part: null, failed: false, again() {} })
      },
      // Work on a solution has browser tests of its own (ai-solution-browser.test.cjs)
      "./AiSolution": Object.fromEntries(
        ["SolutionChanges", "SolutionChecks", "SolutionOutcome", "SolutionResources"].map(name => [name, { name }])
      ),
      "./jobClient": { readJobVerification: async () => ({}) },
      "./AiScoringReview": { ...stub("AiScoringReview"), AiJudgingSummary: {}, AiRunSummary: {} },
      ...Object.fromEntries(
        [
          "AiRetryPreview",
          "AiMeasurements",
          "AiJobMetrics",
          "AiCandidatePanel",
          "AiBlocking",
          "AiWorkflow",
          "AiPlanIssues",
          "AiRepairs",
          "AiTutorialBinding",
          "AiCoverage",
          "AiEvidence",
          "AiFailureDetails",
          "AiTranslationSuggestions",
          "AiJobResults",
          "AiJobTechnical",
          "AiAllocationReview"
        ].map(name => [`./${name}`, stub(name)])
      )
    }
  });
  return {
    ...h,
    requests,
    feed,
    follows,
    interval: () => interval,
    asked: () => asked,
    poll: () => run(new AbortController().signal),
    shown: () => h.all(node => node.type?.name === "AiMeasurements")[0]
  };
}

test("opening the operation list during a poll still reads the list next", async () => {
  const first = deferred();
  const page = jobPage(() => (page.requests.length === 2 ? first.promise : Promise.resolve(detail(5))));
  await page.poll();
  await page.settle();
  const compact = page.poll();
  const before = page.asked();
  page.shown().props.onDetails(true);
  assert.equal(page.asked(), before + 1);
  // The compact answer brings a newer revision; the list was never part of it
  first.resolve(detail(6));
  await compact;
  await page.settle();
  await page.poll();
  assert.deepEqual(page.requests, [
    { method: "jobDetail", id: ID },
    { method: "jobDetail", id: ID, ifRevision: 5 },
    { method: "jobDetail", id: ID, includeSpans: true }
  ]);
});

test("a finished job is read once more for its last measurements, then only when it changes", async () => {
  const page = jobPage(async () => detail(9, "completed"));
  for (let i = 0; i < 4; i++) {
    await page.poll();
    await page.settle();
  }
  assert.deepEqual(
    page.requests.map(request => request.ifRevision),
    [undefined, undefined, 9, 9]
  );
});

test("a failed poll keeps the last results and asks for everything again; lost access clears them", async () => {
  const answers = [
    async () => detail(3),
    async () => Promise.reject(new Error("offline")),
    async () => Promise.reject(Object.assign(new Error("denied"), { code: "PERMISSION_DENIED" }))
  ];
  const page = jobPage(() => answers.shift()());
  await page.poll();
  await page.settle();
  page.shown().props.onDetails(true);
  await page.poll();
  await page.settle();
  assert.ok(page.shown());
  assert.match(JSON.stringify(page.find("Message").props.children), /offline.*last results/);
  await page.poll();
  await page.settle();
  assert.equal(page.requests[2].ifRevision, undefined);
  assert.equal(page.shown(), undefined);
});

test("access that returns at the same revision shows the job again", async () => {
  let allowed = true;
  const page = jobPage(async (method, body) => {
    if (!allowed) throw Object.assign(new Error("denied"), { code: "PERMISSION_DENIED" });
    return body.ifRevision === 4 ? { unchanged: true, id: ID, revision: 4 } : detail(4);
  });
  const poll = async () => {
    await page.poll();
    await page.settle();
  };
  await poll();
  allowed = false;
  await poll();
  assert.equal(page.shown(), undefined);
  allowed = true;
  await poll();
  assert.equal(page.requests.at(-1).ifRevision, undefined);
  assert.ok(page.shown());
});

test("without access to the test data the job shows what remains, and the rest as soon as the access is there", async () => {
  let mayRead = false;
  const page = jobPage(async (method, { ifRevision }) =>
    mayRead && ifRevision === 5
      ? { unchanged: true, id: ID, revision: 5 }
      : { ...detail(5, "failed"), ...(mayRead ? {} : { testDataWithheld: true }) }
  );
  const poll = async () => {
    await page.poll();
    await page.settle();
  };
  const named = name => page.all(node => node.type?.name === name).map(({ props }) => props);
  const shown = () => ["AiCandidatePanel", "AiMeasurements", "AiWorkflow"].filter(name => named(name).length);
  const message = () => JSON.stringify(named("Message").map(({ content }) => content));
  const buttons = () => named("Button").flatMap(({ children }) => children);
  for (let i = 0; i < 3; i++) await poll();
  assert.deepEqual(shown(), []);
  assert.match(message(), /may not read this problem's test data/);
  assert.deepEqual(buttons(), ["Retry failed step"]);
  // The access changes nothing about the job, so an unchanged one mustn't be the answer
  assert.ok(page.requests.every(({ ifRevision }) => ifRevision === undefined));
  mayRead = true;
  await poll();
  assert.deepEqual(shown(), ["AiCandidatePanel", "AiMeasurements", "AiWorkflow"]);
  assert.doesNotMatch(message(), /test data/);
  // And gone again when it is
  mayRead = false;
  await poll();
  assert.deepEqual(shown(), []);
});

test("an administrator without access to the content sees the usage, and the job once access is given", async () => {
  const metrics = { roles: [], phases: {} };
  const answers = [
    { unchanged: false, id: ID, revision: 7, metrics },
    { unchanged: false, id: ID, revision: 8, metrics: null },
    detail(9)
  ];
  const page = jobPage(async () => answers.shift());
  const poll = async () => {
    await page.poll();
    await page.settle();
  };
  const usage = () => page.all(node => node.type?.name === "AiJobMetrics")[0]?.props.metrics;
  const text = () => JSON.stringify(page.all(node => node.type === "p").map(node => node.props.children));
  await poll();
  assert.deepEqual(plain(usage()), metrics);
  assert.match(text(), /don't have access to this job's content/);
  assert.doesNotMatch(text(), /Loading/);
  assert.equal(page.shown(), undefined);
  await poll();
  assert.equal(usage(), undefined);
  assert.match(text(), /No usage was recorded/);
  await poll();
  assert.equal(page.requests.at(-1).ifRevision, 8);
  assert.ok(page.shown());
  assert.doesNotMatch(text(), /don't have access/);
});

test("prepared test cases are kept apart from those that judge submissions now", async () => {
  const counters = { planned: 20, generated: 20, qualified: 20, models: 0, judges: 0 };
  for (const [state, activated, shown] of [
    ["pending", 0, "Cases checked 20|Awaiting review. Not active."],
    ["active", 20, "Cases in use 20"],
    ["active", null, "Activation unknown"],
    ["superseded", 0, "Cases checked 20|Replaced"],
    ["stale", 0, "Cases checked 20|Problem changed"],
    ["unknown", null, "Cases checked 20|Activation unknown"],
    ["none", 0, "Cases checked 20|Not active"]
  ]) {
    const page = jobPage(
      async () => detail(8, "completed"),
      status({ status: "completed", phase: "completed", publication: { state, activated }, counters })
    );
    await page.poll();
    await page.settle();
    const [outcome] = page.all(node => node.type?.name === "JobOutcome");
    const parts = outcome.type(outcome.props).props.children.filter(Boolean);
    assert.equal(parts.map(text).join("|"), shown);
  }
  // Generated isn't checked
  const stopped = jobPage(
    async () => detail(8, "failed"),
    status({ status: "failed", phase: "failed", counters: { ...counters, generated: 8, qualified: null } })
  );
  await stopped.poll();
  await stopped.settle();
  const [half] = stopped.all(node => node.type?.name === "JobOutcome");
  assert.equal(
    half.type(half.props).props.children.filter(Boolean).map(text).join("|"),
    "Cases generated 8|Not active"
  );
  // Nothing to say while the job is still at work, or when it makes no data
  const page = jobPage(async () => detail(8));
  await page.poll();
  await page.settle();
  const [outcome] = page.all(node => node.type?.name === "JobOutcome");
  assert.equal(outcome.type(outcome.props), null);
});

test("the job's progress comes from its feed, and the rest is read when there is a reason", async () => {
  const page = jobPage(async () => detail(5));
  assert.equal(page.interval(), 3000);
  assert.equal(page.follows.at(-1), false, "nothing is followed before the access is known");
  await page.poll();
  await page.settle();
  assert.equal(page.follows.at(-1), true);
  assert.equal(page.interval(), null);
  // An open section that shows more of the running job keeps it up to date
  const section = title => page.all(node => node.type?.name === "Disclosure" && node.props.title === title)[0].props;
  assert.equal(section("Checks").open, false);
  section("Checks").onToggle(true);
  await page.settle();
  assert.equal(section("Checks").open, true);
  assert.equal(page.interval(), 10000);
  section("Checks").onToggle(false);
  await page.settle();
  assert.equal(page.interval(), null);
  // So does the end of the job
  const asked = page.asked();
  page.feed.status = status({ status: "failed", phase: "failed", blocker: "ambiguity" });
  section("Saved files").onToggle(true);
  await page.settle();
  assert.equal(page.asked(), asked + 1);
  page.feed.behind = true;
  section("Saved files").onToggle(false);
  await page.settle();
  assert.match(
    JSON.stringify(page.all(node => node.type === "p").map(text)),
    /Reconnecting\. Showing the last progress/
  );
});

test("a job that is no longer there for the account leaves nothing on the page", async () => {
  const page = jobPage(async () => detail(5));
  await page.poll();
  await page.settle();
  Object.assign(page.feed, { status: null, denied: { code: "NO_SUCH_JOB" } });
  page.all(node => node.type?.name === "Disclosure")[0].props.onToggle(true);
  await page.settle();
  assert.equal(page.shown(), undefined);
  assert.equal(page.all(node => node.type?.name === "JobProgress").length, 0);
  assert.deepEqual(
    page.all(node => node.type?.name === "Message").map(({ props }) => props.content),
    ["This job is unavailable."]
  );
});

test("a repair that a panel suggests opens the same confirmation as the main button", async () => {
  const page = jobPage(
    async () => ({ ...detail(5, "failed"), job: { id: ID, status: "failed", result: {} } }),
    status({ status: "failed", phase: "failed", resume: [{ mode: "continue" }] })
  );
  await page.poll();
  await page.settle();
  page.all(node => node.type?.name === "AiRepairs")[0].props.onRetry("repair", "std");
  await page.settle();
  const decision = () => page.all(node => node.type?.name === "JobDecision")[0].props;
  assert.deepEqual(plain(decision().choice), { retry: { mode: "repair", role: "std" } });
  decision().onDone();
  assert.equal(page.feed.reads, 1);
});

test("a candidate read that began before the owner's approval doesn't show it as waiting again", async () => {
  const candidate = state => ({
    state,
    digest: "d",
    cases: {},
    referenceAgreement: {},
    rejectedPrograms: [],
    scoreChanges: { rows: [] },
    cost: null
  });
  const late = deferred();
  let reads = 0,
    tick;
  const h = componentHarness("pages/ai/AiCandidatePanel.tsx", {
    user: true,
    component: "AiCandidatePanel",
    props: { jobId: ID },
    deps: {
      "./AiJobMetrics": {},
      "@/utils/hooks/usePoll": {
        usePoll(run) {
          tick = first => run(new AbortController().signal, first);
          return () => void tick(false);
        }
      },
      "./api": {
        aiText: (zh, en) => en,
        aiCall: async method => {
          if (method === "approveCandidate") return { candidate: candidate("approved") };
          return ++reads === 1 ? { candidate: candidate("pending") } : late.promise;
        }
      }
    }
  });
  await tick(true);
  await h.settle();
  const text = () => JSON.stringify(h.all(node => node.type === "p"));
  assert.match(text(), /Waiting for your approval/);
  // The panel reads again just before the owner approves
  void tick(false);
  await h.settle();
  assert.equal(reads, 2);
  await h.click("Button", props => props.primary);
  late.resolve({ candidate: candidate("pending") });
  await h.settle();
  assert.match(text(), /Approved/);
  assert.equal(h.all(node => node.type?.name === "Button").length, 0);
});
