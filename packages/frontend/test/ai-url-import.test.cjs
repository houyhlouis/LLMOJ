// Run with: node --test packages/frontend/test/ai-url-import.test.cjs
// Importing a problem by its link (src/pages/ai/urlImport.ts): the server names a code and a reason, and the page has a
// sentence for each of them in both languages.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");
const ts = require("typescript");

function load(file, require) {
  const module = { exports: {} };
  const compilerOptions = { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 };
  const { outputText } = ts.transpileModule(fs.readFileSync(path.join(__dirname, file), "utf8"), { compilerOptions });
  vm.runInNewContext(outputText, { module, exports: module.exports, require });
  return module.exports;
}
const server = load("../../../apps/backend/src/ai/url-import/types.ts", () => ({ AiError: Error }));
const appState = { locale: "en_US", serverPreference: { misc: { aiUrlImportJudges: ["atcoder", "luogu"] } } };
const page = load("../src/pages/ai/urlImport.ts", name =>
  name === "@/appState" ? { appState } : { aiText: (zh, en) => (appState.locale === "zh_CN" ? zh : en) }
);
const plain = value => JSON.parse(JSON.stringify(value));

test("every reason why a link can't be imported has a sentence of its own in both languages", () => {
  const codes = Object.entries(server.URL_PROBLEMS);
  assert.equal(codes.length, 8);
  for (const locale of ["en_US", "zh_CN"]) {
    appState.locale = locale;
    for (const [code, reasons] of codes) {
      const general = page.urlProblemText(code, {});
      const texts = reasons.map(reason => page.urlProblemText(code, { reason, sample: 2 }));
      assert.equal(new Set(texts).size, reasons.length, code);
      for (const text of [general, ...texts]) assert.equal(/[\u4e00-\u9fff]/.test(text), locale === "zh_CN", text);
      // Something newer than this page still gets an answer, without the unknown name
      assert.equal(page.urlProblemText(code, { reason: "not_known_yet" }), general);
      assert.equal(page.urlProblemText(code, { reason: "constructor" }), general);
    }
  }
  appState.locale = "en_US";
});

test("a sample is named by its number, and a cooldown by its seconds", () => {
  const text = page.urlProblemText;
  assert.equal(text("URL_INCOMPLETE", { reason: "sample_output", sample: 2 }), "Sample 2 has no matching output.");
  assert.equal(text("URL_INCOMPLETE", { reason: "sample_output" }), "The statement on this page is incomplete.");
  const file = sample => text("URL_FORMAT_UNSUPPORTED", { reason: "attachment", sample });
  assert.equal(file(3), "Sample 3 requires a downloadable file.");
  assert.equal(file(), "The statement requires a downloadable file.");
  assert.match(text("URL_RATE_LIMITED", { reason: "upstream", retryAfter: 45 }), /Try again in 45 seconds\.$/);
  assert.match(text("URL_RATE_LIMITED", { reason: "account" }), /Try again later\.$/);
  assert.match(text("URL_UNSUPPORTED", { reason: "host" }), /Supported: AtCoder, Luogu\.$/);
  for (const code of ["INVALID_IMPORT_MATERIAL", "constructor", "URL_SOMETHING_ELSE"])
    assert.equal(text(code, { reason: "missing" }), undefined, code);
  assert.deepEqual(Object.keys(server.URL_PROBLEMS).filter(page.offersManualEntry), [
    "URL_ACCESS_DENIED",
    "URL_INCOMPLETE",
    "URL_FORMAT_UNSUPPORTED"
  ]);
});

test("the page knows every judge of the server, and offers only those that this site has enabled", () => {
  assert.deepEqual(plain(page.urlJudges()), ["atcoder", "luogu"]);
  assert.equal(page.judgeNames(), "AtCoder, Luogu");
  for (const judge of server.URL_JUDGES) {
    appState.serverPreference.misc.aiUrlImportJudges = [judge, "a-newer-judge"];
    assert.deepEqual(plain(page.urlJudges()), [judge]);
    assert.notEqual(page.judgeName(judge), judge);
    assert.equal(new URL(page.urlExample()).protocol, "https:");
  }
  // An older server doesn't say anything about it
  appState.serverPreference = { misc: {} };
  assert.deepEqual(plain(page.urlJudges()), []);
});
