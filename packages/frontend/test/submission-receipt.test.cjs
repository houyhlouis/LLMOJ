// Run with: node --test packages/frontend/test/submission-receipt.test.cjs
// A submission whose reply got lost: the page finds out what became of it instead of asking the person to guess, and
// never creates another attempt on its own. The real hook, its storage, the status shown and the contest page's
// upload; the server is a small model of the submission routes, and time is run by hand.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");
const ts = require("typescript");
const { transportModules } = require("./helpers/transport.cjs");
const { componentHarness } = require("./helpers/component-harness.cjs");

const PREFIX = "llmoj.submissionOperation.v1:";
const MINUTE = 60 * 1000;
const plain = value => JSON.parse(JSON.stringify(value));
const lostReply = { requestError: () => "network" };

function fakeStorage() {
  const values = new Map();
  return {
    values,
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => void values.set(key, String(value)),
    removeItem: key => void values.delete(key)
  };
}

/** Keeps one submission per operation ID, like the server. `lose` says when the next reply disappears. */
function fakeServer() {
  const strangers = ({ expectedOwnerId }) =>
    expectedOwnerId === server.userId ? null : { response: { error: "OPERATION_OWNER_CHANGED" } };
  const server = {
    // Who the browser is signed in as, whatever the page thinks
    userId: 7,
    submissions: [],
    requests: [],
    lookups: 0,
    lose: null,
    // How often a receipt is asked for before the original request has stored its submission
    storedAfter: 0,
    lookupReply: null,
    submit(body) {
      server.requests.push(plain(body));
      const lose = server.lose;
      server.lose = null;
      if (lose === "before") return lostReply;
      if (strangers(body)) return strangers(body);
      const { operationId, expectedOwnerId, ...rest } = body;
      const content = JSON.stringify(rest);
      let submission = server.submissions.find(s => s.operationId === operationId);
      const replayed = !!submission;
      if (submission && submission.content !== content) return { response: { error: "OPERATION_CONFLICT" } };
      if (!submission) {
        submission = { id: 900 + server.submissions.length, operationId, content, at: "2026-12-24T13:08:01.452Z" };
        server.submissions.push(submission);
      }
      if (lose === "after") return lostReply;
      return { response: { submissionId: submission.id, operationId, acceptedAt: submission.at, replayed } };
    },
    receipt({ operationId, expectedOwnerId }) {
      server.lookups++;
      if (server.lookupReply) return server.lookupReply;
      if (strangers({ expectedOwnerId })) return strangers({ expectedOwnerId });
      const submission = server.submissions.find(s => s.operationId === operationId);
      if (!submission || server.lookups <= server.storedAfter) return { response: { error: "RECEIPT_NOT_FOUND" } };
      return {
        response: { submissionId: submission.id, operationId, acceptedAt: submission.at, replayed: true }
      };
    }
  };
  return server;
}

/** The hook as a page uses it: `h.tree()` is what it returns */
function hook(server, { storage = fakeStorage(), userId = 7, now = Date.now(), ...props } = {}) {
  const clock = { now };
  const received = [];
  const appState = { currentUser: userId ? { id: userId } : null };
  const h = componentHarness("utils/hooks/useSubmissionReceipt.ts", {
    component: "useSubmissionReceipt",
    props: { problemId: 42, onReceived: () => received.push(true), ...props },
    window: { sessionStorage: storage },
    globals: { Date: { now: () => clock.now }, JSON },
    api: (name, body) => (name === "getSubmissionReceipt" ? server.receipt(body) : undefined),
    deps: { "@/appState": { appState } }
  });
  // Runs the waits between lookups until nothing waits
  async function rest() {
    for (let round = 0; round < 10; round++) {
      await h.settle();
      if (!h.timers.length) return;
      h.timers.splice(0).forEach(timer => timer());
    }
    throw new Error("Still waiting");
  }
  async function done(promise) {
    let value;
    promise.then(result => (value = result));
    await rest();
    return value;
  }
  const code = text => (operation, final) => final(async () => server.submit({ ...operation, code: text }));
  return {
    h,
    appState,
    clock,
    storage,
    received,
    rest,
    done,
    status: () => plain(h.tree().status),
    submit: (text, asNew) => done(h.tree().submit(text, code(text), asNew))
  };
}

test("a submission that arrived although its reply didn't is found again, not sent again", async () => {
  const server = fakeServer();
  const page = hook(server);
  server.lose = "after";
  assert.equal(await page.submit("int main() {}"), null, "the page gets no answer to act on");
  assert.deepEqual(page.status(), { kind: "found", submissionId: 900, acceptedAt: "2026-12-24T13:08:01.452Z" });
  assert.equal(server.submissions.length, 1);
  assert.equal(server.requests.length, 1);
  assert.equal(page.received.length, 1, "the page no longer holds unsent work");
  assert.equal(page.storage.values.size, 0);

  // The attempt is over: the next click is a new one, even with the same code
  const next = await page.submit("int main() {}");
  assert.equal(next.response.submissionId, 901);
  assert.equal(page.status(), null);
  assert.notEqual(server.requests[1].operationId, server.requests[0].operationId);
});

test("while the original may still be stored, the page asks several times", async () => {
  const server = fakeServer();
  server.storedAfter = 2;
  const page = hook(server);
  server.lose = "after";
  const answer = page.h
    .tree()
    .submit("x", (operation, final) => final(async () => server.submit({ ...operation, code: "x" })));
  await page.h.settle();
  assert.deepEqual(page.status(), { kind: "checking" });
  assert.equal(server.lookups, 1, "the next question waits");
  assert.equal(await page.done(answer), null);
  assert.equal(server.lookups, 3);
  assert.equal(page.status().kind, "found");
  assert.equal(server.submissions.length, 1);
});

test("a request that never arrived is repeated exactly, under the same operation ID", async () => {
  const server = fakeServer();
  const page = hook(server);
  server.lose = "before";
  await page.submit("int main() {}");
  assert.deepEqual(page.status(), { kind: "missing", canRepeat: true });
  assert.equal(server.submissions.length, 0);
  assert.equal(page.storage.values.size, 1, "a reload could still ask");

  const lookups = server.lookups;
  const reply = await page.done(page.h.tree().repeat());
  assert.equal(server.lookups, lookups + 1, "it asks once more before it sends again");
  assert.equal(reply.response.submissionId, 900);
  assert.deepEqual(server.requests[1], server.requests[0]);
  assert.equal(server.submissions.length, 1);
  assert.equal(page.status(), null);
  assert.equal(page.storage.values.size, 0);
});

test("if the original arrives late, repeating finds it and sends nothing", async () => {
  const server = fakeServer();
  const page = hook(server);
  server.storedAfter = 4;
  server.lose = "after";
  await page.submit("late");
  assert.equal(page.status().kind, "missing");
  assert.equal(await page.done(page.h.tree().repeat()), null);
  assert.equal(page.status().kind, "found");
  assert.equal(server.requests.length, 1);
});

test("submitting the same code again repeats the attempt; other code has to be sent on purpose", async () => {
  const server = fakeServer();
  const page = hook(server);
  server.lose = "before";
  await page.submit("first");
  const same = await page.submit("first");
  assert.equal(same.response.submissionId, 900);
  assert.equal(server.requests[1].operationId, server.requests[0].operationId);

  server.lose = "before";
  await page.submit("second");
  assert.equal(await page.submit("third"), null);
  assert.deepEqual(page.status(), { kind: "changed" });
  assert.equal(server.requests.length, 3, "nothing was sent");
  const forced = await page.submit("third", true);
  assert.equal(forced.response.submissionId, 901);
  assert.notEqual(server.requests[3].operationId, server.requests[2].operationId);
});

test("a reload asks for the receipt again; the tab keeps the ID and the time, nothing of the code", async () => {
  const server = fakeServer();
  const storage = fakeStorage();
  const first = hook(server, { storage, contestId: 3, problemId: 11 });
  server.lose = "after";
  server.lookupReply = { requestError: () => "still offline" };
  await first.submit("secret code");
  assert.deepEqual(first.status(), { kind: "unavailable", canRepeat: true });
  const [[key, value]] = [...storage.values];
  assert.equal(key, `${PREFIX}7:3:11`);
  assert.deepEqual(Object.keys(JSON.parse(value)).sort(), ["operationId", "sentAt", "startedAt"]);
  first.h.unmount();

  // Another account in the same tab, and the same problem outside the contest, know nothing of it
  server.lookupReply = null;
  const { lookups } = server;
  for (const other of [{ userId: 8, contestId: 3, problemId: 11 }, { problemId: 11 }, { userId: 0, problemId: 11 }]) {
    const page = hook(server, { storage, ...other });
    await page.rest();
    assert.equal(page.status(), null);
    assert.equal(server.lookups, lookups);
  }

  const reloaded = hook(server, { storage, contestId: 3, problemId: 11 });
  await reloaded.rest();
  assert.equal(reloaded.status().kind, "found");
  assert.equal(server.submissions.length, 1);
  assert.equal(storage.values.size, 0);
});

test("after a reload, an attempt without a receipt stays open until the person gives it up", async () => {
  const server = fakeServer();
  const storage = fakeStorage();
  const now = Date.now();
  const first = hook(server, { storage, now });
  server.lose = "before";
  await first.submit("x");
  // What counts is when it was last sent
  first.clock.now += 9 * MINUTE;
  server.lose = "before";
  await first.done(first.h.tree().repeat());
  first.h.unmount();
  const sentAt = now + 9 * MINUTE;

  const soon = hook(server, { storage, now: now + 10 * MINUTE });
  await soon.rest();
  assert.deepEqual(
    soon.status(),
    { kind: "missing", canRepeat: false, sentAt },
    "without its content it can't be repeated"
  );
  assert.equal(await soon.submit("x"), null, "the page can't know whether this is the same code");
  assert.deepEqual(soon.status(), { kind: "changed" });
  soon.h.unmount();

  // The server may take in a slow request long afterwards, so no time makes the page forget it
  const later = hook(server, { storage, now: now + 26 * 60 * MINUTE });
  await later.rest();
  assert.deepEqual(later.status(), { kind: "missing", canRepeat: false, sentAt });
  assert.equal(await later.submit("x"), null);
  assert.equal(storage.values.size, 1);
  const { operationId } = server.requests[0];
  server.submissions.push({ id: 950, operationId, content: "", at: "2026-12-25T13:08:01.452Z" });
  await later.done(later.h.tree().check());
  assert.deepEqual(later.status(), { kind: "found", submissionId: 950, acceptedAt: "2026-12-25T13:08:01.452Z" });
  assert.equal(server.requests.length, 2, "nothing was sent on the way");
  assert.equal(storage.values.size, 0);
});

test("giving an attempt up is the person's decision, and the next click is a new one", async () => {
  const server = fakeServer();
  const storage = fakeStorage();
  const first = hook(server, { storage });
  server.lose = "before";
  await first.submit("x");
  first.h.unmount();

  const page = hook(server, { storage });
  await page.rest();
  assert.equal(page.status().kind, "missing");
  page.h.tree().dismiss();
  await page.rest();
  assert.equal(page.status(), null);
  assert.equal(storage.values.size, 0);
  assert.equal((await page.submit("x")).response.submissionId, 900);
  assert.notEqual(server.requests[1].operationId, server.requests[0].operationId);
});

test("whatever a repeat is told, the original request stays unresolved until its receipt is found", async () => {
  const refusals = [
    { response: { error: "PROBLEM_ARCHIVED" } },
    { requestError: () => "captcha", requestErrorStatus: 400 },
    { requestError: () => "too many requests", requestErrorStatus: 429 },
    // The captcha was cancelled, or its proof of work couldn't be fetched
    { requestError: () => "not sent", requestNotSent: true },
    { requestError: () => "server error", requestErrorStatus: 500 }
  ];
  for (const refusal of refusals) {
    const server = fakeServer();
    const page = hook(server);
    let original;
    const answers = [lostReply, refusal, refusal];
    const send = (operation, final) =>
      final(async () => {
        original ??= operation;
        assert.equal(operation.operationId, original.operationId);
        return answers.shift();
      });
    assert.equal(await page.done(page.h.tree().submit("x", send)), null);
    assert.equal(await page.done(page.h.tree().repeat()), refusal, "the page can say why");
    assert.deepEqual(page.status(), { kind: "missing", canRepeat: true });
    assert.equal(page.storage.values.size, 1);
    assert.equal(await page.done(page.h.tree().submit("x", send)), refusal, "the same code is the same attempt");
    assert.equal(answers.length, 0);
    assert.equal(await page.submit("other code"), null, "other code still has to be sent on purpose");
    assert.deepEqual(page.status(), { kind: "changed" });

    // The original was only slow
    server.submit({ ...original, code: "x" });
    await page.done(page.h.tree().check());
    assert.equal(page.status().kind, "found");
    assert.equal(server.submissions.length, 1);
  }
});

test("another account signed in elsewhere in this browser never gets this account's code", async () => {
  const server = fakeServer();
  const storage = fakeStorage();
  const page = hook(server, { storage });
  server.lose = "before";
  await page.submit("mine");
  assert.equal(server.requests[0].expectedOwnerId, 7);

  // The page still shows account 7, but its requests now carry the session of account 8
  server.userId = 8;
  for (const action of [() => page.done(page.h.tree().repeat()), () => page.submit("mine")]) {
    assert.equal(await action(), null);
    assert.deepEqual(page.status(), { kind: "owner-changed" });
  }
  assert.equal(server.requests.length, 1, "nothing was sent again");
  // Other content, sent on purpose: the server refuses it, and nothing is left to look up
  const other = hook(server);
  assert.equal(await other.submit("other"), null);
  assert.deepEqual(other.status(), { kind: "owner-changed" });
  assert.equal(other.storage.values.size, 0);
  assert.equal(server.submissions.length, 0);

  // Its own account is back: the lost request is still the same attempt
  assert.equal(storage.values.size, 1);
  server.userId = 7;
  const own = await page.submit("mine");
  assert.equal(own.response.submissionId, 900);
  assert.deepEqual(server.requests.at(-1), server.requests[0]);
});

test("answers for an account that has left the page are dropped", async () => {
  const server = fakeServer();
  const page = hook(server);
  server.lose = "after";
  server.storedAfter = 1;
  const answer = page.h
    .tree()
    .submit("mine", (operation, final) => final(async () => server.submit({ ...operation, code: "mine" })));
  await page.h.settle();
  assert.deepEqual(page.status(), { kind: "checking" });
  page.appState.currentUser = { id: 8 };
  server.userId = 8;
  assert.equal(await page.done(answer), null);
  assert.equal(server.lookups, 1, "it doesn't ask as someone else");
  assert.equal(page.received.length, 0);

  page.h.render();
  const own = await page.submit("mine");
  assert.equal(own.response.submissionId, 901, "the next account's click is its own attempt");
  assert.equal(server.requests[1].expectedOwnerId, 8);
  assert.notEqual(server.requests[1].operationId, server.requests[0].operationId);
});

test("an answer that nobody waits for any more isn't handed to the page", async () => {
  for (const leave of [page => (page.appState.currentUser = { id: 8 }), page => page.h.unmount()]) {
    const server = fakeServer();
    const page = hook(server);
    let release;
    const answer = page.h.tree().submit("mine", (operation, final) =>
      final(async () => {
        const reply = server.submit({ ...operation, code: "mine" });
        await new Promise(resolve => (release = resolve));
        return reply;
      })
    );
    await page.h.settle();
    leave(page);
    release();
    // The page would open the submission
    assert.equal(await page.done(answer), null);
    assert.equal(server.submissions.length, 1);
    assert.equal(page.storage.values.size, 0, "its fate is known all the same");
  }

  // A lost one is still unknown: its account can ask when it opens the problem again
  const server = fakeServer();
  const page = hook(server);
  let release;
  const answer = page.h.tree().submit("mine", (operation, final) =>
    final(async () => {
      server.submit({ ...operation, code: "mine" });
      await new Promise(resolve => (release = resolve));
      return lostReply;
    })
  );
  await page.h.settle();
  page.h.unmount();
  release();
  assert.equal(await page.done(answer), null);
  assert.equal(server.lookups, 0);
  const again = hook(server, { storage: page.storage });
  await again.rest();
  assert.equal(again.status().kind, "found");
});

test("a refusal is an answer; an error of the server is checked once", async () => {
  const cases = [
    [{ response: { error: "PROBLEM_ARCHIVED" } }, 0],
    [{ requestError: () => "bad request", requestErrorStatus: 400 }, 0],
    // The proof of work couldn't be fetched, so nothing was sent
    [{ requestError: () => "offline", requestNotSent: true }, 0],
    [{ requestError: () => "server error", requestErrorStatus: 500 }, 1]
  ];
  for (const [reply, lookups] of cases) {
    const server = fakeServer();
    const page = hook(server);
    const answer = await page.done(page.h.tree().submit("x", (operation, final) => final(async () => reply)));
    assert.equal(answer, reply);
    assert.equal(page.status(), null);
    assert.equal(server.lookups, lookups);
    assert.equal(page.storage.values.size, 0);
  }
  // It may have failed after it had stored the submission
  const server = fakeServer();
  const page = hook(server);
  const answer = await page.done(
    page.h.tree().submit("x", (operation, final) =>
      final(async () => {
        server.submit({ ...operation, code: "x" });
        return { requestError: () => "server error", requestErrorStatus: 500 };
      })
    )
  );
  assert.equal(answer, null);
  assert.equal(page.status().kind, "found");

  // A failed upload never reached the request that submits
  const upload = hook(fakeServer());
  const failed = { uploadError: new Error("x") };
  assert.equal(await upload.done(upload.h.tree().submit("x", async () => failed)), failed);
  assert.equal(upload.status(), null);
});

test("gateways that gave up waiting count as lost replies, and a refused lookup isn't repeated", async () => {
  const server = fakeServer();
  const page = hook(server);
  const send = (operation, final) =>
    final(async () => {
      server.submit({ ...operation, code: "x" });
      return { requestError: () => "timeout", requestErrorStatus: 504 };
    });
  server.lookupReply = { requestError: () => "forbidden", requestErrorStatus: 403 };
  assert.equal(await page.done(page.h.tree().submit("x", send)), null);
  assert.deepEqual(page.status(), { kind: "unavailable", canRepeat: true });
  assert.equal(server.lookups, 1);
  server.lookupReply = null;
  await page.done(page.h.tree().check());
  assert.equal(page.status().kind, "found");
});

test("a conflict points to the submission the server has under this ID", async () => {
  const server = fakeServer();
  const page = hook(server);
  const answer = await page.done(
    page.h.tree().submit("x", (operation, final) => {
      server.submit({ ...operation, code: "something else" });
      return final(async () => server.submit({ ...operation, code: "x" }));
    })
  );
  assert.equal(answer, null);
  assert.deepEqual(page.status(), { kind: "conflict", submissionId: 900, acceptedAt: "2026-12-24T13:08:01.452Z" });
});

test("an attempt older than the server's receipts says so, and only the person can send it as a new one", async () => {
  const server = fakeServer();
  const storage = fakeStorage();
  const page = hook(server, { storage });
  server.lose = "before";
  await page.submit("x");
  const { lookups } = server;
  page.clock.now += 30 * 24 * 60 * MINUTE;
  for (const action of [() => page.h.tree().repeat(), () => page.h.tree().check()]) {
    assert.ok(!(await page.done(action())));
    assert.deepEqual(page.status(), { kind: "expired" });
  }
  assert.equal(await page.submit("x"), null, "neither the same code");
  assert.equal(await page.submit("y"), null, "nor other code goes out unnoticed");
  assert.deepEqual(page.status(), { kind: "expired" });
  page.h.unmount();

  const reloaded = hook(server, { storage, now: page.clock.now });
  await reloaded.rest();
  assert.deepEqual(reloaded.status(), { kind: "expired" });
  assert.equal(server.requests.length, 1);
  assert.equal(server.lookups, lookups, "the server can't know any more");
  const forced = await reloaded.submit("x", true);
  assert.equal(forced.response.submissionId, 900);
  assert.equal(reloaded.status(), null);
  assert.equal(storage.values.size, 0);
});

const texts = node =>
  node == null || typeof node === "boolean"
    ? ""
    : typeof node !== "object"
      ? String(node)
      : Array.isArray(node)
        ? node.map(texts).join("")
        : [node.props?.content, node.props?.children].map(texts).join("");

function statusView(status, props = {}) {
  const calls = [];
  const h = componentHarness("components/SubmissionReceiptStatus.tsx", {
    localize: (id, values) => (values ? `${id} ${Object.values(values).join(" ")}` : id),
    props: {
      receipt: { status, check: async () => calls.push("check"), dismiss: () => calls.push("dismiss") },
      submissionHref: id => `/s/${id}`,
      historyHref: "/s?problemId=42",
      onRepeat: () => calls.push("repeat"),
      onSendAsNew: () => calls.push("new"),
      ...props
    }
  });
  const links = () => h.all(node => node.type?.name === "Link").map(node => node.props.href);
  const buttons = () => h.all(node => node.type?.name === "Button").map(node => node.props.content);
  return { h, calls, links, buttons, text: () => texts(h.tree()) };
}

test("the status names the submission and offers only what is possible", async () => {
  assert.equal(statusView(null).h.tree().props.role, "status", "the live region is there before its text");
  assert.equal(statusView(null).text(), "");
  const found = statusView({ kind: "found", submissionId: 984, acceptedAt: "T" });
  assert.match(found.text(), /\.found 984 long T/);
  assert.deepEqual(found.links(), ["/s/984"]);
  assert.deepEqual(found.buttons(), []);
  assert.deepEqual(statusView({ kind: "conflict" }).links(), ["/s?problemId=42"]);

  const missing = statusView({ kind: "missing", canRepeat: true });
  assert.deepEqual(missing.buttons(), [".check_again", ".repeat"]);
  await missing.h.click("Button", props => props.content === ".check_again");
  await missing.h.click("Button", props => props.content === ".repeat");
  assert.deepEqual(missing.calls, ["check", "repeat"]);
  const earlier = statusView({ kind: "missing", canRepeat: false, sentAt: 5 });
  assert.match(earlier.text(), /\.missing_since long 5/);
  assert.deepEqual(earlier.buttons(), [".check_again", ".stop_checking"]);
  await earlier.h.click("Button", props => props.content === ".stop_checking");
  assert.deepEqual(earlier.calls, ["dismiss"]);
  assert.deepEqual(statusView({ kind: "unavailable", canRepeat: false }).buttons(), [".check_again", ".stop_checking"]);

  const changed = statusView({ kind: "changed" });
  await changed.h.click("Button", props => props.content === ".send_as_new");
  assert.deepEqual(changed.calls, ["new"]);
  // Submissions have closed meanwhile
  assert.deepEqual(statusView({ kind: "changed" }, { onSendAsNew: undefined }).buttons(), [".check_again"]);

  // There is nothing left to check, only the person's submissions to look at
  const expired = statusView({ kind: "expired" });
  assert.deepEqual([expired.buttons(), expired.links()], [[".send_as_new"], ["/s?problemId=42"]]);
  const stranger = statusView({ kind: "owner-changed" });
  assert.deepEqual([stranger.text(), stranger.buttons(), stranger.links()], [".owner_changed", [], []]);
});

function loadUpload(uploads) {
  const module = { exports: {} };
  const Axios = {
    CancelToken: { source: () => ({ token: {}, cancel() {} }) },
    isCancel: () => false,
    put: async (url, file) => {
      uploads.push({ url, file });
      return { status: 200 };
    }
  };
  vm.runInNewContext(
    ts.transpileModule(fs.readFileSync(path.join(__dirname, "../src/utils/callApiWithFileUpload.ts"), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true }
    }).outputText,
    {
      module,
      exports: module.exports,
      require: name =>
        ({
          axios: { __esModule: true, default: Axios },
          "@/utils/transport": transportModules({ axios: Axios, appState: { locale: "en_US" } }).modules["@/utils/transport"]
        })[name],
      AbortController,
      FormData,
      setTimeout
    }
  );
  return module.exports;
}

function contestPage(server, { submittable = true, type = "SubmitAnswer", storage = fakeStorage() } = {}) {
  const uploads = [];
  let prepared = 0;
  const initial = {
    type,
    title: "A",
    locale: "en_US",
    locales: ["en_US"],
    limits: {},
    problem: { id: 11, problemId: 101, attachments: [] },
    contest: { id: 3, rule: "icpc", languages: ["cpp"] },
    content: [],
    submittable
  };
  const stub = name => ({ __esModule: true, default: { name } });
  const h = componentHarness("pages/contest/ContestProblemPage.tsx", {
    component: "ContestProblemPage",
    props: { detail: {}, initial },
    realHooks: ["useSubmissionReceipt"],
    window: { sessionStorage: storage },
    globals: { document: { addEventListener() {}, removeEventListener() {} } },
    api: (name, body) => (name === "getSubmissionReceipt" ? server.receipt(body) : undefined),
    deps: {
      "@/appState": { appState: { currentUser: { id: 7 }, locale: "en_US", userPreference: {} } },
      "@/interfaces/CodeLanguage": {
        CodeLanguage: { Cpp: "cpp" },
        compileAndRunOptions: {},
        filterValidCompileAndRunOptions: () => ({}),
        getPreferredCompileAndRunOptions: () => ({}),
        normalizeContestLanguages: value => value
      },
      "@/utils/contestDrafts": {
        createDraftWriter: () => ({ keep() {}, flush() {}, close() {} }),
        currentDraftSession: () => "first",
        latestDraftLanguage: () => null,
        loadDraft: () => null
      },
      "@/utils/callApiWithFileUpload": loadUpload(uploads),
      "@/utils/copyToClipboard": { default: async () => true },
      "@/components/SourceEditor": stub("SourceEditor"),
      "@/components/SampleView": stub("SampleView"),
      "@/markdown/MarkdownContent": stub("MarkdownContent"),
      "@/pages/self-eval/SelfEvalButton": stub("SelfEvalButton"),
      "./ContestFrame": stub("ContestFrame"),
      "./VirtualRun": { virtualRunActive: () => false },
      "./api": {
        tr: (zh, en) => en,
        contestRequest: () => async () => ({}),
        prepareContestUpload: async () => ({
          response: { signedUploadRequest: { method: "PUT", url: "/upload", uuid: `upload-${++prepared}` } }
        }),
        submitContest: async ({ id, problemId, data }) => server.submit({ id, problemId, ...data })
      }
    }
  });
  async function rest() {
    for (let round = 0; round < 10; round++) {
      await h.settle();
      if (!h.timers.length) return;
      h.timers.splice(0).forEach(timer => timer());
    }
  }
  const receipt = () => h.find("SubmissionReceiptStatus").props;
  return { h, uploads, rest, receipt };
}

test("an answer file is uploaded once: repeating the attempt sends the same upload", async () => {
  const server = fakeServer();
  const page = contestPage(server);
  await page.rest();
  const choose = async file => {
    const input = page.h.all(node => node.type === "input" && node.props.accept === ".zip")[0];
    input.props.onChange({ target: { files: [file] } });
    await page.rest();
  };
  const submit = async () => {
    page.h.find("Form", props => typeof props.onSubmit === "function").props.onSubmit();
    await page.rest();
  };
  await choose({ size: 123 });
  server.lose = "before";
  await submit();
  assert.deepEqual(plain(page.receipt().receipt.status), { kind: "missing", canRepeat: true });
  page.receipt().onRepeat();
  await page.rest();
  assert.equal(page.uploads.length, 1);
  assert.deepEqual(server.requests[1], server.requests[0]);
  assert.deepEqual(server.requests[0].uploadInfo, { size: 123, uuid: "upload-1" });
  assert.equal(server.submissions.length, 1);
  assert.deepEqual(
    page.h.calls.filter(call => call.name === "navigate").map(call => call.body),
    ["/contest/3/submission/900"]
  );

  // Another file is another attempt, and says so before it is sent
  server.lose = "before";
  await submit();
  await choose({ size: 456 });
  await submit();
  assert.equal(page.receipt().receipt.status.kind, "changed");
  assert.equal(server.requests.length, 3);
  page.receipt().onSendAsNew();
  await page.rest();
  assert.equal(server.requests[3].uploadInfo.size, 456);
  assert.notEqual(server.requests[3].operationId, server.requests[2].operationId);
});

test("after a contest has closed, a receipt can still be looked up, and nothing new is offered", async () => {
  const server = fakeServer();
  const storage = fakeStorage();
  server.submit({ operationId: "earlier", expectedOwnerId: 7, code: "x" });
  const sentAt = Date.now() - MINUTE;
  storage.setItem(`${PREFIX}7:3:11`, JSON.stringify({ operationId: "earlier", startedAt: sentAt, sentAt }));
  const page = contestPage(server, { submittable: false, type: "Traditional", storage });
  await page.rest();
  const { receipt, submissionHref, onSendAsNew } = page.receipt();
  assert.equal(receipt.status.kind, "found");
  assert.equal(submissionHref(receipt.status.submissionId), "/contest/3/submission/900");
  assert.equal(onSendAsNew, undefined);
  assert.equal(server.submissions.length, 1);
});

test("linked partial credit stays visible when an integer total rounds to full points", () => {
  const full = [{score:8,fullScore:8},{score:17,fullScore:17},{score:75,fullScore:75}];
  const props = {score:100,status:"PartiallyCorrect",subtasks:[...full.slice(0,2),{score:74.99904144,fullScore:75}],locale:"en_US"};
  const { exports: { displayPoints, partialScoreNote } } = componentHarness("pages/submission/submission/scoreDisplay.ts", {component:"partialScoreNote",props});
  assert.match(partialScoreNote(props), /Partial credit.*99\.99904.*100/);
  assert.match(partialScoreNote({...props,locale:"zh_CN"}), /部分得分.*99\.99904.*100/);
  assert.equal(displayPoints(74.99904144,75),"74.99904");
  assert.equal(displayPoints(75,75),"75");
  assert.equal(displayPoints(99.9999999),"<100");
  assert.equal(displayPoints(12.326,25),"12.3");
  assert.equal(displayPoints(0.000001,25),"<0.00001");
  for (const change of [{status:"Accepted"},{status:"Running"},{status:"Hacked"},{subtasks:[]},{subtasks:full},{subtasks:[{score:undefined,fullScore:100}]}])
    assert.equal(partialScoreNote({...props,...change}),null);
});
