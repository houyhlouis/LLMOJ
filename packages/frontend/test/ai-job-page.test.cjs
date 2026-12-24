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

function jobPage(answer) {
  let run,
    asked = 0;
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
        stageKindName: value => value
      },
      "./useAiPoll": {
        useAiPoll(callback) {
          run = callback;
          return () => asked++;
        }
      },
      "./AiJobs": { elapsedText: String, problemLabel: () => "", stepText: value => value },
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
          "AiFailureDetails"
        ].map(name => [`./${name}`, stub(name)])
      )
    }
  });
  return {
    ...h,
    requests,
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
  page.shown().props.onDetails(true);
  assert.equal(page.asked(), 1);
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
    globals: {
      setInterval(callback) {
        tick = callback;
        return 1;
      }
    },
    deps: {
      "./AiJobMetrics": {},
      "./api": {
        aiText: (zh, en) => en,
        aiCall: async method => {
          if (method === "approveCandidate") return { candidate: candidate("approved") };
          return ++reads === 1 ? { candidate: candidate("pending") } : late.promise;
        }
      }
    }
  });
  await h.settle();
  const text = () => JSON.stringify(h.all(node => node.type === "p"));
  assert.match(text(), /Waiting for your approval/);
  // The panel's timer reads again just before the owner approves
  tick();
  await h.settle();
  assert.equal(reads, 2);
  await h.click("Button", props => props.primary);
  late.resolve({ candidate: candidate("pending") });
  await h.settle();
  assert.match(text(), /Approved and active/);
  assert.equal(h.all(node => node.type?.name === "Button").length, 0);
});
