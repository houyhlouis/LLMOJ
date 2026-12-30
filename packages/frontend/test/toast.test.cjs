// Run with: node --test packages/frontend/test/toast.test.cjs (the second test needs Chrome or Chromium)
// Notifications (src/utils/toast.ts) quote names that other people chose, e.g. of a problem's files. They are text, and
// stay long enough to be read.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");
const ts = require("typescript");
const { skip, launchChrome } = require("./helpers/chrome.cjs");
const { startPhoneSite } = require("./helpers/phone-site.cjs");

/** The real module, with what it gives to Noty and to the screen reader's announcer */
function toasts() {
  const shown = [],
    announced = [],
    timers = [];
  class Noty {
    constructor({ text }) {
      this.text = text;
    }
    show() {
      shown.push(this.text);
    }
    close() {}
  }
  const module = { exports: {} };
  const { outputText } = ts.transpileModule(fs.readFileSync(path.join(__dirname, "../src/utils/toast.ts"), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true }
  });
  const modules = {
    noty: { __esModule: true, default: Noty },
    "./announce": { announce: (...value) => announced.push(value) }
  };
  vm.runInNewContext(outputText, {
    module,
    exports: module.exports,
    require: name => modules[name],
    setTimeout: (_callback, time) => timers.push(time)
  });
  return { toast: module.exports.default, shown, announced, timers };
}

test("a file's name in a notification is text, not HTML, and is announced as it is", () => {
  const { toast, shown, announced } = toasts();
  const message = `Failed to download <img src=x onerror="alert('&1')">.in: 下载失败`;
  for (const type of ["success", "info", "warning", "error"]) toast[type](message);
  for (const html of shown) {
    assert.doesNotMatch(html, /[<>"']|&(?!#\d+;)/);
    assert.equal(
      html.replace(/&#(\d+);/g, (_match, code) => String.fromCharCode(code)),
      message
    );
  }
  assert.equal(shown.length, 4);
  assert.deepEqual(
    announced.map(([text]) => text),
    Array(4).fill(message)
  );
});

test("a long notification stays longer, a short one five seconds", () => {
  const { toast, timers } = toasts();
  toast.success("Saved.");
  toast.error("The server took too long to answer. ".repeat(4));
  toast.info("Noted.", 1234);
  assert.equal(timers[0], 5000);
  assert.ok(timers[1] > 10000);
  assert.equal(timers[2], 1234);
});

test("in the real page the name is shown as it is, and never runs", { skip, timeout: 120000 }, async t => {
  const name = `<img src=x onerror="window.ran = true">.cpp`;
  const [site, browser] = await Promise.all([
    startPhoneSite(t, {
      "problem/updateProblemJudgeInfo": () => ({
        error: "INVALID_JUDGE_INFO",
        judgeInfoError: ["NO_SUCH_CHECKER_FILE", name]
      })
    }),
    launchChrome(t)
  ]);
  const tab = await browser.newTab();
  await tab.send("Page.addScriptToEvaluateOnNewDocument", {
    source: `localStorage.appState ||= ${JSON.stringify(JSON.stringify({ token: "cookie:test", locale: "en_US" }))}`
  });
  await tab.open(`${site.origin}/p/1001/judge-settings`);
  const submit = `[...document.querySelectorAll("button")].find(button => button.innerText.trim() === "Submit")`;
  await tab.until(`!!${submit}`, true);
  await tab.evaluate(`${submit}.click()`);
  const toast = `document.querySelector(".noty_body")`;
  await tab.until(`!!${toast}`, true);
  // Time for an image that was created to fail
  await new Promise(resolve => setTimeout(resolve, 500));
  assert.deepEqual(
    await tab.evaluate(`({ text: ${toast}.innerText, elements: ${toast}.children.length, ran: window.ran === true })`),
    { text: `The checker file ${name} doesn't exist.`, elements: 0, ran: false }
  );
});
