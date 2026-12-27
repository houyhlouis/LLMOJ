// The real transport of the API clients (src/utils/transport.ts) with the real session and password helpers, and the
// real clients on top of it, over a mocked HTTP client.
const { randomUUID } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const ts = require("typescript");
const uuid = require("uuid");

const src = path.join(__dirname, "../../src");

/** Runs a source file, with `modules` as the only things it can import */
function load(file, modules, globals = {}) {
  const module = { exports: {} };
  vm.runInNewContext(
    ts.transpileModule(fs.readFileSync(path.join(src, file), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }
    }).outputText,
    {
      ...globals,
      module,
      exports: module.exports,
      require: name => {
        if (name in modules) return modules[name];
        throw new Error(`Unexpected import ${name}`);
      }
    },
    { filename: path.join(src, file) }
  );
  return module.exports;
}

/**
 * `axios(url, config)` answers the requests. `logs` collects what is written to the console. `modules` are what the
 * clients import: "@/utils/transport", "@/utils/session", "@/utils/reauthentication" and "@/appState".
 */
function transportModules({ axios, appState, window = { apiEndpoint: "/" }, location, logs = [], ids = randomUUID }) {
  const write =
    level =>
    (...values) =>
      logs.push([level, ...values]);
  const globals = {
    AbortController,
    DOMException,
    Date,
    clearTimeout: timer => clearTimeout(timer),
    console: { log: write("log"), warn: write("warn"), error: write("error") },
    location,
    // Looked up at each call, so that a test can replace the timers
    setTimeout: (...values) => setTimeout(...values),
    window
  };
  const modules = {
    axios: { __esModule: true, default: axios },
    uuid: { v4: ids, v7: uuid.v7 },
    "@/appState": { appState }
  };
  modules["@/utils/session"] = load("utils/session.ts", modules, globals);
  modules["@/utils/reauthentication"] = load("utils/reauthentication.ts", modules, globals);
  modules["@/utils/operationKey"] = load("utils/operationKey.ts", modules, globals);
  modules["@/utils/transport"] = load("utils/transport.ts", modules, globals);
  return { modules, globals, logs };
}

class RouteError {
  constructor(message, options = { showBack: true }) {
    Object.assign(this, { message, options });
  }
}

/** The three API clients: `api` (src/api.ts), `extensionApi` and the AI pages' `aiCall` */
function apiClients(options) {
  const { modules, globals, logs } = transportModules(options);
  const api = load(
    "api.ts",
    {
      "./appState": modules["@/appState"],
      "./locales": { makeToBeLocalizedText: (id, parameters) => ({ id, parameters }) },
      "./utils/proofOfWork": options.proofOfWork || {},
      "./utils/reauthentication": modules["@/utils/reauthentication"],
      "./utils/transport": modules["@/utils/transport"],
      "./api-generated": {}
    },
    globals
  );
  const { extensionApi } = load("utils/extensionApi.ts", { ...modules, "@/AppRouter": { RouteError } }, globals);
  const upload = load("utils/callApiWithFileUpload.ts", { ...modules, "@/api": {} }, { ...globals, FormData });
  const { aiCall } = load("pages/ai/api.ts", { ...modules, "@/utils/callApiWithFileUpload": upload }, globals);
  return { api, extensionApi, aiCall, ...upload, modules, logs };
}

/**
 * What pages/ai/api.ts imports, for tests of the pages that use it: the real transport, with `answer(method, body)`
 * giving the AI API's answers.
 */
function aiModules(answer) {
  const { modules } = transportModules({
    axios: async (url, { data }) => ({
      status: 200,
      data: await answer(url.replace(/^.*api\/ai\//, ""), JSON.parse(data)),
      headers: {}
    }),
    appState: { locale: "en_US" }
  });
  return {
    "@/utils/transport": modules["@/utils/transport"],
    "@/utils/callApiWithFileUpload": { callApiWithFileUpload: async () => ({}) }
  };
}

module.exports = { transportModules, apiClients, aiModules, RouteError };
