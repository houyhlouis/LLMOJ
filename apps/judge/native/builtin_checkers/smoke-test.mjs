import assert from "node:assert/strict";
import { test } from "node:test";
import { runChecker } from "./tokens.test.mjs";

test("integers: matching output receives full credit", t => {
  const accepted = runChecker(t, "1 2 3\n", "1 2 3\n", ["integers"]);
  assert.equal(accepted.stderr, 'ok 3 number(s): "1 2 3"\n');
  assert.equal(accepted.status, 0);
});

test("integers: a different number receives wrong answer", t => {
  const wrong = runChecker(t, "1 2 4\n", "1 2 3\n", ["integers"]);
  assert.equal(wrong.stderr, "wrong answer 3rd number differ - expected: '3', found: '4'\n");
  assert.equal(wrong.status, 1);
});

test("invalid checker arguments receive a usage error", t => {
  const invalid = runChecker(t, "1 2 4\n", "1 2 3\n", ["floats", "six"]);
  assert.equal(invalid.status, 64);
  assert.match(invalid.stderr, /^Invalid built-in checker arguments/);
});
