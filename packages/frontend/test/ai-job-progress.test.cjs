// Run with: node --test packages/frontend/test/ai-job-progress.test.cjs
// What the page of an AI job says about its progress (src/pages/ai/AiJobProgress.tsx), in both languages: only what was
// observed, and prepared data is never shown as data in use.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");
const ts = require("typescript");

function page(chinese = false) {
  const module = { exports: {} };
  const source = fs.readFileSync(path.join(__dirname, "../src/pages/ai/AiJobProgress.tsx"), "utf8");
  const compilerOptions = {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
    jsx: ts.JsxEmit.React,
    esModuleInterop: true
  };
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions }).outputText, {
    ...{ module, exports: module.exports, Date, setInterval, clearInterval },
    require: name =>
      ({
        react: {
          createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
          useState: value => [value, () => {}],
          useEffect() {}
        },
        "semantic-ui-react": { Icon: "Icon" },
        "./api": { aiText: (zh, en) => (chinese ? zh : en), actionName: name => `<${name}>` },
        "./AiJobs": { elapsedText: ms => `${ms} ms` },
        "./modelSettings": { counted: (count, noun) => `${count} ${noun}${count === 1 ? "" : "s"}` },
        "./Ai.module.less": {}
      })[name] ?? assert.fail(name)
  });
  return module.exports;
}
const text = node =>
  node == null || typeof node === "boolean"
    ? ""
    : typeof node !== "object"
      ? String(node)
      : Array.isArray(node)
        ? node.map(text).join(" ")
        : text(node.props?.children);

const job = (fields = {}) => ({
  ...{ id: "1", revision: 5, action: "testdata", goal: "data", engine: "graph", attempt: 1, status: "running" },
  ...{ phase: "develop", obligation: "solution", blocker: null, paused: false, cancellation: null, resume: [] },
  milestones: ["admitted", "prepare", "develop"].map(phase => ({ phase, at: "2026-12-27T00:00:00.000Z" })),
  publication: { state: "none", activated: 0 },
  counters: { planned: 24, generated: null, qualified: null, models: 0, judges: 0 },
  createdAt: new Date().toISOString(),
  ...fields
});
const reached = (...phases) => ({ milestones: phases.map(phase => ({ phase, at: "2026-12-27T00:00:00.000Z" })) });
const states = fields =>
  page()
    .jobSteps(job(fields))
    .map(({ key, state }) => `${key} ${state}`)
    .join(", ");

test("every kind of work and file that the server names has a name in both languages", () => {
  const contracts = fs.readFileSync(path.join(__dirname, "../../../apps/backend/src/ai/v2/contracts.ts"), "utf8");
  const listed = name => {
    const [, values] = new RegExp(`export const ${name} = choice\\(([^)]*)\\)`).exec(contracts);
    return [...values.matchAll(/"([^"]+)"/g)].map(([, value]) => value);
  };
  const keys = [...listed("obligation"), ...listed("artifactRole")];
  assert.ok(keys.length > 40);
  for (const chinese of [false, true])
    for (const key of keys) {
      const name = page(chinese).workName(key);
      assert.notEqual(name, key, key);
      assert.equal(/[\u4e00-\u9fff]/.test(name), chinese, name);
    }
  assert.equal(page().workName("quality-alt-1"), "Second solution 2");
  assert.equal(page().workNames([]), "None");
});

test("the steps say what was seen, what goes on and what comes next", () => {
  assert.equal(states(), "plan visited, write current, check next, cases next, activate next");
  assert.equal(
    states({ status: "queued", phase: "admitted", obligation: null, ...reached("admitted") }).split(",")[0],
    "plan current"
  );
  // A wait belongs to the work it waits with, and a repair to what was last seen
  assert.match(states({ phase: "wait-tool", obligation: "differential" }), /check current/);
  assert.match(states({ phase: "wait-model", obligation: null }), /write current/);
  assert.match(
    states({ phase: "repair", obligation: "repair", ...reached("prepare", "develop", "verify") }),
    /write visited, check current/
  );
  assert.match(states({ phase: "repair", obligation: "repair", milestones: [] }), /plan unknown, write current/);
  // Checked cases are done, also when a step before them wasn't recorded
  assert.equal(
    states({
      ...{ phase: "activate", obligation: "publication", ...reached("prepare", "qualify", "activate") },
      counters: { planned: 24, generated: 24, qualified: 24, models: 0, judges: 0 }
    }),
    "plan done, write done, check done, cases done, activate current"
  );
});

test("only data that judges submissions checks off the last step", () => {
  const ended = (state, fields = {}) =>
    states({
      ...{ status: "completed", phase: "completed", obligation: null },
      ...reached("prepare", "develop", "qualify", "activate"),
      publication: { state, activated: state === "active" ? 24 : 0 },
      ...fields
    });
  assert.equal(ended("active"), "plan done, write done, check done, cases done, activate done");
  for (const state of ["stale", "superseded", "discarded", "expired", "unknown", "none"])
    assert.match(ended(state), /activate unknown$/, state);
  assert.equal(
    ended("pending", { phase: "review", obligation: "review", blocker: "review", ...reached("qualify", "review") }),
    "plan done, write done, check done, cases done, review current, activate next"
  );
});

test("a failed or cancelled job stops where it was", () => {
  assert.equal(
    states({ status: "failed", phase: "failed", obligation: "differential", blocker: "ambiguity" }),
    "plan visited, write visited, check stopped, cases unknown, activate unknown"
  );
  assert.match(states({ status: "cancelled", phase: "cancelled", obligation: null }), /write stopped, check unknown/);
});

test("a whole problem has its own steps, and other jobs have one", () => {
  const whole = { action: "all", goal: "complete" };
  assert.match(states({ ...whole, phase: "develop", obligation: "metadata" }), /^problem current, plan next/);
  assert.match(states({ ...whole, obligation: "tutorial" }), /problem visited, tutorial current, plan/);
  const single = { action: "translate", goal: "metadata", obligation: "metadata", counters: { planned: null } };
  assert.equal(states(single), "only current");
  assert.equal(states({ ...single, status: "completed", phase: "completed" }), "only done");
  assert.equal(states({ ...single, status: "failed", phase: "failed" }), "only stopped");
  assert.equal(page().jobSteps(job(single))[0].name, "<translate>");
});

test("the headline names the most important thing only", () => {
  const says = (fields, chinese) => page(chinese).jobHeadline(job(fields)).text;
  const stop = state => ({
    state,
    facts: [],
    fence: 5,
    provider: "none",
    remote: "none",
    cleanup: false,
    settled: false
  });
  for (const [fields, en, zh] of [
    [{}, "Running", "进行中"],
    [{ status: "queued" }, "Queued", "排队中"],
    [{ status: "queued", paused: true }, "Jobs paused by the site", "站点已暂停任务"],
    [{ phase: "wait-model" }, "Waiting for the model", "等待模型回复"],
    [{ phase: "wait-tool" }, "Waiting for a judge", "等待评测资源"],
    [{ phase: "repair" }, "Fixing a program", "正在修复程序"],
    [{ status: "failed", blocker: "budget" }, "Job failed", "任务失败"],
    [{ status: "failed", blocker: "review" }, "Your review", "等你确认"],
    [{ status: "completed" }, "Finished", "已完成"],
    [{ status: "completed", publication: { state: "pending" } }, "Your review", "等你确认"],
    [{ status: "cancelled" }, "Cancelled", "已取消"],
    [{ status: "cancelled", cancellation: stop("requested") }, "Cancellation requested", "已请求取消"],
    [{ status: "cancelled", cancellation: stop("stopping") }, "Stopping", "正在停止"],
    [{ status: "cancelled", cancellation: stop("stopped") }, "Cancelled", "已取消"],
    [
      { status: "cancelled", cancellation: stop("unknown") },
      "Cancelled. Stop details unavailable.",
      "已取消，停止详情未知"
    ]
  ]) {
    assert.equal(says(fields), en);
    assert.equal(says(fields, true), zh);
  }
});

test("a reason is given once: not when the headline or a panel below says it", () => {
  const { blockerText } = page();
  assert.equal(blockerText(job({ phase: "wait-model", blocker: "provider" })), "");
  assert.equal(blockerText(job({ status: "queued", blocker: "configuration", paused: true })), "");
  assert.equal(
    blockerText(job({ status: "failed", phase: "failed", blocker: "budget" })),
    "The usage limit was reached."
  );
  const { default: JobProgress } = page();
  const failed = job({ status: "failed", phase: "failed", blocker: "budget" });
  assert.match(text(JobProgress({ job: failed, counts: new Map(), blocked: false })), /usage limit/);
  assert.doesNotMatch(text(JobProgress({ job: failed, counts: new Map(), blocked: true })), /usage limit/);
});

test("an import begins with the private draft, and the chosen work follows", () => {
  const { jobSteps } = page();
  const counters = { planned: null, generated: null, qualified: null, models: 1, judges: 0 };
  const admitted = [{ phase: "admitted", at: "2026-12-27T00:00:00.000Z" }];
  const steps = fields =>
    Array.from(
      jobSteps(job({ action: "import", counters, milestones: admitted, phase: "wait-model", ...fields })),
      ({ name, state }) => `${name}: ${state}`
    );
  assert.deepEqual(steps({ goal: "import", obligation: "import" }), ["Create private draft: current"]);
  assert.deepEqual(steps({ goal: "metadata", obligation: "tags" }), [
    "Create private draft: visited",
    "Prepare problem: current"
  ]);
  const complete = steps({ goal: "complete", obligation: "import" });
  assert.deepEqual(complete.slice(0, 3), [
    "Create private draft: current",
    "Prepare problem: next",
    "Plan test data: next"
  ]);
});

test("counts are shown for the work in progress, as they were reported", () => {
  const shown = (fields, counts = [], chinese) =>
    text(page(chinese).default({ job: job(fields), counts: new Map(counts), blocked: false })).replace(/\s+/g, " ");
  const counters = { planned: 24, generated: 8, qualified: null, models: 0, judges: 0 };
  assert.match(shown({ phase: "qualify", obligation: "final", counters }), /Cases generated 8 \/ 24/);
  assert.match(
    shown({ phase: "qualify", obligation: "final", counters }, [["final", { attempt: 1, count: 1200, total: null }]]),
    /Cases generated 1,200 /
  );
  // A count of the attempt before says nothing about this one
  assert.match(
    shown({ phase: "qualify", obligation: "final", counters }, [["final", { attempt: 0, count: 20, total: 24 }]]),
    /Cases generated 8 \/ 24/
  );
  assert.match(
    shown({ phase: "verify", obligation: "differential" }, [["differential", { attempt: 1, count: 40, total: 64 }]]),
    /Small-case comparisons · 40 \/ 64/
  );
  assert.doesNotMatch(shown(), /Cases generated|Generation tasks/);
  assert.match(shown({ counters: { ...counters, models: 2, judges: 1 } }), /Generation tasks 2 · Judge tasks 1/);
  assert.match(shown({ counters: { ...counters, models: 2, judges: 1 } }, [], true), /生成任务 2 项，评测任务 1 项/);
  assert.match(shown(), /Elapsed/);
  assert.doesNotMatch(shown({ status: "completed", phase: "completed" }), /Elapsed|Cases generated/);
  assert.match(shown({}, [], true), /规划测试数据 已进行 .*编写程序 当前 .*启用数据 待处理/);
});

test("work on a helper program has steps of its own, and strengthening has those of test data", () => {
  const { jobSteps } = page();
  const steps = fields =>
    Array.from(jobSteps(job({ engine: "hybrid", ...fields })), ({ name, state }) => `${name}: ${state}`);
  const none = { planned: null, generated: null, qualified: null, models: 0, judges: 1 };
  assert.deepEqual(steps({ goal: "validator", counters: none, phase: "verify", obligation: "controls" }), [
    "Read problem: visited",
    "Write programs: visited",
    "Check examples: current",
    "Save result: next"
  ]);
  assert.equal(steps({ goal: "repair", counters: none, phase: "repair", obligation: "repair" }).length, 4);
  const strengthen = steps({ goal: "strengthen", counters: { ...none, planned: 34 }, obligation: "oracle" });
  assert.equal(strengthen[0], "Plan test data: visited");
  assert.equal(strengthen.length, 5);
});
