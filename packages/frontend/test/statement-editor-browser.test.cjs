// Run with: node --test packages/frontend/test/statement-editor-browser.test.cjs (needs Chrome or Chromium)
// The statement editor in a real browser, against a small model of the statement routes: writing a problem in both
// languages, editing one of them, failed and conflicting saves, drafts, an AI task that ends in between, and the whole
// page on a phone. The checks look at what the server gets and keeps. statement-model.test.cjs has the rules in detail.
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { skip, launchChrome } = require("./helpers/chrome.cjs");
const { refused, startPhoneSite } = require("./helpers/phone-site.cjs");
const { byText, fill, fits, openTab, press, received, tap } = require("./helpers/site-tab.cjs");
const { statementServer } = require("./helpers/statement-server.cjs");

const options = { skip, timeout: 300000 };
const EN = "en_US",
  ZH = "zh_CN";
const HEADINGS = {
  [ZH]: ["题目描述", "输入格式", "输出格式", "样例", "数据范围与提示"],
  [EN]: ["Description", "Input", "Output", "Sample", "Limits And Hints"]
};
// The words of the page in each language of the site
const WORDS = {
  [EN]: {
    language: { [ZH]: "Chinese (Simplified)", [EN]: "English" },
    title: "Title",
    heading: "Section Title",
    text: "Section Content",
    input: "Input",
    output: "Output",
    sample: "Sample",
    submit: "Submit",
    shown: /Samples/,
    editing: /Edit Problem/
  },
  [ZH]: {
    language: { [ZH]: "中文（简体）", [EN]: "英语" },
    title: "标题",
    heading: "栏目标题",
    text: "栏目内容",
    input: "样例输入",
    output: "样例输出",
    sample: "样例",
    submit: "提交",
    shown: /样例/,
    editing: /编辑题目/
  }
};
const PHONE = { size: [390, 844], touch: true },
  DESKTOP = { size: [1280, 900], touch: false };

const text = (sectionTitle, value = "") => ({ sectionTitle, type: "Text", text: value });
const link = (sectionTitle, sampleId, value = "") => ({ sectionTitle, type: "Sample", sampleId, text: value });
const template = (locale, texts = {}) =>
  HEADINGS[locale].map((heading, i) => (i === 3 ? link(heading, 0, texts[i]) : text(heading, texts[i])));
/** Written long ago and by hand: headings of its own, Windows line ends, spaces, an explanation, samples in any order */
const bilingual = () => ({
  localizedContents: [
    {
      locale: ZH,
      title: "两数之和",
      contentSections: [text("背景", "第一行\r\n 第二行  "), link("例一", 1, "解释"), link("样例 1", 0)]
    },
    {
      locale: EN,
      title: "Sum",
      contentSections: [text("Story", "Alice has two numbers."), link("Sample 1", 0, "1 + 2"), text("Notes", "")]
    }
  ],
  samples: [
    { inputData: "1 2\r\n", outputData: "3\n" },
    { inputData: " 4 5", outputData: "9" }
  ],
  problemTagIds: [2],
  difficulty: 1200,
  originalProblem: "CF 1A"
});
const empty = { localizedContents: [], samples: [], problemTagIds: [], difficulty: null, originalProblem: "" };

const quoted = JSON.stringify;
const labelled = (label, where = "") => `document.querySelector(${quoted(`${where} [aria-label="${label}"]`)})`;
const LEAVING = `dispatchEvent(new Event("beforeunload", { cancelable: true }))`;
const DIALOG = `document.querySelector(".ui.modal")`;

/** Chooses the site's language in the footer. (There are two footers, one of them only keeps the place.) */
async function switchSite(tab, flag) {
  const menu = `[...document.querySelectorAll(".language.icon")].find(e => e.checkVisibility({ checkVisibilityCSS: true })).parentElement`;
  await tap(tab, menu);
  await tab.until(`${menu}.classList.contains("visible")`, true);
  await tap(tab, `${menu}.querySelector(".${flag}.flag").parentElement`);
}

async function fixture(t, statement, answers = {}) {
  const server = statementServer(statement);
  const [site, browser] = await Promise.all([startPhoneSite(t, { ...server.answers, ...answers }), launchChrome(t)]);
  const saves = () => site.requests.filter(({ name }) => name === "problem/updateStatement").map(({ body }) => body);

  /** The editor in a new tab with the site in the language `ui`, and what a person sees and does there */
  async function open(page, ui, { size, touch }) {
    const words = WORDS[ui];
    site.state.locale = ui;
    const tab = await openTab(browser, site, ui, { touch });
    await tab.resize(...size, touch);
    await tab.visit(page, words.shown);
    return {
      tab,
      shows: (pattern, shown = true) => tab.until(`${pattern}.test(document.body.innerText)`, shown),
      // What can be typed into: in the open language, and in the list of samples next to it
      title: locale => labelled(`${words.language[locale]}: ${words.title}`),
      text: heading => labelled(`${heading}: ${words.text}`, ".active.tab"),
      sample: (heading, field) => labelled(`${heading}: ${words[field]}`, ".active.tab"),
      listed: (number, field) =>
        `[...document.querySelectorAll(${quoted(`[aria-label="${words.sample} ${number}: ${words[field]}"]`)})].find(e => !e.closest(".tab"))`,
      fill: (find, value) => fill(tab, find, value),
      value: find => tab.evaluate(`${find}.value`),
      headings: () =>
        tab.evaluate(
          `[...document.querySelectorAll('.active.tab input[aria-label^="${words.heading}"]')].map(e => e.value)`
        ),
      languages: () =>
        tab.evaluate(
          `[...document.querySelectorAll(".pointing.menu > .item")].map(e => e.innerText.trim().replace(/\\s+/g, " "))`
        ),
      async language(locale) {
        const find = `[...document.querySelectorAll(".pointing.menu > .item")].find(e => e.innerText.trim().startsWith(${quoted(words.language[locale])}))`;
        await tap(tab, find);
        await tab.until(`${find}.getAttribute("aria-pressed")`, "true");
      },
      press: name => tap(tab, byText("button, .ui.button", name)),
      submit: () => tap(tab, byText("button", words.submit)),
      /** Chooses an item of the menu of a section, or of a sample in the list */
      async choose(where, index, menu, item) {
        const find = `[...document.querySelectorAll(${quoted(`[aria-label="${menu}"]`)})].filter(e => !!e.closest(".tab") === ${where === "section"} && e.checkVisibility())[${index}]`;
        await tap(tab, find);
        await tab.until(`${find}.classList.contains("visible")`, true);
        fits(await tab.settled(), `the menu "${menu}"`);
        await tap(
          tab,
          `[...${find}.querySelectorAll(".menu > .item")].find(e => e.innerText.trim() === ${quoted(item)})`
        );
      },
      /** Closes the message in the corner, which on a phone covers the buttons for a while */
      async dismiss(pattern) {
        const toast = `document.querySelector(".noty_bar:not(.noty_effects_close)")`;
        await tab.until(`${pattern}.test(${toast}?.innerText)`, true);
        await tap(tab, toast);
        await tab.until(`!!document.querySelector(".noty_bar")`, false);
      },
      // Whether leaving the page would ask first
      unsaved: () => tab.evaluate(`!${LEAVING}`),
      saved: () => tab.until(LEAVING, true),
      errors: async () => assert.deepEqual(await tab.evaluate("pageErrors"), [])
    };
  }
  return { server, site, browser, saves, open };
}

for (const [first, second, device] of [
  [ZH, EN, PHONE],
  [EN, ZH, DESKTOP]
])
  test(`a new problem in ${first}, then ${second} (${device.touch ? "phone" : "desktop"})`, options, async t => {
    const { server, site, saves, open } = await fixture(t, empty);
    const page = await open("/p/new", first, device);

    // The other language is there from the start, with the same sections, and isn't saved until something is entered
    assert.deepEqual(await page.headings(), HEADINGS[first]);
    await page.fill(page.title(first), "First title");
    await page.fill(page.text(HEADINGS[first][0]), "First text\n\n$x$");
    await page.language(second);
    assert.deepEqual(await page.headings(), HEADINGS[second]);
    await page.fill(page.sample(HEADINGS[second][3], "input"), "1 2");
    await page.language(first);
    assert.equal(
      await page.value(page.sample(HEADINGS[first][3], "input")),
      "1 2",
      "the languages share their samples"
    );
    assert.equal(await page.value(page.text(HEADINGS[first][0])), "First text\n\n$x$");
    await page.fill(page.sample(HEADINGS[first][3], "output"), "3");
    await page.submit();

    const { body } = await received(site, ({ name }) => name === "problem/createProblem");
    const content = {
      locale: first,
      title: "First title",
      contentSections: template(first, { 0: "First text\n\n$x$" })
    };
    assert.deepEqual(body.statement, {
      ...empty,
      localizedContents: [content],
      samples: [{ inputData: "1 2", outputData: "3" }]
    });
    assert.equal(body.expectedOwnerId, 7);
    await page.shows(WORDS[first].editing);
    assert.equal(await page.tab.evaluate("location.pathname"), "/p/id/1/edit");
    assert.equal(await page.value(page.title(first)), "First title");
    assert.equal(await page.unsaved(), false);

    // The second language of an existing problem starts with the same template, and looking at it changes nothing
    await page.language(second);
    assert.deepEqual(await page.headings(), HEADINGS[second]);
    assert.equal(await page.unsaved(), false);
    await page.fill(page.title(second), "Second title");
    await page.fill(page.text(HEADINGS[second][4]), "Second hint");
    assert.equal(await page.unsaved(), true);
    await page.submit();
    await page.saved();
    assert.equal(saves().length, 1);
    assert.equal(saves()[0].problemId, 1);
    assert.deepEqual(saves()[0].removedLocales, []);
    assert.deepEqual(server.statement.localizedContents, [
      content,
      { locale: second, title: "Second title", contentSections: template(second, { 4: "Second hint" }) }
    ]);
    await page.errors();
  });

test(
  "editing one language sends the other back byte by byte, and the next save goes on from there",
  options,
  async t => {
    const { server, saves, open } = await fixture(t, bilingual());
    const page = await open("/p/1001/edit", EN, DESKTOP);
    await page.fill(page.text("Story"), "Bob has two numbers.");
    await page.submit();
    await page.shows(/Successfully submitted/);
    const expected = bilingual();
    expected.localizedContents[1].contentSections[0].text = "Bob has two numbers.";
    assert.deepEqual(server.statement, expected);
    assert.equal(saves()[0].revision, "r1");

    await page.fill(page.title(EN), "Sum of two");
    await page.submit();
    await page.saved();
    expected.localizedContents[1].title = "Sum of two";
    assert.deepEqual(server.statement, expected);
    assert.equal(saves()[1].revision, "r2", "no conflict with one's own save");
    await page.errors();
  }
);

test("creating a problem again after its reply was lost finds the one that exists", options, async t => {
  const { server, site, open } = await fixture(t, empty);
  const page = await open("/p/new", EN, PHONE);
  await page.fill(page.title(EN), "Only once");
  server.lose = "answer";
  await page.submit();
  await page.dismiss(/The connection was lost\. Please try again\./);
  assert.equal(await page.value(page.title(EN)), "Only once");
  server.lose = null;
  await page.submit();
  await page.shows(/Edit Problem/);
  const requests = site.requests.filter(({ name }) => name === "problem/createProblem");
  assert.ok(requests.length > 1);
  assert.equal(new Set(requests.map(({ body }) => JSON.stringify(body))).size, 1);
  assert.equal(server.created.size, 1);
  await page.errors();
});

for (const [name, later] of [
  ["", "Only once"],
  [", also when the text changed after it", "Changed later"],
  [", also when the form was emptied after it", ""]
])
  test(`a lost reply is remembered over a reload${name}`, options, async t => {
    const { server, site, open } = await fixture(t, empty);
    const page = await open("/p/new", EN, PHONE);
    await page.fill(page.title(EN), "Only once");
    server.lose = "answer";
    await page.submit();
    await page.dismiss(/The connection was lost\. Please try again/);
    await page.shows(/The answer to your last attempt was lost/);
    fits(await page.tab.settled(), "the warning");
    if (later !== "Only once") await page.fill(page.title(EN), later);
    await page.tab.reload();
    await page.shows(/The answer to your last attempt was lost/);
    assert.equal(await page.value(page.title(EN)), later);
    server.lose = null;
    const last = later || "Entered again";
    if (!later) await page.fill(page.title(EN), last);
    await page.submit();
    await page.shows(/Edit Problem/);

    const requests = site.requests.filter(({ name }) => name === "problem/createProblem");
    assert.equal(new Set(requests.map(({ body }) => JSON.stringify(body))).size, 1, "always the same request");
    assert.equal(server.created.size, 1);
    assert.equal(server.statement.localizedContents[0].title, "Only once");
    assert.equal(await page.value(page.title(EN)), last);
    assert.equal(await page.unsaved(), last !== "Only once");
    if (last !== "Only once") {
      // What was entered later is a change of the problem that was found
      await page.dismiss(/Your earlier attempt had created the problem/);
      await page.submit();
      await page.saved();
      assert.equal(server.statement.localizedContents[0].title, last);
      assert.equal(server.created.size, 1);
    }
    // The next new problem has nothing to do with it
    const next = await open("/p/new", EN, PHONE);
    assert.equal(await next.value(next.title(EN)), "");
    assert.doesNotMatch(await next.tab.evaluate("document.body.innerText"), /answer to your last attempt/);
    await page.errors();
  });

test("an attempt from weeks ago isn't sent again unasked, and the next one is a new problem", options, async t => {
  const { server, site, open } = await fixture(t, empty);
  const page = await open("/p/new", EN, DESKTOP);
  await page.fill(page.title(EN), "Twice");
  server.lose = "answer";
  await page.submit();
  await page.dismiss(/The connection was lost\. Please try again/);
  server.lose = null;
  const attempts = () => site.requests.filter(({ name }) => name === "problem/createProblem");
  const before = attempts().length;
  // The server has forgotten by now what that request made
  await page.tab.evaluate("{ const { now } = Date; Date.now = () => now() + 30 * 24 * 60 * 60 * 1000; }");
  await page.submit();
  await page.dismiss(/Check whether it was created then/);
  assert.equal(attempts().length, before);
  assert.doesNotMatch(await page.tab.evaluate("document.body.innerText"), /answer to your last attempt/);
  assert.equal(await page.value(page.title(EN)), "Twice");
  // Somebody has looked and wants it created
  await page.submit();
  await page.shows(/Edit Problem/);
  assert.equal(server.created.size, 2);
  assert.notEqual(attempts().at(-1).body.operationId, attempts()[0].body.operationId);
  await page.errors();
});

test("an attempt that doesn't tell its age isn't sent again unasked either", options, async t => {
  const { server, site, open } = await fixture(t, empty);
  const page = await open("/p/new", EN, DESKTOP);
  await page.fill(page.title(EN), "From before");
  server.lose = "answer";
  await page.submit();
  await page.dismiss(/The connection was lost\. Please try again/);
  server.lose = null;
  const attempts = () => site.requests.filter(({ name }) => name === "problem/createProblem");
  const before = attempts().length;
  // As an earlier version of the page kept it: a random key
  await page.shows(/The answer to your last attempt was lost/);
  await page.tab.evaluate(`{
    const old = ${JSON.stringify(attempts()[0].body.operationId)}, random = "1add38ca-2c36-46fc-b2ee-02ec46435d41";
    for (const key of Object.keys(localStorage))
      localStorage[key] = localStorage[key].replaceAll(old, random);
  }`);
  await page.tab.reload();
  await page.shows(/The answer to your last attempt was lost/);
  await page.submit();
  await page.dismiss(/Check whether it was created then/);
  assert.equal(attempts().length, before);
  await page.submit();
  await page.shows(/Edit Problem/);
  assert.equal(server.created.size, 2);
  await page.errors();
});

/** The editor of a new problem whose creation is refused while there is a `refusal` */
async function refusing(t) {
  const site = { refusal: null };
  const it = await fixture(t, empty, {
    "problem/createProblem": (state, body) => site.refusal ?? it.server.answers["problem/createProblem"](state, body)
  });
  const attempts = () => it.site.requests.filter(({ name }) => name === "problem/createProblem");
  return Object.assign(site, it, { identities: () => new Set(attempts().map(({ body }) => body.operationId)) });
}
const REFUSALS = [
  [{ error: "PERMISSION_DENIED" }, /Permission denied/],
  [refused(403), /Request denied/],
  [refused(400), /Invalid request/],
  [{ error: "NO_SUCH_PROBLEM_TAG" }, /tags doesn't exist anymore/]
];

for (const [refusal, message] of REFUSALS)
  test(`an attempt that the server refused isn't repeated: ${message.source}`, options, async t => {
    const site = await refusing(t);
    const page = await site.open("/p/new", EN, DESKTOP);
    await page.fill(page.title(EN), "Title");
    site.refusal = refusal;
    await page.submit();
    await page.dismiss(message);
    assert.doesNotMatch(await page.tab.evaluate("document.body.innerText"), /answer to your last attempt/);
    site.refusal = null;
    await page.fill(page.title(EN), "Other title");
    await page.submit();
    await page.shows(/Edit Problem/);
    assert.equal(site.identities().size, 2);
    assert.equal(site.server.statement.localizedContents[0].title, "Other title");
    await page.errors();
  });

for (const [refusal, message] of REFUSALS.slice(0, 3))
  test(`a refusal after a lost reply says nothing about the first attempt: ${message.source}`, options, async t => {
    const site = await refusing(t);
    const page = await site.open("/p/new", EN, PHONE);
    await page.fill(page.title(EN), "Only once");
    site.server.lose = "answer";
    await page.submit();
    await page.dismiss(/The connection was lost\. Please try again/);
    site.server.lose = null;
    // The right to create problems is gone for a while
    site.refusal = refusal;
    await page.submit();
    await page.dismiss(message);
    await page.shows(/The answer to your last attempt was lost/);
    await page.tab.reload();
    await page.shows(/The answer to your last attempt was lost/);
    await page.submit();
    await page.dismiss(message);
    site.refusal = null;
    await page.submit();
    await page.shows(/Edit Problem/);
    assert.equal(site.identities().size, 1);
    assert.equal(site.server.created.size, 1);
    await page.errors();
  });

test("an attempt that can't be settled can be given up, after a warning", options, async t => {
  const site = await refusing(t);
  const page = await site.open("/p/new", EN, PHONE);
  await page.fill(page.title(EN), "Too much for the server");
  site.server.lose = "request";
  await page.submit();
  await page.dismiss(/The connection was lost\. Please try again/);
  site.server.lose = null;
  site.refusal = refused(400);
  await page.submit();
  await page.dismiss(/Invalid request/);
  site.refusal = null;
  await page.fill(page.title(EN), "Shorter");
  await page.press("Forget that attempt");
  await page.shows(/submitting again creates a second one/);
  fits(await page.tab.settled(), "the warning");
  await page.press("Forget it");
  await page.shows(/The answer to your last attempt was lost/, false);
  // Also after a reload
  await page.tab.reload();
  await page.shows(/Your unsaved changes from .* are back/);
  assert.doesNotMatch(await page.tab.evaluate("document.body.innerText"), /answer to your last attempt/);
  assert.equal(await page.value(page.title(EN)), "Shorter");
  await page.submit();
  await page.shows(/Edit Problem/);
  assert.equal(site.identities().size, 2);
  assert.equal(site.server.created.size, 1);
  assert.equal(site.server.statement.localizedContents[0].title, "Shorter");
  await page.errors();
});

test("what was entered after a creation nobody knew of doesn't overwrite what others saved since", options, async t => {
  const { server, saves, open } = await fixture(t, empty);
  const page = await open("/p/new", EN, DESKTOP);
  await page.fill(page.title(EN), "Created");
  server.lose = "answer";
  await page.submit();
  await page.dismiss(/The connection was lost\. Please try again/);
  await page.fill(page.text(HEADINGS[EN][0]), "Mine, entered later");
  server.lose = null;
  // Someone else finds the problem first
  server.change(({ localizedContents: [content] }) => (content.title = "Theirs"));
  await page.submit();
  await page.shows(/Edit Problem/);
  await page.dismiss(/Your earlier attempt had created the problem/);
  await page.shows(/This problem was changed after you opened it/);
  // Submitting without a look at it asks first, and again if the question is put off
  for (let i = 0; i < 2; i++) {
    await page.submit();
    await page.tab.until(`!!${DIALOG}`, true);
    assert.deepEqual(saves(), []);
    if (i === 0) {
      await press(page.tab, "Escape", 27);
      await page.tab.until(`!!${DIALOG}`, false);
    }
  }
  await page.press("Apply");
  await page.shows(/The changes are combined/);
  await page.submit();
  await page.saved();
  assert.deepEqual(
    saves().map(({ revision }) => revision),
    ["r3"]
  );
  const [{ title, contentSections }] = server.statement.localizedContents;
  assert.deepEqual([title, contentSections[0].text], ["Theirs", "Mine, entered later"]);
  await page.errors();
});

test("a save that fails keeps everything, whether the request or its reply was lost", options, async t => {
  const { server, saves, open } = await fixture(t, bilingual());
  const page = await open("/p/1001/edit", EN, DESKTOP);
  for (const lose of ["request", "answer"]) {
    const title = `Title after a lost ${lose}`;
    await page.fill(page.title(EN), title);
    const before = saves().length;
    server.lose = lose;
    await page.submit();
    await page.dismiss(/The connection was lost\. Please try again\./);
    assert.ok(saves().length > before);
    assert.equal(server.statement.localizedContents[1].title === title, lose === "answer");
    assert.equal(await page.value(page.title(EN)), title);
    assert.equal(await page.unsaved(), true);
    // Trying again saves it, or finds that it is saved. Nobody else changed anything, so nothing is asked.
    server.lose = null;
    await page.submit();
    await page.saved();
    assert.equal(await page.tab.evaluate(`!!${DIALOG}`), false);
    assert.equal(server.statement.localizedContents[1].title, title);
    await page.dismiss(/Successfully submitted/);
  }
  await page.errors();
});

test("what is entered while a save is on its way stays, and goes with the next one", options, async t => {
  const { server, saves, open } = await fixture(t, bilingual());
  const page = await open("/p/1001/edit", EN, PHONE);
  await page.fill(page.title(EN), "Saved title");
  let release;
  server.hold = new Promise(resolve => (release = resolve));
  await page.submit();
  await page.tab.until(`!!document.querySelector("button.loading")`, true);
  await page.fill(page.text("Story"), "Entered meanwhile.");
  release();
  await page.tab.until(`!!document.querySelector("button.loading")`, false);
  assert.equal(server.statement.localizedContents[1].contentSections[0].text, "Alice has two numbers.");
  assert.equal(await page.value(page.text("Story")), "Entered meanwhile.");
  assert.equal(await page.unsaved(), true);
  await page.dismiss(/Successfully submitted/);
  await page.submit();
  await page.saved();
  assert.equal(server.statement.localizedContents[1].contentSections[0].text, "Entered meanwhile.");
  assert.deepEqual(
    saves().map(({ revision }) => revision),
    ["r1", "r2"]
  );
  await page.errors();
});

for (const [name, device] of Object.entries({ phone: PHONE, desktop: DESKTOP }))
  test(
    `two open editors: the second save shows what the first changed, and nothing is lost (${name})`,
    options,
    async t => {
      const { server, saves, open } = await fixture(t, bilingual());
      const mine = await open("/p/1001/edit", EN, device),
        theirs = await open("/p/id/1/edit", EN, DESKTOP);
      await theirs.fill(theirs.text("Story"), "Carol has two numbers.");
      await theirs.fill(theirs.sample("Sample 1", "output"), "three");
      await theirs.submit();
      await theirs.saved();

      await mine.tab.send("Page.bringToFront");
      await mine.fill(mine.text("Story"), "Bob has two numbers.");
      await mine.fill(mine.title(EN), "My title");
      await mine.submit();
      await mine.tab.until(`!!${DIALOG}`, true);
      assert.equal(saves().length, 2);
      assert.equal(server.statement.localizedContents[1].contentSections[0].text, "Carol has two numbers.");
      fits(await mine.tab.settled(), "the review");
      assert.equal(await mine.tab.evaluate(`${DIALOG}.contains(document.activeElement)`), true);
      assert.deepEqual(
        await mine.tab.evaluate(
          `[...${DIALOG}.querySelectorAll("fieldset")].map(e => e.querySelector("legend").innerText)`
        ),
        ["English: Story Both of you changed this", "Samples Only they changed this"]
      );
      // What both changed has to be decided first. Only the samples, which I didn't touch, are chosen already.
      assert.deepEqual(await mine.tab.evaluate(`[...${DIALOG}.querySelectorAll("input:checked")].map(e => e.id)`), [
        "review-samples-theirs"
      ]);
      assert.equal(await mine.tab.evaluate(`${byText(".ui.modal button", "Apply")}.disabled`), true);
      assert.match(await mine.tab.evaluate(`${DIALOG}.innerText`), /Bob has two numbers[^]*Carol has two numbers/);

      // Nothing is lost by looking at it later
      await press(mine.tab, "Escape", 27);
      await mine.tab.until(`!!${DIALOG}`, false);
      assert.equal(await mine.value(mine.text("Story")), "Bob has two numbers.");
      await mine.press("Review their changes");
      await mine.tab.until(`!!${DIALOG}`, true);
      await tap(mine.tab, `${DIALOG}.querySelector('label[for="review-text:en_US:0-mine"]')`);
      await mine.press("Apply");
      await mine.tab.until(`!!${DIALOG}`, false);
      await mine.shows(/The changes are combined/);
      assert.equal(await mine.value(mine.text("Story")), "Bob has two numbers.");
      assert.equal(await mine.value(mine.sample("Sample 1", "output")), "three");
      assert.equal(saves().length, 2, "nothing is saved before the person has seen the result");
      await mine.submit();
      await mine.saved();

      const expected = bilingual();
      expected.localizedContents[1].title = "My title";
      expected.localizedContents[1].contentSections[0].text = "Bob has two numbers.";
      expected.samples[0].outputData = "three";
      assert.deepEqual(server.statement, expected);
      assert.equal(saves()[2].revision, "r2");
      assert.equal(await mine.tab.evaluate(`!!document.querySelector("#root .ui.info.message")`), false);
      await mine.errors();
    }
  );

test(
  "an AI translation that ends while the statement is edited is offered, and doesn't replace anything",
  options,
  async t => {
    const id = "11111111-2222-4333-8444-555555555555",
      at = "2026-12-24T10:00:00.000Z";
    let state = "running";
    const job = () => ({
      id,
      problem: { id: 1, displayId: 1001, title: "两数之和" },
      action: "translate",
      state,
      stage: { kind: "model", step: "translate", startedAt: null, elapsedMs: 1000 },
      attention: null,
      relevantAction: { kind: "details", jobId: id },
      createdAt: at,
      updatedAt: at,
      revision: state === "completed" ? 2 : 1
    });
    const chinese = { ...bilingual(), localizedContents: bilingual().localizedContents.slice(0, 1) };
    const { server, saves, open } = await fixture(t, chinese, {
      "ai/jobsSummary": (_, { section }) => {
        const jobs = section === (state === "running" ? "active" : "history") ? [job()] : [];
        return { unchanged: false, version: state, section, total: jobs.length, paused: false, nextCursor: null, jobs };
      }
    });
    const page = await open("/p/1001/edit", ZH, DESKTOP);
    await page.tab.until(`!!document.querySelector('[data-job="${id}"]')`, true);
    await page.fill(page.title(ZH), "两个数的和");
    // Only looked at, so the translation finds nothing in its way
    await page.language(EN);
    await page.language(ZH);
    server.change(statement => statement.localizedContents.push(bilingual().localizedContents[1]));
    state = "completed";
    await page.shows(/题目被其他人或 AI 任务修改过/);
    assert.equal(await page.value(page.title(ZH)), "两个数的和");
    await page.press("查看对方的修改");
    await page.shows(/英语（整个题面）/);
    await page.press("应用");
    await page.shows(/双方的修改已合并/);
    await page.language(EN);
    assert.equal(await page.value(page.title(EN)), "Sum");
    await page.submit();
    await page.saved();
    const expected = bilingual();
    expected.localizedContents[0].title = "两个数的和";
    assert.deepEqual(server.statement, expected);
    assert.equal(saves().length, 1);
    await page.errors();
  }
);

const JOB = "11111111-2222-4333-8444-555555555555";
/** What a translation task answers when it proposes other wording for the Chinese statement of `bilingual()` */
const proposes = revision => () => ({
  unchanged: false,
  id: JOB,
  revision: 3,
  translationReview: {
    revision,
    locale: ZH,
    state: "complete",
    changes: [
      { field: "title", current: "两数之和", proposed: "求和" },
      { field: "text", sectionIndex: 0, current: "第一行\r\n 第二行  ", proposed: "第一行\n第二行" },
      { field: "sectionTitle", sectionIndex: 1, current: "例一", proposed: "样例 2" }
    ]
  }
});

for (const [ui, device] of [
  [EN, PHONE],
  [ZH, DESKTOP]
])
  test(
    `suggestions of a translation are chosen one by one (${device.touch ? "phone" : "desktop"})`,
    options,
    async t => {
      const { server, saves, open } = await fixture(t, bilingual(), { "ai/jobDetail": proposes("r1") });
      const page = await open(`/p/1001/edit?suggestions=${JOB}`, ui, device);
      const { tab } = page;
      await tab.until(`!!${DIALOG}`, true);
      const chosen = `[...${DIALOG}.querySelectorAll("input[type=checkbox]")].map(e => e.checked)`;
      assert.deepEqual(await tab.evaluate(chosen), [false, false, false], "nothing is taken unless it's asked for");
      const apply = `${DIALOG}.querySelector(".actions .primary.button")`;
      assert.equal(await tab.evaluate(`${apply}.disabled`), true);
      assert.match(await tab.evaluate(`${DIALOG}.innerText`), /两数之和[^]*求和/);
      fits(await tab.settled(), "the suggestions");

      // Looking at them changes nothing, and they can be opened again
      await press(tab, "Escape", 27);
      await tab.until(`!!${DIALOG}`, false);
      assert.equal(await page.unsaved(), false);
      await page.press(ui === EN ? "Review the suggestions" : "查看建议");
      await tab.until(`!!${DIALOG}`, true);
      for (const id of [0, 2]) await tap(tab, `${DIALOG}.querySelector('label[for="suggestion-${id}"]')`);
      assert.deepEqual(await tab.evaluate(chosen), [true, false, true]);
      await tap(tab, apply);
      await tab.until(`!!${DIALOG}`, false);
      assert.equal(await page.value(page.title(ZH)), "求和", "their language is open");
      assert.equal(saves().length, 0, "nothing is saved before the person has seen the result");
      await page.submit();
      await page.saved();

      const expected = bilingual();
      expected.localizedContents[0].title = "求和";
      expected.localizedContents[0].contentSections[1].sectionTitle = "样例 2";
      assert.deepEqual(server.statement, expected);
      assert.equal(saves()[0].revision, "r1");
      await page.errors();
    }
  );

test("suggestions for an earlier version of the statement aren't applied to a later one", options, async t => {
  const { saves, open } = await fixture(t, bilingual(), { "ai/jobDetail": proposes("r0") });
  const page = await open(`/p/1001/edit?suggestions=${JOB}`, EN, DESKTOP);
  await page.shows(/The statement has changed since these translation suggestions were made/);
  assert.equal(await page.tab.evaluate(`!!${DIALOG}`), false);
  assert.equal(await page.unsaved(), false);
  assert.equal(saves().length, 0);
  await page.errors();
});

test("removing a language is explicit, can be undone until the save, and leaves the other alone", options, async t => {
  const { server, saves, open } = await fixture(t, bilingual());
  const page = await open("/p/1001/edit", EN, PHONE);
  const remove = async () => {
    await tap(page.tab, labelled("Remove this language", ".active.tab"));
    await page.press("Remove English");
    await page.shows(/English will be removed from the problem when you submit/);
  };
  await remove();
  assert.deepEqual(await page.languages(), ["Chinese (Simplified)", "English (will be removed)"]);
  await page.press("Keep it");
  assert.equal(await page.value(page.title(EN)), "Sum");
  assert.equal(await page.unsaved(), false);
  await remove();
  await page.submit();
  await page.saved();
  assert.deepEqual(saves()[0].removedLocales, [EN]);
  assert.deepEqual(server.statement, { ...bilingual(), localizedContents: bilingual().localizedContents.slice(0, 1) });
  // Its tab stays, and has the template again
  assert.deepEqual(await page.languages(), ["Chinese (Simplified)", "English (empty)"]);
  await page.language(ZH);
  await page.language(EN);
  const [description, input, output, , limits] = HEADINGS[EN];
  assert.deepEqual(await page.headings(), [description, input, output, "Sample 1", "Sample 2", limits]);
  assert.equal(await page.unsaved(), false);
  await page.errors();
});

test("a default language without a title is asked about, and its text is saved as a draft", options, async t => {
  const { server, saves, open } = await fixture(t, bilingual());
  const page = await open("/p/1001/edit", EN, PHONE);
  assert.deepEqual(await page.languages(), ["Chinese (Simplified) (default)", "English"]);
  await page.language(ZH);
  await page.fill(page.title(ZH), "");
  await page.submit();
  await page.shows(/The default language has no title/);
  fits(await page.tab.settled(), "the question");
  await page.press("Go back");
  await page.tab.until(`!!${DIALOG}`, false);
  assert.equal(saves().length, 0);
  await page.submit();
  await page.press("Make English the default and submit");
  await page.saved();
  const [zh, en] = bilingual().localizedContents;
  assert.deepEqual(server.statement, { ...bilingual(), localizedContents: [en, { ...zh, title: "" }] });
  assert.deepEqual(await page.languages(), ["Chinese (Simplified)", "English (default)"]);

  // Once it has a title it can be the default again
  await page.fill(page.title(ZH), zh.title);
  await tap(page.tab, `document.querySelector('.active.tab .radio label')`);
  await page.submit();
  await page.saved();
  assert.deepEqual(server.statement, bilingual());
  await page.errors();
});

test("inserting, moving and deleting samples keeps every link in both languages on its sample", options, async t => {
  const { server, open } = await fixture(t, bilingual());
  const page = await open("/p/1001/edit", EN, DESKTOP);
  await page.choose("sample", 0, "Add", "Before this sample");
  await page.fill(page.listed(1, "input"), "0 0");
  assert.deepEqual(await page.headings(), ["Story", "Sample 2", "Notes"]);
  assert.equal(await page.value(page.sample("Sample 2", "input")), "1 2\n");
  // Neither language shows the new sample yet, which the list says
  await tap(page.tab, labelled("Not every language shows this sample once"));
  await page.shows(/Not referenced in language "English"/);
  await page.choose("sample", 2, "More actions", "Move Up");
  assert.equal(await page.value(page.sample("Sample 3", "input")), "1 2\n");
  await page.choose("sample", 0, "More actions", "Delete");
  await page.press("Confirm Delete");
  await page.tab.until(`${page.listed(3, "input")} === undefined`, true);
  await page.submit();
  await page.saved();
  const [zh, en] = bilingual().localizedContents,
    { samples } = bilingual();
  assert.deepEqual(server.statement, {
    ...bilingual(),
    localizedContents: [
      { ...zh, contentSections: [zh.contentSections[0], link("例一", 0, "解释"), link("样例 2", 1)] },
      { ...en, contentSections: [en.contentSections[0], link("Sample 2", 1, "1 + 2"), en.contentSections[2]] }
    ],
    samples: [samples[1], samples[0]]
  });

  // The template says what it adds, adds it around the person's own sections, and has nothing to add after that
  await tap(page.tab, labelled("Standard sections", ".active.tab"));
  await page.shows(/These sections will be added/);
  assert.deepEqual(
    await page.tab.evaluate(`[...document.querySelectorAll(".ui.popup .ui.list .item")].map(e => e.innerText.trim())`),
    // "Notes" is another word for the last one
    ["Description", "Input", "Output", "Sample 1"]
  );
  assert.equal(await page.unsaved(), false);
  await page.press("Add them");
  await page.shows(/These sections will be added/, false);
  const filled = ["Story", "Description", "Input", "Output", "Sample 1", "Sample 2", "Notes"];
  assert.deepEqual(await page.headings(), filled);
  await tap(page.tab, labelled("Standard sections", ".active.tab"));
  await page.shows(/All standard sections are there/);
  assert.deepEqual(await page.headings(), filled);
  await page.errors();
});

test(
  "a problem without samples: four text sections, and its first sample is there for both languages",
  options,
  async t => {
    const [zh] = bilingual().localizedContents;
    const chinese = { ...zh, contentSections: [zh.contentSections[0]] };
    const { server, open } = await fixture(t, { ...bilingual(), localizedContents: [chinese], samples: [] });
    const page = await open("/p/1001/edit", EN, PHONE);
    // What the problem has is open first, even on the English site
    const [description, input, output, sample, limits] = HEADINGS[EN];
    assert.deepEqual(await page.languages(), ["Chinese (Simplified)", "English (empty)"]);
    assert.deepEqual(await page.headings(), ["背景"]);
    await page.language(EN);
    assert.deepEqual(await page.headings(), [description, input, output, limits]);
    assert.equal(await page.unsaved(), false);

    await page.press("Add Sample");
    assert.deepEqual(await page.headings(), [description, input, output, sample, limits]);
    await page.fill(page.title(EN), "Sum");
    await page.submit();
    await page.saved();
    const english = headings => ({ locale: EN, title: "Sum", contentSections: headings.map(heading => text(heading)) });
    assert.deepEqual(server.statement, {
      ...bilingual(),
      localizedContents: [chinese, english([description, input, output, limits])],
      samples: []
    });

    // The sample was left empty, so it isn't part of the problem. Now it gets its data.
    await page.fill(page.sample(sample, "input"), "7");
    await page.language(ZH);
    await page.choose("section", 0, "Add", "After this section");
    await page.submit();
    await page.saved();
    const sections = english([description, input, output, limits]).contentSections;
    assert.deepEqual(server.statement, {
      ...bilingual(),
      localizedContents: [
        { ...chinese, contentSections: [...chinese.contentSections, text("")] },
        { locale: EN, title: "Sum", contentSections: [...sections.slice(0, 3), link(sample, 0), sections[3]] }
      ],
      samples: [{ inputData: "7", outputData: "" }]
    });
    await page.errors();
  }
);

test("a reload, or a change of the site's language, goes on with what was entered", options, async t => {
  const { server, saves, open } = await fixture(t, bilingual());
  const page = await open("/p/1001/edit", EN, DESKTOP);
  await page.language(ZH);
  await page.fill(page.title(ZH), "还没保存");
  await page.shows(/Draft saved in this browser/);

  // Another language of the site: no question, since nothing gets lost, and the same tab stays open
  await switchSite(page.tab, "cn");
  await page.shows(/编辑题目/);
  const title = `document.querySelector('.active.tab [aria-label="中文（简体）: 标题"]')`;
  await page.tab.until(`${title}?.value`, "还没保存");
  await page.shows(/已恢复你在/);

  assert.deepEqual(page.tab.asked, []);

  // A reload, as after a crash
  await page.tab.reload();
  await page.shows(/已恢复你在/);
  assert.equal(await page.value(title), "还没保存");
  assert.equal(saves().length, 0);

  // Meanwhile the problem was changed: the draft still knows the version it started from
  server.change(statement => (statement.localizedContents[0].title = "别人的标题"));
  await page.tab.reload();
  await page.shows(/题目被其他人或 AI 任务修改过/);
  assert.equal(await page.value(title), "还没保存");
  await page.press("查看对方的修改");
  await page.shows(/双方都修改过/);
  await press(page.tab, "Escape", 27);
  await page.tab.until(`!!${DIALOG}`, false);

  // Giving up shows the problem as it is now, and leaves nothing behind
  await page.press("放弃草稿");
  await page.press("放弃我的修改");
  await page.tab.until(`${title}?.value`, "别人的标题");
  await page.saved();
  await page.tab.until(`Object.keys(localStorage).some(key => key.startsWith("llmoj.contestDraft.v1:"))`, false);
  await page.errors();
});

test("changing the site's language still asks where that would lose something", options, async t => {
  const { open } = await fixture(t, bilingual());
  const { tab } = await open("/p/1001/edit", EN, DESKTOP);
  await tab.visit("/homepage-settings", /Announcements/);
  const box = `[...document.querySelectorAll("#root textarea, #root input[type=text]")].find(e => e.checkVisibility())`;
  await fill(tab, box, "Not saved");
  await switchSite(tab, "cn");
  await tab.until(`/公告/.test(document.body.innerText)`, true);
  assert.deepEqual(tab.asked, ["confirm"]);
});

test("a new problem goes on after a reload too, and its draft goes when it is created", options, async t => {
  const { server, open } = await fixture(t, empty);
  const page = await open("/p/new", EN, PHONE);
  await page.fill(page.title(EN), "Not created yet");
  await page.shows(/Draft saved in this browser/);
  await page.tab.reload();
  await page.shows(/Your unsaved changes from .* are back/);
  assert.equal(await page.value(page.title(EN)), "Not created yet");
  await page.submit();
  await page.shows(/Edit Problem/);
  assert.equal(server.statement.localizedContents[0].title, "Not created yet");
  await page.tab.visit("/p/new", /New Problem/);
  assert.equal(await page.value(page.title(EN)), "");
  await page.errors();
});
