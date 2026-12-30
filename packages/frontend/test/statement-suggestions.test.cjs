// Run with: node --test packages/frontend/test/statement-suggestions.test.cjs
// Other wording that a translation task proposes for text that someone wrote: it is matched with the sections of the
// statement being edited, wherever they are by now, and only what the person chooses is taken over.
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { statementModules } = require("./helpers/statement-modules.cjs");

const { statement: model, suggestions } = statementModules();
const { changeSection, changeTitle, deleteSection, editStatement, moveSection, removeLocale, savedForm } = model;
const { applySuggestions, suggestionsFor } = suggestions;
const EN = "en_US",
  ZH = "zh_CN";
const text = (sectionTitle, value = "") => ({ sectionTitle, type: "Text", text: value });
const saved = () => ({
  revision: "r7",
  localizedContents: [
    { locale: EN, title: "Sum", contentSections: [text("Description", "Add two numbers.")] },
    {
      locale: ZH,
      title: "求和",
      contentSections: [
        text("题目描述", "加两个数。"),
        text("Input", "两个整数。"),
        { sectionTitle: "样例", type: "Sample", sampleId: 0, text: "" },
        text("提示", ""),
        text("提示", "")
      ]
    }
  ],
  samples: [{ inputData: "1 2\n", outputData: "3\n" }],
  problemTagIds: [],
  difficulty: null,
  originalProblem: ""
});
const review = (changes, values = {}) => ({ revision: "r7", locale: ZH, state: "complete", changes, ...values });
const change = (field, sectionIndex, current, proposed) => ({
  field,
  ...(sectionIndex == null ? {} : { sectionIndex }),
  current,
  proposed
});
const all = [
  change("title", null, "求和", "两数之和"),
  change("text", 0, "加两个数。", "求两个整数的和。"),
  change("sectionTitle", 1, "Input", "输入格式"),
  change("text", 1, "两个整数。", "一行两个整数。")
];
const chinese = statement => savedForm(statement).localizedContents.find(({ locale }) => locale === ZH);
const outline = statement => chinese(statement).contentSections.map(section => [section.sectionTitle, section.text]);

test("chosen suggestions replace exactly their text; the others and the other language stay", () => {
  const base = saved(),
    statement = editStatement(base);
  const list = suggestionsFor(statement, base, review(all));
  assert.deepEqual(
    list.map(({ field, index, heading, mine, proposed, edited }) => [field, index, heading, mine, proposed, edited]),
    [
      ["title", undefined, undefined, "求和", "两数之和", false],
      ["text", 0, "题目描述", "加两个数。", "求两个整数的和。", false],
      ["sectionTitle", 1, "Input", "Input", "输入格式", false],
      ["text", 1, "Input", "两个整数。", "一行两个整数。", false]
    ]
  );
  const next = applySuggestions(statement, ZH, [list[1], list[2]]);
  const expected = saved();
  expected.localizedContents[1].contentSections[0].text = "求两个整数的和。";
  expected.localizedContents[1].contentSections[1].sectionTitle = "输入格式";
  delete expected.revision;
  assert.deepEqual(savedForm(next), expected);
  assert.deepEqual(applySuggestions(statement, ZH, []), statement);
  // Both suggestions for one section
  assert.deepEqual(outline(applySuggestions(statement, ZH, list))[1], ["输入格式", "一行两个整数。"]);
});

test("suggestions are only shown for the version of the statement that they were written for", () => {
  const base = saved(),
    statement = editStatement(base);
  assert.equal(suggestionsFor(statement, { ...base, revision: "r8" }, review(all)), null);
  assert.equal(suggestionsFor(statement, { ...base, revision: undefined }, review(all)), null);
  // An index that points at something else is never guessed at
  assert.deepEqual(suggestionsFor(statement, base, review([change("text", 0, "两个整数。", "x")])), []);
  assert.deepEqual(suggestionsFor(statement, base, review([change("text", 9, "", "x")])), []);
  assert.deepEqual(suggestionsFor(statement, base, review(all, { locale: "fr_FR" })), []);
  assert.deepEqual(suggestionsFor(removeLocale(statement, ZH), base, review(all)), []);
});

test("what was edited since is shown as it is now, and is replaced only when it's chosen", () => {
  const base = saved();
  let statement = changeTitle(editStatement(base), ZH, "我的标题");
  statement = changeSection(statement, ZH, 0, { text: "我的描述" });
  const list = suggestionsFor(statement, base, review(all));
  assert.deepEqual(
    list.map(({ mine, edited }) => [mine, edited]),
    [
      ["我的标题", true],
      ["我的描述", true],
      ["Input", false],
      ["两个整数。", false]
    ]
  );
  const next = applySuggestions(statement, ZH, [list[3]]);
  assert.equal(chinese(next).title, "我的标题");
  assert.deepEqual(outline(next).slice(0, 2), [
    ["题目描述", "我的描述"],
    ["Input", "一行两个整数。"]
  ]);
  // Nothing is left to suggest where the person wrote the same
  const same = changeTitle(statement, ZH, "两数之和");
  assert.equal(suggestionsFor(same, base, review(all)).length, 3);
});

test("a section is found where it was moved to, and one that can't be told any more is left out", () => {
  const base = saved();
  const moved = moveSection(editStatement(base), ZH, 0, 1);
  const list = suggestionsFor(moved, base, review(all));
  assert.equal(list.length, 4);
  assert.deepEqual(outline(applySuggestions(moved, ZH, list)).slice(0, 2), [
    ["输入格式", "一行两个整数。"],
    ["题目描述", "求两个整数的和。"]
  ]);
  const deleted = deleteSection(editStatement(base), ZH, 0);
  assert.deepEqual(
    suggestionsFor(deleted, base, review(all)).map(({ field, index }) => [field, index]),
    [
      ["title", undefined],
      ["sectionTitle", 1],
      ["text", 1]
    ]
  );
  // Renamed and rewritten: it could be any section
  const other = changeSection(moved, ZH, 1, { sectionTitle: "背景", text: "很久以前" });
  assert.deepEqual(
    suggestionsFor(other, base, review(all)).map(({ index }) => index),
    [undefined, 1, 1]
  );
});

test("a suggestion for an explanation goes with its sample, not with its number", () => {
  const explained = (heading, sampleId, words) => ({ sectionTitle: heading, type: "Sample", sampleId, text: words });
  const base = saved();
  base.samples = ["A", "B"].map(name => ({ inputData: name, outputData: name }));
  base.localizedContents[1].contentSections = [explained("样例 1", 0, "关于 A"), explained("样例 2", 1, "关于 B")];
  const changes = [change("text", 0, "关于 A", "更好的 A")];
  const swapped = model.moveSample(editStatement(base), 0, 1);
  const [suggestion] = suggestionsFor(swapped, base, review(changes));
  assert.equal(suggestion.mine, "关于 A");
  assert.deepEqual(outline(applySuggestions(swapped, ZH, [suggestion])), [
    ["样例 1", "关于 B"],
    ["样例 2", "更好的 A"]
  ]);
});

test("sections that look the same keep their order", () => {
  const base = saved();
  const changes = [change("text", 3, "", "第一条"), change("text", 4, "", "第二条")];
  const moved = moveSection(editStatement(base), ZH, 0, 1);
  const next = applySuggestions(moved, ZH, suggestionsFor(moved, base, review(changes)));
  assert.deepEqual(outline(next).slice(3), [
    ["提示", "第一条"],
    ["提示", "第二条"]
  ]);
});

test("a statement with thousands of samples is matched without a pause, in any order", () => {
  const count = 10000;
  const base = saved();
  base.samples = Array.from({ length: count }, (_, i) => ({ inputData: `${i}`, outputData: "" }));
  base.localizedContents[1].contentSections = base.samples.map((_, i) => ({
    sectionTitle: `样例 ${i + 1}`,
    type: "Sample",
    sampleId: i,
    text: `说明 ${i}`
  }));
  const last = count - 1;
  const changes = [change("text", 0, "说明 0", "第一个"), change("text", last, `说明 ${last}`, "最后一个")];
  const statement = editStatement(base);
  for (const [edited, first] of [
    [statement, 0],
    [moveSection(statement, ZH, 0, 1), 1]
  ]) {
    const started = Date.now();
    const next = applySuggestions(edited, ZH, suggestionsFor(edited, base, review(changes)));
    assert.deepEqual([outline(next)[first][1], outline(next)[last][1]], ["第一个", "最后一个"]);
    assert.ok(Date.now() - started < 2000, `${Date.now() - started} ms`);
  }
});
