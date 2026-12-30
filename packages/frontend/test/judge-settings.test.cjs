// The judge settings page: the score allocation checked before saving, and a save that finds the problem changed
// meanwhile. Real handlers; API transport, widgets and the problem type's editor are mocked.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");
const ts = require("typescript");
const yaml = require("js-yaml");
const { componentHarness } = require("./helpers/component-harness.cjs");

const src = path.join(__dirname, "../src");
const plain = value => JSON.parse(JSON.stringify(value));

function loadModule(file) {
  const module = { exports: {} };
  vm.runInNewContext(
    ts.transpileModule(fs.readFileSync(path.join(src, file), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 }
    }).outputText,
    {
      module,
      exports: module.exports,
      // The scoring rules shared with the judge
      require: name => loadModule(name.replace("@judge-protocol/", "../../judge-protocol/src/") + ".ts")
    }
  );
  return module.exports;
}

test("groups whose members all have a weight must add up to 100", () => {
  const { findAllocationError } = loadModule("pages/problem/judge-settings/common/allocation.ts");
  const subtasks = (...weights) => ({ subtasks: weights.map(points => ({ points, testcases: [{}] })) });
  const testcases = (...weights) => ({ subtasks: [{ testcases: weights.map(points => ({ points })) }] });
  const error = judgeInfo => plain(findAllocationError(judgeInfo));

  assert.deepEqual(error(subtasks(30, 70)), null);
  assert.deepEqual(error(subtasks(30, 50)), ["POINTS_SUM_UP_TO_LESS_THAN_100_SUBTASKS", 80]);
  assert.deepEqual(error(subtasks(50, 60)), ["POINTS_SUM_UP_TO_LARGER_THAN_100_SUBTASKS", 110]);
  assert.deepEqual(error(testcases(30, 70)), null);
  assert.deepEqual(error(testcases(0, 0)), ["POINTS_SUM_UP_TO_LESS_THAN_100_TESTCASES", 1, 0]);
  assert.deepEqual(error({ subtasks: [...testcases(100, 0).subtasks, ...testcases(60, 50).subtasks] }), [
    "POINTS_SUM_UP_TO_LARGER_THAN_100_TESTCASES",
    2,
    110
  ]);

  // Members without a weight share the rest, even when that is nothing; detected test cases have no weights
  assert.deepEqual(error(subtasks(30, undefined)), null);
  assert.deepEqual(error(subtasks(100, null)), null);
  assert.deepEqual(error(testcases(null, 30, 20)), null);
  assert.deepEqual(error({}), null);

  // Decimal weights add up exactly, although their binary sums don't
  assert.notEqual(33.4 + 33.3 + 33.3, 100);
  assert.deepEqual(error(subtasks(33.4, 33.3, 33.3)), null);
});

test("a member without a weight shows the share the judge gives it", () => {
  const { defaultWeight } = loadModule("pages/problem/judge-settings/common/allocation.ts");
  const share = (...weights) => defaultWeight(weights.map(points => ({ points })));
  assert.equal(share(undefined, undefined, undefined), 33.33);
  assert.equal(share(40, null, null, null), 20);
  assert.equal(share(99, null, null), 0.5);
  assert.equal(share(100, null), 0);
  assert.equal(share(70, 60, null), 0, "nothing is left");
  assert.equal(share(30, 70), 0);
});

test("opening and saving the settings keeps decimal weights", () => {
  const common = "pages/problem/judge-settings/common";
  const { exports } = componentHarness(`${common}/SubtasksEditor.tsx`, {
    props: { options: {}, judgeInfo: { subtasks: null }, testData: [] },
    deps: {
      uuid: { v4: () => "uuid" },
      "immutability-helper": {},
      "./TestDataFileSelector": { __esModule: true, default: { name: "TestDataFileSelector" } }
    }
  });
  const options = { enableInputFile: true, enableOutputFile: true };
  const saved = (...weights) => {
    const testcases = weights.map(points => ({ inputFile: "1.in", outputFile: "1.out", points }));
    const judgeInfo = exports.default.parseJudgeInfo(
      { subtasks: weights.map(points => ({ scoringType: "Sum", points, testcases })) },
      [],
      options
    );
    exports.default.normalizeJudgeInfo(judgeInfo, options);
    const points = plain(judgeInfo.subtasks.map(subtask => subtask.points ?? null));
    assert.deepEqual(plain(judgeInfo.subtasks[0].testcases.map(testcase => testcase.points ?? null)), points);
    return points;
  };
  assert.deepEqual(saved(12.5, 87.5), [12.5, 87.5]);
  assert.deepEqual(saved(33.4, 33.3, 33.3), [33.4, 33.3, 33.3]);
  assert.deepEqual(saved(30, null), [30, null]);
  assert.deepEqual(saved(0, 100), [0, 100]);
  // What isn't a weight is left out, as before
  assert.deepEqual(saved("50", -5, NaN), [null, null, null]);
  assert.deepEqual(saved(30), [null], "the only one has the whole score");
});

test("a decimal weight can be typed digit by digit", async () => {
  const props = { value: null, placeholder: 50, onChange: points => (props.value = points) };
  const h = componentHarness("pages/problem/judge-settings/common/WeightInput.tsx", { props });
  const type = async value => {
    h.find("Input").props.onChange(null, { value });
    h.render();
    await h.settle();
    return [h.find("Input").props.value, props.value];
  };
  assert.deepEqual(await type("1"), ["1", 1]);
  assert.deepEqual(await type("12"), ["12", 12]);
  assert.deepEqual(await type("12."), ["12.", 12]);
  assert.deepEqual(await type("12.5"), ["12.5", 12.5]);
  // Neither letters, signs, exponents nor more than the whole score
  for (const wrong of ["12.5a", "-1", "1e1", "100.5", "1.2.3"])
    assert.deepEqual(await type(wrong), ["12.5", 12.5], wrong);
  assert.deepEqual(await type(""), ["", null]);
  // A weight that changes elsewhere, e.g. in the settings' source, is shown as it is now
  await type("50.0");
  props.value = 20;
  h.render();
  assert.equal(h.find("Input").props.value, 20);
});

test("the only member of a group has the whole score", () => {
  const { findAllocationError, dropLoneWeight } = loadModule("pages/problem/judge-settings/common/allocation.ts");
  const lone = [{ points: 30 }],
    several = [{ points: 30 }, { points: 70 }];
  dropLoneWeight(lone);
  dropLoneWeight(several);
  dropLoneWeight([]);
  assert.deepEqual(lone, [{}]);
  assert.deepEqual(several, [{ points: 30 }, { points: 70 }]);
  assert.equal(findAllocationError({ subtasks: [{ testcases: lone }] }), null);
});

const file = filename => ({ uuid: filename, filename, size: 1 });
const problem = (values = {}) => ({
  meta: { id: 7, displayId: 1000, type: "Traditional" },
  permissionOfCurrentUser: ["View", "Modify"],
  judgeInfo: { timeLimit: 1000 },
  judgeInfoRevision: "r1",
  submittable: true,
  testData: [file("1.in"), file("1.out")],
  ...values
});

function settingsPage(values = {}) {
  const editor = Object.assign(() => null, {
    parseJudgeInfo: (raw, testData) => ({ ...raw, files: testData.length }),
    normalizeJudgeInfo(judgeInfo) {
      delete judgeInfo.files;
    }
  });
  const h = componentHarness("pages/problem/judge-settings/ProblemJudgeSettingsPage.tsx", {
    admin: true,
    dialogs: true,
    localize: (id, values) => (values ? `${id} ${JSON.stringify(values)}` : id),
    props: { problem: problem(), idType: "id", ProblemTypeEditorComponent: editor },
    api: (name, body) => values.api(name, plain(body ?? {})),
    deps: {
      "js-yaml": yaml,
      uuid: { v4: () => "uuid" },
      "lodash/cloneDeep": plain,
      "../utils": { getProblemIdString: meta => `#${meta.displayId}`, getProblemUrl: meta => `/p/${meta.displayId}` },
      "@/interfaces/ProblemType": {
        ProblemType: { Traditional: "Traditional", Interaction: "Interaction", SubmitAnswer: "SubmitAnswer" }
      },
      "@/components/LazyCodeEditor": { __esModule: true, default: { name: "CodeEditor" } },
      "@/components/CodeBox": { HighlightedCodeBox: { name: "HighlightedCodeBox" } },
      "@/components/JudgeDataReport": { JudgeDataReportView: { name: "JudgeDataReportView" } },
      "@/pages/ai/api": { aiText: (_zh, en) => en },
      "../files/testDataArchive": {
        ProblemActionError: class ProblemActionError extends Error {},
        callProblemAction: async (action, body) => values.api(`problem.${action}`, plain(body ?? {}))
      }
    }
  });
  const button = content => p => p.content === content;
  return {
    ...h,
    editor: () => h.all(node => node.type === editor)[0].props,
    save: () => h.click("Button", button(".submit")),
    press: content => h.click("Button", button(content)),
    button: content => h.find("Button", button(content)).props,
    dialog: () => h.all(node => node.type === "Dialog").length === 1,
    versions: () => h.all(node => node.type?.name === "HighlightedCodeBox" && node.props.title).map(n => n.props),
    saves: () => h.calls.filter(call => call.name === "updateProblemJudgeInfo").map(call => plain(call.body))
  };
}
const conflict = (changed, values = {}) => ({
  response: {
    error: "JUDGE_INFO_CONFLICT",
    conflict: { currentRevision: "r2", currentType: "Traditional", changed, ...values }
  }
});

test("a save names the revision it edits, and the next save the one that save made", async () => {
  let revision = 1;
  const h = settingsPage({ api: () => ({ response: { judgeInfoRevision: `r${++revision}` } }) });
  h.editor().onUpdateJudgeInfo({ timeLimit: 2000 });
  await h.settle();
  assert.deepEqual(h.confirmations, [true]);

  await h.save();
  assert.deepEqual(h.saves(), [
    { problemId: 7, judgeInfo: { timeLimit: 2000 }, submittable: true, expectedRevision: "r1" }
  ]);
  assert.deepEqual(h.toasts, [".submit_success"]);
  assert.deepEqual(h.confirmations, [true, false]);

  await h.save();
  assert.equal(h.saves()[1].expectedRevision, "r2");
});

test("an incomplete allocation isn't sent", async () => {
  const h = settingsPage({ api: () => assert.fail("not sent") });
  h.editor().onUpdateJudgeInfo({
    subtasks: [
      { points: 30, testcases: [{}] },
      { points: 50, testcases: [{}] }
    ]
  });
  await h.settle();
  await h.save();
  assert.deepEqual(h.toasts, [
    '.error.INVALID_JUDGE_INFO.POINTS_SUM_UP_TO_LESS_THAN_100_SUBTASKS ["POINTS_SUM_UP_TO_LESS_THAN_100_SUBTASKS",80]'
  ]);
  assert.equal(h.button(".submit").loading, false);
});

test("a conflicting save shows both versions, and saving mine replaces exactly the version shown", async () => {
  const answers = [conflict(["judgeInfo", "files"]), { response: { judgeInfoRevision: "r3" } }];
  const load = Promise.withResolvers();
  const h = settingsPage({
    api: name => (name === "getProblem" ? load.promise : answers.shift())
  });
  h.editor().onUpdateJudgeInfo({ timeLimit: 2000 });
  await h.settle();
  await h.save();

  // Nothing was saved; what is stored now is still loading, so there's nothing to save over yet
  assert.ok(h.dialog());
  assert.deepEqual(h.toasts, []);
  assert.deepEqual(h.confirmations, [true]);
  assert.deepEqual(plain(h.calls.find(call => call.name === "getProblem").body), {
    id: 7,
    judgeInfo: true,
    testData: true,
    permissionOfCurrentUser: true
  });
  assert.deepEqual(
    h.all(node => node.type === "li").map(node => node.props.children[0]),
    [".conflict.changed.judgeInfo", ".conflict.changed.files"].map(
      id => `${id} ${JSON.stringify({ type: "problem.type.Traditional" })}`
    )
  );
  assert.equal(h.button(".conflict.save_yours").disabled, true);

  load.resolve({
    response: problem({ judgeInfo: { timeLimit: 500 }, judgeInfoRevision: "r2b", testData: [file("1.in")] })
  });
  await h.settle();
  assert.deepEqual(
    h.versions().map(version => [version.title, yaml.load(version.code)]),
    [
      [".conflict.saved_now", { timeLimit: 500 }],
      [".conflict.yours", { timeLimit: 2000 }]
    ]
  );

  await h.press(".conflict.save_yours");
  assert.deepEqual(
    h.saves().map(save => [save.judgeInfo.timeLimit, save.expectedRevision]),
    [
      [2000, "r1"],
      [2000, "r2b"]
    ]
  );
  assert.equal(h.dialog(), false);
  assert.deepEqual(h.toasts, [".submit_success"]);
  // The form goes on with the files it was compared with, and the revision that save made
  assert.equal(h.editor().testData.length, 1);
  answers.push({ response: { judgeInfoRevision: "r4" } });
  await h.save();
  assert.equal(h.saves()[2].expectedRevision, "r3");
});

test("the problem changing once more is another conflict", async () => {
  const answers = [conflict(["submittable"]), conflict(["judgeInfo"])];
  const h = settingsPage({
    api: name =>
      name === "getProblem" ? { response: problem({ judgeInfoRevision: `g${answers.length}` }) } : answers.shift()
  });
  await h.save();
  await h.press(".conflict.save_yours");
  assert.ok(h.dialog());
  assert.deepEqual(
    h.saves().map(save => save.expectedRevision),
    ["r1", "g1"]
  );

  // Going back to the form saves nothing, and the next save is refused again unless mine is confirmed
  await h.press(".conflict.keep_editing");
  assert.equal(h.dialog(), false);
  answers.push(conflict(["judgeInfo"]));
  await h.save();
  assert.equal(h.saves()[2].expectedRevision, "g1");
  assert.ok(h.dialog());
});

test("settings of another problem type can only be dropped", async () => {
  const h = settingsPage({
    api: name =>
      name === "getProblem"
        ? {
            response: problem({ meta: { id: 7, displayId: 1000, type: "Interaction" }, judgeInfo: { interactor: {} } })
          }
        : conflict(["type", "judgeInfo"], { currentType: "Interaction" })
  });
  h.editor().onUpdateJudgeInfo({ timeLimit: 2000 });
  await h.settle();
  await h.save();

  assert.equal(h.button(".conflict.save_yours").disabled, true);
  assert.equal(h.all(node => node.props?.content === ".conflict.type_changed").length, 1);
  // The other type's settings aren't read by this type's editor
  assert.deepEqual(yaml.load(h.versions()[0].code), { interactor: {} });

  h.find("Popup", p => p.trigger?.props.content === ".conflict.reload").props.content.props.onClick();
  assert.deepEqual(h.confirmations, [true, false]);
  assert.ok(h.calls.some(call => call.name === "refresh"));
  assert.equal(h.saves().length, 1);
});

test("the saved settings can be loaded again after a failure", async () => {
  let failing = true;
  const h = settingsPage({
    api: name =>
      name === "getProblem"
        ? failing
          ? { requestError: () => "offline" }
          : { response: problem({ judgeInfoRevision: "r2" }) }
        : conflict(["judgeInfo"])
  });
  await h.save();
  assert.equal(h.versions().length, 0);
  assert.equal(h.button(".conflict.save_yours").disabled, true);

  failing = false;
  await h.press(".conflict.retry");
  assert.equal(h.versions().length, 2);
  assert.equal(h.button(".conflict.save_yours").disabled, false);
});
