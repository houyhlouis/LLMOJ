// Run with: node --test packages/frontend/test/operation.test.cjs
// Hacks and self evaluations use up attempts, so trying again after a lost reply must reach the record that already
// exists instead of creating another one. The real pages and the real hook, with a small model of the server.
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { componentHarness } = require("./helpers/component-harness.cjs");
const { apiClients } = require("./helpers/transport.cjs");

const stub = name => ({ __esModule: true, default: { name } });
const plain = value => JSON.parse(JSON.stringify(value));
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Keeps one record per operation ID. `next` says what goes wrong with the next request: "lost", "refused", "empty". */
function fakeServer() {
  const server = {
    records: [],
    requests: [],
    next: null,
    create(body) {
      server.requests.push(plain(body));
      const { next } = server;
      server.next = null;
      if (next === "refused") throw new Error("Permission denied.");
      let record = server.records.find(r => r.operationId === body.operationId);
      if (!record) server.records.push((record = { id: 51 + server.records.length, operationId: body.operationId }));
      if (next === "lost") throw new Error("The connection was lost.");
      if (next === "empty") return {};
      return { id: record.id, operationId: record.operationId, acceptedAt: "T", replayed: false };
    }
  };
  return server;
}

function hackAction(server) {
  const h = componentHarness("pages/hack/HackAction.tsx", {
    props: { submissionId: 984 },
    user: true,
    privileges: ["CreateHack"],
    realHooks: ["useOperation"],
    globals: { TextEncoder, JSON },
    api: (name, body) => (name === "hack/create" ? server.create(body) : { canHack: true })
  });
  h.state.currentUser.id = 7;
  const type = async value => {
    h.find("Form.TextArea").props.onChange(null, { value });
    await h.settle();
  };
  const submit = () => h.click("Button", props => props.content === "Submit hack");
  const open = async () => {
    await h.click("Button", props => props.content === "Hack");
    await h.settle();
  };
  const link = () => h.all(node => node.type?.name === "Link").map(node => node.props.href);
  const errors = () => h.all(node => node.type?.name === "Message" && node.props.negative).map(n => n.props.content);
  return { h, type, submit, open, link, errors };
}

test("a Hack whose reply got lost is found again by trying again", async () => {
  const server = fakeServer();
  const page = hackAction(server);
  await page.open();
  await page.type("1 2\n");
  server.next = "lost";
  await page.submit();
  assert.deepEqual(page.errors(), ["The connection was lost."]);
  assert.deepEqual(page.link(), []);

  await page.submit();
  assert.deepEqual(page.link(), ["/hacks/51"]);
  assert.equal(server.records.length, 1);
  assert.deepEqual(server.requests[1], server.requests[0]);
  const { operationId, ...request } = server.requests[0];
  assert.match(operationId, UUID);
  assert.deepEqual(request, { submissionId: 984, inputData: "1 2\n", expectedOwnerId: 7 });

  // The same input on purpose, after the first Hack was created, is another Hack
  await page.open();
  await page.submit();
  assert.deepEqual(page.link(), ["/hacks/52"]);
});

test("an answer without the receipt doesn't end a Hack's operation", async () => {
  const server = fakeServer();
  const page = hackAction(server);
  await page.open();
  await page.type("1\n");
  server.next = "empty";
  await page.submit();
  assert.deepEqual(page.link(), []);
  assert.deepEqual(page.errors(), ["The server's answer was incomplete. Try again; it won't be done twice."]);
  await page.submit();
  assert.equal(server.records.length, 1);
  assert.equal(server.requests[1].operationId, server.requests[0].operationId);
  assert.deepEqual(page.link(), ["/hacks/51"]);
});

test("other input, or another account, never reuses an operation", async () => {
  const server = fakeServer();
  const page = hackAction(server);
  await page.open();
  await page.type("1\n");
  server.next = "refused";
  await page.submit();
  assert.deepEqual(page.errors(), ["Permission denied."]);
  await page.type("2\n");
  server.next = "refused";
  await page.submit();
  page.h.state.currentUser = { id: 8 };
  await page.submit();
  assert.equal(new Set(server.requests.map(request => request.operationId)).size, 3);
  assert.deepEqual(
    server.requests.map(request => request.expectedOwnerId),
    [7, 7, 8]
  );
});

test("rejudging a Hack goes out under an operation ID too", async () => {
  const server = fakeServer();
  const h = componentHarness("pages/hack/HackPage.tsx", {
    component: "HackPage",
    realHooks: ["useOperation"],
    globals: { JSON },
    deps: {
      "./HackTestcase": stub("HackTestcase"),
      "@/AppRouter": { defineRoute: value => ({ view: { type: null }, route: value }), RouteError: Error }
    },
    props: {
      embedded: true,
      initial: {
        id: 17,
        status: "SystemError",
        submissionId: 984,
        problemId: 42,
        submitter: { id: 1, username: "a" },
        hacker: { id: 2, username: "b" },
        createTime: "2026-12-24T13:08:01.452Z",
        canManage: true
      }
    },
    api: (name, body) => {
      if (name === "hack/rejudge") return server.create(body);
      return { id: 17, status: "SystemError", canManage: true, submitter: {}, hacker: {}, createTime: "2026-12-24" };
    }
  });
  h.state.currentUser = { id: 7 };
  const confirm = async () => {
    await h.find("Popup").props.content.props.onClick();
    await h.settle();
  };
  server.next = "lost";
  await confirm();
  await confirm();
  await confirm();
  const ids = server.requests.map(request => request.operationId);
  assert.equal(ids[0], ids[1], "the lost one is repeated");
  assert.notEqual(ids[2], ids[1], "after it arrived, rejudging again is another operation");
  assert.deepEqual(plain(server.requests[0]), { id: 17, operationId: ids[0], expectedOwnerId: 7 });
});

test("a self evaluation is created once, and shown even if asking for it fails", async () => {
  const server = fakeServer();
  let fail = false;
  const h = componentHarness("pages/self-eval/SelfEvalPanel.tsx", {
    user: true,
    privileges: ["CreateSelfEval"],
    realHooks: ["useOperation"],
    globals: { JSON },
    props: { problemId: 42, contestId: 3, initialContent: { language: "cpp", code: "x", compileAndRunOptions: {} } },
    deps: {
      "@/components/LazyCodeEditor": stub("CodeEditor"),
      "@/components/SourceEditor": stub("SourceEditor"),
      "@/components/CodeLanguageAndOptions": stub("CodeLanguageAndOptions"),
      "@/pages/ai/AiJobs": stub("AiJobs"),
      "@/pages/ai/api": { aiCall: async () => ({}) },
      "@/pages/contest/api": { contestStatusText: value => value },
      "@/pages/hack/api": { errorText: e => e.message, reasonText: value => value, tr: (zh, en) => en },
      "@/interfaces/CodeLanguage": {
        CodeLanguage: { Cpp: "cpp" },
        getPreferredCodeLanguage: () => "cpp",
        getPreferredCompileAndRunOptions: () => ({})
      }
    },
    api: (name, body) => {
      if (name === "selfEval/create") return server.create(body);
      if (name === "selfEval/list") return { records: [], total: 0 };
      if (name === "selfEval/info") return { enabled: true, remaining: 30, limit: 30, setStatus: "Ready" };
      if (fail) throw new Error("The connection was lost.");
      return { id: body.id, status: "Accepted", score: 100 };
    }
  });
  h.state.currentUser.id = 7;
  await h.settle();
  const run = async () => {
    await h.find("Form", props => typeof props.onSubmit === "function").props.onSubmit();
    await h.settle();
  };
  const shown = () => JSON.stringify(h.tree()).match(/"Self-evaluation result"," #",(\d+)/)?.[1];

  server.next = "lost";
  await run();
  assert.equal(shown(), undefined);
  fail = true;
  await run();
  assert.equal(server.records.length, 1, "one attempt of the quota, not two");
  assert.deepEqual(server.requests[1], server.requests[0]);
  assert.equal(server.requests[0].expectedOwnerId, 7);
  assert.equal(shown(), "51");
  assert.match(JSON.stringify(h.tree()), /"Pending"/, "the page goes on asking for it");
});

/** The real client over the real transport. `answer` is the HTTP client's answer, or throws like a lost connection. */
const extensionApi = (answer, locale = "en_US") =>
  apiClients({ axios: answer, appState: { token: "", locale } }).extensionApi;

test("lost connections and changed accounts are explained in the page's language", async () => {
  const offline = async () => {
    throw new Error("Network Error");
  };
  // A Hack is created under an operation ID, so trying again finds the one that already exists
  const hack = { operationId: "0f8fad5b-d9cb-469f-a165-70867728950e" };
  await assert.rejects(extensionApi(offline)("hack/create", hack), error => {
    assert.equal(error.message, "The connection was lost. Please try again.");
    assert.equal(error.options.showRefresh, true, "a page that couldn't load can be loaded again");
    return true;
  });
  await assert.rejects(extensionApi(offline, "zh_CN")("hack/create", hack), { message: "网络连接中断，请重试。" });

  const changed = async () => ({ status: 201, headers: {}, data: { error: "OPERATION_OWNER_CHANGED" } });
  await assert.rejects(extensionApi(changed)("hack/create", {}), { message: /now signed in to another account/ });
  await assert.rejects(extensionApi(changed, "zh_CN")("hack/create", {}), { message: /已登录另一个账号/ });
});

test("an answer that breaks off or can't be read is no success; an empty one has nothing to say", async () => {
  const broken = async () => {
    throw new TypeError("network error");
  };
  const answer =
    (data, status = 201) =>
    () =>
      Promise.resolve({ status, headers: {}, data });
  const page = answer("<html>gateway</html>");
  // Sent again, a Hack under an operation ID is found. Without one it could be made twice.
  const hack = { operationId: "0f8fad5b-d9cb-469f-a165-70867728950e" };
  const unconfirmed = { message: /may already have been made\. Check before you try again/ };
  await assert.rejects(extensionApi(broken)("hack/create", hack), {
    message: "The connection was lost. Please try again."
  });
  await assert.rejects(extensionApi(broken)("hack/create", {}), unconfirmed);
  await assert.rejects(extensionApi(page)("hack/create", hack), { message: /couldn't be read/ });
  await assert.rejects(extensionApi(page, "zh_CN")("hack/create", hack), { message: /无法识别/ });
  await assert.rejects(extensionApi(page)("hack/create", {}), unconfirmed);
  assert.deepEqual(plain(await extensionApi(answer(""))("hack/config", {})), {});
  const gateway = answer("<html>", 502);
  await assert.rejects(extensionApi(gateway)("hack/create", hack), { message: "Request failed. Please try again." });
  await assert.rejects(extensionApi(gateway)("hack/create", {}), unconfirmed);
});
