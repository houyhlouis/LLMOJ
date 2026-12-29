// Run: node --test packages/frontend/test/ai-measurements.test.cjs
// A job's timing, milestones and cost: real component code; widgets are mocked.
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { componentHarness } = require("./helpers/component-harness.cjs");
const { aiModules } = require("./helpers/transport.cjs");

const id = n => `${String(n).padStart(8, "0")}-2222-4222-8222-222222222222`;
const accounting = {
  requests: 3,
  covered: 3,
  complete: true,
  truncated: false,
  input: 3290,
  uncached: 40,
  read: 3000,
  write: 250,
  output: 120,
  reasoning: 80,
  searchCredits: null,
  cost: 0.012345,
  currency: "USD",
  priceTableVersion: "2026-12-24"
};
const measurements = (values = {}) => ({
  version: 1,
  complete: true,
  retentionDays: 7,
  omitted: 0,
  interrupted: false,
  broken: false,
  wallMs: 90021.4,
  unattributedMs: 7000,
  criticalPathMs: 83021.4,
  serviceMs: 95000,
  criticalPath: [],
  pathOmitted: 0,
  slowest: { id: id(1), logicalId: id(2), kind: "generation", role: "testdata.std", durationMs: 802.2 },
  counters: {},
  durationsMs: {},
  milestones: { compiledSolution: "2026-12-24T12:40:01.000Z", sealed: null },
  accounting,
  reviewWaitMs: null,
  pendingInvalidations: 0,
  firstTokenMs: null,
  firstToolCallMs: null,
  decodeMs: null,
  operations: [],
  operationsOmitted: 0,
  spans: [],
  spansOmitted: 0,
  ...values
});
const summary = (values = {}) => ({
  id: id(9),
  action: "testdata",
  state: "running",
  createdAt: "2026-12-24T12:39:31.000Z",
  ...values
});

// Renders function components too, so the whole panel's text can be read
function panel(props, options = {}) {
  const h = componentHarness("pages/ai/AiMeasurements.tsx", {
    user: true,
    component: "AiMeasurements",
    ...options,
    props: { job: summary(), measurements: measurements(), metrics: null, onDetails() {}, ...props },
    deps: {
      ...aiModules(() => assert.fail("no request")),
      "./AiJobs": {
        elapsedText: ms => `${Math.floor(ms / 60000)}m ${Math.floor(ms / 1000) % 60}s`
      }
    }
  });
  if (options.locale) {
    h.state.locale = options.locale;
    h.render();
  }
  // Hooks inside child components aren't tracked by the harness: they're rendered once, as text
  const text = node => {
    if (node == null || typeof node === "boolean") return "";
    if (typeof node !== "object") return String(node);
    if (Array.isArray(node)) return node.map(text).join("");
    if (typeof node.type === "function") return text(node.type({ ...node.props }));
    return text(node.props?.children);
  };
  return { ...h, text: () => text(h.all(node => node.type === "section" || node.type?.name === "AiJobMetrics")) };
}

test("the summary names the longest path, its slowest operation, tokens by category and the cost", () => {
  const shown = panel().text();
  assert.match(shown, /Running time1m 30s, 1m 23s in measured operations and 7\.0 s elsewhere/);
  assert.match(shown, /Slowest operationTest data · Generate std\.cpp · model · 802 ms/);
  assert.match(shown, /3,290 input, 120 output; of the input 40 uncached, 3,000 cache reads, 250 cache writes/);
  assert.match(shown, /of the output 80 for reasoning/);
  assert.match(shown, /Cost0\.012345 USD \(price table of 2026-12-24\)/);
  assert.match(shown, /3 of 3 calls reported their full usage/);
  assert.doesNotMatch(shown, /missing|yet to arrive/);
});

test("an unknown number is never shown as zero, and a tiny cost isn't rounded to nothing", () => {
  const partial = {
    ...accounting,
    covered: 1,
    complete: false,
    input: null,
    output: null,
    reasoning: null,
    cost: null
  };
  Object.assign(partial, { uncached: null, read: null, write: null, priceTableVersion: null });
  const shown = panel({
    measurements: measurements({
      complete: false,
      wallMs: null,
      unattributedMs: null,
      criticalPathMs: null,
      serviceMs: null,
      slowest: null,
      accounting: partial
    })
  }).text();
  assert.match(shown, /Running timeUnknown/);
  assert.match(shown, /Unknown input, Unknown output/);
  assert.match(shown, /Missing usage or prices prevent a total/);
  assert.match(shown, /1 of 3 calls reported their full usage/);
  assert.match(shown, /Some measurements have yet to arrive/);
  const tiny = panel({ measurements: measurements({ accounting: { ...accounting, cost: 1e-9 } }) }).text();
  assert.match(tiny, /<0\.000001 USD/);
  const free = panel({ measurements: measurements({ accounting: { ...accounting, cost: 0 } }) }).text();
  assert.match(free, /Cost0 USD/);
});

test("milestones show when they happened; expected ones are pending only while data is generated", () => {
  const running = panel().text();
  assert.match(running, /First solution compiled · long 2026-12-24T12:40:01\.000Z · \+30\.0 s/);
  assert.match(running, /Dataset sealed · Pending/);
  // An older server doesn't tell when the job was created
  assert.doesNotMatch(panel({ job: summary({ createdAt: undefined }) }).text(), /NaN|\+/);
  const ended = panel({ job: summary({ state: "failed" }), measurements: measurements({ complete: false }) }).text();
  assert.doesNotMatch(ended, /Pending/);
  assert.match(ended, /Some records are missing/);
  assert.doesNotMatch(panel({ job: summary({ action: "tags" }) }).text(), /Pending/);
});

test("work that wasn't recorded is left out; failures, bytes and omitted records are shown", () => {
  const span = (n, values) => ({
    id: id(n),
    logicalId: id(n),
    kind: "judge",
    role: "qualify",
    attempt: 1,
    attemptId: id(n),
    ...values
  });
  const shown = panel({
    measurements: measurements({
      counters: {
        logicalGenerations: 2,
        generation: 3,
        compile: 4,
        freshBuild: 1,
        upload: 2,
        uploadBytes: 2048,
        uploadFailed: 1
      },
      durationsMs: { compile: 1500 },
      operations: [
        span(3, { durationMs: 900, outcome: "error" }),
        span(4, { durationMs: 5, outcome: "ok", reuse: "build" })
      ],
      operationsOmitted: 7
    })
  }).text();
  assert.match(shown, /Compile requests4 · 1\.5 s/);
  assert.match(shown, /Uploads2 · 2048 B · 1 failed/);
  assert.match(shown, /Verify programs and data · judge · 900 ms · failed/);
  assert.match(shown, /Verify programs and data · judge · 5 ms · build reused/);
  assert.match(shown, /7 records are left out here/);
  assert.doesNotMatch(shown, /Checker launches|Sandbox starts|Peak memory/);
});

test("the full record is read only when its list is opened", () => {
  const opened = [];
  const h = panel({ onDetails: open => opened.push(open) });
  const [details] = h.all(node => node.type === "details");
  const element = { open: true };
  details.props.onToggle({ target: element, currentTarget: element });
  // A nested list's toggle bubbles in React and must not count
  details.props.onToggle({ target: { open: true }, currentTarget: element });
  assert.deepEqual(opened, [true]);
});

test("lists that weren't asked for are loading, not empty", () => {
  const compact = measurements({ pathOmitted: 12, operationsOmitted: 4, spansOmitted: 90 });
  for (const list of ["criticalPath", "operations", "spans"]) delete compact[list];
  const shown = panel({ measurements: compact }).text();
  assert.match(shown, /Loading the recorded operations/);
  assert.doesNotMatch(shown, /left out here/);
});

test("jobs without these records keep the older usage table, or show nothing", () => {
  const metrics = { roles: [], phases: {} };
  const older = panel({ measurements: null, metrics });
  assert.equal(older.all(node => node.type?.name === "AiJobMetrics" && node.props.metrics === metrics).length, 1);
  assert.equal(panel({ measurements: undefined }).all(node => node.type).length, 0);
});

test("the panel is complete in Chinese", () => {
  const shown = panel({}, { locale: "zh_CN" }).text();
  assert.match(shown, /耗时与用量/);
  assert.match(shown, /运行时间1m 30s，其中计时的操作 1m 23s、其他时间 7\.0 秒/);
  assert.match(shown, /输入 3,290，输出 120/);
  assert.match(shown, /首份解答编译通过/);
  assert.doesNotMatch(shown, /Running|Tokens|Pending/);
});
