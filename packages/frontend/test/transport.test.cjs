// Run with: node --test packages/frontend/test/transport.test.cjs
// The API clients' shared transport (src/utils/transport.ts): deadlines, cancellation, what is said about a request that
// got no answer, and that nothing private reaches the page's messages or the browser's console. The real clients over a
// mocked HTTP client.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { inspect } = require("node:util");
const { test } = require("node:test");
const { apiClients } = require("./helpers/transport.cjs");

const SERVER_ID = "6f1c2a4e-8d3b-4c5a-9e7f-0a1b2c3d4e5f";
const OPERATION = "0f8fad5b-d9cb-469f-a165-70867728950e";
const MINUTE = 60 * 1000;
const plain = value => JSON.parse(JSON.stringify(value));
/** Lets everything that isn't waiting for a timer go on */
const settle = () => new Promise(resolve => setImmediate(resolve));

/** `answer(request)` is the HTTP client's answer. "silent" never comes, but ends when the request is aborted. */
function clients(answer, { token = "key", locale = "en_US", ...options } = {}) {
  const requests = [];
  const appState = { token, locale, currentUserHasPrivilege: () => false };
  const axios = async (url, config) => {
    const request = { url, config, body: config.data && JSON.parse(config.data) };
    requests.push(request);
    const reply = await answer(request, requests.length);
    if (reply !== "silent") return { headers: {}, ...reply };
    return await new Promise((_resolve, reject) =>
      config.signal.addEventListener("abort", () => reject(new Error("canceled")))
    );
  };
  const loaded = apiClients({ axios, appState, ...options });
  const { api } = loaded;
  return {
    ...loaded,
    appState,
    requests,
    post: (route, body, options) => api.createPostApi(route, {})(body, options),
    get: (route, query, options) => api.createGetApi(route)(query, options),
    /** Without a localizer: finished text as it is, message IDs otherwise */
    said: result => (typeof result.requestError === "function" ? result.requestError() : result.requestError)
  };
}

const LOST = /^The connection was lost\. Please try again\.$/;
const UNCONFIRMED =
  /confirmation didn't arrive, so this change may already have been made\. Check before you try again\./;

test("each route is known to be harmless, or is named like a change", () => {
  const { isChange } = clients(() => ({})).modules["@/utils/transport"];
  const directory = path.join(__dirname, "../src/api-generated/modules");
  const routes = fs
    .readdirSync(directory)
    .flatMap(file => [
      ...fs.readFileSync(path.join(directory, file), "utf8").matchAll(/create(Post|Get)Api<[^;]*?\(\s*"([^"]+)"/gs)
    ])
    .map(([, method, route]) => ({ method: method.toLowerCase(), route }));
  assert.ok(routes.length > 200);
  const changing =
    /^(accept|add|announce|answer|apply|approve|archive|ask|attachment|cancel|change|complete|configure|confirm|correct|create|deactivate|delete|disable|discard|fake|finish|import|join|leave|manage|migrate|prepare|regenerate|register|rejudge|remove|rename|repair|replay|reset|restore|resume|retry|revert|review|revoke|save|set|start|submit|toggle|transfer|update|upload|use)($|[A-Z])/;
  // Named like changes, but harmless: these read, or prepare something
  const exceptions = [
    ...["contest/archive", "contest/rejudgeBatch", "contest/rejudgeBatches", "contest/rejudgeCandidate"],
    ...["ai/importPreflight", "ai/prepareAttachment", "ai/retryPreview", "contest/prepareUpload"],
    ...["problem/archiveUpload/prepare"],
    ...["submission/prepareFileUpload", "team/joinPreview", "team/prepareFileUpload", "team/prepareFileUploadPart"],
    ...["twoFactor/completeLogin"]
  ];
  // Not named like changes: one makes a job, one pays for the questions it asks a model, one stops the AI engines
  const others = ["ai/v2/jobs", "ai/checkModel", "site-management/reportAiIncident"];
  for (const { method, route } of routes) {
    const named = others.includes(route) || changing.test(route.split("/").at(-1));
    const change = method === "post" && named && !exceptions.includes(route);
    assert.equal(isChange(route, method), change, `Say in src/utils/transport.ts whether ${route} is harmless`);
  }
  // Attachments are added by a route that isn't named like it, and a prediction set is made by one named "prepare"
  for (const route of ["contest/attachment", "selfEval/prepare", "problem/archiveUpload/complete", "no/suchRoute"])
    assert.equal(isChange(route, "post"), true, route);
});

test("a server that stays silent is given up: after a minute for reading, five for a change, an hour for hard work", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  for (const [route, body, minutes, message] of [
    ["problem/getProblem", { id: 1 }, 1, /took too long to answer\. .*error ID: [0-9a-f-]{36}$/],
    ["discussion/createDiscussionReply", { content: "x" }, 5, UNCONFIRMED],
    ["problem/importPackage", { uuid: "x" }, 60, UNCONFIRMED],
    ["hack/create", { operationId: OPERATION }, 5, /took too long to answer/]
  ]) {
    const page = clients(() => "silent");
    let result;
    void page.post(route, body).then(value => (result = value));
    await settle();
    t.mock.timers.tick(minutes * MINUTE - 1);
    await settle();
    assert.equal(result, undefined, `${route} may still be answered`);
    assert.equal(page.requests[0].config.signal.aborted, false);
    t.mock.timers.tick(1);
    await settle();
    assert.match(page.said(result), message, route);
    assert.equal(result.requestErrorStatus, undefined);
    assert.equal(page.requests[0].config.signal.aborted, true, "the browser stops waiting too");
  }
});

test("an answer that keeps coming isn't cut off, and a caller can set another limit", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let answered;
  const slow = clients(() => new Promise(resolve => (answered = resolve)));
  let result;
  void slow.post("submission/querySubmission", {}).then(value => (result = value));
  await settle();
  for (let part = 0; part < 5; part++) {
    t.mock.timers.tick(MINUTE - 1);
    slow.requests[0].config.onDownloadProgress({});
  }
  answered({ status: 201, data: { submissions: [] } });
  await settle();
  assert.deepEqual(plain(result), { response: { submissions: [] } });
  // Neither a late sign of life nor the deadline does anything after the answer
  slow.requests[0].config.onDownloadProgress({});
  t.mock.timers.tick(60 * MINUTE);
  assert.equal(slow.requests[0].config.signal.aborted, false);
  assert.deepEqual(slow.logs, []);

  const hurried = clients(() => "silent");
  void hurried.post("problem/getProblem", {}, { timeoutMs: 5000 }).then(value => (result = value));
  await settle();
  t.mock.timers.tick(5000);
  await settle();
  assert.match(hurried.said(result), /took too long/);
});

test("a cancelled request says nothing, and one that is already cancelled is never sent", async () => {
  const page = clients(() => "silent");
  const early = new AbortController();
  early.abort();
  assert.deepEqual(plain(await page.post("problem/queryProblemSet", {}, { signal: early.signal })), {
    requestCancelled: true
  });
  await assert.rejects(page.extensionApi("hack/list", {}, { signal: early.signal }), { name: "AbortError" });
  await assert.rejects(page.aiCall("jobs", {}, { signal: early.signal }), { name: "AbortError" });
  assert.equal(page.requests.length, 0);

  const controller = new AbortController();
  const { signal } = controller;
  const waiting = [
    page.post("problem/queryProblemSet", {}, { signal }),
    page.get("homepage/getHomepage", undefined, { signal }),
    assert.rejects(page.extensionApi("hack/list", {}, { signal }), { name: "AbortError" }),
    assert.rejects(page.aiCall("jobs", {}, { signal }), { name: "AbortError" })
  ];
  await settle();
  controller.abort();
  const [post, get] = await Promise.all(waiting);
  assert.deepEqual([plain(post), plain(get)], [{ requestCancelled: true }, { requestCancelled: true }]);
  assert.ok(page.requests.every(request => request.config.signal.aborted));
  assert.deepEqual(page.logs, [], "nothing went wrong");

  // An answer that arrives together with the cancellation is dropped as well
  const late = new AbortController();
  const race = clients(() => {
    late.abort();
    return { status: 200, data: { hacks: [] } };
  });
  assert.deepEqual(plain(await race.post("hack/list", {}, { signal: late.signal })), { requestCancelled: true });
});

test("a lost reading can be tried again, and a lost change may already have been made", async () => {
  const offline = locale =>
    clients(
      () => {
        throw new Error("Network Error");
      },
      { locale }
    );
  const page = offline();
  const read = await page.post("problem/getProblem", { id: 1 });
  assert.match(page.said(read), LOST);
  assert.equal(read.requestUnconfirmed, undefined);
  const change = await page.post("discussion/createDiscussionReply", { content: "x" });
  assert.match(page.said(change), UNCONFIRMED);
  assert.equal(change.requestUnconfirmed, true);
  assert.equal(change.requestFailure, page.said(change), "the same for code without a localizer");
  // Under its operation ID a change is made once, so it can simply be sent again
  const operation = await page.post("problem/createProblem", { operationId: OPERATION });
  assert.match(page.said(operation), LOST);
  assert.equal(operation.requestUnconfirmed, undefined);
  // So can one that says from which revision it was made
  assert.match(page.said(await page.post("problem/updateStatement", { problemId: 1, revision: "r1" })), LOST);
  assert.match(page.said(await page.post("problem/updateStatement", { problemId: 1 })), UNCONFIRMED);

  await assert.rejects(page.extensionApi("team/get", { teamId: 1 }), { message: LOST });
  await assert.rejects(page.extensionApi("team/leave", { teamId: 1 }), { message: UNCONFIRMED });
  await assert.rejects(page.aiCall("jobs"), { message: LOST });
  await assert.rejects(page.aiCall("saveConfiguration"), { message: UNCONFIRMED });
  await assert.rejects(page.aiCall("start"), { message: /the job may already exist\. Check the job list/ });

  const chinese = offline("zh_CN");
  assert.equal(chinese.said(await chinese.post("problem/getProblem", {})), "网络连接中断，请重试。");
  assert.match(chinese.said(await chinese.post("contest/save", {})), /^没有收到服务器的确认，这次更改可能已经生效。/);
  // The page's language can change while the message is shown
  const shown = await page.post("contest/save", {});
  page.appState.locale = "zh_CN";
  assert.match(page.said(shown), /^没有收到服务器的确认/);
});

test("a gateway that gives up leaves a change unconfirmed, a refusal by the server doesn't", async () => {
  const answering = (status, data, headers) => clients(() => ({ status, data, headers }));
  for (const status of [502, 504]) {
    const gateway = answering(status, "<html>Bad gateway</html>");
    const change = await gateway.post("contest/save", {});
    assert.match(gateway.said(change), UNCONFIRMED);
    assert.equal(change.requestErrorStatus, status);
    assert.equal(change.requestUnconfirmed, true);
    await assert.rejects(gateway.extensionApi("team/save", {}), { message: UNCONFIRMED });
    const read = await gateway.post("contest/detail", {});
    assert.deepEqual(plain(gateway.said(read)), { id: `common.request_error.${status}` });
  }
  const refused = answering(504, { error: "PROVIDER_TIMEOUT", requestId: SERVER_ID });
  const result = await refused.post("contest/save", {});
  assert.equal(result.requestUnconfirmed, undefined);
  assert.equal(result.requestErrorCode, "PROVIDER_TIMEOUT");
  // Nothing was started
  const busy = answering(503, "<html>Service unavailable</html>");
  assert.equal((await busy.post("contest/save", {})).requestUnconfirmed, undefined);
});

test("an answer that isn't the API's is an error instead of a crash, and an empty one is a success", async () => {
  const portal = clients(() => ({ status: 200, data: "<html>Sign in to this Wi-Fi</html>" }));
  assert.match(portal.said(await portal.post("problem/getProblem", {})), /^The server's answer couldn't be read\./);
  assert.match(portal.said(await portal.post("contest/save", {})), UNCONFIRMED);
  await assert.rejects(portal.extensionApi("hack/list", {}), { message: /couldn't be read/ });
  await assert.rejects(portal.aiCall("jobs"), { message: /couldn't be read/ });

  const empty = clients(() => ({ status: 201, data: "" }));
  assert.deepEqual(plain(await empty.post("contest/save", {})), { response: {} });
  assert.deepEqual(plain(await empty.extensionApi("team/leave", {})), {});
});

test("each request has an ID that the server can take over, and the server's own ID wins", async () => {
  const page = clients(() => "silent", { ids: () => OPERATION });
  const result = page.post("problem/getProblem", {}, { timeoutMs: 1 });
  assert.match(page.said(await result), new RegExp(`error ID: ${OPERATION}$`));
  assert.equal(page.requests[0].config.headers["X-Request-Id"], OPERATION);
  assert.equal(page.logs[0][2].requestId, OPERATION);

  const failing = clients(() => ({ status: 500, data: { error: "INTERNAL_ERROR", requestId: SERVER_ID } }), {
    ids: () => OPERATION
  });
  const error = await failing.post("problem/getProblem", {});
  assert.equal(error.requestId, SERVER_ID);
  assert.match(error.requestFailure, new RegExp(`^Server error\\. .*error ID: ${SERVER_ID}$`));
  await assert.rejects(failing.extensionApi("hack/get", {}), { message: new RegExp(SERVER_ID) });

  // Another origin gets no header that a preflight would have to allow
  const remote = clients(() => ({ status: 200, data: {} }), {
    window: { apiEndpoint: "https://api.example/" },
    location: { origin: "https://oj.example" }
  });
  await remote.post("problem/getProblem", {});
  assert.equal("X-Request-Id" in remote.requests[0].config.headers, false);
});

/** Everything a value holds, whatever way it could be shown or logged, including what its functions return */
const everything = value =>
  inspect(value, { depth: null, showHidden: true, maxArrayLength: null, maxStringLength: null });

test("nothing that was sent or answered reaches a message, an error object or the console", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const secret = "marker";
  // What the HTTP client's errors hold: the whole request with its headers and body, and the answer
  const clientError = (config, extra) =>
    Object.assign(new Error(`Request to /${secret}-url failed`), {
      code: "ERR_NETWORK",
      config,
      request: { responseURL: `https://storage.example/file?X-Amz-Signature=${secret}-signature` },
      response: { status: 0, data: `${secret}-answer`, headers: { "set-cookie": `${secret}-cookie` } },
      ...extra
    });
  const failures = {
    "a lost connection": ({ config }) => {
      throw clientError(config);
    },
    "a silent server": () => "silent",
    "a gateway's page": () => ({ status: 502, statusText: `${secret}-status`, data: `<html>${secret}-page</html>` }),
    "a portal's page": () => ({ status: 200, data: `<html>${secret}-page</html>` }),
    "a crash": () => ({
      status: 500,
      headers: { "x-request-id": SERVER_ID, "set-cookie": `${secret}-cookie` },
      data: { error: "INTERNAL_ERROR", requestId: SERVER_ID, message: `${secret}-message`, stack: `${secret}-stack` }
    }),
    "a refused form": () => ({
      status: 400,
      data: { statusCode: 400, error: `Bad ${secret}`, message: [`code must not contain ${secret}-value`] }
    }),
    "an unknown refusal": () => ({ status: 418, statusText: `${secret}-status`, data: { error: `${secret}-error` } })
  };
  const body = { statement: `${secret}-body`, password: `${secret}-password` };
  for (const [name, answer] of Object.entries(failures)) {
    const page = clients(answer, {
      token: `${secret}-session`,
      proofOfWork: {
        solveProofOfWork: async () => ({ id: `${secret}-work`, nonce: 1, response: `${secret}-response` })
      }
    });
    const results = [];
    const caught = promise =>
      promise.then(
        value => results.push(value),
        error => results.push(error)
      );
    const captcha = {
      action: "login",
      acquireToken: async () => ({
        status: "success",
        result: { token: `${secret}-captcha` },
        consume() {}
      })
    };
    const calls = [
      caught(page.post("contest/save", body)),
      caught(page.post("problem/getProblem", body)),
      caught(page.get("group/getGroupList", { key: `${secret}-query` })),
      caught(page.api.createPostApi("auth/login", { captchaAction: "login" })(body, captcha)),
      caught(page.extensionApi("team/save", body)),
      caught(page.extensionApi("hack/get", body)),
      caught(page.aiCall("saveConfiguration", body)),
      caught(page.aiCall("start", body)),
      caught(page.aiCall("jobs", body))
    ];
    await settle();
    t.mock.timers.tick(60 * MINUTE);
    await settle();
    await Promise.all(calls);
    assert.equal(results.length, 9, name);
    const sent = everything(page.requests);
    for (const part of ["session", "body", "password", "query", "captcha"])
      assert.ok(sent.includes(`${secret}-${part}`), `${name}: the ${part} was sent`);
    for (const result of results) {
      const text = typeof result.requestError === "function" ? result.requestError() : result.requestError;
      assert.ok(result.message || text, `${name} is explained`);
      assert.doesNotMatch(everything([result, text, result.message, result.stack]), new RegExp(secret), name);
    }
    assert.ok(page.logs.length > 0, `${name} is on record`);
    assert.doesNotMatch(everything(page.logs), new RegExp(secret), name);
  }
});

test("a file that couldn't be uploaded is explained without its signed address", async () => {
  const secret = "marker";
  const failing = extra => {
    const page = clients(() => ({
      status: 201,
      data: {
        signedUploadRequest: { method: "PUT", url: `https://storage.example/file?signature=${secret}`, uuid: "u" }
      }
    }));
    page.modules.axios.default.put = async (url, file, config) => {
      throw Object.assign(new Error(`${secret} failed`), { config: { url, ...config }, ...extra });
    };
    page.modules.axios.default.isCancel = () => false;
    page.modules.axios.default.CancelToken = { source: () => ({ token: {}, cancel() {} }) };
    return page
      .callApiWithFileUpload({
        api: page.api.createPostApi("problem/addProblemFile", {}),
        request: { problemId: 1 },
        file: new File(["x"], "x.zip"),
        uploadAttempts: 1
      })
      .then(result => ({ ...result, logs: page.logs }));
  };
  for (const [extra, message] of [
    [{ code: "ERR_NETWORK" }, "The connection was lost during the upload. Please try again."],
    [{ code: "ETIMEDOUT" }, "The upload timed out. Check your connection and try again."],
    [
      { code: "ERR_BAD_REQUEST", response: { status: 403, data: `<Error>${secret}</Error>` } },
      "The storage server refused the file (HTTP 403)."
    ]
  ]) {
    const result = await failing(extra);
    assert.equal(result.uploadError.text, message);
    assert.equal(result.uploadError.code, extra.code);
    assert.doesNotMatch(everything(result), new RegExp(secret));
  }
});

test("the console gets one short line per kind of failure and minute", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  let status = 503;
  const page = clients(() => ({
    status,
    headers: { "x-request-id": SERVER_ID },
    data: { error: "SESSION_STORE_UNAVAILABLE", message: "x".repeat(100000) }
  }));
  for (let poll = 0; poll < 100; poll++) await page.post("contest/ranklist", { id: 1 });
  assert.equal(page.logs.length, 1);
  assert.deepEqual(plain(page.logs[0]), [
    "warn",
    "API request failed:",
    { route: "contest/ranklist", outcome: 503, code: "SESSION_STORE_UNAVAILABLE", requestId: SERVER_ID, elapsedMs: 0 }
  ]);
  status = 500;
  await page.post("contest/ranklist", { id: 1 });
  assert.equal(page.logs.length, 2, "another kind of failure is another line");
  t.mock.timers.tick(MINUTE);
  await page.post("contest/ranklist", { id: 1 });
  assert.equal(page.logs.length, 3);
  assert.ok(page.logs.every(line => JSON.stringify(line).length < 300));
});

test("a failed search or a job's page tells the console the route, not what was searched for or which job", async () => {
  const page = clients(() => ({ status: 503, data: "<html>" }));
  await page.extensionApi("team/list?mine=1&query=" + encodeURIComponent("private words")).catch(() => {});
  await page.extensionApi(`ai/v2/jobs/${OPERATION}/retry`).catch(() => {});
  const routes = page.logs.map(([, , failure]) => failure.route);
  assert.deepEqual(routes, ["team/list", "ai/v2/jobs/{id}/retry"]);
  assert.ok(!inspect(page.logs, { depth: 9 }).includes("private"));
});

test("a creation that was first sent a month ago isn't sent again unasked", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const page = clients(() => ({ status: 200, data: { teamId: 1 } }));
  page.appState.currentUser = { id: 5 };
  const { OperationKeys } = page.modules["@/utils/operationKey"];
  const keys = new OperationKeys();
  const team = { name: "A team" };
  const body = () => ({ ...team, ...keys.of(team) });
  assert.deepEqual(plain(await page.extensionApi("team/create", body())), { teamId: 1 });
  t.mock.timers.setTime(1_000_000 + 30 * 24 * 60 * MINUTE);
  await assert.rejects(page.extensionApi("team/create", body()), { message: /Check whether it was created/ });
  assert.equal(page.requests.length, 1);
  assert.deepEqual(plain(await page.extensionApi("team/create", body())), { teamId: 1 });
  assert.notEqual(page.requests[1].body.operationId, page.requests[0].body.operationId);
});
