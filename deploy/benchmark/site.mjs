// Offline, single-process-at-a-time workloads. Use a built backend and judge-protocol.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const suites = new Map([
  ["files", ["problem/problem-archive-plan.test.cjs", "1,000-case archive"]],
  ["lists", ["metrics/site-lists.test.cjs", "."]],
  ["history", ["deploy/test/benchmark-strict-ioi.test.mjs", "strict fixture"]],
  ["progress", ["submission/submission-progress.test.cjs", "100-ID progress"]],
  ["pdf", ["statement-export/statement-export.test.cjs", "simultaneous PDF"]]
]);
const requested = process.argv.slice(2);
if (requested.some(name => !suites.has(name))) {
  console.error("Usage: node deploy/benchmark/site.mjs [files lists history progress pdf]");
  process.exit(2);
}
for (const [name, [file, match]] of suites) {
  if (requested.length && !requested.includes(name)) continue;
  for (const size of name === "history" ? [24000, 32000] : [0]) {
    const target = file.startsWith("deploy/") ? file : "apps/backend/src/" + file;
    const started = performance.now();
    const dir = mkdtempSync(join(tmpdir(), "site-workload-"));
    const report = join(dir,"results.tap");
    const run = spawnSync(process.execPath, ["--test", "--test-isolation=none", "--test-reporter=tap",
      "--test-reporter-destination=" + report, "--test-name-pattern=" + match, target], {
      cwd: root, timeout: 55000, killSignal: "SIGKILL", encoding: "utf8",
      env: {...process.env, LLMOJ_BENCH_HISTORY:String(size)}
    });
    let output;
    try { output = readFileSync(report,"utf8"); } catch { output = run.stdout || ""; }
    finally { rmSync(dir,{recursive:true,force:true}); }
    console.log(JSON.stringify({name,size,elapsedMs:Math.round(performance.now()-started),status:run.status}));
    if (run.status !== 0 || !/^# pass [1-9]/m.test(output) || !/^# skipped 0$/m.test(output)) {
      console.error((output + (run.stderr || "")).slice(-4096));
      process.exit(1);
    }
    console.log(output.split("\n").filter(line=>/^# (?!Subtest:)/.test(line)).join("\n"));
  }
}
