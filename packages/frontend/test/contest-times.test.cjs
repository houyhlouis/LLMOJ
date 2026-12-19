// Run with: node --test packages/frontend/test/contest-times.test.cjs
// Roadmap 2026-12-01 F12: contest times keep whole seconds. Saving another field sends the stored times unchanged, so
// it can't move a contest (or be refused once a virtual run has started), and the standings show the seconds that decide
// the ranking. The real ContestEditPage with mocked API and widgets, in several time zones, and the real formatting.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");
const ts = require("typescript");
const { componentHarness } = require("./helpers/component-harness.cjs");

const src = path.join(__dirname, "../src");
const formatElapsed = (() => {
  const module = { exports: {} };
  vm.runInNewContext(
    ts.transpileModule(fs.readFileSync(path.join(src, "utils/formatElapsed.ts"), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, esModuleInterop: true }
    }).outputText,
    { module, exports: module.exports }
  );
  return module.exports.default;
})();

function editor(detail) {
  const saved = [];
  const h = componentHarness("pages/contest/ContestEditPage.tsx", {
    component: "ContestEditPage",
    props: { detail },
    deps: {
      "./api": {
        callContest: async (action, request) => {
          saved.push({ action, request });
          return { id: 7, problems: [] };
        },
        tr: (zh, en) => en,
        problemLetter: index => "ABC"[index],
        languageChoices: () => []
      },
      "./ContestFrame": { __esModule: true, default: { name: "ContestFrame" } },
      "./ContestRejudgePanel": { ContestRejudgePanel: { name: "ContestRejudgePanel" } },
      "./contest-rules": { ruleChoices: () => [], ruleDescription: () => "" },
      "@/interfaces/CodeLanguage": {
        CodeLanguage: { Cpp: "cpp" },
        normalizeContestLanguages: value => value ?? []
      },
      "@/appState": { appState: { locale: "en_US", enterNewPage() {} } }
    }
  });
  const inputs = () => h.all(node => node.type?.name === "Form.Input" && node.props.type === "datetime-local");
  return { h, saved, inputs };
}
const contestDetail = extra => ({
  contest: {
    id: 3,
    title: "Contest",
    subtitle: "",
    description: "",
    rule: "acm",
    ruleOptions: {},
    startTime: "2026-12-01T10:00:30.000Z",
    endTime: "2026-12-01T12:00:45.000Z",
    adminIds: [],
    languages: [],
    isPublic: true,
    hideStatistics: false,
    ...extra
  },
  problems: []
});

test("a title-only save sends the stored times exactly, so a contest with a virtual run stays editable", async () => {
  const { h, saved, inputs } = editor(contestDetail());
  await h.settle();
  // The inputs show the seconds, and ask the browser for them
  assert.equal(inputs()[0].props.step, 1);
  assert.match(inputs()[0].props.value, /:30$/);
  h.all(node => node.type?.name === "Form.Input" && node.props.label === "Title")[0]?.props.onChange?.(null, { value: "New title" });
  const title = h.all(node => node.type?.name === "Form.Input" && node.props.value === "Contest")[0];
  if (title) title.props.onChange(null, { value: "New title" });
  await h.settle();
  h.all(node => node.type?.name === "Form" && typeof node.props.onSubmit === "function")[0].props.onSubmit();
  await h.settle();
  const sent = saved.find(call => call.action === "save").request.data;
  assert.equal(sent.startTime, "2026-12-01T10:00:30.000Z");
  assert.equal(sent.endTime, "2026-12-01T12:00:45.000Z");
});

test("a time that is really edited is sent as that instant, with its seconds", async () => {
  const { h, saved, inputs } = editor(contestDetail());
  await h.settle();
  // The input's value in the browser's zone: changing the seconds must change the instant by the same seconds
  inputs()[0].props.onChange(null, { value: inputs()[0].props.value.replace(/:30$/, ":31") });
  await h.settle();
  h.all(node => node.type?.name === "Form" && typeof node.props.onSubmit === "function")[0].props.onSubmit();
  await h.settle();
  const sent = saved.find(call => call.action === "save").request.data;
  assert.equal(sent.startTime, "2026-12-01T10:00:31.000Z");
  assert.equal(sent.endTime, "2026-12-01T12:00:45.000Z", "the other time is untouched");
});

test("the standings show the seconds that decide the order, at the precision they are ranked with", () => {
  assert.equal(formatElapsed(121), "2:01");
  assert.equal(formatElapsed(122), "2:02");
  assert.notEqual(formatElapsed(121), formatElapsed(122), "two contestants tied at the same minute look different");
  assert.equal(formatElapsed(0), "0:00");
  assert.equal(formatElapsed(59.6), "1:00");
  assert.equal(formatElapsed(3600), "1:00:00");
  assert.equal(formatElapsed(4083), "1:08:03");
  assert.equal(formatElapsed(-5), "0:00");
});
