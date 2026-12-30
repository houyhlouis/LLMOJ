// Shared hook harness: real component handlers, mocked DOM widgets and network calls.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { randomUUID } = require("node:crypto");
const ts = require("typescript");
const uuid = require("uuid");
const src = path.join(__dirname, "../../src");

function frontendCatalog() {
  const module = { exports: {} };
  vm.runInNewContext(
    ts.transpileModule(fs.readFileSync(path.join(src, "pages/access/permissionCatalog.ts"), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS }
    }).outputText,
    { module, exports: module.exports }
  );
  return module.exports.permissionCatalog;
}

function componentHarness(file, options = {}) {
  const slots = [],
    effects = [],
    timers = [],
    calls = [],
    toasts = [],
    announcements = [],
    confirmations = [];
  const state = {
    currentUser: options.admin ? { isAdmin: true } : options.user ? { isAdmin: false } : null,
    currentUserPrivileges: [...(options.siteAccess === false ? [] : ["ViewSite"]), ...(options.privileges || [])],
    currentUserHasPrivilege(privilege) {
      return !!this.currentUser && (this.currentUser.isAdmin || this.currentUserPrivileges.includes(privilege));
    },
    locale: "en_US",
    token: "",
    serverPreference: { security: { registrationMode: options.mode || "open" } },
    enterNewPage() {}
  };
  let cursor = 0,
    dirty = false,
    tree,
    component,
    observedComponent;
  function useState(initial) {
    const index = cursor++;
    if (!(index in slots)) slots[index] = typeof initial === "function" ? initial() : initial;
    return [
      slots[index],
      value => {
        slots[index] = typeof value === "function" ? value(slots[index]) : value;
        dirty = true;
      }
    ];
  }
  const React = {
    // Class components (error boundaries) appear in the tree by their class; what they'd show is their children
    Component: class {
      constructor(props) {
        this.props = props;
      }
    },
    createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
    Fragment: "Fragment",
    useState,
    useRef(initial) {
      const index = cursor++;
      return (slots[index] ||= { current: initial });
    },
    useCallback: callback => callback,
    useMemo: compute => compute(),
    // Function components only: refs and memoization don't matter here
    forwardRef: render => render,
    memo: component => component,
    useEffect(callback, dependencies) {
      const index = cursor++,
        previous = slots[index];
      if (!previous || dependencies.some((x, i) => x !== previous.dependencies[i])) {
        effects.push(() => {
          previous?.cleanup?.();
          slots[index] = { dependencies, cleanup: callback() };
        });
      }
    }
  };
  const widgets = {};
  for (const name of [
    "Accordion",
    "Grid",
    "Header",
    "Checkbox",
    "Segment",
    "Message",
    "Input",
    "Button",
    "Form",
    "Grid",
    "Icon",
    "Ref",
    "Dropdown",
    "Label",
    "Loader",
    "Menu",
    "Modal",
    "Pagination",
    "Placeholder",
    "Popup",
    "Table"
  ]) {
    // Stable nested widget identities make assertions independent of CSS / markup.
    const nested = new Proxy(
      { name },
      { get: (obj, key) => obj[key] || (obj[key] = { name: `${name}.${String(key)}` }) }
    );
    widgets[name] = nested;
  }
  const api = {
    auth: new Proxy(
      {},
      {
        get: (_, name) => async body => {
          calls.push({ name, body });
          return options.api?.(name, body) || { response: {} };
        }
      }
    )
  };
  api.user = api.auth;
  api.judgeClient = api.auth;
  api.problem = api.auth;
  api.submission = api.auth;
  for (const name of ["createGetApi", "createPostApi"]) {
    api[name] = endpoint => async body => {
      calls.push({ name: endpoint, body });
      return options.api?.(endpoint, body) || { response: {} };
    };
  }

  const localize = id => id;
  const deps = {
    react: React,
    "semantic-ui-react": widgets,
    "mobx-react": { observer: value => (observedComponent = value) },
    navi: { route: value => value },
    uuid: { v4: () => randomUUID(), v7: uuid.v7 },
    "react-navi": { useCurrentRoute: () => ({ url: { query: {} } }) },
    "@/AppRouter": { defineRoute: value => value, RouteError: Error },
    "@/appState": { appState: state },
    "@/locales": { makeToBeLocalizedText: value => value },
    "@/pages/access/permissionCatalog": { permissionCatalog: frontendCatalog() },
    "@/api": api,
    "@/utils/hooks": {
      useLocalizer: () => options.localize || localize,
      useConfirmNavigation: () => [
        false,
        value => {
          confirmations.push(value);
        }
      ],
      useNavigationChecked: () => ({
        navigate: value => calls.push({ name: "navigate", body: value }),
        refresh: () => calls.push({ name: "refresh" }),
        subscribe() {}
      }),
      useLoginOrRegisterNavigation: () => () => {},
      useFieldCheck: value => [() => {}, async () => true, () => false, () => "", () => value],
      useAsyncCallbackPending: callback => [false, callback],
      // Every reply arrives, so there is never a receipt to look up
      useSubmissionReceipt: () => ({
        status: null,
        submit: (content, send) => send("00000000-0000-4000-8000-000000000001", request => request()),
        repeat: async () => null,
        check: async () => {}
      }),
      useModalFocus: () => ({ current: null }),
      // Whose state it is has a test of its own (session-state.test.cjs)
      useSessionState: useState,
      // Tests of polling run the real one (options.realHooks)
      usePoll: () => () => {},
      useScreenWidthWithin: () => false,
      // With options.dialogs, an open dialog's parts are found in the tree
      useDialog(props, ...parts) {
        const [open, setOpen] = useState(false);
        return {
          element:
            options.dialogs && open
              ? { type: "Dialog", props: { children: parts.map(part => (typeof part === "function" ? part() : part)) } }
              : null,
          isOpen: open,
          open: () => setOpen(true),
          close: () => setOpen(false)
        };
      },
      Link: { name: "Link" }
    },
    "@/utils/formatFileSize": { __esModule: true, default: size => `${size} B` },
    "@/utils/readBrowserFile": { readBrowserFile: async () => new ArrayBuffer(0) },
    // Saving a file in the browser: tests that check it pass their own
    "@/utils/downloadFile": { __esModule: true, default() {}, saveBlob() {} },
    "@/utils/formatDateTime": { __esModule: true, default: date => [`short ${date}`, `long ${date}`] },
    "@/pages/problem/utils": {
      getProblemUrl: (id, { subRoute, use } = {}) =>
        `/p/${use === "displayId" ? "" : "id/"}${id}${subRoute ? `/${subRoute}` : ""}`
    },
    "@/utils/toast": { error: value => toasts.push(value), success: value => toasts.push(value) },
    "@/utils/validators": {
      isValidUsername: () => true,
      isValidEmail: () => true,
      isValidPassword: () => true,
      stripInvalidCharactersInEmailVerificationCode: value => value
    },
    "@/initApp": { refreshSession: async () => calls.push({ name: "refreshSession" }) },
    "@/components/PseudoLink": { name: "PseudoLink" },
    "@/components/CapacityHint": { __esModule: true, default: { name: "CapacityHint" } },
    "@/components/SubmissionReceiptStatus": { __esModule: true, default: { name: "SubmissionReceiptStatus" } },
    "@/components/TwoFactorPrompt": { name: "TwoFactorPrompt" },
    "@/components/UserSearch": { name: "UserSearch" },
    "@/utils/extensionApi": {
      extensionApi: async (name, body, requestOptions) => {
        calls.push({ name, body });
        return options.api?.(name, body, requestOptions) || {};
      }
    },
    "@/utils/onEnterPress": { onEnterPress: callback => callback },
    "@/utils/keyboard": {
      actsAsButton: { tabIndex: 0, role: "button", onKeyDown() {} },
      keyboardMenu: { "data-keyboard-menu": "" }
    },
    // The keys have a test of their own (operation-key.test.cjs). With options.realKeys, requests carry them.
    "@/utils/operationKey": {
      OperationKeys: class {
        of() {
          return {};
        }

        done() {}
      }
    },
    "@/utils/announce": { announce: value => announcements.push(value), initAnnouncer() {} },
    "class-validator": { isEmail: value => value.includes("@") },
    ...options.deps
  };
  const modules = new Map();
  function load(filename) {
    if (modules.has(filename)) return modules.get(filename).exports;
    const module = { exports: {} };
    modules.set(filename, module);
    vm.runInNewContext(
      ts.transpileModule(fs.readFileSync(filename, "utf8"), {
        compilerOptions: {
          jsx: ts.JsxEmit.React,
          module: ts.ModuleKind.CommonJS,
          esModuleInterop: true,
          target: ts.ScriptTarget.ES2020
        }
      }).outputText,
      {
        module,
        exports: module.exports,
        require(name) {
          if (name.endsWith(".less")) return {};
          if (name in deps) return deps[name];
          // Modules shared with the backend and the judge (tsconfig's alias)
          if (name.startsWith("@judge-protocol/"))
            return load(path.join(src, "../../judge-protocol/src", `${name.slice("@judge-protocol/".length)}.ts`));
          if (name.startsWith(".")) {
            const resolved = path.resolve(path.dirname(filename), name);
            const target = [resolved, resolved + ".ts", resolved + ".tsx"].find(
              candidate => fs.existsSync(candidate) && fs.statSync(candidate).isFile()
            );
            if (target) return load(target);
          }
          throw new Error(`Unexpected import ${name}`);
        },
        // Tests run the timers in `timers` themselves; a cleared one is gone
        setTimeout: fn => {
          const timer = () => fn();
          timers.push(timer);
          return timer;
        },
        clearTimeout: timer => {
          if (timers.includes(timer)) timers.splice(timers.indexOf(timer), 1);
        },
        setInterval: () => 0,
        clearInterval() {},
        Date,
        Intl,
        window: { confirm: () => options.confirm !== false, ...options.window },
        // E.g. document and AbortController for components that poll
        ...options.globals
      },
      { filename }
    );
    return module.exports;
  }
  if (options.realKeys) deps["@/utils/operationKey"] = load(path.join(src, "utils/operationKey.ts"));
  // Hooks to run for real, from src/utils/hooks, instead of the stubs above (e.g. ["usePoll"])
  for (const hook of options.realHooks || [])
    Object.assign(deps["@/utils/hooks"], load(path.join(src, `utils/hooks/${hook}.ts`)));
  const exported = load(path.join(src, file));
  component =
    (options.component && exported[options.component]) ||
    exported.RegistrationReviewPage ||
    observedComponent ||
    (typeof exported.default === "function" ? exported.default : exported.default.view.type);
  function render() {
    cursor = 0;
    dirty = false;
    tree = component(options.props || {});
    while (effects.length) effects.shift()();
  }
  async function settle() {
    for (let round = 0; round < 12; round++) {
      if (dirty) render();
      await new Promise(resolve => setImmediate(resolve));
    }
    if (dirty) throw new Error("Unsettled state");
  }
  function all(predicate, node = tree) {
    if (node == null || typeof node !== "object") return [];
    if (Array.isArray(node)) return node.flatMap(child => all(predicate, child ?? null));
    return [...(predicate(node) ? [node] : []), ...(node.props?.children ? all(predicate, node.props.children) : [])];
  }
  function find(name, predicate = () => true) {
    const values = all(node => node.type?.name === name && predicate(node.props));
    assert.ok(values.length, `Missing widget ${name}`);
    return values[0];
  }
  async function click(name, predicate) {
    await find(name, predicate).props.onClick();
    await settle();
  }
  render();
  function unmount() {
    for (const slot of slots) if (slot?.cleanup) slot.cleanup();
  }
  return {
    // What the component's module exports
    exports: exported,
    state,
    calls,
    timers,
    toasts,
    announcements,
    confirmations,
    find,
    all,
    // What the component rendered last; a hook tested on its own returns its value here
    tree: () => tree,
    settle,
    click,
    render,
    unmount,
    widgets
  };
}
module.exports = { componentHarness, frontendCatalog };
