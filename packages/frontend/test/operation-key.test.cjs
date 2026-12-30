// Run with: node --test packages/frontend/test/operation-key.test.cjs
// What somebody creates has a key (src/utils/operationKey.ts), so that the server makes it once although the pages
// send it again after a lost answer.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { randomUUID } = require("node:crypto");
const { mock, test } = require("node:test");
const ts = require("typescript");
const uuid = require("uuid");

function load(appState) {
  const module = { exports: {} };
  const source = fs.readFileSync(path.join(__dirname, "../src/utils/operationKey.ts"), "utf8");
  vm.runInNewContext(
    ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } })
      .outputText,
    {
      ...{ module, exports: module.exports, Date: { now: () => Date.now() } },
      require: name => (name === "uuid" ? uuid : { appState })
    }
  );
  return module.exports;
}
const keysOf = appState => new (load(appState).OperationKeys)();

test("the same content of the same account keeps its key until it exists", () => {
  const appState = { currentUser: { id: 5 } };
  const keys = keysOf(appState);
  const first = keys.of({ title: "A", content: "B" });
  assert.equal(uuid.validate(first.operationId), true);
  assert.equal(first.expectedOwnerId, 5);
  assert.deepEqual(keys.of({ title: "A", content: "B" }), first, "sent again after a lost answer");
  assert.notEqual(keys.of({ title: "A", content: "C" }).operationId, first.operationId, "edited: another wish");
  const second = keys.of({ title: "A", content: "B" });
  keys.done();
  assert.notEqual(keys.of({ title: "A", content: "B" }).operationId, second.operationId, "one more on purpose");
});

test("another account never repeats somebody's request, and a guest has no key", () => {
  const appState = { currentUser: { id: 5 } };
  const keys = keysOf(appState);
  const { operationId } = keys.of("x");
  appState.currentUser = { id: 6 };
  const other = keys.of("x");
  assert.notEqual(other.operationId, operationId);
  assert.equal(other.expectedOwnerId, 6);
  appState.currentUser = null;
  assert.deepEqual({ ...keys.of("x") }, {});
});

test("a key that the server may have forgotten isn't sent again, and the next try is a new wish", t => {
  const now = Date.now();
  mock.timers.enable({ apis: ["Date"], now });
  t.after(() => mock.timers.reset());
  const { OperationKeys, isForgotten, newOperationId } = load({ currentUser: { id: 5 } });
  const keys = new OperationKeys();
  const { operationId } = keys.of("x");
  mock.timers.setTime(now + 28 * 86400000);
  assert.equal(keys.of("x").operationId, operationId);
  assert.equal(isForgotten(operationId), false);
  mock.timers.setTime(now + 30 * 86400000);
  assert.equal(keys.of("x").operationId, operationId, "the same wish");
  assert.equal(isForgotten(operationId), true, "but nobody knows any more what came of it");
  const next = keys.of("x").operationId;
  assert.notEqual(next, operationId);
  assert.equal(isForgotten(next), false);
  // A key tells its age by itself, also to a page that finds it in a draft
  const kept = newOperationId();
  mock.timers.setTime(now + 58 * 86400000);
  assert.equal(load({}).isForgotten(kept), false);
  mock.timers.setTime(now + 60 * 86400000);
  assert.equal(load({}).isForgotten(kept), true);
  // Keys of other parts of the site have rules of their own
  assert.equal(isForgotten(randomUUID()), false);
});

test("the end of one request doesn't take the key from another one that was sent meanwhile", () => {
  const keys = keysOf({ currentUser: { id: 5 } });
  const first = keys.of("a").operationId;
  const second = keys.of("b").operationId;
  keys.done(first);
  assert.equal(keys.of("b").operationId, second);
  keys.done(second);
  assert.notEqual(keys.of("b").operationId, second);
});
