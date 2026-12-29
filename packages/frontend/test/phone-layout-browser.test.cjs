// Run with: node --test packages/frontend/test/phone-layout-browser.test.cjs (needs Chrome or Chromium)
// Roadmap stage M, in a real browser: the built frontend on phone-sized screens, with long names, file names and
// samples. No page is wider than the screen, nothing on it is out of reach, and only tables, code and math scroll
// sideways in boxes of their own. (A real phone's keyboard, screen reader and Safari are checked by hand.)
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { skip, launchChrome } = require("./helpers/chrome.cjs");
const { AT, LONG_NAME, LOST, SAMPLE, JOB_ID, jobDetail, refused, startPhoneSite } = require("./helpers/phone-site.cjs");
const { byText, fits, misfits, openTab, press, received, tap } = require("./helpers/site-tab.cjs");

// [width, height]: phones upright and turned, then both sides of every width the layout changes at
const SCREENS = [
  [320, 568],
  [360, 800],
  [375, 667],
  [376, 667],
  [390, 844],
  [430, 932],
  [491, 900],
  [492, 900],
  [767, 900],
  [768, 900],
  [844, 390],
  [1279, 800],
  [1280, 800]
];

// What each page shows once it's there, in both languages
const account = section => `/u/${LONG_NAME}/edit/${section}`;
const PAGES = [
  ["/", /Latest Problems|最新题目/],
  ["/u", /Username|用户名/],
  ["/p", /1001/],
  ["/p?archived", /Archived only|仅已归档/],
  ["/s", /Submit Time|提交时间/],
  ["/p/1001", /Input|输入/],
  ["/p/1001/files", /Upload ZIP|上传 ZIP/],
  ["/p/new", /New Problem|新建题目/],
  ["/p/1001/edit", /Edit Problem|编辑题目/],
  ["/contests", /A contest with a title/],
  ["/contest/3", /Good luck/],
  ["/contest/3/ranklist", /Export CSV|导出 CSV/],
  ["/contest/3/problem/1", /Source code|源代码/],
  ["/ai/import", /This job will use|此任务将使用/],
  [`/ai/jobs/${JOB_ID}`, /Cases in use 20|正在使用 20 个测试点/],
  // The pages that used to ask for a 1024 pixel wide screen
  ["/p/1001/judge-settings", /Subtask\s+#2|子任务\s+#2/],
  ["/homepage-settings", /Announcements|公告/],
  ["/judge-machine", /a-judge-client-with-a-long-name/],
  ["/ai/configuration", /API format|API 类型/],
  [account("preference"), /Markdown/],
  [account("privilege"), /Manage user|管理用户/i],
  [account("audit"), /2001:db8/]
];
const GUEST_PAGES = [
  ["/login", /Forgot|忘记/],
  ["/register", /Already have an account|已有账户/],
  ["/s", /Submit Time|提交时间/]
];

async function fixture(t, answers) {
  const [site, browser] = await Promise.all([startPhoneSite(t, answers), launchChrome(t)]);
  return { site, browser };
}
const options = { skip, timeout: 600000 };

for (const locale of ["en_US", "zh_CN"])
  test(`every page fits every screen (${locale})`, options, async t => {
    const { site, browser } = await fixture(t);
    const tab = await openTab(browser, site, locale);
    const problems = [];
    for (const [signedIn, pages] of [
      [true, PAGES],
      [false, GUEST_PAGES]
    ])
      for (const [page, shown] of pages) {
        site.state.signedIn = signedIn;
        await tab.resize(...SCREENS[0]);
        await tab.visit(page, shown);
        // The page is really in this language
        if (page === "/")
          assert.match(
            await tab.evaluate('document.getElementById("root").innerText'),
            locale === "zh_CN" ? /最新题目/ : /Latest Problems/
          );
        for (const [width, height] of SCREENS) {
          await tab.resize(width, height);
          const measured = await tab.settled();
          problems.push(
            ...misfits({ ...measured, width: Math.min(measured.width, width) }, `${page} at ${width}x${height}`)
          );
        }
        problems.push(...(await tab.evaluate("pageErrors")).map(error => `${page}: ${error}`));
      }
    assert.deepEqual(problems, []);
  });

test("pages reflow at 200% zoom of a 1280 pixel wide window", options, async t => {
  const { site, browser } = await fixture(t);
  const tab = await openTab(browser, site, "en_US");
  const problems = [];
  await tab.send("Emulation.setScrollbarsHidden", { hidden: true });
  for (const [page, shown] of PAGES) {
    await tab.resize(640, 400, false);
    await tab.visit(page, shown);
    problems.push(...misfits(await tab.settled(), page));
  }
  assert.deepEqual(problems, []);
});

test("the menu opens by touch beside the longest name, and closes with Escape", options, async t => {
  const { site, browser } = await fixture(t);
  const tab = await openTab(browser, site, "en_US");
  await tab.resize(320, 568);
  await tab.visit("/", /Latest Problems/);
  const bars = `document.querySelector("nav [aria-expanded][role=button], nav a.icon.item")`;
  const { width, height } = await tap(tab, bars);
  assert.ok(width >= 40 && height >= 40, `${width}x${height}`);
  const drawer = `document.querySelector("#sidebar, .ui.sidebar").getBoundingClientRect().left`;
  await tab.until(`Math.round(${drawer}) < 320`, true);
  await press(tab, "Escape", 27);
  await tab.until(`Math.round(${drawer}) >= 320`, true);
  await tab.until(`document.activeElement === ${bars}`, true);
});

test("a reader keeps their place while the code editor arrives", options, async t => {
  const { site, browser } = await fixture(t);
  const tab = await openTab(browser, site, "en_US");
  // A phone held sideways and a tablet: a narrower page loads the editor with the submit form
  for (const [width, height] of [
    [844, 390],
    [768, 1024]
  ]) {
    await tab.resize(width, height);
    await tab.visit("/p/1001", /Input/);
    // The heading they read, and the widths the page has had meanwhile
    const { moved, widths, editor } = await tab.evaluate(`(async () => {
      const heading = [...document.querySelectorAll("h2, h3, .header")].filter(element => element.innerText.trim() === "Input").at(-1);
      heading.scrollIntoView({ block: "center" });
      const place = () => heading.getBoundingClientRect().top;
      const start = place(), widths = new Set(), until = performance.now() + 20000;
      let arrived;
      while (performance.now() < (arrived ? arrived + 700 : until)) {
        await new Promise(requestAnimationFrame);
        widths.add(innerWidth);
        if (!arrived && document.querySelector(".monaco-editor")) arrived = performance.now();
      }
      return { moved: Math.abs(place() - start), widths: [...widths], editor: !!arrived };
    })()`);
    assert.equal(editor, true, "the editor came");
    assert.ok(moved < 100, `moved by ${moved} pixels at ${width}x${height}`);
    assert.deepEqual(widths, [width]);
  }
});

test("a confirmation opens where it was asked for, with the focus, and the page stays there", options, async t => {
  const { site, browser } = await fixture(t);
  const tab = await openTab(browser, site, "en_US");
  const item = text => `[...document.querySelectorAll("a.item")].find(element => ${text}.test(element.textContent))`;
  for (const [width, height] of [
    [320, 568],
    [844, 390]
  ]) {
    await tab.resize(width, height);
    await tab.visit("/p/1001", /Input/);
    for (const [text, control] of [
      ["/make non.public/i", "Confirm make non-public"],
      ["/^\\s*set id/i", "New ID (empty or 0 to clear ID)"]
    ]) {
      const { y } = await tap(tab, item(text));
      const focused = `(({ innerText, placeholder }) => innerText?.trim() || placeholder)(document.activeElement)`;
      await tab.until(focused, control);
      await new Promise(resolve => setTimeout(resolve, 300));
      const { trigger, top, bottom } = await tab.evaluate(`(() => {
        const { top, bottom } = document.activeElement.getBoundingClientRect(), item = ${item(text)}.getBoundingClientRect();
        return { trigger: item.top + item.height / 2, top, bottom };
      })()`);
      assert.ok(Math.abs(trigger - y) < 2, `the page moved by ${trigger - y} at ${width}x${height}`);
      assert.ok(top >= 0 && bottom <= height, `"${control}" lies at ${top} to ${bottom} of ${height}`);
      await press(tab, "Escape", 27);
      await tab.until(`!!document.querySelector(".ui.popup")`, false);
    }
  }
});

test("the archive dialog fits a phone, holds the keyboard while it's open, and gives it back", options, async t => {
  const { site, browser } = await fixture(t);
  const tab = await openTab(browser, site, "en_US");
  const opener = `[...document.querySelectorAll("a.item")].find(element => /archive or delete/i.test(element.textContent))`;
  const dialog = `document.querySelector(".ui.modal")`;
  for (const [width, height] of [
    [320, 568],
    [844, 390]
  ]) {
    await tab.resize(width, height);
    await tab.visit("/p/1001", /Input/);
    await tap(tab, opener);
    await tab.until(`/Practice submissions/.test(${dialog}?.innerText)`, true);
    assert.equal(await tab.evaluate(`${dialog}.contains(document.activeElement)`), true);
    fits(await tab.settled(), `the dialog at ${width}x${height}`);
    // Every button can be reached and lies whole in the dialog
    for (const name of ["Delete permanently", "Cancel", "Archive problem"])
      assert.equal(
        await tab.evaluate(`(async () => {
          const button = ${byText(".ui.modal button", name)};
          button.scrollIntoView({ block: "nearest" });
          await new Promise(resolve => setTimeout(resolve, 100));
          const inner = button.getBoundingClientRect(), outer = ${dialog}.getBoundingClientRect();
          return inner.left >= outer.left && inner.right <= outer.right && inner.bottom < outer.bottom &&
            button.contains(document.elementFromPoint((inner.left + inner.right) / 2, (inner.top + inner.bottom) / 2));
        })()`),
        true,
        `${name} at ${width}x${height}`
      );
    // Tab never reaches the page behind, both ways. (The dialog's text takes the focus too where it scrolls; after the
    // last control comes the browser's own bar.)
    const visited = new Set();
    for (const modifiers of [0, 0, 0, 0, 0, 0, 8, 8, 8, 8, 8, 8]) {
      await press(tab, "Tab", 9, modifiers);
      visited.add(
        await tab.evaluate(`(({ activeElement: element }) => element === document.body ? "the browser" :
          !${dialog}.contains(element) ? "behind: " + element.outerHTML.slice(0, 80) :
          element.tagName === "BUTTON" ? element.innerText.trim() : "the dialog")(document)`)
      );
    }
    for (const place of ["the browser", "the dialog"]) visited.delete(place);
    assert.deepEqual([...visited].sort(), ["Archive problem", "Cancel", "Delete permanently"]);
    // The last question puts the focus on the safe answer
    await tap(tab, byText(".ui.modal button", "Delete permanently"));
    await tab.until(`!!document.getElementById("problem-delete-confirmation")`, true);
    await tab.until(`document.activeElement.innerText?.trim()`, "Cancel");
    fits(await tab.settled(), `the last question at ${width}x${height}`);
    await press(tab, "Escape", 27);
    await tab.until(`!${dialog}`, true);
    await tab.until(`document.activeElement === ${opener}`, true);
    assert.deepEqual(await tab.evaluate("pageErrors"), []);
  }
  assert.equal(
    site.requests.some(({ name }) => ["problem/deleteProblem", "problem/archiveProblem"].includes(name)),
    false
  );
});

test(
  "a submission whose reply is lost is found after a reload; one that never arrived is repeated as it was",
  options,
  async t => {
    // What the connection loses: the server's "answer", or the "request" before it arrives; and every receipt meanwhile
    let lost = "answer",
      offline = true;
    const stored = new Map();
    const receipt = operationId => ({
      submissionId: stored.get(operationId),
      operationId,
      acceptedAt: AT,
      replayed: true
    });
    const { site, browser } = await fixture(t, {
      "contest/submit": (state, { data: { operationId } }) => {
        if (lost === "request") return LOST;
        if (!stored.has(operationId)) stored.set(operationId, 900 + stored.size);
        return lost ? LOST : receipt(operationId);
      },
      "submission/getSubmissionReceipt": (state, { operationId }) =>
        offline ? LOST : stored.has(operationId) ? receipt(operationId) : { error: "RECEIPT_NOT_FOUND" }
    });
    const tab = await openTab(browser, site, "en_US");
    await tab.resize(320, 568);
    const page = "/contest/3/problem/1";
    await tab.visit(page, /Source code/);
    const editor = `document.getElementById("contest-source-code")`;
    const write = async code => {
      await tab.until(`!!${editor}`, true);
      await tap(tab, editor);
      await tab.send("Input.insertText", { text: code });
    };
    const submit = `[...document.querySelectorAll("form button[type=submit]")].at(-1)`;
    const shows = text => tab.until(`${text}.test(document.getElementById("root").innerText)`, true);
    await write("int main() {}");
    await tap(tab, submit);
    await shows(/Checking whether your submission was received/);

    // The open page finds the receipt by itself as soon as it can. It has to be gone before, so that the reload finds it.
    await tab.open("about:blank");
    offline = false;
    await tab.visit(page, /Source code/);
    await shows(/Submission #900 was received at .* No need to submit again/);
    fits(await tab.settled(), "with the receipt");
    assert.equal(stored.size, 1);
    assert.equal(
      await tab.evaluate("Object.keys(sessionStorage).filter(key => /submissionOperation/.test(key)).length"),
      0
    );

    lost = "request";
    await write("// again\n");
    await tap(tab, submit);
    await shows(/No receipt yet/);
    fits(await tab.settled(), "without a receipt");
    assert.equal(stored.size, 1);
    lost = null;
    await tap(tab, byText("button", "Retry this submission"));
    await tab.until("location.pathname", "/contest/3/submission/901");
    const [operationId] = [...stored.keys()].slice(1);
    const attempts = site.requests.filter(
      ({ name, body }) => name === "contest/submit" && body.data.operationId === operationId
    );
    assert.ok(attempts.length >= 2);
    // Whether the page or the browser itself sent it again, it was the same request
    assert.equal(new Set(attempts.map(({ body }) => JSON.stringify(body))).size, 1);
  }
);

test("a 160 character sample scrolls in its own box to its end and can be copied", options, async t => {
  const { site, browser } = await fixture(t);
  const tab = await openTab(browser, site, "en_US");
  await tab.resize(320, 568);
  for (const [page, shown] of [
    ["/p/1001", /Output/],
    ["/contest/3/problem/1", /Output/]
  ]) {
    await tab.visit(page, shown);
    await tab.until(`document.querySelectorAll("pre[role=region]").length`, 2);
    const sample = await tab.evaluate(`(() => {
      const pre = document.querySelector("pre[role=region]");
      pre.scrollIntoView({ block: "center" });
      pre.scrollLeft = pre.scrollWidth;
      const range = document.createRange(), walker = document.createTreeWalker(pre, NodeFilter.SHOW_TEXT);
      let text, node;
      while ((node = walker.nextNode())) if (node.data.trim()) text = node;
      range.setStart(text, text.data.trimEnd().length - 1);
      range.setEnd(text, text.data.trimEnd().length);
      const last = range.getBoundingClientRect(), box = pre.getBoundingClientRect();
      return { text: pre.innerText.trim(), scrolled: pre.scrollLeft > 0, lastShown: last.right <= box.right + 1 && last.left >= box.left && last.right <= innerWidth, focusable: pre.tabIndex };
    })()`);
    assert.deepEqual(sample, { text: SAMPLE, scrolled: true, lastShown: true, focusable: 0 }, page);
    await tab.evaluate(`navigator.clipboard.writeText = async text => { window.copied = text; }`);
    await tap(tab, byText("button", "Copy"));
    await tab.until("window.copied", SAMPLE);
    // Both file names of the task can be read whole
    const names = await tab.evaluate(`["a-rather-long-input-name.in", "a-rather-long-output-name.out"].map(name => {
      const walker = document.createTreeWalker(document.getElementById("root"), NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) {
        const at = node.data.indexOf(name);
        if (at < 0 || !node.parentElement.checkVisibility()) continue;
        const range = document.createRange();
        range.setStart(node, at);
        range.setEnd(node, at + name.length);
        const rects = [...range.getClientRects()];
        return rects.every(rect => rect.left >= 0 && rect.right <= innerWidth) && getComputedStyle(node.parentElement).textOverflow !== "ellipsis";
      }
      return null;
    })`);
    assert.deepEqual(names, [true, true], page);
  }
});

test("a 12 problem standings table scrolls to its last problem, with the names in sight", options, async t => {
  const { site, browser } = await fixture(t);
  const tab = await openTab(browser, site, "en_US");
  await tab.resize(320, 568);
  await tab.visit("/contest/3/ranklist", /Export CSV/);
  await tab.until(`document.querySelectorAll("thead th").length`, 16);
  const seen = await tab.evaluate(`(() => {
    const table = document.querySelector("table"), scroller = table.parentElement;
    scroller.scrollIntoView({ block: "center" });
    scroller.scrollLeft = scroller.scrollWidth;
    const box = scroller.getBoundingClientRect();
    const inside = element => {
      const rect = element.getBoundingClientRect();
      return rect.left >= box.left - 1 && rect.right <= box.right + 1;
    };
    const row = table.tBodies[0].rows[0];
    return {
      last: inside(table.tHead.rows[0].cells[15]), name: inside(row.cells[1]),
      opaque: getComputedStyle(row.cells[1]).backgroundColor, scrolled: scroller.scrollLeft > 0,
      nameLink: row.cells[1].innerText.includes(${JSON.stringify(LONG_NAME)})
    };
  })()`);
  assert.deepEqual(seen, { last: true, name: true, opaque: "rgb(255, 255, 255)", scrolled: true, nameLink: true });

  // What the marks in the table mean is read by touch and by keyboard, not by hovering
  const mark = `[...document.querySelectorAll("tbody button[aria-expanded]")].at(-1)`;
  await tap(tab, mark);
  await tab.until(`${mark}.getAttribute("aria-expanded")`, "true");
  await tab.until(`/2 test data versions/.test(document.querySelector("[role=note]").innerText)`, true);
  await tab.evaluate(`${mark}.focus()`);
  await press(tab, "Enter", 13);
  await tab.send("Input.dispatchKeyEvent", { type: "char", text: "\r" });
  await tab.until(`!!document.querySelector("[role=note]")`, false);
});

test("a registration error wraps inside its field", options, async t => {
  const { site, browser } = await fixture(t);
  for (const locale of ["en_US", "zh_CN"]) {
    const tab = await openTab(browser, site, locale);
    await tab.resize(320, 568);
    site.state.signedIn = false;
    await tab.visit("/register", /Already have an account|已有账户/);
    await tab.evaluate(`document.querySelector("input").focus()`);
    await tab.send("Input.insertText", { text: "bad name!" });
    await tab.evaluate(`document.querySelector("input").blur()`);
    await tab.until(`!!document.querySelector(".field.error .prompt, .ui.prompt.label")`, true);
    const error = await tab.evaluate(`(() => {
      const label = document.querySelector(".field.error .prompt, .ui.prompt.label");
      const range = document.createRange();
      range.selectNodeContents(label);
      const rects = [...range.getClientRects()];
      return { inside: rects.every(rect => rect.left >= 0 && rect.right <= innerWidth), lines: new Set(rects.map(rect => Math.round(rect.top))).size, whiteSpace: getComputedStyle(label).whiteSpace };
    })()`);
    assert.equal(error.inside, true, locale);
    assert.notEqual(error.whiteSpace, "nowrap");
    fits(await tab.settled(), locale);
    // Below 16px, a phone zooms into the field being typed in
    assert.deepEqual(
      await tab.evaluate(
        `[...document.querySelectorAll("form input")].filter(input => parseFloat(getComputedStyle(input).fontSize) < 16).length`
      ),
      0
    );
    assert.equal(await tab.evaluate(`document.querySelector("input[autocomplete=email]").inputMode`), "email");
  }
});

test("a guest can narrow the submissions on a phone, and clear it again", options, async t => {
  const { site, browser } = await fixture(t);
  const tab = await openTab(browser, site, "en_US");
  site.state.signedIn = false;
  await tab.resize(320, 568);
  await tab.visit("/s", /Submit Time/);
  const field = `[...document.querySelectorAll("input")].find(input => /problem/i.test(input.placeholder || input.getAttribute("aria-label") || ""))`;
  await tap(tab, field);
  await tab.until(`document.activeElement === ${field}`, true);
  await tab.send("Input.insertText", { text: "1001" });
  await tap(tab, byText("button", "Filter"));
  await tab.until(`new URLSearchParams(location.search).get("problemDisplayId")`, "1001");
  await received(
    site,
    ({ name, body }) => name === "submission/querySubmission" && Number(body.problemDisplayId) === 1001
  );
  fits(await tab.settled(), "filtered");
  await tap(
    tab,
    `[...document.querySelectorAll("button")].find(element => /^Clear/.test(element.innerText.trim()) && element.checkVisibility())`
  );
  await tab.until(`location.search`, "");
});

test("the two files of an AI import are chosen, kept through a wrong choice, and removed", options, async t => {
  const { site, browser } = await fixture(t);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llmoj-phone-files-"));
  t.after(() => fs.promises.rm(directory, { recursive: true, force: true }));
  const file = (name, bytes) => {
    const target = path.join(directory, name);
    fs.writeFileSync(target, bytes);
    return target;
  };
  // A one pixel PNG
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "base64"
  );
  const photo = file("a-photo-of-a-statement-with-an-unusually-long-file-name-2026-11-20.png", png);
  const zip = file(
    "the-attachments-of-the-problem-with-an-unusually-long-file-name.zip",
    "PK\x05\x06" + "\0".repeat(18)
  );
  const tab = await openTab(browser, site, "en_US");
  await tab.resize(320, 568);
  await tab.visit("/ai/import", /This job will use/);
  await tab.send("DOM.enable");
  const choose = async (index, ...files) => {
    const { root } = await tab.send("DOM.getDocument", { depth: 0 });
    const { nodeIds } = await tab.send("DOM.querySelectorAll", { nodeId: root.nodeId, selector: "input[type=file]" });
    await tab.send("DOM.setFileInputFiles", { nodeId: nodeIds[index], files });
  };
  const list = `document.querySelector("section[aria-label='What this job will use']")`;
  await choose(0, photo);
  await tab.until(`${list}.innerText.includes("a-photo-of-a-statement")`, true);
  await choose(1, zip);
  await tab.until(`${list}.innerText.includes("the-attachments-of-the-problem")`, true);
  fits(await tab.settled(), "with both files");
  // A file it can't use says so and leaves the ones it has
  await choose(0, file("notes.exe", "MZ"));
  await tab.until(`!!document.querySelector(".ui.negative.message, [role=alert]")`, true);
  assert.ok(
    await tab.evaluate(
      `${list}.innerText.includes("a-photo-of-a-statement") && ${list}.innerText.includes("the-attachments-of-the-problem")`
    )
  );
  fits(await tab.settled(), "with an error");
  for (const name of ["Statement photo", "Attachment"])
    await tap(tab, `document.querySelector("button[aria-label='Remove: ${name}']")`);
  await tab.until(`/No statement yet/.test(${list}.innerText)`, true);
});

const LONG_PATH = "materials/attachments-of-the-problem-with-an-unusually-long-folder-name/an-unusually-long-file-name";
for (const [locale, words] of [
  ["en_US", { shown: /This job will use/, none: /All files will stay private/, one: /To be made public \(1\)/ }],
  ["zh_CN", { shown: /此任务将使用/, none: /所有文件都将保持私有/, one: /将公开 1 个文件/ }]
])
  test(`the files of an AI import are reviewed on a phone before it starts (${locale})`, options, async t => {
    const entry = (id, kind, name, extra) => ({
      ...{ id, kind, archivePath: `${LONG_PATH}/${name}`, filename: name, size: 123456, selectable: false },
      ...extra
    });
    const { site, browser } = await fixture(t, {
      "ai/v2/estimate": (_state, { attachmentSelection }) => ({
        ...{ engine: "graph", materialHandle: "handle", materialExpiresAt: "2099-01-01T00:00:00.000Z" },
        ...{ scopeDigest: attachmentSelection ? "b".repeat(64) : "a".repeat(64), extraction: "model" },
        scope: {
          ...{ actions: ["import"], requirements: ["UseAi", "ImportProblem", "CreateProblem"] },
          ...{ unavailable: [], optionalUnavailable: [], gaps: [] }
        },
        phases: [
          { action: "testdata", purpose: "testdata.std", model: "a-provider/a-model-with-a-long-name", optional: true }
        ],
        sources: { kind: "text", attachment: true },
        searchPolicy: "optional",
        expectedCases: 20,
        estimatedGenerations: {
          ...{ min: 13, max: 18, maximum: 18, ordinary: { min: 13, max: 14 }, contingent: { min: 0, max: 4 } },
          contingencies: [{ step: "testdata.checker", max: 1 }]
        },
        attachmentReview: {
          digest: "review-1",
          originalPrivate: true,
          entries: [
            entry("a", "public_attachment", "guide.pdf", { selectable: true }),
            entry("b", "public_header", "grader.h", { selectable: true }),
            entry("c", "private_helper", "checker.cpp"),
            ...Array.from({ length: 60 }, (_, i) =>
              entry(`d${i}`, "validation_pair", `${i >> 1}.${i % 2 ? "ans" : "in"}`, {
                ...{ pairId: String(i >> 1), role: i % 2 ? "output" : "input" }
              })
            ),
            entry("e", "unknown", "solution.txt")
          ],
          skippedFiles: ["__MACOSX/._guide.pdf"]
        }
      }),
      "ai/v2/jobs": () => refused(201, { id: "11111111-2222-4333-8444-555555555555", revision: 1 })
    });
    site.state.locale = locale;
    const tab = await openTab(browser, site, locale);
    await tab.resize(320, 568);
    await tab.visit("/ai/import", words.shown);
    await tap(tab, `document.getElementById("ai-import-markdown")`);
    await tab.send("Input.insertText", { text: "Add two numbers." });
    await tap(tab, `document.querySelector("#root form .ui.primary.button")`);
    const review = `document.querySelector('section[aria-labelledby="ai-attachment-review"]').parentElement`;
    await tab.until(`!!document.getElementById("ai-attachment-review")`, true);
    await tab.evaluate(`${review}.querySelectorAll("details").forEach(element => (element.open = true))`);
    for (const size of [
      [320, 568],
      [390, 844],
      [844, 390]
    ]) {
      await tab.resize(...size);
      fits(await tab.settled(), `the review at ${size.join("x")}`);
    }
    await tab.resize(320, 568);
    assert.match(await tab.evaluate(`${review}.innerText`), words.none);
    assert.equal(await tab.evaluate(`${review}.querySelectorAll(".ui.checkbox input[type=checkbox]").length`), 2);
    await tap(tab, `${review}.querySelector('label[for="ai-attachment-a"]')`);
    await tab.until(`${words.one}.test(${review}.innerText)`, true);
    // What changed is estimated again before it can be confirmed
    const confirm = `${review}.querySelector(".primary.button")`;
    await tab.until(`${confirm}.disabled`, false);
    await received(site, ({ name, body }) => name === "ai/v2/estimate" && body.attachmentSelection);
    await tab.until(`${confirm}.disabled`, false);
    await tap(tab, confirm);
    const { body } = await received(site, ({ name }) => name === "ai/v2/jobs");
    assert.deepEqual(body.attachmentSelection, { digest: "review-1", publicFileIds: ["a"] });
    assert.equal(body.scopeDigest, "b".repeat(64));
    await tab.until("location.pathname", "/ai/jobs/11111111-2222-4333-8444-555555555555");
    assert.deepEqual(await tab.evaluate("pageErrors"), []);
  });

test("the files page still offers the attachments to someone who may not see the test data", options, async t => {
  const meta = { id: 1, displayId: 1001, type: "Traditional", isPublic: true, ownerId: 8, locales: ["en_US"] };
  const { site, browser } = await fixture(t, {
    "problem/getProblem": (state, { testData }) =>
      testData
        ? { error: "PERMISSION_DENIED" }
        : { meta, additionalFiles: [{ filename: "guide.pdf", size: 1234 }], permissionOfCurrentUser: ["View"] }
  });
  const tab = await openTab(browser, site, "en_US");
  await tab.resize(320, 568);
  await tab.visit("/p/1001/files", /guide\.pdf/);
  assert.match(
    await tab.evaluate(`document.getElementById("root").innerText`),
    /Test Data[^]*You don't have permission to view this problem's test data[^]*Additional Files/
  );
  assert.equal(await tab.evaluate(`/Upload/.test(document.getElementById("root").innerText)`), false);
  fits(await tab.settled(), "without the test data");
  assert.deepEqual(await tab.evaluate("pageErrors"), []);
});

test("incomplete comparisons are waived on a phone, with a reason", options, async t => {
  const candidate = {
    ...{ state: "pending", digest: "candidate-1", createdAt: AT, expiresAt: AT, cost: null },
    publication: { state: "pending", activated: 0 },
    cases: { added: 20, removed: 5, kept: 0 },
    referenceAgreement: { agreed: 20, total: 20 },
    rejectedPrograms: [{ name: "a-wrong-program-with-an-unusually-long-name", verdict: "WrongAnswer" }],
    scoreChanges: {
      ...{ inspected: 2, changed: 1 },
      rows: [
        {
          submissionId: 12,
          before: { status: "Accepted", score: 100 },
          after: { status: "PartiallyCorrect", score: 60 }
        }
      ]
    },
    comparisons: {
      ...{ status: "incomplete", requested: 3, authorized: 3, completed: 2, failed: 1, skipped: 0, revoked: 0 },
      ...{ running: 0, digest: "outcomes-1", canWaive: true }
    }
  };
  const { site, browser } = await fixture(t, {
    "ai/candidate": () => ({ candidate }),
    "ai/approveCandidate": () => ({ candidate: { ...candidate, state: "approved" } })
  });
  const tab = await openTab(browser, site, "en_US");
  await tab.resize(320, 568);
  await tab.visit(`/ai/jobs/${JOB_ID}`, /Some of the required comparisons couldn't be completed/);
  assert.equal(await tab.evaluate(`${byText("button", "Approve and activate")}.disabled`), true);
  await tap(tab, byText("button", "Waive the incomplete comparisons…"));
  const dialog = `document.querySelector(".ui.modal")`;
  await tab.until(`!!${dialog}`, true);
  for (const size of [
    [320, 568],
    [844, 390]
  ]) {
    await tab.resize(...size);
    fits(await tab.settled(), `the waiver at ${size.join("x")}`);
  }
  await tab.resize(320, 568);
  await tap(tab, `document.getElementById("ai-waiver-reason")`);
  await tab.send("Input.insertText", { text: "The worker failed. Checked by hand." });
  await tab.until(`${byText("button", "Waive and activate")}.disabled`, false);
  await tap(tab, byText("button", "Waive and activate"));
  const { body } = await received(site, ({ name }) => name === "ai/approveCandidate");
  assert.deepEqual(body, {
    jobId: JOB_ID,
    digest: "candidate-1",
    waiver: { digest: "outcomes-1", reason: "The worker failed. Checked by hand." }
  });
  await tab.until(`!!${dialog}`, false);
  assert.deepEqual(await tab.evaluate("pageErrors"), []);
});

for (const [locale, note, open] of [
  ["en_US", /You may not read this problem's test data/, /Review/],
  ["zh_CN", /你没有读取此题测试数据的权限/, /查看/]
])
  test(`a translation can be reviewed by an editor who may not read the test data (${locale})`, options, async t => {
    const full = jobDetail(false);
    const publication = { state: "none", activated: 0 };
    // What the server leaves of a job for such an editor
    const withheld = {
      ...full,
      testDataWithheld: true,
      summary: { ...full.summary, action: "translate" },
      job: {
        ...{ id: JOB_ID, action: "translate", status: "completed", step: "completed", testDataWithheld: true },
        ...{ retryOptions: [], repairRoles: [] },
        result: { discussionIds: undefined, tutorials: [], publication, warnings: [] }
      },
      ...{ publication, metrics: null, measurements: null, planRepair: null, scoringReview: null, failures: [] },
      technical: { compiled: null, provenance: { status: "not_attempted" }, searchDiagnostics: [] },
      timeline: {
        entries: [{ id: "s1", stage: "translate", step: "translate", startedAt: AT, endedAt: AT, attempt: 1 }],
        omitted: 0,
        legacyHistoryUnavailable: false
      },
      translationReview: {
        ...{ revision: "r1", locale: "zh_CN", state: "complete" },
        changes: [{ field: "title", current: "Sum", proposed: "两数之和" }]
      }
    };
    const { site, browser } = await fixture(t, { "ai/jobDetail": () => withheld });
    site.state.locale = locale;
    const tab = await openTab(browser, site, locale);
    await tab.resize(320, 568);
    await tab.visit(`/ai/jobs/${JOB_ID}`, note);
    fits(await tab.settled(), "the job");
    assert.match(await tab.evaluate(`document.querySelector('a[href*="suggestions="]').innerText`), open);
    assert.doesNotMatch(await tab.evaluate(`document.getElementById("root").innerText`), /undefined|null|NaN/);
    assert.deepEqual(await tab.evaluate("pageErrors"), []);
    assert.ok(!site.requests.some(({ name }) => name === "ai/candidate"), "nothing asks for the data");
  });

test(
  "code is typed as plain text and Submit is reached, upright, turned, and with the keyboard up",
  options,
  async t => {
    const { site, browser } = await fixture(t);
    const tab = await openTab(browser, site, "en_US");
    await tab.resize(320, 568);
    await tab.visit("/contest/3/problem/1", /Source code/);
    // A small touch screen starts with plain text
    await tab.until(`!!document.getElementById("contest-source-code")`, true);
    assert.equal(await tab.evaluate(`document.getElementById("contest-source-code").tagName`), "TEXTAREA");
    const code = "int main() {\n\treturn 0; // 没有\n}\n";
    await tap(tab, `document.getElementById("contest-source-code")`);
    await tab.send("Input.insertText", { text: code });
    // 260 and 190 high: what a keyboard leaves of an upright and of a turned phone
    for (const [width, height] of [
      [320, 568],
      [320, 260],
      [844, 390],
      [844, 190]
    ]) {
      await tab.resize(width, height);
      fits(await tab.settled(), `${width}x${height}`);
      const spot = await tab.evaluate(`(async () => {
      const submit = [...document.querySelectorAll("form button[type=submit]")].at(-1);
      submit.scrollIntoView({ block: "center" });
      await new Promise(resolve => setTimeout(resolve, 100));
      const { left, right, top, bottom } = submit.getBoundingClientRect();
      return left >= 0 && right <= innerWidth && top >= 48 && bottom <= innerHeight && submit.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2));
    })()`);
      assert.equal(spot, true, `Submit at ${width}x${height}`);
      // Where the next character goes is in sight as well
      assert.equal(
        await tab.evaluate(`(() => {
        const editor = document.getElementById("contest-source-code");
        editor.scrollIntoView({ block: "nearest" });
        const { top, bottom } = editor.getBoundingClientRect();
        return top < innerHeight && bottom > 48;
      })()`),
        true
      );
    }
    await tap(tab, byText("button", "Submit"));
    await tab.until(`!!document.querySelector(".ui.message")`, true);
    const submitted = site.requests.find(({ name }) => name === "contest/submit");
    assert.equal(submitted?.body.data.content.code, code);
  }
);
