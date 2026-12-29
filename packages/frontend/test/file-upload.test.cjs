// Run with: node --test packages/frontend/test/file-upload.test.cjs
// Transpile the actual browser utilities without loading the application's global state.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");
const ts = require("typescript");
const { transportModules } = require("./helpers/transport.cjs");

function load(relative, dependencies = {}, globals = {}) {
  const filename = path.join(__dirname, "../src", relative);
  const code = ts.transpileModule(fs.readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true }
  }).outputText;
  const module = { exports: {} };
  vm.runInNewContext(
    code,
    {
      module,
      exports: module.exports,
      require: name => {
        // The real transport and session helpers, sharing the test's app state.
        if (name === "@/utils/transport" && !(name in dependencies))
          return transportModules({
            axios: dependencies.axios,
            appState: { locale: "en_US" },
            ...dependencies["@/appState"],
            window: globals.window
          }).modules[name];
        if (name === "@/utils/operationKey") return { OperationKeys: class {} };
        if (!(name in dependencies)) throw new Error(`Unexpected runtime import: ${name}`);
        return dependencies[name];
      },
      setTimeout,
      clearTimeout,
      Blob,
      File,
      FormData,
      DOMException,
      AbortController,
      Math: Object.assign(Object.create(Math), { random: () => 0 }),
      ...globals
    },
    { filename }
  );
  return module.exports;
}
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
};
function mockAxios(handler = async () => ({ status: 204 })) {
  const requests = [];
  // API requests go through `axios(url, config)`, uploads through `axios.post` and `axios.put`.
  const axios = async (url, config) => {
    const { method, data } = config;
    const request = { method, url, body: data && JSON.parse(data), config };
    requests.push(request);
    return handler(request);
  };
  Object.assign(axios, {
    requests,
    isCancel: error => !!error?.__CANCEL__,
    CancelToken: {
      source: () => {
        const token = { cancelled: false };
        return {
          token,
          cancel: () => {
            token.cancelled = true;
          }
        };
      }
    }
  });
  for (const method of ["post", "put"])
    axios[method] = async (url, body, config) => {
      requests.push({ method, url, body, config });
      return handler({ method, url, body, config });
    };
  return axios;
}
function setup({ method = "POST", axios = mockAxios(), prepareUploadApi, globals = {}, ...extra } = {}) {
  const calls = [];
  const signed = {
    method,
    url: "/upload",
    uuid: "file-uuid",
    fileFieldName: "file",
    extraFormData: { policy: "test-policy" }
  };
  const api = async request => {
    calls.push(request);
    return { response: request.uploadInfo?.uuid ? { submissionId: 17 } : { signedUploadRequest: signed } };
  };
  const options = {
    api,
    request: { problemId: 1 },
    file: new File(["sample"], "sample.zip"),
    prepareUploadApi,
    ...extra
  };
  const { callApiWithFileUpload } = load("utils/callApiWithFileUpload.ts", { axios }, globals);
  return { calls, signed, axios, options, run: () => callApiWithFileUpload(options) };
}

test("legacy POST uploads keep form fields and call completion only after confirmed 204", async () => {
  const s = setup();
  const result = await s.run();
  assert.equal(result.response.submissionId, 17);
  assert.equal(s.calls.length, 2);
  assert.equal(s.calls[1].uploadInfo.uuid, "file-uuid");
  assert.equal(s.axios.requests[0].body.get("policy"), "test-policy");
  assert.equal(await s.axios.requests[0].body.get("file").text(), "sample");
  assert.equal(s.axios.requests[0].config.timeout, 0); // no new cap for existing large uploads
});

test("PUT and separate prepareUploadApi preserve existing submission flow", async () => {
  const s = setup({ method: "PUT", uploadTimeoutMs: 1234 });
  s.options.prepareUploadApi = async (request, file) => {
    assert.equal(request.problemId, 1);
    assert.equal(file.size, 6);
    return { response: { signedUploadRequest: s.signed } };
  };
  assert.equal((await s.run()).response.submissionId, 17);
  assert.equal(s.calls.length, 1);
  assert.equal(s.axios.requests[0].method, "put");
  assert.equal(s.axios.requests[0].body, s.options.file);
  assert.equal(s.axios.requests[0].config.timeout, 1234);
});

test("requests with no file still invoke their API once", async () => {
  const s = setup({
    file: null,
    api: async request => ({ response: { submissionId: request.uploadInfo === null ? 18 : 0 } })
  });
  assert.equal((await s.run()).response.submissionId, 18);
  assert.equal(s.axios.requests.length, 0);
});

for (const status of [0, 403, 500, undefined])
  test(`resolved upload status ${status} cannot invoke completion`, async () => {
    const s = setup({ axios: mockAxios(async () => ({ status })), uploadAttempts: 1 });
    assert.ok((await s.run()).uploadError);
    assert.equal(s.calls.length, 1);
  });

test("explicit upload timeout rejects without completing or retrying an AI upload", async () => {
  const s = setup({
    axios: mockAxios(async ({ config }) => {
      assert.equal(config.timeout, 120000);
      throw Object.assign(new Error("timeout"), { code: "ECONNABORTED" });
    }),
    uploadAttempts: 1,
    uploadTimeoutMs: 120000
  });
  assert.equal((await s.run()).uploadError.code, "ECONNABORTED");
  assert.equal(s.calls.length, 1);
  assert.equal(s.axios.requests.length, 1);
});

test("legacy transient upload failures can still retry", async () => {
  let attempts = 0;
  const s = setup({
    axios: mockAxios(async () => {
      if (++attempts === 1) throw new Error("temporary network failure");
      return { status: 200 };
    })
  });
  assert.equal((await s.run()).response.submissionId, 17);
  assert.equal(attempts, 2);
  assert.equal(s.calls.length, 2);
});

test("cancellation before preparation does not send any request", async () => {
  const controller = new AbortController();
  controller.abort();
  const s = setup({ signal: controller.signal });
  assert.equal((await s.run()).uploadCancelled, true);
  assert.equal(s.calls.length, 0);
  assert.equal(s.axios.requests.length, 0);
});

test("cancellation while preparing blocks the later upload", async () => {
  const controller = new AbortController(),
    pending = deferred();
  const s = setup({ signal: controller.signal, prepareUploadApi: () => pending.promise });
  const running = s.run();
  controller.abort();
  pending.resolve({ response: { signedUploadRequest: s.signed } });
  assert.equal((await running).uploadCancelled, true);
  assert.equal(s.axios.requests.length, 0);
  assert.equal(s.calls.length, 0);
});

test("unmount cancellation wins even if the adapter later resolves upload successfully", async () => {
  const controller = new AbortController(),
    pending = deferred(),
    started = deferred();
  const s = setup({
    signal: controller.signal,
    axios: mockAxios(async () => {
      started.resolve();
      return pending.promise;
    })
  });
  const running = s.run();
  await started.promise;
  controller.abort();
  pending.resolve({ status: 204 });
  assert.equal((await running).uploadCancelled, true);
  assert.equal(s.calls.length, 1);
  assert.equal(s.axios.requests[0].config.cancelToken.cancelled, true);
});

test("legacy onCancelAvailable works during a retry and prevents subsequent requests", async () => {
  let cancel;
  const s = setup({
    axios: mockAxios(async () => {
      throw new Error("offline");
    }),
    onCancelAvailable: value => {
      cancel = value;
    },
    onProgress: p => {
      if (p.status === "Retrying") cancel();
    }
  });
  assert.equal((await s.run()).uploadCancelled, true);
  assert.equal(s.axios.requests.length, 1);
  assert.equal(s.calls.length, 1);
});

test("preparation API cancellation is returned consistently", async () => {
  const controller = new AbortController();
  const s = setup({
    signal: controller.signal,
    prepareUploadApi: async () => {
      controller.abort();
      throw new DOMException("cancelled", "AbortError");
    }
  });
  assert.equal((await s.run()).uploadCancelled, true);
});

function readerFixture(behavior) {
  const instances = [];
  class Reader {
    result = null;
    error = null;
    constructor() {
      instances.push(this);
    }
    readAsText(file) {
      behavior(this, file, "text");
    }
    readAsDataURL(file) {
      behavior(this, file, "dataURL");
    }
    readAsArrayBuffer(file) {
      behavior(this, file, "arrayBuffer");
    }
    abort() {
      this.aborted = true;
      this.onabort?.();
    }
  }
  return { instances, ...load("utils/readBrowserFile.ts", {}, { FileReader: Reader }) };
}
test("file reader returns text, data URLs and owned ArrayBuffers", async () => {
  const values = { text: "# readable", dataURL: "data:image/png;base64,AA==", arrayBuffer: new ArrayBuffer(3) };
  const r = readerFixture((reader, file, format) => {
    reader.result = values[format];
    queueMicrotask(() => reader.onload());
  });
  for (const format of Object.keys(values)) assert.equal(await r.readBrowserFile(new Blob(), format), values[format]);
  assert.ok(r.instances.every(x => x.onload === null && x.onerror === null && x.onabort === null));
});
for (const event of ["error", "abort"])
  test(`unreadable file ${event} rejects instead of hanging`, async () => {
    const r = readerFixture(reader => queueMicrotask(() => reader[`on${event}`]()));
    await assert.rejects(r.readBrowserFile(new Blob(), "text"));
  });
test("file reading timeout aborts the reader and releases event handlers", async () => {
  const r = readerFixture(() => {});
  await assert.rejects(r.readBrowserFile(new Blob(), "arrayBuffer", { timeoutMs: 5 }), { name: "TimeoutError" });
  assert.equal(r.instances[0].aborted, true);
  assert.equal(r.instances[0].onload, null);
});
test("file reading cancellation on unmount aborts ongoing work", async () => {
  const r = readerFixture(() => {}),
    controller = new AbortController();
  const reading = r.readBrowserFile(new Blob(), "text", { signal: controller.signal });
  controller.abort();
  await assert.rejects(reading, { name: "AbortError" });
  assert.equal(r.instances[0].aborted, true);
});

test("AI attachment requires both a signed upload and token before it can succeed", async () => {
  const axios = mockAxios(async () => ({ status: 201, data: { attachmentToken: "fixture-token" } }));
  const upload = load("utils/callApiWithFileUpload.ts", { axios });
  const api = load(
    "pages/ai/api.ts",
    { axios, "@/utils/callApiWithFileUpload": upload, "@/appState": { appState: { locale: "en_US", token: null } } },
    { window: { apiEndpoint: "/" } }
  );
  await assert.rejects(
    api.uploadAiAttachment(new File(["zip"], "case.zip"), () => {}),
    /preparation failed/
  );
  assert.equal(axios.requests.length, 1);
});
test("AI requests honor an already aborted signal without sending a request", async () => {
  const axios = mockAxios(),
    controller = new AbortController();
  controller.abort();
  const api = load(
    "pages/ai/api.ts",
    { axios, "@/utils/callApiWithFileUpload": {}, "@/appState": { appState: { locale: "en_US", token: null } } },
    { window: { apiEndpoint: "/" } }
  );
  await assert.rejects(api.aiCall("start", {}, { signal: controller.signal }), { name: "AbortError" });
  assert.equal(axios.requests.length, 0);
});

test("late failed-upload progress cannot replace Retrying, and retry delay is cancellable", async () => {
  let cancel;
  const states = [];
  const s = setup({
    axios: mockAxios(async ({ config }) => {
      config.onUploadProgress({ loaded: 100, total: 100 });
      throw new Error("network failed after sending body");
    }),
    globals: { Math: Object.assign(Object.create(Math), { random: () => 1 }) },
    onCancelAvailable: value => {
      cancel = value;
    },
    onProgress: p => {
      states.push(p.status);
      if (p.status === "Retrying") setTimeout(() => cancel(), 5);
    }
  });
  assert.equal((await s.run()).uploadCancelled, true);
  assert.deepEqual(states, ["Requesting", "Retrying"]);
  assert.equal(s.axios.requests.length, 1);
});

test("cancelling from preparation progress stops the first API request", async () => {
  let cancel;
  const s = setup({
    onCancelAvailable: value => {
      cancel = value;
    },
    onProgress: () => cancel()
  });
  assert.equal((await s.run()).uploadCancelled, true);
  assert.equal(s.calls.length, 0);
});

test("AI attachment applies bounded requests and returns a token only after confirmed upload", async () => {
  const controller = new AbortController();
  const axios = mockAxios(async ({ url, config }) => {
    if (url.endsWith("prepareAttachment")) {
      assert.equal(config.signal.aborted, false);
      return {
        status: 201,
        data: {
          attachmentToken: "fixture-token",
          signedUploadRequest: {
            method: "POST",
            url: "/upload",
            uuid: "fixture-uuid",
            fileFieldName: "file",
            extraFormData: {}
          }
        }
      };
    }
    assert.equal(config.timeout, 120000);
    return { status: 204 };
  });
  const upload = load("utils/callApiWithFileUpload.ts", { axios });
  const api = load(
    "pages/ai/api.ts",
    { axios, "@/utils/callApiWithFileUpload": upload, "@/appState": { appState: { locale: "en_US", token: null } } },
    { window: { apiEndpoint: "/" } }
  );
  assert.equal(
    await api.uploadAiAttachment(new File(["zip"], "case.zip"), () => {}, controller.signal),
    "fixture-token"
  );
  assert.equal(axios.requests.length, 2);
});

test("preparing an AI attachment is given up after 30 seconds, and when its page is left", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const hangs = () =>
    mockAxios(
      ({ config }) =>
        new Promise((_resolve, reject) => config.signal.addEventListener("abort", () => reject(new Error("canceled"))))
    );
  const upload = (axios, signal) =>
    load(
      "pages/ai/api.ts",
      {
        axios,
        "@/utils/callApiWithFileUpload": load("utils/callApiWithFileUpload.ts", { axios }),
        "@/appState": { appState: { locale: "en_US", token: null } }
      },
      { window: { apiEndpoint: "/" } }
    ).uploadAiAttachment(new File(["zip"], "case.zip"), () => {}, signal);

  const silent = hangs();
  let failure;
  const waiting = upload(silent).catch(error => (failure = error));
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(29999);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(failure, undefined);
  t.mock.timers.tick(1);
  await waiting;
  assert.match(failure.message, /took too long to answer/);

  const left = hangs();
  const controller = new AbortController();
  const cancelled = assert.rejects(upload(left, controller.signal), { name: "AbortError" });
  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  await cancelled;
  assert.equal(left.requests[0].config.signal.aborted, true, "the browser gives the request up too");
  assert.equal(left.requests.length, 1);
});

test("AI server errors quote the server's error ID, and an ended session is forgotten", async () => {
  const id = "0f8fad5b-d9cb-469f-a165-70867728950e";
  const appState = { locale: "en_US", token: "stale" };
  const axios = mockAxios(async () => ({
    status: 500,
    data: { error: "INTERNAL_ERROR", requestId: id },
    headers: { "x-request-id": id, "x-session-ended": "1" }
  }));
  const api = load(
    "pages/ai/api.ts",
    { axios, "@/utils/callApiWithFileUpload": {}, "@/appState": { appState } },
    { window: { apiEndpoint: "/" } }
  );
  await assert.rejects(api.aiCall("jobs", {}), error => error.message.includes(`(HTTP 500, error ID ${id})`));
  assert.equal(axios.requests[0].config.headers.Authorization, "Bearer stale");
  assert.equal(appState.token, "");
  assert.equal(appState.sessionEnded, true);
  // A sign-in completed while the request was out is kept.
  appState.token = "fresh";
  appState.sessionEnded = false;
  const later = load(
    "pages/ai/api.ts",
    {
      axios: mockAxios(async () => ({ status: 200, data: {}, headers: { "x-session-ended": "1" } })),
      "@/utils/callApiWithFileUpload": {},
      "@/appState": { appState }
    },
    { window: { apiEndpoint: "/" } }
  );
  const request = later.aiCall("jobs", {});
  appState.token = "newer";
  await request;
  assert.equal(appState.token, "newer");
  assert.equal(appState.sessionEnded, false);
});

test("tutorial fact errors are localized without rendering arbitrary backend detail", () => {
  const appState = { locale: "en_US", token: null };
  const api = load("pages/ai/api.ts", {
    axios: mockAxios(),
    "@/utils/callApiWithFileUpload": {},
    "@/appState": { appState }
  });
  assert.match(api.aiError("INVALID_AI_TUTORIAL: UNSUPPORTED_NO_PARTIAL_SCORE_CLAIM"), /partial scoring/);
  assert.match(api.aiError("INVALID_AI_TUTORIAL: UNVERIFIED_SOURCE_PROVENANCE_CLAIM"), /original source/);
  assert.match(api.aiError("INVALID_AI_TUTORIAL: must-not-render-provider-text"), /format or factual/);
  assert.doesNotMatch(api.aiError("INVALID_AI_TUTORIAL: must-not-render-provider-text"), /must-not-render/);
  appState.locale = "zh_CN";
  assert.match(api.aiError("INVALID_AI_TUTORIAL: UNSUPPORTED_NO_PARTIAL_SCORE_CLAIM"), /部分分/);
  assert.match(api.aiError("INVALID_AI_TUTORIAL: UNVERIFIED_SOURCE_PROVENANCE_CLAIM"), /原题来源/);
  assert.match(api.actionName("repair-make"), /修复/);
});

test("every error that an AI job can end with has a text of its own in both languages", () => {
  const appState = { locale: "en_US", token: null };
  const api = load("pages/ai/api.ts", {
    axios: mockAxios(),
    "@/utils/callApiWithFileUpload": {},
    "@/appState": { appState }
  });
  const server = fs.readFileSync(path.join(__dirname, "../../../apps/backend/src/ai/ai-error-code.ts"), "utf8");
  // Shown by the pages for test data files and problem packages, before a job exists (authoring.ts, urlImport.ts), or no
  // longer used
  const elsewhere =
    /ZIP|^URL_|^(?:INVALID_PACKAGE|INVALID_HIDDEN_SAMPLES|AI_SCOPE_CONFIRMATION_REQUIRED|SAMPLE_MISMATCH|UNCLASSIFIED_ERROR)$/;
  const codes = [...server.matchAll(/"([A-Z][A-Z0-9_]+)"/g)].map(([, code]) => code).filter(c => !elsewhere.test(c));
  assert.ok(codes.length > 140);
  for (const locale of ["en_US", "zh_CN"]) {
    appState.locale = locale;
    const unknown = api.aiError("NOT_A_CODE");
    assert.deepEqual(
      codes.filter(
        code => api.aiError(code) === unknown || /[\u4e00-\u9fff]/.test(api.aiError(code)) !== (locale === "zh_CN")
      ),
      [],
      locale
    );
  }
});

// Review Part IV, W01: a rejected testing plan says how many fields broke the rules and that no program ran; the fields
// themselves are listed with the job (AiPlanIssues), never the provider's text in the message
test("a rejected testing plan is reported as invalid fields, not as an incomplete answer", () => {
  const appState = { locale: "en_US", token: null };
  const api = load("pages/ai/api.ts", {
    axios: mockAxios(),
    "@/utils/callApiWithFileUpload": {},
    "@/appState": { appState }
  });
  const error =
    "INVALID_AI_QUALITY_PLAN: 2 invalid fields: targets[1].reason maxLength 2000, got 2438; version required 1";
  assert.equal(
    api.aiError(error),
    "The testing plan has 2 invalid fields, so it was rejected. No programs have run. Retrying asks for a new plan."
  );
  assert.match(api.aiError("INVALID_AI_QUALITY_PLAN: 1 invalid field: version required 1"), /has 1 invalid field,/);
  assert.doesNotMatch(api.aiError(error), /incomplete|targets\[1\]/);
  assert.match(api.aiError("INVALID_AI_QUALITY_PLAN"), /breaks the plan's rules/);
  appState.locale = "zh_CN";
  assert.match(api.aiError(error), /测试方案有 2 处不符合规则/);
});

function teamUploadFixture({ size = 10 * 1024 ** 3, failPart, abortAfterPart } = {}) {
  const calls = [],
    chunks = [],
    controller = new AbortController();
  const partSize = 32 * 1024 ** 2;
  const session = { uuid: "team-session", size, partSize, partCount: size > partSize ? Math.ceil(size / partSize) : 0 };
  const file = { name: "large.bin", size, slice: (start, end) => ({ size: end - start }) };
  const request = async (action, body) => {
    calls.push({ action, body });
    if (action === "prepareFileUpload")
      return { uploadSession: session, signedUploadRequest: session.partCount ? undefined : { uuid: session.uuid } };
    if (action === "prepareFileUploadPart") {
      if (body.part === failPart) throw new Error("Part signing denied");
      return { signedUploadRequest: { uuid: "chunk-" + body.part } };
    }
    if (action === "uploadFile") return { fileId: 42 };
    if (action === "cancelFileUpload") return {};
    throw new Error("Unexpected action");
  };
  const upload = async options => {
    await options.prepareUploadApi({}, options.file);
    chunks.push(options.file.size);
    options.onProgress({ status: "Uploading", progress: 1 });
    if (chunks.length === abortAfterPart) {
      controller.abort();
      return { uploadCancelled: true };
    }
    return options.api({});
  };
  const { uploadTeamFile } = load("utils/uploadTeamFile.ts", {
    "./callApiWithFileUpload": { callApiWithFileUpload: upload }
  });
  return {
    calls,
    chunks,
    controller,
    run: () => uploadTeamFile({ teamId: 7, file, request, signal: controller.signal })
  };
}

test("a complete 10 GiB team file is sliced into bounded chunks without reading the whole file", async () => {
  const fixture = teamUploadFixture();
  assert.equal((await fixture.run()).fileId, 42);
  assert.equal(fixture.chunks.length, 320);
  assert.equal(Math.max(...fixture.chunks), 32 * 1024 ** 2);
  assert.equal(
    fixture.chunks.reduce((sum, size) => sum + size, 0),
    10 * 1024 ** 3
  );
  assert.equal(fixture.calls.filter(call => call.action === "uploadFile").length, 1);
  assert.equal(fixture.calls.filter(call => call.action === "cancelFileUpload").length, 0);
  const final = fixture.calls.find(call => call.action === "uploadFile");
  assert.equal(final.body.uploadInfo.uuid, "team-session");
  assert.equal(final.body.uploadInfo.size, 10 * 1024 ** 3);
});

test("cancelled and failed team chunks release their reservation and never finalize a partial file", async () => {
  for (const options of [{ abortAfterPart: 1 }, { failPart: 2 }]) {
    const fixture = teamUploadFixture(options);
    await assert.rejects(fixture.run());
    assert.equal(fixture.calls.filter(call => call.action === "uploadFile").length, 0);
    assert.equal(fixture.calls.filter(call => call.action === "cancelFileUpload").length, 1);
  }
});

test("small and empty team files keep a single bounded POST request and reserve their final UUID", async () => {
  for (const size of [0, 17]) {
    const fixture = teamUploadFixture({ size });
    assert.equal((await fixture.run()).fileId, 42);
    assert.deepEqual(fixture.chunks, [size]);
    assert.equal(fixture.calls.filter(call => call.action === "prepareFileUploadPart").length, 0);
  }
});

test("an interrupted archive resumes at the first missing part and applies the inspected digest", async () => {
  const calls = [],
    transfers = [];
  const session = { uuid: "local-session", size: 8, partSize: 3, partCount: 3 };
  const h = load("pages/problem/files/testDataArchive.ts", {
    "@/api": {
      createPostApi: (route, options) => async body => {
        calls.push({ route, options, body });
        const action = route.split("/").at(-1);
        const responses = {
          prepare: { uploadSession: session },
          part: { signedUploadRequest: {} },
          complete: {},
          status: { state: "uploading", uploadedParts: [1, 3] },
          inspectTestDataZip: { plan: { id: "plan", report: { digest: "reviewed" } } },
          applyTestDataZip: {},
          discardTestDataZip: {}
        };
        return { response: responses[action] };
      }
    },
    "@/utils/callApiWithFileUpload": {
      callApiWithFileUpload: async opts => {
        assert((await opts.prepareUploadApi()).response.signedUploadRequest);
        transfers.push(await opts.file.text());
        return opts.api();
      }
    }
  });
  const file = new File(["abcdefgh"], "test.zip");
  await h.uploadTestDataArchive({ problemId: 13, file });
  assert.deepEqual(transfers, ["abc", "def", "gh"]);
  assert.equal(calls[0].options.proofOfWorkAction, "add_problem_file");
  calls.length = transfers.length = 0;
  const uuid = await h.uploadTestDataArchive({ problemId: 13, file, previous: session });
  assert.deepEqual(transfers, ["def"]);
  assert.deepEqual(
    calls.map(c => c.route.split("/").at(-1)),
    ["status", "part", "complete"]
  );
  assert.equal(calls[1].body.part, 2);
  const plan = await h.inspectTestDataZip(13, uuid, true);
  await h.applyTestDataZip(13, plan, [{ input: "test.in", output: "test.ans" }]);
  await h.discardTestDataZip(13, plan.id);
  assert.deepEqual(JSON.parse(JSON.stringify(calls.slice(-3).map(c => c.body))), [
    { problemId: 13, uploadSessionId: uuid, replaceExisting: true },
    { problemId: 13, planId: plan.id, digest: "reviewed", choices: [{ input: "test.in", output: "test.ans" }] },
    { problemId: 13, planId: plan.id }
  ]);
});
