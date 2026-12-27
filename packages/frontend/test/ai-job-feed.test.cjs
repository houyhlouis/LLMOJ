// Run with: node --test packages/frontend/test/ai-job-feed.test.cjs
// How the page of an AI job stays up to date (src/pages/ai/jobFeed.ts and jobClient.ts): one connection while the job
// goes on, polling without one, and nothing left on the page once the access is gone.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { mock, test } = require("node:test");
const ts = require("typescript");

const ID = "e5350fcb-11af-417b-88b0-49ccd396e3b2";
const plain = value => JSON.parse(JSON.stringify(value));
const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve));
};

function load(file, dependencies, globals = {}) {
  const module = { exports: {} };
  const source = fs.readFileSync(path.join(__dirname, "../src/pages/ai", file), "utf8");
  vm.runInNewContext(
    ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } })
      .outputText,
    {
      ...{ module, exports: module.exports, AbortController, DOMException, TextDecoder, URLSearchParams },
      setTimeout: (...args) => setTimeout(...args),
      clearTimeout: id => clearTimeout(id),
      Date: { now: () => Date.now() },
      require: name => {
        assert.ok(name in dependencies, name);
        return dependencies[name];
      },
      ...globals
    }
  );
  return module.exports;
}

function clientModule(fetch) {
  const ended = [];
  const appState = { token: "secret-token" };
  const client = load(
    "jobClient.ts",
    {
      "@/appState": { appState },
      "@/utils/session": {
        noteSessionEnded: token => ended.push(token),
        sessionHeaders: token => ({ Authorization: `Bearer ${token}` })
      },
      "@/utils/transport": {
        describeFailure: () => "lost",
        errorCode: data => data?.error,
        send: async () => ({ status: 200, data: {} })
      },
      "./api": { aiError: code => code }
    },
    { fetch, window: { apiEndpoint: "/" } }
  );
  return { ...client, ended };
}

const STREAM = [
  "retry: 4000",
  "",
  ": heartbeat",
  "",
  "id: 7",
  "event: change",
  'data: {"a":',
  "data:1}",
  "unknown: field",
  "",
  "id: 8",
  "event: snapshot",
  "data: 数据",
  "",
  "id: 9",
  "event: change",
  "data: never finished"
];

test("events are read whole however the connection cuts them, with any kind of line end", () => {
  const { EventStreamParser } = clientModule();
  for (const end of ["\n", "\r\n", "\r"])
    for (const size of [1, 2, 5, 1000]) {
      const parser = new EventStreamParser(),
        events = [];
      const text = STREAM.join(end);
      for (let i = 0; i < text.length; i += size) events.push(...parser.push(text.slice(i, i + size)));
      assert.deepEqual(
        plain(events),
        [
          { event: "change", id: "7", data: '{"a":\n1}' },
          { event: "snapshot", id: "8", data: "数据" }
        ],
        JSON.stringify([end, size])
      );
      assert.equal(parser.retry, 4000);
    }
});

test("the connection carries the session in its headers only, and says why there is none", async () => {
  const requests = [];
  const bytes = new TextEncoder().encode("retry: 5000\n\nid: 3\nevent: snapshot\ndata: 数据\n\n");
  const answers = [
    // Cut in the middle of a character
    () =>
      new Response(
        new ReadableStream({
          start(controller) {
            for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7));
            controller.close();
          }
        }),
        { headers: { "Content-Type": "text/event-stream; charset=utf-8" } }
      ),
    () => Response.json({ error: "STREAM_LIMIT", message: "STREAM_LIMIT" }, { status: 429 }),
    () => new Response("<html>", { status: 502, headers: { "Content-Type": "text/html" } }),
    () => new Response("<html>", { headers: { "Content-Type": "text/html" } }),
    () => Response.json({ error: "PERMISSION_DENIED" }, { status: 403, headers: { "X-Session-Ended": "1" } }),
    () => Promise.reject(new TypeError("Failed to fetch"))
  ];
  const { followJob, ended } = clientModule(async (url, options) => {
    requests.push({ url, ...options });
    return answers.shift()();
  });
  const events = [];
  let alive = 0;
  const follow = cursor =>
    followJob(ID, cursor, new AbortController().signal, {
      onAlive: () => alive++,
      onEvent: event => events.push(plain(event))
    }).catch(error => error);
  assert.equal(await follow("12"), 5000);
  assert.deepEqual(events, [{ event: "snapshot", id: "3", data: "数据" }]);
  assert.ok(alive > 1);
  assert.equal(requests[0].url, `/api/ai/v2/jobs/${ID}/events?cursor=12`);
  assert.equal(requests[0].headers.Authorization, "Bearer secret-token");
  assert.equal(requests[0].cache, "no-store");
  const codes = [];
  for (let i = 0; i < 5; i++) codes.push((await follow("")).code);
  assert.deepEqual(codes, ["STREAM_LIMIT", undefined, undefined, "PERMISSION_DENIED", undefined]);
  assert.equal(requests[1].url, `/api/ai/v2/jobs/${ID}/events`);
  assert.ok(requests.every(({ url }) => !url.includes("secret")));
  assert.deepEqual(ended, ["secret-token"]);
});

const running = (revision, cursor, fields = {}) => ({
  ...{ id: ID, unchanged: false, revision, cursor: String(cursor), status: "running", phase: "develop", attempt: 1 },
  ...{ paused: false, cancellation: null, publication: { state: "none", activated: 0 }, milestones: [] },
  ...fields
});

/** The real feed over a server that the test plays */
function feed(t) {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  t.after(() => mock.timers.reset());
  const reads = [],
    connections = [],
    shown = [],
    listeners = new Set();
  class AiJobError extends Error {
    constructor(code) {
      super(code);
      this.code = code;
      this.denied = code === "NO_SUCH_JOB";
    }
  }
  const document = {
    hidden: false,
    addEventListener: (_name, listener) => listeners.add(listener),
    removeEventListener: (_name, listener) => listeners.delete(listener)
  };
  const pending = fields => {
    const result = { ...fields };
    result.promise = new Promise((resolve, reject) => Object.assign(result, { resolve, reject }));
    return result;
  };
  const { JobFeed } = load(
    "jobFeed.ts",
    {
      react: {},
      "@/appState": { appState: {} },
      "./jobClient": {
        AiJobError,
        readJob: (_id, signal, ifRevision) => {
          const read = pending({ signal, ifRevision });
          reads.push(read);
          return read.promise;
        },
        followJob: (_id, cursor, signal, handlers) => {
          const connection = pending({ cursor, signal, ...handlers });
          connections.push(connection);
          return connection.promise;
        }
      }
    },
    { document }
  );
  const current = new JobFeed(ID, state => shown.push(state));
  t.after(() => current.close());
  const wait = async ms => {
    // In steps: what a timer starts can set the next one
    for (let passed = 0; passed < ms; passed += 500) {
      mock.timers.tick(Math.min(500, ms - passed));
      await settle();
    }
  };
  return {
    feed: current,
    reads,
    connections,
    AiJobError,
    wait,
    state: () => shown.at(-1),
    answer: async value => {
      reads.at(-1).resolve(value);
      await settle();
    },
    refuse: async code => {
      reads.at(-1).reject(new AiJobError(code));
      await settle();
    },
    send: async (event, id, data) => {
      connections.at(-1).onAlive();
      connections.at(-1).onEvent({ event, id: String(id), data: JSON.stringify(data) });
      await settle();
    },
    end: async () => {
      connections.at(-1).resolve(0);
      await settle();
    },
    show: async visible => {
      document.hidden = !visible;
      for (const listener of listeners) listener();
      await settle();
    }
  };
}
const progress = (id, count, fields = {}) => ({
  ...{ id: String(id), jobId: ID, createdAt: "2026-12-27T00:00:00.000Z" },
  payload: { version: 1, revision: 5, attempt: 1, kind: "progress", obligation: "final", count, total: 24, ...fields }
});

test("a running job is read once, and then its changes arrive over one connection", async t => {
  const f = feed(t);
  assert.equal(f.reads.length, 1);
  assert.equal(f.reads[0].ifRevision, undefined);
  await f.answer(running(5, 10));
  assert.equal(f.state().status.revision, 5);
  assert.deepEqual(
    f.connections.map(({ cursor }) => cursor),
    ["10"],
    "what the answer already contains isn't sent again"
  );
  // Until the connection has shown that it works, the job is polled
  await f.wait(3000);
  assert.equal(f.reads.length, 2);
  assert.equal(f.reads[1].ifRevision, 5);
  await f.answer({ unchanged: true, revision: 5 });
  await f.send("snapshot", 10, running(5, 10));
  for (let i = 0; i < 6; i++) {
    await f.wait(10000);
    f.connections[0].onAlive();
  }
  assert.equal(f.reads.length, 2);
  assert.equal(f.connections.length, 1);

  await f.send("change", 11, progress(11, 8));
  await f.send("change", 12, progress(12, 9));
  await f.send("change", 11, progress(11, 8));
  await f.send("change", 13, { ...progress(13, 20), jobId: "another" });
  await f.send("change", 14, progress(14, 30, { attempt: 0 }));
  assert.deepEqual(plain([...f.state().counts]), [["final", { attempt: 1, count: 9, total: 24 }]]);
  // An older state never replaces a newer one, and another attempt starts counting again
  await f.send("snapshot", 15, running(8, 15));
  await f.send("snapshot", 15, running(7, 15));
  assert.equal(f.state().status.revision, 8);
  await f.send("snapshot", 16, running(9, 16, { attempt: 2 }));
  assert.equal(f.state().counts.size, 0);

  // Nothing more is expected of a job that has ended, but its data can be replaced elsewhere
  await f.send(
    "snapshot",
    20,
    running(12, 20, { status: "completed", publication: { state: "active", activated: 24 } })
  );
  assert.equal(f.connections[0].signal.aborted, true);
  await f.wait(29000);
  assert.equal(f.reads.length, 2);
  await f.wait(1000);
  assert.equal(f.reads.length, 3);
  assert.equal(f.reads[2].ifRevision, undefined);
  assert.equal(f.connections.length, 1);
});

test("when the connection ends the access is checked at once, and the next one waits longer each time", async t => {
  const f = feed(t);
  await f.answer(running(5, 10));
  await f.send("snapshot", 10, running(5, 10));
  for (const seconds of [3, 6, 12, 24, 30, 30]) {
    const { length } = f.connections;
    const before = f.reads.length;
    await f.end();
    if (length === 1) assert.equal(f.state().checking, true);
    assert.equal(f.reads.length, before + 1, "read at once");
    assert.equal(f.reads.at(-1).ifRevision, undefined);
    await f.answer(running(5, 10));
    assert.equal(f.state().checking, false);
    // Meanwhile it's polled
    let waited = 0;
    for (; waited < seconds * 1000 + 3000 && f.connections.length === length; waited += 500) {
      await f.wait(500);
      if (f.reads.at(-1).ifRevision === 5) f.reads.at(-1).resolve({ unchanged: true, revision: 5 });
      await settle();
    }
    assert.equal(f.connections.length, length + 1);
    assert.ok(waited >= seconds * 1000 && waited <= seconds * 1000 + 3500, `${seconds} s: ${waited}`);
  }
});

test("after a connection has ended, what's private stays covered until the access is confirmed", async t => {
  const f = feed(t);
  await f.answer(running(5, 10));
  await f.send("snapshot", 10, running(5, 10));
  await f.end();
  assert.equal(f.state().checking, true);
  f.reads.at(-1).reject(new Error("500"));
  await settle();
  assert.deepEqual([f.state().checking, f.state().behind], [true, true], "a failed request says nothing about it");
  await f.wait(3000);
  await f.answer(running(5, 10));
  assert.deepEqual([f.state().checking, f.state().behind], [false, false]);
});

test("an answer from before the connection ended uncovers nothing", async t => {
  const f = feed(t);
  await f.answer(running(5, 10));
  await f.send("snapshot", 10, running(5, 10));
  // Allowed when it was asked for. The access is taken away before it arrives, which also ends the stream.
  f.feed.refresh();
  assert.equal(f.reads.length, 2);
  await f.end();
  await f.answer(running(6, 12));
  assert.deepEqual([f.state().checking, f.state().status.revision], [true, 5]);
  assert.equal(f.reads.length, 3, "another reading decides");
  f.reads.at(-1).reject(new Error("500"));
  await settle();
  assert.equal(f.state().checking, true);
  await f.wait(3000);
  await f.refuse("NO_SUCH_JOB");
  assert.deepEqual([f.state().denied.code, f.state().status], ["NO_SUCH_JOB", null]);
});

test("a refused connection is left alone for half a minute, and a silent one is given up", async t => {
  const f = feed(t);
  await f.answer(running(5, 10));
  f.connections[0].reject(new f.AiJobError("STREAM_LIMIT"));
  await settle();
  assert.equal(f.state().checking, false, "there was none before");
  for (let i = 0; i < 9; i++) {
    await f.answer({ unchanged: true, revision: 5 });
    await f.wait(3000);
  }
  assert.equal(f.connections.length, 1);
  for (let i = 0; i < 2; i++) {
    await f.answer({ unchanged: true, revision: 5 });
    await f.wait(3000);
  }
  assert.equal(f.connections.length, 2);
  await f.send("snapshot", 10, running(5, 10));
  await f.wait(24500);
  assert.equal(f.connections[1].signal.aborted, false);
  await f.wait(500);
  assert.equal(f.connections[1].signal.aborted, true);
});

test("once the access is gone nothing stays, and nothing more is asked", async t => {
  const f = feed(t);
  await f.answer(running(5, 10));
  await f.send("snapshot", 10, running(5, 10));
  await f.send("change", 11, progress(11, 8));
  await f.end();
  await f.refuse("NO_SUCH_JOB");
  assert.equal(f.state().status, null);
  assert.equal(f.state().counts.size, 0);
  assert.equal(f.state().denied.code, "NO_SUCH_JOB");
  const { length } = f.reads;
  await f.wait(60000);
  await f.show(false);
  await f.show(true);
  f.feed.refresh();
  assert.equal(f.reads.length, length);
  assert.equal(f.connections.length, 1);
});

test("a failed request keeps what was read and says so, until the next one succeeds", async t => {
  const f = feed(t);
  await f.answer(running(5, 10, { status: "failed", phase: "failed" }));
  f.feed.refresh();
  await f.refuse(undefined);
  assert.equal(f.state().status.revision, 5);
  assert.equal(f.state().behind, true);
  await f.wait(3000);
  await f.answer({ unchanged: true, revision: 5 });
  assert.equal(f.state().behind, false);
});

test("a hidden page has no connection and asks less often; shown again it reads everything", async t => {
  const f = feed(t);
  await f.answer(running(5, 10));
  await f.send("snapshot", 10, running(5, 10));
  await f.show(false);
  assert.equal(f.connections[0].signal.aborted, true);
  await f.wait(14500);
  assert.equal(f.reads.length, 1);
  await f.wait(500);
  assert.equal(f.reads.length, 2);
  assert.equal(f.reads[1].ifRevision, 5);
  await f.answer(running(6, 12));
  assert.equal(f.connections.length, 1);
  await f.show(true);
  assert.equal(f.reads.length, 3);
  assert.equal(f.reads[2].ifRevision, undefined);
  await f.answer(running(6, 12));
  assert.deepEqual(
    f.connections.map(({ cursor }) => cursor),
    ["10", "12"]
  );
});

test("where the server starts over, its state replaces what is shown", async t => {
  const f = feed(t);
  await f.answer(running(9, 40));
  await f.send("snapshot", 40, running(9, 40));
  await f.send("change", 41, progress(41, 8));
  await f.send("reset", 0, running(3, 0));
  assert.equal(f.state().status.revision, 3);
  assert.equal(f.state().counts.size, 0);
  await f.end();
  await f.answer(running(3, 0));
  await f.wait(3000);
  await f.answer({ unchanged: true, revision: 3 });
  assert.equal(f.connections.length, 2);
  assert.equal(f.connections[1].cursor, "");
});

test("what is asked for during a request follows it", async t => {
  const f = feed(t);
  f.feed.refresh();
  f.feed.refresh();
  assert.equal(f.reads.length, 1);
  await f.answer(running(5, 10));
  assert.equal(f.reads.length, 2);
  await f.answer(running(5, 10));
  assert.equal(f.reads.length, 2);
});
