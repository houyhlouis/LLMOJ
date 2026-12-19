// Run with: node --test packages/frontend/test/session-bootstrap.test.cjs
// Roadmap F07: while the server can't look up the session, a page that loads says so and stays signed in. The
// real start-up script of index.html, with a fake request.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");

const html = fs.readFileSync(path.join(__dirname, "../index.html"), "utf8");
const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
  .map(match => match[1])
  .find(text => text.includes("var refreshSession"));

function start({ status, responseText = "", networkError = false, token = "cookie:7", apiEndpoint = "/" }) {
  const messages = [],
    requests = [],
    scripts = [],
    storage = { appState: JSON.stringify({ token }) };
  const element = () => ({ style: {}, insertBefore: node => node.innerText && messages.push(node.innerText) });
  const error = { ...element(), style: { display: "none" } };
  const window = { apiEndpoint };
  vm.runInNewContext(script, {
    window,
    location: { origin: "https://oj.example" },
    localStorage: storage,
    encodeURIComponent,
    document: {
      getElementById: id => (id === "error" ? error : id === "error-footer" ? {} : null),
      getElementsByTagName: () => [],
      createElement: () => ({}),
      head: { appendChild: node => scripts.push(node) },
      body: { removeChild() {} }
    },
    XMLHttpRequest: class {
      open(method, url) {
        requests.push({ method, url, headers: {} });
      }
      setRequestHeader(name, value) {
        requests.at(-1).headers[name] = value;
      }
      send() {
        if (networkError) return this.onerror();
        this.status = status;
        this.responseText = responseText;
        this.onload();
      }
    }
  });
  return { messages, requests, scripts, storage, window, shown: error.style.display === "" };
}

test("F07: a page that loads while sessions can't be looked up says so, and keeps the session", () => {
  for (const status of [502, 503, 504]) {
    const page = start({ status, responseText: JSON.stringify({ statusCode: status }) });
    assert.equal(page.shown, true);
    assert.deepEqual(page.messages, [
      "The site is temporarily unavailable. Please reload this page in a minute.",
      "网站暂时不可用，请稍后刷新本页重试。"
    ]);
    assert.equal(page.window.sessionInfo, undefined, "no session info: nothing may take it as a visitor's");
    assert.equal(JSON.parse(page.storage.appState).token, "cookie:7");
  }
});

test("F07: other failures keep the loading error, and an answer is delivered", () => {
  for (const failure of [{ status: 500 }, { status: 200, responseText: "<html>" }, { networkError: true }])
    assert.deepEqual(start(failure).messages, [
      "There's an error loading the application. Please check your network connection.",
      "加载应用程序时出现错误，请检查您的网络连接。"
    ]);
  const page = start({ status: 200, responseText: JSON.stringify({ userMeta: { id: 7 } }), token: "a.b.c" });
  assert.equal(page.shown, false);
  assert.equal(page.window.sessionInfo.userMeta.id, 7);
  assert.deepEqual(page.requests, [
    { method: "GET", url: "/api/auth/getSessionInfo", headers: { Authorization: "Bearer a.b.c" } }
  ]);
});
