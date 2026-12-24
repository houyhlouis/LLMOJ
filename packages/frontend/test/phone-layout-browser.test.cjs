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
const { LONG_NAME, SAMPLE, JOB_ID, startPhoneSite } = require("./helpers/phone-site.cjs");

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
  ["/s", /Submit Time|提交时间/],
  ["/p/1001", /Input|输入/],
  ["/p/1001/files", /Upload ZIP|上传 ZIP/],
  ["/contests", /A contest with a title/],
  ["/contest/3", /Good luck/],
  ["/contest/3/ranklist", /Export CSV|导出 CSV/],
  ["/contest/3/problem/1", /Source code|源代码/],
  ["/ai/import", /This job will use|此任务将使用/],
  [`/ai/jobs/${JOB_ID}`, /Timing and usage|耗时与用量/],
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

// In the page: how wide it is, what can't be reached, and what scrolls sideways by itself
const measure = () => {
  const width = document.documentElement.clientWidth;
  const name = element =>
    `${element.tagName.toLowerCase()}${typeof element.className === "string" ? `.${element.className.trim().replace(/\s+/g, ".")}` : ""} "${(element.innerText || element.value || "").trim().slice(0, 40)}"`;
  const visible = element =>
    element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) &&
    element.getClientRects().length > 0 &&
    element.getBoundingClientRect().width > 1;
  // The nearest box that cuts off or scrolls what is too wide for it
  const box = element => {
    for (let parent = element.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
      if (getComputedStyle(parent).overflowX !== "visible") return parent;
      if (getComputedStyle(parent).position === "fixed") return null;
    }
    return null;
  };
  const scrolls = element => ["auto", "scroll"].includes(getComputedStyle(element).overflowX);
  // Off the screen on purpose: the closed drawer, the skip link, what only screen readers see, the editor's helpers
  const aside =
    ".ui.sidebar, [class*='skipLink'], .visually-hidden, .monaco-editor, .monaco-aria-container, input[type=file]";
  const unreachable = [
    ...document.querySelectorAll("a, button, input, select, textarea, [role=button], [tabindex='0']")
  ]
    .filter(element => visible(element) && !element.closest(aside))
    .filter(element => {
      const { left, right } = element.getBoundingClientRect();
      const around = box(element);
      if (around && scrolls(around)) return false;
      const limits = around ? around.getBoundingClientRect() : { left: 0, right: width };
      // A link shortened with "…" can still be followed
      const shortened = around && getComputedStyle(around).textOverflow === "ellipsis" && left < limits.right - 16;
      return left < Math.max(limits.left, 0) - 2 || (!shortened && right > Math.min(limits.right, width) + 2);
    })
    .map(name);
  const sideways = [...document.querySelectorAll("body *")]
    .filter(element => visible(element) && scrolls(element) && element.scrollWidth > element.clientWidth + 1)
    .filter(element => !element.closest(".monaco-editor"))
    // Two-dimensional content, or a text box
    .filter(
      element =>
        !element.matches("pre, textarea, table, mjx-container") && !element.querySelector("pre, table, mjx-container")
    )
    .map(name);
  return { width, inner: innerWidth, document: document.documentElement.scrollWidth, unreachable, sideways };
};

async function openTab(browser, site, locale) {
  const tab = await browser.newTab();
  await tab.send("Runtime.enable");
  await tab.send("Emulation.setTouchEmulationEnabled", { enabled: true });
  await tab.send("Page.addScriptToEvaluateOnNewDocument", {
    source: `if (location.protocol === "http:" && !localStorage.appState)
      localStorage.appState = ${JSON.stringify(JSON.stringify({ token: "cookie:test", localLocale: locale }))};
      window.pageErrors = [];
      addEventListener("error", event => pageErrors.push(String(event.message)));
      addEventListener("unhandledrejection", event => pageErrors.push(String(event.reason?.stack || event.reason)));`
  });
  tab.resize = (width, height, mobile = true) =>
    tab.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: mobile ? 2 : 1, mobile });
  tab.visit = async (page, shown) => {
    await tab.open(site.origin + page);
    await tab.until(`${shown}.test(document.getElementById("root").innerText)`, true);
    // Its folded parts are part of the page too
    await tab.evaluate(`document.querySelectorAll("details").forEach(element => (element.open = true))`);
  };
  // The size the page settles at, once what depends on the screen's width has been laid out again
  tab.settled = async () => {
    let before;
    for (let i = 0; i < 20; i++) {
      await new Promise(resolve => setTimeout(resolve, 60));
      const measured = await tab.evaluate(`(${measure})()`);
      if (before && JSON.stringify(measured) === JSON.stringify(before)) return measured;
      before = measured;
    }
    return before;
  };
  return tab;
}

// What is wrong with a page's layout
const misfits = ({ width, inner, document, unreachable, sideways }, where) => [
  ...(document === width ? [] : [`${where}: ${document} wide`]),
  // A phone shows a page that's too wide smaller: what it lays out is then wider than the screen
  ...(inner - width <= 20 ? [] : [`${where}: laid out ${inner} wide`]),
  ...unreachable.map(element => `${where}: out of reach: ${element}`),
  ...sideways.map(element => `${where}: scrolls sideways: ${element}`)
];
const fits = (measured, where) => assert.deepEqual(misfits(measured, where), []);

/** Waits for a request that `matches`, and returns it. */
async function received(site, matches) {
  for (let i = 0; i < 300; i++) {
    const request = site.requests.find(matches);
    if (request) return request;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`Not among the requests: ${JSON.stringify(site.requests)}`);
}

async function fixture(t) {
  const [site, browser] = await Promise.all([startPhoneSite(t), launchChrome(t)]);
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

// Taps the middle of the element `find` evaluates to, as a finger does; it must be what is touched there
const tap = async (tab, find) => {
  const spot = await tab.evaluate(`(async () => {
    const element = ${find};
    element.scrollIntoView({ block: "center" });
    await new Promise(resolve => setTimeout(resolve, 100));
    const { left, top, width, height } = element.getBoundingClientRect();
    const x = left + width / 2, y = top + height / 2;
    const hit = document.elementFromPoint(x, y);
    return { x, y, width, height, hit: !!hit && (element.contains(hit) || hit.contains(element)), over: hit?.outerHTML.slice(0, 120) };
  })()`);
  assert.ok(spot.hit, `${find} is covered by ${spot.over}`);
  await tab.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: spot.x, y: spot.y }] });
  await tab.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  return spot;
};
const press = async (tab, key, keyCode) => {
  for (const type of ["keyDown", "keyUp"])
    await tab.send("Input.dispatchKeyEvent", { type, key, code: key, windowsVirtualKeyCode: keyCode });
};
const byText = (selector, text) =>
  `[...document.querySelectorAll(${JSON.stringify(selector)})].find(element => element.innerText.trim() === ${JSON.stringify(text)} && element.checkVisibility())`;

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
