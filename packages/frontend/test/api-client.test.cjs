// The shared API client (src/api.ts): a sensitive change refused for want of a recent password is confirmed in the
// dialog and sent once more; an ended session is forgotten; server errors quote the server's error ID; the session
// travels in the Authorization header, or in the HttpOnly cookie on the API's own origin.
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { apiClients } = require("./helpers/transport.cjs");

// Objects made inside the VM have its prototypes; compare their JSON.
const plain = value => JSON.parse(JSON.stringify(value));

function client(respond, { token = "key", window = { apiEndpoint: "/" }, location } = {}) {
  const appState = { token, locale: "en_US" };
  const requests = [];
  const axios = async (url, config) => {
    requests.push({ url, config });
    return await respond(requests.length, config);
  };
  const { api, modules } = apiClients({ axios, appState, window, location });
  return { api, appState, requests, reauthentication: modules["@/utils/reauthentication"] };
}

const refused = { status: 200, data: { error: "REAUTHENTICATION_REQUIRED" }, headers: {} };

test("a refused sensitive change asks for the password once and is sent again only after confirmation", async () => {
  const { api, requests, reauthentication } = client(count =>
    count === 1 ? refused : { status: 200, data: {}, headers: {} }
  );
  let asked = 0;
  reauthentication.setReauthenticationHandler(async () => {
    asked++;
    return true;
  });
  const save = api.createPostApi("user/setUserPrivileges", {});
  assert.deepEqual(plain(await save({ userId: 2, privileges: [] })), { response: {} });
  assert.equal(asked, 1);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].config.data, requests[0].config.data);
});

test("cancelling the dialog returns the refusal, and a refusal after confirming isn't repeated again", async () => {
  const cancelled = client(() => refused);
  cancelled.reauthentication.setReauthenticationHandler(async () => false);
  const save = cancelled.api.createPostApi("judgeClient/addJudgeClient", {});
  assert.deepEqual(plain((await save({ name: "x" })).response), { error: "REAUTHENTICATION_REQUIRED" });
  assert.equal(cancelled.requests.length, 1);

  const stubborn = client(() => refused);
  stubborn.reauthentication.setReauthenticationHandler(async () => true);
  await stubborn.api.createPostApi("judgeClient/addJudgeClient", {})({ name: "x" });
  assert.equal(stubborn.requests.length, 2);

  // Routes that answer with HTTP 403 are confirmed the same way.
  const forbidden = client(count =>
    count === 1
      ? { status: 403, data: { error: "REAUTHENTICATION_REQUIRED" }, headers: {} }
      : { status: 201, data: { paused: true }, headers: {} }
  );
  forbidden.reauthentication.setReauthenticationHandler(async () => true);
  assert.deepEqual(plain(await forbidden.api.createPostApi("site-management/updateAiPolicy", {})({})), {
    response: { paused: true }
  });
});

test("without a dialog (no page mounted it), the refusal is reported as is", async () => {
  const { api, requests } = client(() => ({
    status: 403,
    data: { error: "REAUTHENTICATION_REQUIRED" },
    headers: {}
  }));
  const result = await api.createPostApi("access/set", {})({});
  assert.equal(requests.length, 1);
  assert.equal(result.requestErrorCode, "REAUTHENTICATION_REQUIRED");
  assert.deepEqual(plain(result.requestError), { id: "common.request_error.reauthentication_required" });
});

test("server errors carry the server's error ID; an ended session is forgotten", async () => {
  const id = "6f1c2a4e-8d3b-4c5a-9e7f-0a1b2c3d4e5f";
  const { api, appState } = client(() => ({
    status: 500,
    data: { error: "INTERNAL_ERROR", requestId: id },
    headers: { "x-request-id": id, "x-session-ended": "1" }
  }));
  const result = await api.createGetApi("homepage/getHomepage")();
  assert.equal(result.requestId, id);
  assert.deepEqual(plain(result.requestError), { id: "common.request_error.server_error_with_id", parameters: { id } });
  assert.equal(appState.token, "");
  assert.equal(appState.sessionEnded, true);
});

test("the session travels in the Authorization header, or in the cookie that the page can't read", async () => {
  const headers = async (token, window, location) => {
    const { api, requests } = client(() => ({ status: 200, data: {}, headers: {} }), { token, window, location });
    await api.createGetApi("homepage/getHomepage")();
    // On the API's origin the request also names itself
    const { "X-Request-Id": id, ...headers } = plain(requests[0].config.headers);
    assert.equal(/^[0-9a-f-]{36}$/.test(id ?? ""), "X-Session-Mode" in headers);
    return headers;
  };
  const json = { "Content-Type": "application/json" };
  // On the API's origin the page says it keeps its session in the cookie; a marker never goes in a header
  assert.deepEqual(await headers("cookie:9"), { ...json, "X-Session-Mode": "cookie" });
  assert.deepEqual(await headers(""), { ...json, "X-Session-Mode": "cookie" });
  assert.deepEqual(await headers("key"), { ...json, Authorization: "Bearer key", "X-Session-Mode": "cookie" });
  const page = { origin: "https://oj.example" };
  assert.deepEqual(await headers("cookie:9", { apiEndpoint: "https://oj.example/" }, page), {
    ...json,
    "X-Session-Mode": "cookie"
  });
  // Another origin (the cross-origin proxy) gets the token, and no header a preflight would have to allow
  assert.deepEqual(await headers("key", { apiEndpoint: "https://api.example/" }, page), {
    ...json,
    Authorization: "Bearer key"
  });
  assert.deepEqual(await headers("key", { apiEndpoint: "//api.example/" }, page), { ...json, Authorization: "Bearer key" });
});

test("an ended cookie session is forgotten like a token", async () => {
  const { api, appState } = client(() => ({ status: 200, data: {}, headers: { "x-session-ended": "1" } }), {
    token: "cookie:9"
  });
  await api.createGetApi("homepage/getHomepage")();
  assert.equal(appState.token, "");
  assert.equal(appState.sessionEnded, true);
});
