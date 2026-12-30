// Run with: node --test packages/frontend/test/session-state.test.cjs
// State that belongs to the signed-in account (src/utils/hooks/useSessionState.ts): another account never sees it, and
// an answer that arrives late doesn't bring it back.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");
const ts = require("typescript");

function hook(appState, initial) {
  const module = { exports: {} };
  const source = fs.readFileSync(path.join(__dirname, "../src/utils/hooks/useSessionState.ts"), "utf8");
  let state,
    started = false;
  const react = {
    useCallback: callback => callback,
    useState(value) {
      if (!started) state = value;
      started = true;
      return [state, change => (state = typeof change === "function" ? change(state) : change)];
    }
  };
  vm.runInNewContext(
    ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } })
      .outputText,
    { module, exports: module.exports, require: name => (name === "react" ? react : { appState }) }
  );
  return { render: () => module.exports.useSessionState(initial), ...module.exports };
}

test("what an account was shown is gone with it, and its late answers are dropped", () => {
  const appState = { token: "first" };
  const { render } = hook(appState, { token: "first", value: { secret: 1 } });
  const [value, set] = render();
  assert.deepEqual(value, { secret: 1 });
  set({ secret: 2 });
  assert.deepEqual(render()[0], { secret: 2 });
  set(previous => ({ secret: previous.secret + 1 }));
  assert.deepEqual({ ...render()[0] }, { secret: 3 });

  appState.token = "second";
  assert.equal(render()[0], null, "at once, before anything new is read");
  const [, setSecond] = render();
  setSecond(previous => ({ own: previous === null }));
  assert.deepEqual({ ...render()[0] }, { own: true }, "nothing of the first account to start from");
  set({ secret: 4 });
  assert.deepEqual({ ...render()[0] }, { own: true });
  setSecond(null);
  assert.equal(render()[0], null);

  // The first account again is another session
  appState.token = "";
  assert.equal(render()[0], null);
});

test("what an account asked for before the page was shown isn't given to whoever is signed in by then", async () => {
  const appState = { token: "first" };
  const { askForSession } = hook(appState);
  let answer;
  const asked = askForSession(() => new Promise(resolve => (answer = resolve)));
  // Its session ends while the page is still loading
  appState.token = "";
  answer({ secret: 1 });
  const initial = await asked;
  assert.deepEqual({ ...initial }, { token: "first", value: { secret: 1 } });
  const { render } = hook(appState, initial);
  const [value, set] = render();
  assert.equal(value, null);
  set({ own: true });
  assert.deepEqual(render()[0], { own: true });
});
