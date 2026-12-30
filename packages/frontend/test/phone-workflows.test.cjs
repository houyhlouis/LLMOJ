// Run with: node --test packages/frontend/test/phone-workflows.test.cjs
// Roadmap 2026-12-01 F25, F27, F28, F38–F41: the phone workflows' own components with mocked widgets and services.
// The drafts of F26 are in contest-drafts.test.cjs; the MathJax retry of F30 is in render-recovery.test.cjs.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");
const ts = require("typescript");
const { componentHarness } = require("./helpers/component-harness.cjs");
const { transportModules } = require("./helpers/transport.cjs");

const src = path.join(__dirname, "../src");
// Values from another realm (the modules under test), compared as plain data
const plain = value => JSON.parse(JSON.stringify(value));
const read = file => fs.readFileSync(path.join(src, file), "utf8");

/** The real module, with its imports and globals given here (as the harness does for components) */
function load(file, deps = {}, globals = {}) {
  const module = { exports: {} };
  vm.runInNewContext(
    ts.transpileModule(read(file), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true }
    }).outputText,
    {
      module,
      exports: module.exports,
      require: name => {
        if (!(name in deps)) throw new Error(`Unexpected import ${name}`);
        return deps[name];
      },
      ...globals
    },
    { filename: file }
  );
  return module.exports;
}

function fakeStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    getItem: key => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => void values.set(key, String(value)),
    removeItem: key => void values.delete(key)
  };
}

// --- F25: plain text beside the code editor

function sourceEditor({ props, storage = fakeStorage(), coarse = false, narrow = false } = {}) {
  const window = {
    localStorage: storage,
    matchMedia: query => ({ matches: query.includes("pointer: coarse") && coarse && narrow })
  };
  const preferred = load("utils/preferredEditor.ts", {}, { window });
  const h = componentHarness("components/SourceEditor.tsx", {
    props: { value: "", language: "cpp", ...props },
    window,
    deps: {
      "./LazyCodeEditor": { __esModule: true, default: { name: "LazyCodeEditor" } },
      "@/utils/preferredEditor": preferred
    }
  });
  const buttons = () => h.all(node => node.type?.name === "Button" && node.props.type === "button");
  const modeButton = label => buttons().find(node => node.props.children?.includes?.(label));
  const textarea = () => h.all(node => node.type === "textarea")[0];
  const monaco = () => h.all(node => node.type?.name === "LazyCodeEditor")[0];
  return { h, buttons, modeButton, textarea, monaco, storage };
}

test("F25: the code editor is the default, and choosing plain text edits the same value in a native text box", async () => {
  const changes = [];
  const { h, modeButton, textarea, monaco, storage } = sourceEditor({
    props: { value: "int main() {}", onChange: value => changes.push(value) }
  });
  await h.settle();
  assert.ok(monaco(), "the code editor by default on a desktop");
  assert.equal(monaco().props.value, "int main() {}");
  assert.equal(monaco().props.language, "cpp");
  assert.equal(textarea(), undefined);

  modeButton(".plain").props.onClick();
  await h.settle();
  assert.equal(monaco(), undefined, "the code editor is gone");
  assert.equal(textarea().props.value, "int main() {}", "the same text");
  assert.equal(textarea().props.spellCheck, false);
  assert.equal(textarea().props.autoCapitalize, "off");
  assert.equal(textarea().props.wrap, "off");
  assert.equal(storage.getItem("llmoj.sourceEditor"), "plain", "the choice is remembered");

  // What is typed is submitted exactly: tabs, non-ASCII text (as an IME enters it) and a trailing newline survive
  const typed = "int main()\n{\n\tcout << \"你好，世界\";\n}\n";
  textarea().props.onChange({ target: { value: typed } });
  assert.deepEqual(changes, [typed]);

  modeButton(".rich").props.onClick();
  await h.settle();
  assert.ok(monaco(), "and back to the code editor");
  assert.equal(storage.getItem("llmoj.sourceEditor"), "rich");
});

test("F25: a remembered choice and a small touch screen start with plain text", async () => {
  const remembered = sourceEditor({ storage: fakeStorage({ "llmoj.sourceEditor": "plain" }) });
  await remembered.h.settle();
  assert.ok(remembered.textarea(), "the person's own choice");

  const phone = sourceEditor({ coarse: true, narrow: true });
  await phone.h.settle();
  assert.ok(phone.textarea(), "a phone starts with plain text (Monaco doesn't support mobile browsers)");

  const tablet = sourceEditor({ coarse: true, narrow: false });
  await tablet.h.settle();
  assert.ok(tablet.monaco(), "a wider touch screen keeps the code editor as the default");

  // A choice made by the person wins over the screen
  const choice = sourceEditor({ coarse: true, narrow: true, storage: fakeStorage({ "llmoj.sourceEditor": "rich" }) });
  await choice.h.settle();
  assert.ok(choice.monaco());
});

test("F25: a read-only box shows the code without changing it, and blocked storage is tolerated", async () => {
  const blocked = {
    get localStorage() {
      throw new Error("SecurityError");
    },
    matchMedia: () => ({ matches: false })
  };
  const preferred = load("utils/preferredEditor.ts", {}, { window: blocked });
  assert.equal(preferred.readPreferredEditor(), "rich");
  assert.doesNotThrow(() => preferred.writePreferredEditor("plain"));

  const { h, modeButton, textarea } = sourceEditor({ props: { value: "code", readOnly: true } });
  await h.settle();
  modeButton(".plain").props.onClick();
  await h.settle();
  assert.equal(textarea().props.readOnly, true);
  assert.equal(textarea().props.value, "code");
});

test("F25: when the code editor can't be loaded, plain text takes over and says so", async () => {
  const { h, textarea, monaco } = sourceEditor({ props: { value: "code" } });
  await h.settle();
  const boundary = h.all(node => node.type?.name === "EditorErrorBoundary")[0];
  assert.ok(boundary, "the editor is inside an error boundary");
  assert.ok(monaco(), "which shows it");
  boundary.props.onFail();
  await h.settle();
  assert.equal(monaco(), undefined);
  assert.equal(textarea().props.value, "code", "plain text with the same code");
  assert.ok(
    h.all(node => node.type?.name === "Message").length,
    "and a message says the code editor couldn't be loaded"
  );
  // The boundary itself catches render errors
  const Boundary = boundary.type;
  assert.equal(new Boundary({ children: null, onFail() {} }).render() ?? null, null);
  assert.equal(JSON.stringify(Boundary.getDerivedStateFromError()), JSON.stringify({ failed: true }));
});

// --- F27: samples and explanations by touch or keyboard

test("F27: a sample shows its input and output, each with its own Copy, and copies exactly that part", async () => {
  const copied = [];
  const h = componentHarness("components/SampleView.tsx", {
    props: { input: "3\n1 2 3\n", output: "6\n" },
    deps: {
      "@/utils/copyToClipboard": { __esModule: true, default: async text => (copied.push(text), true) },
      "./EmojiRenderer": { EmojiRenderer: { name: "EmojiRenderer" } }
    }
  });
  await h.settle();
  const buttons = () => h.all(node => node.type?.name === "Button");
  assert.equal(buttons().length, 2, "one Copy for each part");
  assert.equal(new Set(buttons().map(node => node.props["aria-label"])).size, 2, "named apart for a screen reader");
  await buttons()[1].props.onClick();
  await h.settle();
  assert.deepEqual(copied, ["6\n"], "the output, exactly");
  // Both boxes scroll sideways on their own and are reachable by keyboard
  const boxes = h.all(node => node.type === "pre");
  assert.equal(boxes.length, 2);
  assert.ok(boxes.every(node => node.props.tabIndex === 0 && node.props.role === "region" && node.props["aria-label"]));
  h.unmount();

  // Copying can fail (denied clipboard): it says so and copies nothing more
  const denied = componentHarness("components/SampleView.tsx", {
    props: { input: "1\n", output: "" },
    deps: {
      "@/utils/copyToClipboard": { __esModule: true, default: async () => false },
      "./EmojiRenderer": { EmojiRenderer: { name: "EmojiRenderer" } }
    }
  });
  await denied.settle();
  assert.equal(denied.all(node => node.type?.name === "Button").length, 1, "no output: only the input is shown");
  await denied.find("Button").props.onClick();
  await denied.settle();
  assert.deepEqual(denied.toasts, [".sample.failed_to_copy"]);
});

test("F27: an explanation opens by pressing its mark (no hover) and closes again", async () => {
  const h = componentHarness("components/Explain.tsx", {
    component: "default",
    props: { label: "About versions", text: "Results of 2 versions", children: "*" }
  });
  await h.settle();
  const mark = () => h.all(node => node.type === "button")[0];
  assert.equal(mark().props["aria-expanded"], false);
  assert.equal(mark().props["aria-label"], "About versions");
  assert.equal(h.all(node => node.props?.role === "note").length, 0);
  mark().props.onClick();
  await h.settle();
  assert.equal(mark().props["aria-expanded"], true);
  assert.deepEqual(h.all(node => node.props?.role === "note")[0].props.children, ["Results of 2 versions"]);
  mark().props.onClick();
  await h.settle();
  assert.equal(h.all(node => node.props?.role === "note").length, 0);
});

test("F27: the practice page names the file-I/O files inline, and contest standings explain marks without hovering", () => {
  const practice = read("pages/problem/view/types/TraditionalProblemView.tsx");
  assert.ok(practice.includes("{fileIo.inputFilename}") && practice.includes("{fileIo.outputFilename}"));
  assert.ok(!practice.includes("<Popup"), "nothing is hidden behind hovering");
  const standings = read("pages/contest/ContestPage.tsx");
  assert.ok(standings.includes("<Explain"), "version marks and virtual runs use the tap-accessible explanation");
  assert.ok(!/title=\{tr\(\s*`有 \$\{x\.versions\}/.test(standings));
});

// --- F38: submission filters at every width

function submissionsPage({ query = {}, user = null } = {}) {
  const navigations = [];
  const h = componentHarness("pages/submission/submissions/SubmissionsPage.tsx", {
    component: "SubmissionsPage",
    props: { query, queryResult: { submissions: [] } },
    window: { matchMedia: () => ({ matches: false }) },
    globals: { document: {} },
    deps: {
      "@/appState": {
        appState: {
          currentUser: user,
          serverPreference: { pagination: { submissions: 10 } },
          locale: "en_US",
          enterNewPage() {}
        }
      },
      uuid: { v4: () => "id" },
      "jsondiffpatch/with-text-diffs": { patch() {} },
      "@/components/LiveUpdateStatus": { __esModule: true, default: { name: "LiveUpdateStatus" } },
      "@/components/StatusText": {
        __esModule: true,
        default: { name: "StatusText" },
        statusName: status => status.replace(/([A-Z])/g, " $1").trim()
      },
      "@/interfaces/CodeLanguage": {
        CodeLanguage: { Cpp: "cpp", Python: "python" },
        compileAndRunOptions: { cpp: [], python: [] }
      },
      "@/interfaces/SubmissionStatus": { SubmissionStatus: { Accepted: "Accepted", WrongAnswer: "WrongAnswer" } },
      "../componments/SubmissionItem": {
        SubmissionItem: { name: "SubmissionItem" },
        SubmissionItemMobile: { name: "SubmissionItemMobile" },
        SubmissionHeader: { name: "SubmissionHeader" },
        SubmissionHeaderMobile: { name: "SubmissionHeaderMobile" }
      },
      "@/components/Pagination": { SimplePagination: { name: "SimplePagination" } },
      "../common": { SubmissionProgressType: { Preparing: 0, Compiling: 1, Running: 2 } },
      "../SubmissionPreview": { SubmissionPreviewProvider: { name: "SubmissionPreviewProvider" } },
      "@/utils/hooks": {
        useLocalizer: () => (id, args) => (args ? `${id} ${JSON.stringify(args)}` : id),
        useFieldCheckSimple: value => [() => true, false],
        useSocket: () => "connected",
        useScreenWidthWithin: () => true,
        useNavigationChecked: () => ({ navigate: value => navigations.push(value), refresh() {}, goBack() {} })
      }
    }
  });
  return { h, navigations };
}

test("F38: the filter stays available, shows what is applied as removable chips, and keeps the query's address", async () => {
  const { h, navigations } = submissionsPage({
    query: { problemId: 17, submitter: "second_user", codeLanguage: "python", status: "WrongAnswer" }
  });
  await h.settle();
  // Every control is always in the page: text inputs, both selectors, the Filter button
  for (const name of ["Form.Input", "Form.Select"]) assert.ok(h.all(node => node.type?.name === name).length, name);
  const filterButton = h.all(node => node.type?.name === "Button" && node.props.type === "submit")[0];
  assert.ok(filterButton, "a submit Filter button");
  assert.equal(filterButton.props.content, ".query.filter", "and it says what it does, at every width");
  // The address's filters are shown, each removable
  const chips = h.all(node => node.type?.name === "Label" && node.props.as === "button");
  assert.equal(chips.length, 4);
  assert.deepEqual(
    chips.map(chip => chip.props["aria-label"]).map(label => label.replace(/^\.query\.remove: /, "")),
    [".query.problem_id P17", ".query.submitter second_user", ".query.code_language code_language.python.name", ".query.status Wrong Answer"]
  );
  // Removing one keeps the others
  chips[3].props.onClick();
  assert.deepEqual(plain(navigations[0].query), { problemId: "17", submitter: "second_user", codeLanguage: "python" });
  // Clear all
  h.all(node => node.type?.name === "Button" && node.props.children?.includes(".query.clear"))[0].props.onClick();
  assert.deepEqual(plain(navigations[1].query), {});
  // Apply (Enter in a field, or the button)
  h.find("Form").props.onSubmit();
  assert.deepEqual(plain(navigations[2].query), { problemId: "17", submitter: "second_user", codeLanguage: "python", status: "WrongAnswer" });
});

test("F38: a guest can apply and clear every filter, and nothing is shown when no filter is set", async () => {
  const guest = submissionsPage({ query: {} });
  await guest.h.settle();
  assert.equal(guest.h.all(node => node.type?.name === "Label").length, 0);
  assert.equal(guest.h.all(node => node.type?.name === "Button" && node.props.icon === "user").length, 0, "no My submissions");
  guest.h.find("Form").props.onSubmit();
  assert.deepEqual(plain(guest.navigations[0].query), {});

  const signedIn = submissionsPage({ user: { username: "my_user" } });
  await signedIn.h.settle();
  const mine = signedIn.h.all(node => node.type?.name === "Button" && node.props.icon === "user")[0];
  assert.equal(mine.props.type, "button", "My submissions doesn't submit the form");
  mine.props.onClick();
  assert.deepEqual(plain(signedIn.navigations[0].query), { submitter: "my_user" });
});

test("F38: no stylesheet hides a filter, its apply button or its label at any phone width", () => {
  const less = read("pages/submission/submissions/SubmissionsPage.module.less");
  const hidden = [...less.matchAll(/\.(queryInputStatus|queryInputCodeLanguage|queryButton)[^{]*\{[^}]*display:\s*none/g)];
  assert.deepEqual(hidden, []);
});

// --- F39: registration errors and keyboard hint

test("F39: the registration error wraps inside its field, and the email field asks for the email keyboard", () => {
  const less = read("pages/auth/common.module.less");
  const label = less.slice(less.indexOf(":global(.error.field)"));
  assert.ok(!/white-space:\s*nowrap/.test(label.slice(0, 600)), "the rule is not forced onto one line");
  assert.ok(/white-space:\s*normal/.test(label.slice(0, 600)) && /overflow-wrap:\s*anywhere/.test(label.slice(0, 600)));
  const register = read("pages/auth/register/RegisterPage.tsx");
  assert.ok(/id="register-email"[\s\S]{0,900}inputMode="email"/.test(register));
  assert.ok(/autoComplete="email"/.test(register), "the existing autofill stays");
});

// --- F40: AI import controls are named

test("F40: every visible AI import caption names its control", async () => {
  const start = read("pages/ai/AiStartOptions.tsx");
  assert.ok(start.includes("aria-labelledby"), "the list boxes refer to their captions");
  const page = read("pages/ai/AiImportPage.tsx") + read("pages/ai/AiAuthoringFields.tsx");
  const ids = [...page.matchAll(/(?:labelledBy|zipInput)\(\s*"([\w-]+)"/g)].map(match => match[1]);
  assert.deepEqual(ids.sort(), [
    "ai-import-attachment",
    "ai-import-communication",
    "ai-import-count",
    "ai-import-markdown",
    "ai-import-package",
    "ai-import-statement",
    "ai-import-type",
    "ai-import-url"
  ]);
  assert.equal(new Set(ids).size, ids.length, "no two controls share an id");
  assert.ok(start.includes("${idPrefix}-workflow") && start.includes("${idPrefix}-corpus"));
});

// --- F30: one MathJax load at a time, and a failed one is tried again

test("F30: a failed MathJax load is forgotten, so a retry loads it again; concurrent formulas share one load", async () => {
  const rejections = [];
  const listener = reason => rejections.push(reason);
  process.on("unhandledRejection", listener);
  try {
    const scripts = [];
    let offline = true;
    const window = { publicPath: "/" };
    const mathjax = load(
      "markdown/mathjax.ts",
      {
        "getscript-promise": {
          __esModule: true,
          default: async url => {
            scripts.push(url);
            await Promise.resolve();
            if (offline) throw new Error("net::ERR_INTERNET_DISCONNECTED");
            Object.assign(window.MathJax, {
              startup: { promise: Promise.resolve(), document: { updateDocument: async () => {} } }
            });
          }
        }
      },
      { window, VENDOR: { mathjax: "vendor/mathjax" } }
    );
    // Two formulas on the page ask at the same time: one request, one failure handed to both
    const failures = await Promise.allSettled([mathjax.loadMathJax(), mathjax.loadMathJax()]);
    assert.deepEqual(
      failures.map(result => result.status),
      ["rejected", "rejected"]
    );
    assert.equal(scripts.length, 1);

    // The connection is back: the next formula's request loads again, once
    offline = false;
    await mathjax.loadMathJax();
    await mathjax.loadMathJax();
    assert.equal(scripts.length, 2, "exactly one new load");
    assert.equal(mathjax.loadMathJax(), null, "and it isn't loaded again once it is there");
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(rejections, [], "nobody left a rejection unhandled");
  } finally {
    process.off("unhandledRejection", listener);
  }
});

// --- F28: uploads that can be stopped, and that say what is happening on the server

test("F28: an upload can be cancelled while bytes are sent, but not while the server is storing the file", async () => {
  const statuses = [];
  let finishRequest;
  const calls = [];
  const axios = {
    CancelToken: { source: () => ({ token: {}, cancel() {} }) },
    isCancel: () => false,
    put: async () => ({ status: 200 }),
    post: async () => ({ status: 200 })
  };
  const upload = load(
    "utils/callApiWithFileUpload.ts",
    {
      axios: { __esModule: true, default: axios },
      "@/utils/transport": transportModules({ axios, appState: { locale: "en_US" } }).modules["@/utils/transport"]
    },
    { AbortController, FormData: class FormData {}, setTimeout, clearTimeout }
  );
  const options = {
    api: async request => {
      calls.push(request);
      if (!request.uploadInfo?.uuid) return { response: { signedUploadRequest: { method: "PUT", url: "u", uuid: "file-1" } } };
      return new Promise(resolve => (finishRequest = resolve));
    },
    request: { filename: "a.in" },
    file: { size: 3 },
    onProgress: progress => statuses.push(progress.status)
  };
  let cancel;
  options.onCancelAvailable = value => (cancel = value);
  const result = upload.callApiWithFileUpload(options);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(statuses.slice(-1), ["Finalizing"], "the server has the file; the rest is its work");
  cancel();
  finishRequest({ response: { ok: true } });
  assert.deepEqual(JSON.parse(JSON.stringify(await result)), { response: { ok: true } }, "cancelling now changes nothing");

  // Cancelled before the bytes are there: the server is never asked to store the file
  const early = [];
  const second = upload.callApiWithFileUpload({
    ...options,
    api: async request => {
      early.push(request);
      return { response: { signedUploadRequest: { method: "PUT", url: "u", uuid: "file-2" } } };
    },
    onCancelAvailable: value => value(),
    onProgress() {}
  });
  assert.deepEqual(JSON.parse(JSON.stringify(await second)), { uploadCancelled: true });
});

test("F28: an upload row shows its controls as buttons, readable without hovering", () => {
  const page = read("pages/problem/files/ProblemFilesPage.tsx");
  const row = page.slice(page.indexOf("let FileTableRow"), page.indexOf("FileTableRow = "));
  assert.ok(!/Popup[\s\S]{0,200}on="hover"/.test(row), "no hover-only controls in the row");
  for (const label of ["cancel_upload_of", "retry_upload_of", "show_upload_error"]) assert.ok(row.includes(label), label);
  assert.ok(/role="alert"/.test(row), "the failure is announced");
});

// --- F41: informational text has enough contrast on both default themes

test("F41: draft information and scoring limits use text tokens with at least 4.5:1 contrast", () => {
  const luminance = ([r, g, b]) => {
    const channel = value => {
      const v = value / 255;
      return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
  };
  const parse = value => {
    const hex = /^#([0-9a-f]{3,6})$/i.exec(value);
    if (hex) {
      const full = hex[1].length === 3 ? [...hex[1]].map(c => c + c).join("") : hex[1];
      return { rgb: [0, 2, 4].map(i => parseInt(full.slice(i, i + 2), 16)), alpha: 1 };
    }
    const rgba = /^rgba?\(([^)]+)\)$/.exec(value);
    const parts = rgba[1].split(",").map(part => part.trim());
    return { rgb: parts.slice(0, 3).map(Number), alpha: parts[3] === undefined ? 1 : Number(parts[3]) };
  };
  const contrast = (foreground, background) => {
    const text = parse(foreground);
    const back = parse(background);
    const over = text.rgb.map((value, i) => value * text.alpha + back.rgb[i] * (1 - text.alpha));
    const [light, dark] = [luminance(over), luminance(back.rgb)].sort((a, b) => b - a);
    return (light + 0.05) / (dark + 0.05);
  };
  const tokens = (name, theme) => {
    const css = fs.readFileSync(path.join(src, "themes/themes", `${theme}.css`), "utf8");
    return new RegExp(`--${name}:\\s*([^;]+);`).exec(css)[1].trim();
  };
  const usedIn = (file, selector) => {
    const less = read(file);
    const block = less.slice(less.indexOf(selector), less.indexOf("}", less.indexOf(selector)));
    return /color:\s*var\(--([\w-]+)\)/.exec(block)[1];
  };
  for (const [file, selector] of [
    ["pages/contest/ContestPages.module.less", ".draftNotice {"],
    ["pages/ai/Ai.module.less", ".scoringNote {"]
  ]) {
    const token = usedIn(file, selector);
    for (const theme of ["pure", "far"]) {
      const ratio = contrast(tokens(token, theme), tokens("theme-background", theme));
      assert.ok(ratio >= 4.5, `${selector} (${token}) on ${theme}: ${ratio.toFixed(2)}`);
    }
  }
});
