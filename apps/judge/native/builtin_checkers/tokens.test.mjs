import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const builtChecker = fileURLToPath(new URL("../../build/Release/builtin_checker", import.meta.url));

// The judge passes output and answer as descriptors 3 and 4 and reads testlib's message from standard error.
export function runChecker(t, actual, expected, args, program = builtChecker) {
  const dir = mkdtempSync(path.join(tmpdir(), "libreoj-builtin-checker-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const files = [];
  try {
    for (const [name, contents] of [
      ["actual", actual],
      ["expected", expected]
    ]) {
      const file = path.join(dir, name);
      writeFileSync(file, contents);
      files.push(openSync(file, "r"));
    }
    const result = spawnSync(program, args, { stdio: ["ignore", "ignore", "pipe", ...files], encoding: "utf8" });
    assert.ifError(result.error);
    return result;
  } finally {
    files.forEach(closeSync);
  }
}

const cases = [
  ["missing terminal newline", "1 2", "1 2\n", true, true],
  ["trailing spaces", "1 2   \n\n", "1 2\n", true, true],
  ["multiple separators", " \t1   2\r\n", "1 2\n", true, true],
  ["wrapped lines", "1\n2\n", "1 2", true, true],
  ["leading blank lines", "\n\n1\t2\n", "1 2", true, true],
  ["empty output", "\n\t  ", "", true, true],
  ["case folded", "yEs\tNO", "YES no", false, true],
  ["case sensitive", "yes", "YES", true, false],
  ["wrong value", "1 3", "1 2", true, false],
  ["missing token", "1", "1 2", true, false],
  ["extra token", "1 2 3", "1 2", true, false],
  ["token order", "2 1", "1 2", true, false],
  ["numeric text kept exact", "01", "1", true, false],
  ["no implicit float epsilon", "1.000001", "1.000000", true, false],
  ["unicode exact", "答案 你好", "答案\n你好", true, true]
];

let passed = 0;
function compare(name, actual, expected, args, accept) {
  test(name, t => {
    const result = runChecker(t, actual, expected, args, process.env.HYHOJ_TEST_CHECKER_BINARY || builtChecker);
    assert.equal(result.status, accept ? 0 : 1, result.stderr);
    assert.match(result.stderr, accept ? /^ok\b/ : /^wrong answer\b/);
    passed++;
  });
}
for (const [name, actual, expected, caseSensitive, accept] of cases) {
  compare(`tokens: ${name}`, actual, expected, ["tokens", caseSensitive ? "1" : "0"], accept);
}
compare("lines: wrapped lines differ", "1\n2\n", "1 2\n", ["lines", "1"], false);
compare("floats: explicit tolerance", "1.0000001\n", "1.0", ["floats", "6"], true);
compare("floats: outside tolerance", "1.01", "1.0", ["floats", "6"], false);

// Keep the aggregate printed by the standalone comparisons in addition to each named node:test case.
after(() => {
  if (passed === cases.length + 3)
    console.log(
      JSON.stringify({ passed: true, cases: passed, comparison: "tokens/lines/floats", unchangedLegacyLines: true })
    );
});
