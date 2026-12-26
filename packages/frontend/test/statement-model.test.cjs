// Run with: node --test packages/frontend/test/statement-model.test.cjs
// The statement editor's rules without its page: templates in both languages, the samples they share, what a save
// sends, and what happens when someone else saved in between. Every check looks at what would be saved, not only at
// what the editor shows.
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { statementModules } = require("./helpers/statement-modules.cjs");

const modules = statementModules();
const model = modules.statement;
const { compareStatements, mergeStatements, compareLines } = modules.review;
const { standardSectionId, statementTemplate } = modules.template;

const EN = "en_US",
  ZH = "zh_CN";
const other = locale => (locale === EN ? ZH : EN);
const HEADINGS = {
  [ZH]: ["题目描述", "输入格式", "输出格式", "样例", "数据范围与提示"],
  [EN]: ["Description", "Input", "Output", "Sample", "Limits And Hints"]
};
const clone = value => JSON.parse(JSON.stringify(value));
const sections = (statement, locale) => model.contentOf(statement, locale).contentSections;
const headings = (statement, locale) => sections(statement, locale).map(section => section.sectionTitle);
const uuids = statement => [
  ...statement.contents.flatMap(content => content.contentSections.map(section => section.uuid)),
  ...statement.samples.map(sample => sample.uuid)
];
const text = (sectionTitle, value = "") => ({ sectionTitle, type: "Text", text: value });
const link = (sectionTitle, sampleId, value = "") => ({ sectionTitle, type: "Sample", sampleId, text: value });
const content = (locale, title, ...contentSections) => ({ locale, title, contentSections });
const saved = (localizedContents, samples = [], rest = {}) => ({
  revision: "r1",
  localizedContents,
  samples,
  problemTagIds: [],
  difficulty: null,
  originalProblem: "",
  ...rest
});
const withoutRevision = ({ revision: _, ...form }) => form;
/** Applies the model's functions one after the other: `[name, ...arguments]` */
const edit = (statement, ...steps) => steps.reduce((next, [name, ...args]) => model[name](next, ...args), statement);

/** A bilingual statement that nobody wrote with the template: odd headings, spaces, line ends and explanations */
const custom = () =>
  saved(
    [
      content(
        ZH,
        " 两数之和 ",
        text("背景", "小 A 有两个数。\r\n\r\n 行末空格  "),
        link("例一", 1, "解释  \n"),
        text("", "没有标题的段落"),
        link("样例 1", 0)
      ),
      content(EN, "Sum", text("Story", "Alice has two numbers.\n"), link("Sample 1", 0, "1 + 2 = 3"), text("Notes", ""))
    ],
    [
      { inputData: "1 2\n", outputData: "3\r\n" },
      { inputData: "\t4 5 ", outputData: "9" }
    ],
    { problemTagIds: [7, 3], difficulty: 1200, originalProblem: "CF 1A" }
  );

test("both directions: the other language starts with the same sections in its own words, and only once", () => {
  for (const first of [ZH, EN]) {
    const second = other(first);
    let statement = model.newStatement(first);
    assert.deepEqual(headings(statement, first), HEADINGS[first]);
    assert.equal(model.contentOf(statement, second), undefined);
    statement = model.openLocale(statement, second);
    assert.deepEqual(headings(statement, second), HEADINGS[second]);
    assert.deepEqual(
      sections(statement, second).map(({ type, sampleId, text }) => [type, sampleId, text]),
      sections(statement, first).map(({ type, sampleId, text }) => [type, sampleId, text])
    );
    assert.equal(new Set(uuids(statement)).size, 11, "every section has an identity of its own");
    // Looking at it again changes nothing, and neither does another problem share anything with this one
    assert.equal(model.openLocale(statement, second), statement);
    assert.ok(!uuids(model.newStatement(first)).some(id => uuids(statement).includes(id)));
  }
});

test("a language in which nothing was entered isn't saved, whatever happens to the samples and the other language", () => {
  for (const first of [ZH, EN]) {
    const second = other(first);
    let statement = edit(
      model.newStatement(first),
      ["openLocale", second],
      ["changeTitle", first, "A + B"],
      ["changeSection", first, 0, { text: "Add them." }],
      ["changeSample", 0, { inputData: "1 2", outputData: "3" }],
      ["addSample"],
      ["changeSample", 1, { inputData: "3 4", outputData: "7" }]
    );
    assert.deepEqual(
      model.savedForm(statement).localizedContents.map(({ locale }) => locale),
      [first]
    );
    // Someone's own arrangement of the sections is a draft, unless everything is back in its place
    const place = sections(statement, second).length - 1;
    for (const step of [
      ["moveSection", second, 0, 1],
      ["deleteSection", second, place],
      ["addSection", second, 0, "Text"],
      ["changeSectionType", second, 1, "Sample"]
    ]) {
      const arranged = edit(statement, step);
      assert.ok(model.keptLocales(arranged).includes(second), step[0]);
      const [, kept] = model.savedForm(arranged).localizedContents;
      assert.equal(kept.locale, second);
      assert.deepEqual(
        kept.contentSections.map(section => section.sectionTitle),
        headings(arranged, second)
      );
    }
    statement = edit(statement, ["moveSection", second, 0, 1], ["moveSection", second, 1, -1]);
    assert.ok(!model.keptLocales(statement).includes(second));
    assert.equal(model.savedForm(statement).localizedContents.length, 1);
    // What someone entered is a draft: a title, a text, a heading of their own
    for (const step of [
      ["changeTitle", second, "Title"],
      ["changeSection", second, 1, { text: "Text" }],
      ["changeSection", second, 1, { sectionTitle: "Interaction" }]
    ]) {
      const { localizedContents } = model.savedForm(edit(statement, step));
      assert.deepEqual(
        localizedContents.map(({ locale }) => locale),
        [first, second],
        step[0]
      );
    }
  }
});

test("leaving a sample out of a new language is a decision that is saved", () => {
  for (const second of [ZH, EN])
    for (const count of [1, 2, 3]) {
      const before = saved(
        [content(other(second), "Title", text("Story", "Add."))],
        Array.from({ length: count }, (_, i) => ({ inputData: `${i}`, outputData: `${i}` }))
      );
      const opened = edit(model.editStatement(before), ["openLocale", second]);
      assert.deepEqual(model.keptLocales(opened), [other(second)]);
      for (let sampleId = 0; sampleId < count; sampleId++) {
        const index = sections(opened, second).findIndex(section => section.sampleId === sampleId);
        const without = model.deleteSection(opened, second, index);
        assert.deepEqual(model.keptLocales(without), [other(second), second], `sample ${sampleId + 1} of ${count}`);
        assert.deepEqual(clone(model.savedForm(without)).localizedContents[1].contentSections.length, 3 + count);
        // With the section back it is the template again
        assert.deepEqual(model.keptLocales(model.fillTemplate(without, second)), [other(second)]);
      }
    }
  // The empty sample that a new problem starts with isn't one yet, so nothing was left out
  const fresh = edit(
    model.newStatement(EN),
    ["changeTitle", EN, "Title"],
    ["openLocale", ZH],
    ["deleteSection", ZH, 3]
  );
  assert.deepEqual(model.keptLocales(fresh), [EN]);
  assert.deepEqual(model.savedForm(fresh).samples, []);
  assert.deepEqual(model.keptLocales(model.changeSample(fresh, 0, { inputData: "1" })), [EN, ZH]);
});

test("what a save sends has nothing of the editor in it", () => {
  const statement = edit(model.newStatement(EN), ["changeTitle", EN, "Title"], ["changeSample", 0, { inputData: "1" }]);
  assert.deepEqual(clone(model.savedForm(statement)), {
    localizedContents: [
      content(EN, "Title", text("Description"), text("Input"), text("Output"), link("Sample", 0), text(HEADINGS[EN][4]))
    ],
    samples: [{ inputData: "1", outputData: "" }],
    problemTagIds: [],
    difficulty: null,
    originalProblem: ""
  });
});

test("an existing statement comes back unchanged, byte by byte, when only the other language is edited", () => {
  const before = custom();
  const statement = model.editStatement(before);
  assert.deepEqual(clone(model.savedForm(statement)), withoutRevision(before));
  const after = model.savedForm(edit(statement, ["openLocale", EN], ["changeSection", EN, 0, { text: "Bob." }]));
  const expected = custom();
  expected.localizedContents[1].contentSections[0].text = "Bob.";
  assert.deepEqual(clone(after), withoutRevision(expected));
});

test("a second language for an existing problem: the template refers to its samples, and the first stays as it was", () => {
  const before = saved([custom().localizedContents[0]], custom().samples);
  let statement = edit(model.editStatement(before), ["openLocale", EN]);
  assert.deepEqual(headings(statement, EN), [
    "Description",
    "Input",
    "Output",
    "Sample 1",
    "Sample 2",
    "Limits And Hints"
  ]);
  assert.deepEqual(clone(model.savedForm(statement)), withoutRevision(before));
  statement = edit(statement, ["changeTitle", EN, "Sum"]);
  const { localizedContents, samples } = clone(model.savedForm(statement));
  assert.deepEqual(localizedContents[0], before.localizedContents[0]);
  assert.deepEqual(
    localizedContents[1].contentSections.map(section => section.sampleId),
    [undefined, undefined, undefined, 0, 1, undefined]
  );
  assert.deepEqual(samples, before.samples);
});

test("a saved language survives even while it is empty, and goes only when someone removes it", () => {
  const before = saved([content(ZH, "标题", text("题目描述", "内容")), content(EN, "", text("Description"))]);
  let statement = model.editStatement(before);
  assert.deepEqual(clone(model.savedForm(statement)), withoutRevision(before));
  assert.deepEqual(model.removedLocales(statement), []);

  statement = model.removeLocale(statement, EN);
  assert.deepEqual(model.removedLocales(statement), [EN]);
  assert.deepEqual(
    model.savedForm(statement).localizedContents.map(({ locale }) => locale),
    [ZH]
  );
  // Until the save it is only marked, with everything in it
  assert.deepEqual(clone(model.savedForm(model.keepLocale(statement, EN))), withoutRevision(before));
  // Once saved it is gone, and opening the language starts anew
  statement = model.markSaved(statement, model.savedForm(statement));
  assert.equal(model.contentOf(statement, EN), undefined);
  assert.deepEqual(model.removedLocales(statement), []);
  assert.ok(!model.keptLocales(model.openLocale(statement, EN)).includes(EN));
});

test("removing the default language makes the other one the default, and a language that isn't saved goes at once", () => {
  const statement = edit(
    model.editStatement(saved([content(ZH, "标题", text("题目描述", "内容"))])),
    ["openLocale", EN],
    ["changeTitle", EN, "Title"]
  );
  const without = model.removeLocale(statement, EN);
  assert.equal(model.contentOf(without, EN), undefined);
  assert.deepEqual(model.removedLocales(without), []);
  const swapped = model.removeLocale(statement, ZH);
  assert.equal(swapped.defaultLocale, EN);
  assert.deepEqual(model.removedLocales(swapped), [ZH]);
  assert.deepEqual(
    model.savedForm(swapped).localizedContents.map(({ locale }) => locale),
    [EN]
  );
});

test("the default language comes first, and one without a title is asked about instead of being replaced", () => {
  let statement = edit(
    model.newStatement(EN),
    ["openLocale", ZH],
    ["changeTitle", EN, "Title"],
    ["changeTitle", ZH, "标题"]
  );
  const order = () => model.savedForm(statement).localizedContents.map(({ locale }) => locale);
  assert.deepEqual(order(), [EN, ZH]);
  statement = { ...statement, defaultLocale: ZH };
  assert.deepEqual(order(), [ZH, EN]);
  assert.equal(model.problemOf(model.savedForm(statement)), null);

  // The Chinese draft has a text but no title
  statement = edit(statement, ["changeTitle", ZH, " "], ["changeSection", ZH, 0, { text: "草稿" }]);
  assert.deepEqual(order(), [ZH, EN], "the chosen default isn't changed silently");
  assert.deepEqual(model.problemOf(model.savedForm(statement)), { kind: "untitled-default", titled: EN });
  statement = { ...statement, defaultLocale: EN };
  const form = model.savedForm(statement);
  assert.equal(model.problemOf(form), null);
  assert.equal(form.localizedContents[1].contentSections[0].text, "草稿", "the draft is saved with the problem");

  // A default language with nothing in it isn't saved, so it can't be the default
  statement = edit(model.newStatement(ZH), ["openLocale", EN], ["changeTitle", EN, "Title"]);
  assert.deepEqual(order(), [EN]);
  assert.equal(model.problemOf(model.savedForm(statement)), null);
  assert.deepEqual(model.problemOf(model.savedForm(model.newStatement(ZH))), { kind: "untitled" });
});

test("a difficulty is a whole number from 0 to 4000, or nothing", () => {
  const statement = edit(model.newStatement(EN), ["changeTitle", EN, "Title"]);
  const problem = difficulty => model.problemOf(model.savedForm({ ...statement, difficulty }))?.kind;
  for (const fine of ["", " ", "0", "800", "4000"]) assert.equal(problem(fine), undefined, `"${fine}"`);
  for (const wrong of ["-1", "4001", "12.5", "abc"]) assert.equal(problem(wrong), "difficulty", wrong);
  assert.equal(model.savedForm({ ...statement, difficulty: " " }).difficulty, null);
});

test("zero, one and many samples: every sample has its section, numbered once there is more than one", () => {
  const start = count => {
    const samples = Array.from({ length: count }, (_, i) => ({ inputData: `${i}`, outputData: `${i}` }));
    return edit(model.editStatement(saved([content(ZH, "标题", text("题目描述", "内容"))], samples)), [
      "openLocale",
      EN
    ]);
  };
  const four = HEADINGS[EN].filter(heading => heading !== "Sample");
  assert.deepEqual(headings(start(0), EN), four);
  assert.deepEqual(headings(start(1), EN), HEADINGS[EN]);
  assert.deepEqual(headings(start(3), EN), [...four.slice(0, 3), "Sample 1", "Sample 2", "Sample 3", four[3]]);
  // The untouched template goes along while samples come and go
  const more = edit(start(0), ["addSample"], ["addSample"]);
  assert.deepEqual(headings(more, EN), [...four.slice(0, 3), "Sample 1", "Sample 2", four[3]]);
  assert.deepEqual(headings(edit(more, ["deleteSample", 0], ["deleteSample", 0]), EN), four);
  assert.deepEqual(headings(more, ZH), ["题目描述"], "an existing statement gets no section by itself");
});

test("a new sample that stays empty is a placeholder: neither it nor its links are saved", () => {
  let statement = edit(model.newStatement(EN), ["changeTitle", EN, "No samples"]);
  let form = model.savedForm(statement);
  assert.deepEqual(form.samples, []);
  assert.deepEqual(
    form.localizedContents[0].contentSections.map(section => section.sectionTitle),
    HEADINGS[EN].filter(heading => heading !== "Sample")
  );
  // An explanation or data makes it a sample, in any language
  form = model.savedForm(edit(statement, ["changeSection", EN, 3, { text: "Nothing is read." }]));
  assert.deepEqual(form.samples, [{ inputData: "", outputData: "" }]);
  assert.equal(form.localizedContents[0].contentSections[3].sampleId, 0);
  // Among others, the rest are numbered as if it weren't there
  statement = edit(statement, ["changeSample", 0, { outputData: "yes" }], ["addSample"]);
  assert.deepEqual(headings(statement, EN).slice(3, 5), ["Sample 1", "Limits And Hints"]);
  statement = edit(statement, ["addSection", EN, 4, "Sample"], ["changeSection", EN, 4, { sectionTitle: "Sample 2" }]);
  form = model.savedForm(statement);
  assert.deepEqual(form.samples, [{ inputData: "", outputData: "yes" }]);
  assert.ok(form.localizedContents[0].contentSections.every(section => [undefined, 0].includes(section.sampleId)));
  // An empty sample that the problem already has stays
  const existing = saved([content(EN, "T", link("Sample", 0))], [{ inputData: "", outputData: "" }]);
  assert.deepEqual(clone(model.savedForm(model.editStatement(existing))), withoutRevision(existing));
});

test("inserting, moving and deleting samples keeps every link on its sample in both languages", () => {
  const samples = ["a", "b", "c"].map(name => ({ inputData: name, outputData: name.toUpperCase() }));
  const start = model.editStatement(
    saved(
      [
        content(ZH, "标题", link("样例 1", 0, "甲"), link("样例 2", 1), link("样例 3", 2, "丙")),
        content(
          EN,
          "Title",
          text("Story", "…"),
          link("Sample 1", 0),
          link("The second one", 1, "b!"),
          link("Sample 3", 2)
        )
      ],
      samples
    )
  );
  /** Heading, the sample's data, explanation */
  const shown = statement => {
    const form = model.savedForm(statement);
    return Object.fromEntries(
      form.localizedContents.map(({ locale, contentSections }) => [
        locale,
        contentSections.map(section => [
          section.sectionTitle,
          section.type === "Sample" ? form.samples[section.sampleId].inputData : null,
          section.text
        ])
      ])
    );
  };

  const inserted = edit(start, ["addSample", 0], ["changeSample", 0, { inputData: "new" }]);
  assert.deepEqual(shown(inserted), {
    [ZH]: [
      ["样例 2", "a", "甲"],
      ["样例 3", "b", ""],
      ["样例 4", "c", "丙"]
    ],
    [EN]: [
      ["Story", null, "…"],
      ["Sample 2", "a", ""],
      ["The second one", "b", "b!"],
      ["Sample 4", "c", ""]
    ]
  });

  // Numbered samples stay in order, each with its explanation. A heading of one's own keeps its place.
  const moved = edit(start, ["moveSample", 2, -1], ["moveSample", 1, -1]);
  assert.deepEqual(shown(moved), {
    [ZH]: [
      ["样例 1", "c", "丙"],
      ["样例 2", "a", "甲"],
      ["样例 3", "b", ""]
    ],
    [EN]: [
      ["Story", null, "…"],
      ["Sample 1", "c", ""],
      ["The second one", "b", "b!"],
      ["Sample 2", "a", ""]
    ]
  });
  assert.equal(model.moveSample(start, 0, -1), start);
  assert.equal(model.moveSample(start, 2, 1), start);

  const deleted = edit(start, ["deleteSample", 1]);
  assert.deepEqual(shown(deleted), {
    [ZH]: [
      ["样例 1", "a", "甲"],
      ["样例 2", "c", "丙"]
    ],
    [EN]: [
      ["Story", null, "…"],
      ["Sample 1", "a", ""],
      ["The second one", null, "b!"],
      ["Sample 2", "c", ""]
    ]
  });
  assert.deepEqual(shown(edit(deleted, ["deleteSample", 0], ["deleteSample", 0])), {
    [ZH]: [
      ["样例 1", null, "甲"],
      ["样例", null, "丙"]
    ],
    [EN]: [
      ["Story", null, "…"],
      ["The second one", null, "b!"]
    ]
  });
});

test("samples shown in another order on purpose stay in it", () => {
  const start = model.editStatement(
    saved(
      [content(EN, "Title", link("Sample 2", 1, "second"), link("Sample 1", 0, "first"))],
      [
        { inputData: "a", outputData: "" },
        { inputData: "b", outputData: "" }
      ]
    )
  );
  assert.deepEqual(
    sections(model.addSample(start, 0), EN).map(section => [section.sectionTitle, section.sampleId, section.text]),
    [
      ["Sample 3", 2, "second"],
      ["Sample 2", 1, "first"]
    ]
  );
});

test("a link to a sample that doesn't exist is never saved", () => {
  const broken = saved([content(EN, "Title", link("Sample", 0, "kept"), link("Sample 2", 5))], []);
  const { localizedContents } = clone(model.savedForm(model.editStatement(broken)));
  assert.deepEqual(localizedContents[0].contentSections, [text("Sample", "kept"), text("Sample 2")]);
});

test("a sample section links the first sample that its language doesn't show, or a new one", () => {
  let statement = edit(model.newStatement(EN), ["changeTitle", EN, "Title"], ["addSample"]);
  assert.deepEqual(headings(statement, EN).slice(3), ["Sample 1", "Limits And Hints"], "no section by itself");
  statement = edit(statement, ["addSection", EN, 4, "Sample"]);
  assert.equal(sections(statement, EN)[4].sampleId, 1);
  assert.equal(statement.samples.length, 2);
  statement = edit(statement, ["changeSectionType", EN, 0, "Sample"]);
  assert.equal(sections(statement, EN)[0].sampleId, 2);
  assert.equal(statement.samples.length, 3);
  statement = edit(
    statement,
    ["changeSectionType", EN, 0, "Text"],
    ["linkSample", EN, 4, 0],
    ["linkSample", EN, 3, null]
  );
  assert.deepEqual(
    sections(statement, EN).map(section => section.sampleId),
    [undefined, undefined, undefined, 3, 0, undefined]
  );
  assert.equal(statement.samples.length, 4);
});

test("filling the template adds only what is missing, at its place, and a second time nothing", () => {
  const start = model.editStatement(custom());
  const fill = locale => {
    const missing = model.missingSections(start, locale).map(section => section.sectionTitle);
    const filled = model.fillTemplate(start, locale);
    assert.equal(model.missingSections(filled, locale).length, 0);
    assert.deepEqual(clone(model.savedForm(model.fillTemplate(filled, locale))), clone(model.savedForm(filled)));
    // What was there is there, in its order, with the same identities
    const added = sections(filled, locale).filter(
      section => !sections(start, locale).some(before => before.uuid === section.uuid)
    );
    assert.deepEqual(added.map(section => section.sectionTitle).sort(), [...missing].sort());
    assert.deepEqual(
      sections(filled, locale).filter(section => !added.includes(section)),
      sections(start, locale)
    );
    assert.deepEqual(sections(filled, other(locale)), sections(start, other(locale)));
    return headings(filled, locale);
  };
  // "Notes" is the English section for limits and hints already
  assert.deepEqual(fill(EN), ["Story", "Description", "Input", "Output", "Sample 1", "Sample 2", "Notes"]);
  assert.deepEqual(fill(ZH), ["背景", "题目描述", "输入格式", "输出格式", "例一", "", "样例 1", "数据范围与提示"]);
});

test("filling the template uses an empty section first and repeats nothing", () => {
  // What the earlier editor put into an added language
  const old = saved([content(ZH, "标题", text("题目描述", "内容")), content(EN, "", text(""))]);
  const start = model.editStatement(old);
  let statement = model.fillTemplate(start, EN);
  assert.deepEqual(headings(statement, EN), ["Description", "Input", "Output", "Limits And Hints"]);
  assert.equal(sections(statement, EN)[0].uuid, sections(start, EN)[0].uuid);
  for (let i = 0; i < 3; i++) statement = model.fillTemplate(statement, EN);
  assert.equal(sections(statement, EN).length, 4);
  // Applying the old template twice had left ten sections. They stay, and none is added.
  const twice = saved([content(EN, "T", ...[...HEADINGS[EN], ...HEADINGS[EN]].map(name => text(name, "x")))]);
  assert.equal(sections(model.fillTemplate(model.editStatement(twice), EN), EN).length, 10);
});

test("usual headings are recognized in both languages, and others aren't", () => {
  for (const [heading, id] of [
    ["Input Format", "input"],
    ["【输入格式】", "input"],
    ["2. 输出描述", "output"],
    ["Example 3", "sample"],
    ["样例2", "sample"],
    ["Constraints:", "limitsAndHints"],
    ["Problem Description", "description"],
    ["题面", "description"]
  ])
    assert.equal(standardSectionId(heading), id, heading);
  for (const heading of ["", "Story", "Interaction", "交互方式", "Scoring", "Input 2"])
    assert.equal(standardSectionId(heading), undefined, heading);
  for (const locale of [ZH, EN])
    for (const { id, sectionTitle } of statementTemplate(locale, 12)) assert.equal(standardSectionId(sectionTitle), id);
});

test("a save in which the reply is lost, fails or comes late leaves the statement as it is", () => {
  const sent = edit(model.newStatement(EN), ["openLocale", ZH], ["changeTitle", EN, "Title"]);
  const form = model.savedForm(sent);
  // The person went on writing while the request was on its way
  const now = edit(sent, ["changeTitle", ZH, "标题"], ["changeTitle", EN, "Better title"]);
  const after = model.markSaved(now, form);
  assert.equal(model.contentOf(after, EN).saved, true);
  assert.equal(model.contentOf(after, ZH).saved, false);
  assert.equal(model.contentOf(after, EN).title, "Better title");
  assert.deepEqual(clone(model.savedForm(after)), clone(model.savedForm(now)));
  // Removed meanwhile: it is on the server now, so the next save has to remove it
  assert.deepEqual(model.removedLocales(model.markSaved(model.removeLocale(after, EN), form)), [EN]);
});

// Someone else saved in between

const review = compareStatements;
const summary = differences => differences.map(({ id, onlyTheirs }) => [id, onlyTheirs]);

test("nothing to review: nobody changed anything else, or a lost reply hid that my own save succeeded", () => {
  const base = custom();
  const statement = edit(model.editStatement(base), ["changeTitle", EN, "A new title"], ["addSample"]);
  assert.deepEqual(review(base, statement, { ...custom(), revision: "r2" }), []);
  assert.deepEqual(review(base, statement, { ...model.savedForm(statement), revision: "r2" }), []);
});

test("an AI translation that arrives while the other language is edited is offered as it is, and both survive", () => {
  const base = saved([content(ZH, "标题", text("题目描述", "内容"))]);
  const theirs = { ...clone(base), revision: "r2" };
  theirs.localizedContents.push(content(EN, "Title", text("Description", "Text")));
  // I had only looked at the English tab
  const statement = edit(model.editStatement(base), ["openLocale", EN], ["changeSection", ZH, 0, { text: "新内容" }]);
  const differences = review(base, statement, theirs);
  assert.deepEqual(summary(differences), [[`language:${EN}`, true]]);
  const merged = mergeStatements(base, statement, theirs, differences, new Set([`language:${EN}`]));
  const form = clone(model.savedForm(merged));
  assert.deepEqual(form.localizedContents[1], theirs.localizedContents[1]);
  assert.equal(form.localizedContents[0].contentSections[0].text, "新内容");
  assert.deepEqual(review(theirs, merged, theirs), []);
  // Leaving it out is a removal that the next save names, and that can be undone until then
  const refused = mergeStatements(base, statement, theirs, differences, new Set());
  assert.deepEqual(model.removedLocales(refused), [EN]);
  assert.equal(model.savedForm(refused).localizedContents.length, 1);
  assert.deepEqual(
    clone(model.savedForm(model.keepLocale(refused, EN))).localizedContents[1],
    theirs.localizedContents[1]
  );
});

test("changes of different parts are combined, and only a part that both changed needs a choice", () => {
  const base = custom();
  const statement = edit(
    model.editStatement(base),
    ["changeSection", ZH, 0, { text: "我的背景" }],
    ["changeSection", EN, 0, { text: "Mine" }],
    ["changeTitle", EN, "My title"]
  );
  const theirs = { ...custom(), revision: "r2", difficulty: 1500, problemTagIds: [3, 7, 9] };
  theirs.localizedContents[0].title = "新标题";
  theirs.localizedContents[1].contentSections[0].text = "Theirs";
  theirs.localizedContents[1].contentSections[1].text = "Explained better";
  const differences = review(base, statement, theirs);
  assert.deepEqual(summary(differences), [
    [`title:${ZH}`, true],
    [`text:${EN}:0`, false],
    [`text:${EN}:1`, true],
    ["tags", true],
    ["difficulty", true]
  ]);
  assert.equal(differences[1].heading, "Story");

  const onlyTheirs = differences.filter(difference => difference.onlyTheirs).map(({ id }) => id);
  const merged = clone(
    model.savedForm(mergeStatements(base, statement, theirs, differences, new Set([...onlyTheirs, `text:${EN}:0`])))
  );
  const expected = clone(withoutRevision(theirs));
  expected.localizedContents[0].contentSections[0].text = "我的背景";
  expected.localizedContents[1].title = "My title";
  assert.deepEqual(merged, expected);
  const mine = clone(model.savedForm(mergeStatements(base, statement, theirs, differences, new Set(onlyTheirs))));
  expected.localizedContents[1].contentSections[0].text = "Mine";
  assert.deepEqual(mine, expected);
});

test("the same tags in another order aren't a change", () => {
  const base = custom();
  assert.deepEqual(review(base, model.editStatement(base), { ...custom(), problemTagIds: [3, 7] }), []);
});

test("they removed a language that I changed: keeping mine adds it again, taking theirs lets it go", () => {
  const base = custom();
  const statement = edit(model.editStatement(base), ["changeTitle", EN, "Still needed"]);
  const theirs = { ...custom(), revision: "r2" };
  theirs.localizedContents.pop();
  const differences = review(base, statement, theirs);
  assert.deepEqual(summary(differences), [[`language:${EN}`, false]]);
  const kept = mergeStatements(base, statement, theirs, differences, new Set());
  assert.equal(model.contentOf(kept, EN).saved, false);
  assert.equal(model.savedForm(kept).localizedContents[1].title, "Still needed");
  const gone = mergeStatements(base, statement, theirs, differences, new Set([`language:${EN}`]));
  assert.equal(model.contentOf(gone, EN), undefined);
  assert.deepEqual(model.removedLocales(gone), []);
});

test("I removed a language that they changed: it is asked about, and the removal can stay", () => {
  const base = custom();
  const statement = model.removeLocale(model.editStatement(base), EN);
  assert.deepEqual(review(base, statement, { ...custom(), revision: "r2" }), []);
  const theirs = { ...custom(), revision: "r2" };
  theirs.localizedContents[1].title = "Improved";
  const differences = review(base, statement, theirs);
  assert.deepEqual(summary(differences), [[`language:${EN}`, false]]);
  assert.deepEqual(model.removedLocales(mergeStatements(base, statement, theirs, differences, new Set())), [EN]);
  const back = mergeStatements(base, statement, theirs, differences, new Set([`language:${EN}`]));
  assert.deepEqual(model.removedLocales(back), []);
  assert.equal(model.savedForm(back).localizedContents[1].title, "Improved");
});

test("their list of samples: my links follow the same data to its new number", () => {
  const base = custom();
  const statement = edit(model.editStatement(base), ["changeSection", ZH, 1, { text: "我的解释" }]);
  const theirs = { ...custom(), revision: "r2" };
  theirs.samples.unshift({ inputData: "0 0", outputData: "0" });
  for (const { contentSections } of theirs.localizedContents)
    for (const section of contentSections) if (section.type === "Sample") section.sampleId++;
  theirs.localizedContents[1].contentSections[1].sectionTitle = "Sample 2";
  const differences = review(base, statement, theirs);
  // The English sections only follow the samples, so there is nothing to ask about
  assert.deepEqual(summary(differences), [
    [`sections:${ZH}`, false],
    ["samples", true]
  ]);
  // My Chinese sections with their samples and their English sections
  const merged = clone(model.savedForm(mergeStatements(base, statement, theirs, differences, new Set(["samples"]))));
  assert.deepEqual(merged.samples, theirs.samples);
  assert.deepEqual(merged.localizedContents[1], theirs.localizedContents[1]);
  assert.deepEqual(
    merged.localizedContents[0].contentSections.map(section => [section.sectionTitle, section.sampleId, section.text]),
    [
      ["背景", undefined, custom().localizedContents[0].contentSections[0].text],
      ["例一", 2, "我的解释"],
      ["", undefined, "没有标题的段落"],
      ["样例 2", 1, ""]
    ]
  );
});

const two = (texts = ["", ""], samples = ["A", "B"], locale = EN) =>
  saved(
    [
      content(
        locale,
        "Title",
        link(`${HEADINGS[locale][3]} 1`, 0, texts[0]),
        link(`${HEADINGS[locale][3]} 2`, 1, texts[1])
      )
    ],
    samples.map(name => ({ inputData: name, outputData: name.toLowerCase() }))
  );
/** What a statement says about each of its samples, by the sample's data */
const explained = ({ localizedContents, samples }) =>
  Object.fromEntries(
    localizedContents[0].contentSections
      .filter(({ type }) => type === "Sample")
      .map(({ sampleId, text }) => [samples[sampleId].inputData, text])
  );

test("an explanation stays with its sample when one side moves the samples and the other one explains them", () => {
  for (const [texts, changed] of [
    [["", ""], "A explained"],
    [["old A", "old B"], "A explained better"]
  ]) {
    const base = two(texts);
    const swapped = { ...two([texts[1], texts[0]], ["B", "A"]), revision: "r2" };
    const explains = { ...two([changed, texts[1]]), revision: "r2" };
    const expected = { A: changed, B: texts[1] };

    // I moved the samples, they explained A
    let mine = edit(model.editStatement(base), ["moveSample", 0, 1]);
    let differences = review(base, mine, explains);
    assert.deepEqual(summary(differences), [[`text:${EN}:1`, true]]);
    assert.equal(differences[0].heading, "Sample 2", "as it is numbered in my editor");
    let merged = clone(model.savedForm(mergeStatements(base, mine, explains, differences, new Set([`text:${EN}:1`]))));
    assert.deepEqual(
      merged.samples.map(({ inputData }) => inputData),
      ["B", "A"]
    );
    assert.deepEqual(explained(merged), expected);
    merged = clone(model.savedForm(mergeStatements(base, mine, explains, differences, new Set())));
    assert.deepEqual(explained(merged), { A: texts[0], B: texts[1] }, "refusing theirs keeps both of mine");

    // I explained A, they moved the samples
    mine = edit(model.editStatement(base), ["changeSection", EN, 0, { text: changed }]);
    differences = review(base, mine, swapped);
    assert.deepEqual(summary(differences), [["samples", true]]);
    merged = clone(model.savedForm(mergeStatements(base, mine, swapped, differences, new Set(["samples"]))));
    assert.deepEqual(
      merged.samples.map(({ inputData }) => inputData),
      ["B", "A"]
    );
    assert.deepEqual(explained(merged), expected);
  }
});

test("samples that can't be told apart are asked about, never guessed", () => {
  // Both were edited and moved: which one is which?
  const base = two(["old A", "old B"]);
  const theirs = { ...two(["about C", "about D"], ["C", "D"]), revision: "r2" };
  let mine = edit(model.editStatement(base), ["moveSample", 0, 1], ["changeSample", 0, { inputData: "E" }]);
  mine = edit(mine, ["changeSection", EN, 0, { text: "about E" }]);
  const differences = review(base, mine, theirs);
  assert.deepEqual(summary(differences), [
    [`sections:${EN}`, false],
    ["samples", false]
  ]);
  // The same data twice
  const twice = saved(
    [content(EN, "Title", link("Sample 1", 0, "first"), link("Sample 2", 1, "second"))],
    [
      { inputData: "1", outputData: "1" },
      { inputData: "1", outputData: "1" }
    ]
  );
  const three = clone(twice);
  three.samples.unshift({ inputData: "0", outputData: "0" });
  three.localizedContents[0].contentSections = [
    link("Sample 1", 0, "zero"),
    link("Sample 2", 1, "first"),
    link("Sample 3", 2, "second")
  ];
  const own = edit(model.editStatement(twice), ["changeSection", EN, 1, { text: "second, better" }]);
  assert.deepEqual(summary(review(twice, own, { ...three, revision: "r2" })), [
    [`sections:${EN}`, false],
    ["samples", true]
  ]);
});

test("the editor knows its samples wherever they were moved, even if all of them were edited too", () => {
  const base = two(["", ""], ["A", "B"]);
  const theirs = { ...two(["A explained", ""]), revision: "r2" };
  const swapped = edit(model.editStatement(base), ["moveSample", 0, 1]);
  for (const edited of [
    ["B", "A+"],
    ["B+", "A"],
    ["B+", "A+"],
    // The data of the other one, and both back as they were
    ["C", "B"],
    ["A", "B"]
  ]) {
    const mine = edit(
      swapped,
      ...edited.map((inputData, i) => ["changeSample", i, { inputData, outputData: inputData.toLowerCase() }])
    );

    const differences = review(base, mine, theirs);
    const place = edited.join() === "A,B" ? 0 : 1;
    assert.deepEqual(summary(differences), [[`text:${EN}:${place}`, true]], edited.join());
    const merged = mergeStatements(base, mine, theirs, differences, new Set([`text:${EN}:${place}`]));
    const expected = { [edited[1 - place]]: "", [edited[place]]: "A explained" };
    assert.deepEqual(explained(clone(model.savedForm(merged))), expected);
    // From here on the samples are followed from their version, and after a save from that one
    assert.deepEqual(model.sampleOrigins(merged), place ? [1, 0] : [0, 1]);
    const after = model.markSaved(edit(merged, ["addSample", 0]), model.savedForm(merged), merged);
    assert.deepEqual(model.sampleOrigins(after), [undefined, 0, 1]);
  }
});

test("an explanation whose sample can't be told is kept as a text, not put at another sample", () => {
  const base = two();
  // They swapped the samples and edited A, or deleted A and wrote another one, or replaced both: their list doesn't say
  for (const samples of [
    ["B", "A+"],
    ["B+", "A+"]
  ]) {
    const theirs = { ...two(["", ""], samples), revision: "r2" };
    const mine = edit(model.editStatement(base), ["changeSection", EN, 0, { text: "A explained" }]);
    const differences = review(base, mine, theirs);
    assert.deepEqual(summary(differences), [["samples", true]]);
    const merged = mergeStatements(base, mine, theirs, differences, new Set(["samples"]));
    const [explanation, other, ...more] = sections(merged, EN);
    assert.deepEqual(
      [explanation.type, explanation.sectionTitle, explanation.unlinked, explanation.text],
      ["Text", "Sample 1", true, "A explained"]
    );
    assert.deepEqual([other.type, other.text, other.unlinked, more], ["Sample", "", undefined, []]);
    if (samples[0] === "B") assert.equal(other.sampleId, 0);
    const form = clone(model.savedForm(merged));
    assert.ok(!JSON.stringify(form).includes("unlinked"));
    // Making it an explanation again finds the sample that the language doesn't show
    const linked = model.changeSectionType(merged, EN, 0, "Sample");
    assert.deepEqual(
      sections(linked, EN).map(({ sampleId, unlinked }) => [sampleId, !!unlinked]),
      [
        [1 - other.sampleId, false],
        [other.sampleId, false]
      ]
    );
    // Saved as it is, it's an ordinary text
    assert.ok(!sections(model.markSaved(merged, form, merged), EN).some(({ unlinked }) => unlinked));

    // Sections without an explanation show every sample once, whichever is which
    const bare = edit(
      model.editStatement(base),
      ["addSection", EN, 0, "Text"],
      ["changeSection", EN, 0, { text: "New" }]
    );
    const shown = mergeStatements(base, bare, theirs, review(base, bare, theirs), new Set(["samples"]));
    assert.deepEqual(
      sections(shown, EN).map(({ sectionTitle, sampleId }) => [sectionTitle, sampleId]),
      [
        ["", undefined],
        ["Sample 1", 0],
        ["Sample 2", 1]
      ]
    );
  }
});

test("random changes of the samples on one side: an explanation of the other is at its own sample or at none", () => {
  const loose = { mine: 0, theirs: 0 };
  for (let seed = 1; seed <= 600; seed++) {
    const random = randomness(20000 + seed);
    const names = ["A", "B", "C", "D"].slice(0, 2 + random.below(3));
    // Two samples may have the same data
    const data = names.map(name => (random.chance(0.15) ? "A" : name));
    const base = saved(
      [content(EN, "Title", ...names.map((_, i) => link(`Sample ${i + 1}`, i)))],
      data.map(name => ({ inputData: name, outputData: name }))
    );
    const explain = statement =>
      names.reduce(
        (next, name, i) => (random.chance(0.6) ? model.changeSection(next, EN, i, { text: `about ${name}` }) : next),
        statement
      );
    // One side changes the samples in the editor, which tells here what became of each. In a list that someone else
    // saved, a sample that was deleted looks the same as one that was changed when another one takes its place.
    const mover = random.chance(0.5) ? "mine" : "theirs";
    const deletes = mover === "mine" || random.chance(0.3);
    let changed = model.editStatement(base);
    const moved = new Map(changed.samples.map(({ uuid }, i) => [uuid, names[i]]));
    for (let step = random.below(7); step > 0 && changed.samples.length; step--) {
      const at = random.below(changed.samples.length);
      const actions = [() => model.moveSample(changed, at, random.pick([-1, 1]))];
      if (mover === "mine" || !deletes)
        actions.push(() => model.changeSample(changed, at, { inputData: `edited ${seed} ${step}` }));
      if (deletes) actions.push(() => model.deleteSample(changed, at));
      if (mover === "mine")
        actions.push(() => edit(changed, ["addSample", at], ["changeSample", at, { inputData: `new ${step}` }]));
      changed = random.pick(actions)();
    }
    const explains = explain(model.editStatement(base));
    const [mine, other] = mover === "mine" ? [changed, explains] : [explains, changed];
    const theirs = { ...clone(model.savedForm(other)), revision: "r2" };
    const differences = review(base, mine, theirs);
    // The sections of the side that explained, and the samples of the one that changed them
    const taken = differences.filter(({ part }) => mover === "mine" || part === "samples").map(({ id }) => id);
    const merged = mergeStatements(base, mine, theirs, differences, new Set(taken));
    assert.deepEqual(
      merged.samples.map(({ inputData }) => inputData),
      changed.samples.map(({ inputData }) => inputData),
      `seed ${seed}: samples`
    );
    const linked = sections(merged, EN).filter(({ type }) => type === "Sample");
    assert.equal(new Set(linked.map(({ sampleId }) => sampleId)).size, linked.length, `seed ${seed}: one each`);
    for (const { text, sampleId } of linked.filter(({ text }) => text)) {
      const { uuid, inputData } = changed.samples[sampleId];
      const dataOf = name => data[names.indexOf(name)];
      const about = dataOf(text.split(" ")[1]);
      // Of samples that have or had the same data, any one is right
      assert.ok([inputData, dataOf(moved.get(uuid))].includes(about), `seed ${seed}: ${text}`);
    }
    const texts = contentSections => contentSections.map(({ text }) => text).filter(Boolean);
    assert.deepEqual(
      texts(sections(merged, EN)).sort(),
      texts(sections(explains, EN)).sort(),
      `seed ${seed}: every explanation is there`
    );
    for (const { text, unlinked } of sections(merged, EN)) {
      if (!unlinked) continue;
      loose[mover]++;
      // In my own editor only one whose sample is gone
      const [, name] = text.split(" ");
      if (mover === "mine")
        assert.ok(!changed.samples.some(({ uuid }) => moved.get(uuid) === name), `seed ${seed}: ${text} is known`);
    }
  }
  assert.ok(loose.mine > 20 && loose.theirs > 20, JSON.stringify(loose));
});

test("statements with thousands of samples are compared and merged without a pause", () => {
  const count = 4000;
  for (const data of [i => `${i}`, () => "the same", i => `${i % 7}`]) {
    const samples = Array.from({ length: count }, (_, i) => ({ inputData: data(i), outputData: "" }));
    const explains = name => content(EN, "Title", ...samples.map((_, i) => link(`Sample ${i + 1}`, i, `${name} ${i}`)));
    const base = saved([explains("old")], samples);
    const theirs = { ...saved([explains("new")], [...samples].reverse()), revision: "r2" };
    const mine = edit(model.editStatement(base), ["changeSample", 5, { outputData: "mine" }]);
    const started = Date.now();
    const differences = review(base, mine, theirs);
    const merged = mergeStatements(base, mine, theirs, differences, new Set(differences.map(({ id }) => id)));
    assert.equal(sections(merged, EN).length, count);
    assert.ok(Date.now() - started < 2000, `${Date.now() - started} ms`);
  }
});

test("random moves and explanations on both sides: every sample keeps the words written for it", () => {
  for (let seed = 1; seed <= 200; seed++) {
    const random = randomness(7000 + seed);
    const names = ["A", "B", "C", "D"].slice(0, 2 + random.below(3));
    const base = saved(
      [
        content(
          EN,
          "Title",
          ...names.map((name, i) => link(`Sample ${i + 1}`, i, random.chance(0.5) ? `old ${name}` : ""))
        )
      ],
      names.map(name => ({ inputData: name, outputData: name }))
    );
    const written = { mine: {}, theirs: {} };
    const side = who => {
      let statement = model.editStatement(base);
      for (let step = 1 + random.below(4); step > 0; step--) {
        const at = random.below(names.length);
        if (random.chance(0.5)) statement = model.moveSample(statement, at, random.pick([-1, 1]));
        else {
          const name = statement.samples[at].inputData;
          written[who][name] = `${who} ${name} ${step}`;
          const index = sections(statement, EN).findIndex(section => section.sampleId === at);
          statement = model.changeSection(statement, EN, index, { text: written[who][name] });
        }
      }
      return statement;
    };
    const mine = side("mine"),
      theirs = { ...clone(model.savedForm(side("theirs"))), revision: "r2" };
    const differences = review(base, mine, theirs);
    const taken = new Set(differences.filter(({ onlyTheirs }) => onlyTheirs).map(({ id }) => id));
    const merged = explained(clone(model.savedForm(mergeStatements(base, mine, theirs, differences, taken))));
    const before = explained(base);
    for (const name of names)
      assert.equal(merged[name], written.mine[name] ?? written.theirs[name] ?? before[name], `seed ${seed}: ${name}`);
  }
});

test("the lines of both versions: common ones once, in order", () => {
  const joined = (lines, version) =>
    lines
      .filter(line => line.in === "both" || line.in === version)
      .map(line => line.text)
      .join("\n");
  const mine = "one\ntwo\nthree\nfour\nfive",
    theirs = "one\n2\nthree\nfour\nfour and a half\nfive";
  const lines = compareLines(mine, theirs);
  assert.deepEqual(
    lines.map(line => `${line.in} ${line.text}`),
    ["both one", "mine two", "theirs 2", "both three", "both four", "theirs four and a half", "both five"]
  );
  assert.deepEqual(compareLines("", ""), []);
  assert.deepEqual(compareLines("a\r\nb", "a\nb"), compareLines("a\nb", "a\nb"));
  assert.deepEqual(compareLines("", "x"), [{ in: "theirs", text: "x" }]);
  const long = Array.from({ length: 4000 }, (_, i) => `line ${i}`);
  const [a, b] = [long.map(line => `a ${line}`).join("\n"), long.map(line => `b ${line}`).join("\n")];
  const started = Date.now();
  assert.equal(joined(compareLines(a, b), "theirs"), b);
  assert.ok(Date.now() - started < 1000, "texts of any length are compared without a pause");
});

// Random work: whatever people do, in whatever order

function randomness(seed) {
  let state = seed;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const below = n => Math.floor(next() * n);
  return { below, pick: list => list[below(list.length)], chance: probability => next() < probability };
}

let written = 0;
/** One thing that a person can do in the editor, with a text that occurs nowhere else */
function act(random, statement) {
  const locale = random.pick([ZH, EN]);
  if (!model.contentOf(statement, locale)) return model.openLocale(statement, locale);
  const some = sections(statement, locale).length,
    index = random.below(some),
    sample = random.below(statement.samples.length),
    unique = `text ${++written}`;
  const actions = [
    () => model.changeTitle(statement, locale, unique),
    () => model.addSection(statement, locale, random.below(some + 1), random.pick(["Text", "Sample"])),
    () => model.fillTemplate(statement, locale),
    () => model.addSample(statement, random.below(statement.samples.length + 1)),
    ...(some
      ? [
          () => model.changeSection(statement, locale, index, { text: unique }),
          () => model.changeSection(statement, locale, index, { sectionTitle: unique }),
          () => model.moveSection(statement, locale, index, random.pick([-1, 1])),
          () => model.changeSectionType(statement, locale, index, random.pick(["Text", "Sample"]))
        ]
      : []),
    ...(statement.samples.length
      ? [
          () => model.changeSample(statement, sample, { [random.pick(["inputData", "outputData"])]: unique }),
          () => model.moveSample(statement, sample, random.pick([-1, 1])),
          () => model.deleteSample(statement, sample)
        ]
      : [])
  ];
  return random.pick(actions)();
}
function valid(form) {
  for (const { contentSections } of form.localizedContents)
    for (const section of contentSections) {
      if (section.type === "Sample") assert.ok(form.samples[section.sampleId], "a link to a sample that is saved");
      else assert.ok(!("sampleId" in section));
      assert.ok(!("uuid" in section));
    }
}

test("random edits: links stay valid, explanations and identities survive, and languages don't mix", () => {
  for (let seed = 1; seed <= 150; seed++) {
    const random = randomness(seed);
    let statement = random.chance(0.5) ? model.newStatement(random.pick([ZH, EN])) : model.editStatement(custom());
    for (let step = 0; step < 40; step++) {
      const before = statement;
      statement = act(random, statement);
      assert.equal(new Set(uuids(statement)).size, uuids(statement).length, `seed ${seed}: identities`);
      valid(model.savedForm(statement));
      // Whatever happened to samples, sections and languages: no text that someone wrote is gone, except where the
      // same action overwrote it
      const texts = ({ contents }) =>
        contents.flatMap(({ contentSections }) => contentSections.map(section => section.text).filter(Boolean));
      const lost = texts(before).filter(value => !texts(statement).includes(value));
      assert.ok(lost.length <= 1, `seed ${seed}: lost ${lost}`);
      // A link still shows the data it showed, wherever its sample went
      const data = ({ samples, contents }) =>
        new Map(
          contents.flatMap(({ contentSections }) =>
            contentSections
              .filter(section => section.type === "Sample" && section.text)
              .map(section => [section.text, samples[section.sampleId].uuid])
          )
        );
      const now = data(statement);
      for (const [explanation, sample] of data(before))
        if (now.has(explanation) && statement.samples.some(({ uuid }) => uuid === sample))
          assert.equal(now.get(explanation), sample, `seed ${seed}: an explanation at another sample`);
      // Editing the texts of one language leaves the other alone
      if (statement.samples === before.samples)
        assert.ok(
          [ZH, EN].some(
            locale =>
              JSON.stringify(model.contentOf(before, locale)) === JSON.stringify(model.contentOf(statement, locale))
          ),
          `seed ${seed}: both languages changed`
        );
    }
    // Saving and loading again shows the same
    const form = clone(model.savedForm(statement));
    assert.deepEqual(clone(model.savedForm(model.editStatement(form))), form, `seed ${seed}: round trip`);
  }
});

test("random edits on both sides: a review keeps my changes, takes theirs, and leaves nothing to object to", () => {
  for (let seed = 1; seed <= 150; seed++) {
    const random = randomness(1000 + seed);
    const base = { ...clone(model.savedForm(model.editStatement(custom()))), revision: "r1" };
    let mine = model.editStatement(base),
      theirs = model.editStatement(base);
    for (let step = random.below(8); step > 0; step--) mine = act(random, mine);
    for (let step = random.below(8); step > 0; step--) theirs = act(random, theirs);
    if (random.chance(0.2)) mine = model.removeLocale(mine, random.pick([ZH, EN]));
    if (random.chance(0.2)) theirs = model.removeLocale(theirs, random.pick([ZH, EN]));
    const current = { ...clone(model.savedForm(theirs)), revision: "r2" };
    const differences = review(base, mine, current);
    assert.equal(new Set(differences.map(({ id }) => id)).size, differences.length, `seed ${seed}: names`);

    for (const taken of [
      differences,
      differences.filter(({ onlyTheirs }) => onlyTheirs),
      [],
      differences.filter(() => random.chance(0.5))
    ]) {
      const names = new Set(taken.map(({ id }) => id));
      const merged = mergeStatements(base, mine, current, differences, names);
      const form = clone(model.savedForm(merged));
      valid(form);
      if (!taken.length) assert.deepEqual(form, clone(model.savedForm(mine)), `seed ${seed}: mine`);
      // What the next save says it removes is what the problem has and the form doesn't
      assert.deepEqual(
        model.removedLocales(merged).sort(),
        current.localizedContents
          .map(({ locale }) => locale)
          .filter(locale => !form.localizedContents.some(content => content.locale === locale))
          .sort(),
        `seed ${seed}: removed languages`
      );
      // Everything of theirs where I changed nothing
      if (
        !review(base, mine, base).length &&
        JSON.stringify(clone(model.savedForm(mine))) === JSON.stringify(withoutRevision(base))
      )
        if (taken === differences) assert.deepEqual(form, withoutRevision(current), `seed ${seed}: theirs`);
    }
  }
});
