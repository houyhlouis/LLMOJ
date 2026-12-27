// Run with: node --test packages/frontend/test/page-cursors.test.cjs
// Going through a list page by page (src/utils/pageCursors.ts) neither repeats nor skips entries while others are added
// or removed above.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");
const ts = require("typescript");

function load(appState) {
  const module = { exports: {} };
  const source = fs.readFileSync(path.join(__dirname, "../src/utils/pageCursors.ts"), "utf8");
  vm.runInNewContext(
    ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } })
      .outputText,
    { module, exports: module.exports, require: () => ({ appState }) }
  );
  return module.exports;
}

/** Newest first, three to a page, like the server's lists: its cursors ask for what follows or precedes an entry */
function site({ pageCursors: cursors, pageNeighbours }, { back = true } = {}) {
  let entries = Array.from({ length: 12 }, (_, i) => 12 - i);
  return {
    add: (...ids) => (entries = [...ids, ...entries].sort((a, b) => b - a)),
    remove: id => (entries = entries.filter(entry => entry !== id)),
    /** Without a page: from the top */
    open(page, list = "all") {
      const { cursor } = cursors.at(list, page);
      page ??= 1;
      const [, before, id] = /^(before:)?(\d+)$/.exec(cursor ?? "") ?? [];
      const shown = before
        ? entries.filter(entry => entry > id).slice(-3)
        : id
          ? entries.filter(entry => entry < id).slice(0, 3)
          : entries.slice(3 * (page - 1), 3 * page);
      const answer = {
        nextCursor: entries.at(-1) < shown.at(-1) ? String(shown.at(-1)) : null,
        ...(back ? { previousCursor: entries[0] > shown[0] ? `before:${shown[0]}` : null } : {})
      };
      cursors.learn(list, page, answer);
      this.beside = pageNeighbours(answer, shown);
      return shown;
    }
  };
}

test("reading on neither repeats nor skips an entry while the top of the list changes", () => {
  const list = site(load({ token: "a", locale: "en_US" }));
  assert.deepEqual(list.open(), [12, 11, 10]);
  list.add(13, 14);
  assert.deepEqual(list.open(2), [9, 8, 7], "not 11 and 10 again");
  list.remove(12);
  list.remove(11);
  list.remove(14);
  assert.deepEqual(list.open(3), [6, 5, 4]);
  // And back over the same pages
  assert.deepEqual(list.open(2), [9, 8, 7]);
  assert.deepEqual(list.open(1), [13, 10], "what is left of the first page, and what is new there");
  // From the top, everything is as it is now, and the next page goes on from there
  assert.deepEqual(list.open(), [13, 10, 9]);
  assert.deepEqual(list.open(2), [8, 7, 6]);
  assert.deepEqual(list.open(3), [5, 4, 3]);
});

test("the entries tell whether there are more, not their number", () => {
  const list = site(load({ token: "a", locale: "en_US" }));
  const plain = value => value && { ...value };
  list.open();
  assert.deepEqual(plain(list.beside), { before: false, after: true });
  list.open(2);
  list.open(3);
  // Nine are left, three pages by their number, but the one read next is the fourth
  [12, 11, 10].forEach(list.remove);
  assert.deepEqual(plain(list.beside), { before: true, after: true });
  assert.deepEqual(list.open(4), [3, 2, 1]);
  assert.deepEqual(plain(list.beside), { before: true, after: false });
  list.add(20, 21, 22, 23);
  assert.deepEqual(list.open(4), [3, 2, 1], "the last ones, not once more behind these");
  assert.deepEqual(plain(list.beside), { before: true, after: false });
  list.open(3);
  list.open(2);
  assert.deepEqual(list.open(1), [22, 21, 20]);
  assert.deepEqual(plain(list.beside), { before: true, after: true }, "somebody has added one more since");
  assert.deepEqual(list.open(9), []);
  assert.equal(list.beside, undefined, "nothing to go by behind the end");
});

test("an address names a page, or none for the list from its top", () => {
  const { pageOf } = load({ token: "a", locale: "en_US" });
  assert.deepEqual(["3", "1", "0", "-2", undefined, "", "x"].map(pageOf), [
    3,
    1,
    1,
    1,
    undefined,
    undefined,
    undefined
  ]);
});

test("a page opened directly is counted from the top, and one can go back from it", () => {
  const list = site(load({ token: "a", locale: "en_US" }));
  assert.deepEqual(list.open(3), [6, 5, 4]);
  list.add(13);
  assert.deepEqual(list.open(2), [9, 8, 7]);
  assert.deepEqual(list.open(3), [6, 5, 4]);
  assert.deepEqual(list.open(4), [3, 2, 1]);
});

test("an older server without the way back still doesn't repeat what was read", () => {
  const list = site(load({ token: "a", locale: "en_US" }), { back: false });
  list.open();
  list.add(13);
  assert.deepEqual(list.open(2), [9, 8, 7]);
  assert.deepEqual(list.open(3), [6, 5, 4]);
  assert.deepEqual(list.open(2), [9, 8, 7]);
});

test("another account, another filter and a refused cursor start anew; old lists are forgotten", () => {
  const appState = { token: "a", locale: "en_US" };
  const { pageCursors: cursors } = load(appState);
  const plain = value => ({ ...value });
  cursors.learn(["users", "rating"], 1, { nextCursor: "x" });
  assert.deepEqual(plain(cursors.at(["users", "rating"], 2)), { cursor: "x" });
  assert.deepEqual(plain(cursors.at(["users", "rating"], 1)), {});
  assert.deepEqual(plain(cursors.at(["users", "acceptedProblemCount"], 2)), {});
  appState.token = "b";
  assert.deepEqual(plain(cursors.at(["users", "rating"], 2)), {});
  appState.token = "a";
  assert.deepEqual(plain(cursors.at(["users", "rating"], 2)), { cursor: "x" });
  cursors.forget(["users", "rating"]);
  assert.deepEqual(plain(cursors.at(["users", "rating"], 2)), {});
  cursors.learn(["users", "rating"], 1, { nextCursor: "x" });
  for (let i = 0; i < 30; i++) cursors.learn(["discussions", i], 1, { nextCursor: "y" });
  assert.deepEqual(plain(cursors.at(["users", "rating"], 2)), {});
});
