import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { apiClient } from "../load.mjs";
import { buildStep, identifyTree, inputs, verifyRuntime } from "./build.mjs";

const root = path.resolve(import.meta.dirname, "../../..");
function write(dir, name, data) {
  const file = path.join(dir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
}

// Use real source snapshots and output digests. Replace only the compiler and
// Git subprocesses so the test needs neither native tools nor a second checkout.
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "build-proof-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tree = path.join(dir, "checkout");
  const build = path.join(dir, "private");
  write(tree, "deploy/initialize-schema.mjs", "// schema");
  for (const file of inputs(tree)) {
    if (file.endsWith("/src") || file.endsWith("/native")) write(tree, file + "/example.ts", "const n = 3");
    else if (file.endsWith("package.json") || file.startsWith("pnpm-"))
      write(tree, file, fs.readFileSync(path.join(root, file)));
    else write(tree, file, file);
  }
  const products = [];
  const exists = fs.existsSync;
  t.mock.method(fs, "existsSync", file => String(file).endsWith("/include/node/node_api.h") || exists(file));
  t.mock.method(childProcess, "execFileSync", (binary, args, { cwd }) => {
    if (binary === "git") {
      assert.equal(cwd, tree);
      assert.ok(args.includes("--no-optional-locks"));
      if (args.includes("status")) return "";
      return { "--show-toplevel": tree, HEAD: "a".repeat(40), "HEAD^{tree}": "b".repeat(40) }[args.at(-1)];
    }
    assert.ok(cwd.startsWith(build + path.sep));
    if (binary === process.execPath) {
      products.push(path.basename(cwd));
      if (args[0].endsWith("/nest.js")) {
        write(cwd, "dist/main.js", "app");
        write(cwd, "dist/tsconfig.build.tsbuildinfo", JSON.stringify({ root: cwd }));
        write(cwd, "dist/ai/ai.dto.js", 'const fields = ["includeSpans"]');
      } else {
        assert.ok(args[0].endsWith("/tsc"));
        write(cwd, cwd.endsWith("simple-sandbox") ? "lib/index.js" : "dist/index.js", "library");
      }
    } else {
      assert.equal(binary, "cmake");
      if (args[0] !== "--build") {
        const flags = args.find(value => value.startsWith("-DCMAKE_PROJECT_INCLUDE=")).split("=")[1];
        assert.ok(fs.readFileSync(flags, "utf8").includes("-ffile-prefix-map=" + path.dirname(flags) + "=."));
      }
      if (args[0] === "--build") {
        products.push(path.basename(cwd) + "-native");
        assert.equal(args.at(-1), "1");
        for (const file of cwd.endsWith("/judge")
          ? ["posix.node", "fs_native.node", "builtin_checker"]
          : ["sandbox.node"])
          write(cwd, "build/Release/" + file, file);
      }
    }
  });
  return { tree, build, products };
}

test("both build phases run in a private snapshot and bind the protocol consumed by the selected backend", t => {
  const { tree, build, products } = fixture(t);
  assert.throws(() => identifyTree(tree), /BUILD_REQUIRED/);
  write(tree, "apps/backend/dist/main.js", "unrelated previous build");
  buildStep("js", tree, build);
  assert.throws(() => buildStep("verify", tree, build), /ENOENT/);
  buildStep("native", tree, build);
  assert.deepEqual(products, ["judge-protocol", "simple-sandbox", "backend", "simple-sandbox-native", "judge-native"]);
  assert.equal(fs.readFileSync(path.join(tree, "apps/backend/dist/main.js"), "utf8"), "unrelated previous build");
  assert.equal(fs.readFileSync(path.join(build, "apps/backend/dist/main.js"), "utf8"), "app");
  assert.equal(
    fs.realpathSync(path.join(build, "apps/backend/node_modules/@libreoj/judge-protocol")),
    path.join(build, "packages/judge-protocol")
  );
  assert.throws(() => buildStep("js", tree, build), /EEXIST/);
  const record = buildStep("verify", tree, build);
  assert.match(record.buildRecord, /^[a-f0-9]{64}$/);
  assert.equal(record.includeSpans, true);
  const another = path.join(build, "different", "snapshot");
  fs.mkdirSync(path.dirname(another));
  buildStep("js", tree, another);
  buildStep("native", tree, another);
  assert.deepEqual(identifyTree(tree, another), record);
  assert.throws(() => buildStep("js", tree, path.join(tree, "apps/backend/src/build")), /OVERLAPS_SOURCE/);
});

test("changed checkout, staged sources, JS, sandbox and judge binaries invalidate the record independently", t => {
  const { tree, build } = fixture(t);
  buildStep("js", tree, build);
  buildStep("native", tree, build);
  for (const [dir, name, reason] of [
    [tree, "apps/backend/src/example.ts", /SOURCE_MISMATCH/],
    [build, "apps/judge/src/example.ts", /SOURCE_MISMATCH/],
    [build, "apps/backend/dist/main.js", /JAVASCRIPT_MISMATCH/],
    [build, "packages/judge-protocol/dist/index.js", /JAVASCRIPT_MISMATCH/],
    [build, "packages/simple-sandbox/lib/index.js", /JAVASCRIPT_MISMATCH/],
    [build, "apps/judge/build/Release/builtin_checker", /OUTPUT_MISMATCH/],
    [build, "packages/simple-sandbox/build/Release/sandbox.node", /OUTPUT_MISMATCH/]
  ]) {
    const file = path.join(dir, name);
    const before = fs.readFileSync(file);
    write(dir, name, "changed");
    assert.throws(() => identifyTree(tree, build), reason);
    write(dir, name, before);
  }
  const record = JSON.parse(fs.readFileSync(path.join(build, "build-record.json")));
  write(build, "build-record.json", JSON.stringify({ ...record, judge: "f".repeat(64) }));
  assert.throws(() => identifyTree(tree, build), /OUTPUT_MISMATCH/);
});

test("native build rejects source edits between steps before invoking CMake", t => {
  const { tree, build, products } = fixture(t);
  buildStep("js", tree, build);
  write(tree, "apps/judge/CMakeLists.txt", "different build inputs");
  assert.throws(() => buildStep("native", tree, build), /SOURCE_MISMATCH/);
  assert.equal(products.length, 3);
});

test("the deployed backend and the announced online worker must both match verified artifacts", async t => {
  const { tree, build } = fixture(t);
  buildStep("js", tree, build);
  buildStep("native", tree, build);
  const expected = identifyTree(tree, build);
  const stackDir = path.dirname(build);
  const snapshot = path.join(stackDir, "judge-program");
  for (const folder of ["packages/simple-sandbox/lib", "packages/judge-protocol/dist"])
    fs.cpSync(path.join(build, folder), path.join(snapshot, folder), { recursive: true });
  const runtime = { backend: { sha256: expected.backend }, workers: [{ online: true, build: expected.judge }] };
  const api = async route => {
    assert.equal(route, "ai/deploymentIdentity");
    return runtime;
  };
  const runner = { judgeProgram: expected.judge };
  await verifyRuntime(api, runner, expected, stackDir);
  await assert.rejects(verifyRuntime(api, {}, expected, stackDir), /JUDGE_BUILD_UNANNOUNCED/);
  runtime.workers[0].build = "f".repeat(64);
  await assert.rejects(verifyRuntime(api, runner, expected, stackDir), /JUDGE_BUILD_MISMATCH/);
  runtime.backend.sha256 = null;
  await assert.rejects(verifyRuntime(api, runner, expected, stackDir), /BACKEND_BUILD_MISMATCH/);
  write(snapshot, "packages/simple-sandbox/lib/index.js", "outdated");
  await assert.rejects(verifyRuntime(api, runner, expected, stackDir), /JUDGE_LIBRARY_MISMATCH/);
});

test("restart waits for a live judge build, rejects a different announcement and bounds a missing one", async t => {
  const { tree, build } = fixture(t);
  buildStep("js", tree, build);
  buildStep("native", tree, build);
  const expected = identifyTree(tree, build);
  const stackDir = path.dirname(build);
  for (const folder of ["packages/simple-sandbox/lib", "packages/judge-protocol/dist"])
    fs.cpSync(path.join(build, folder), path.join(stackDir, "judge-program", folder), { recursive: true });
  const runner = { judgeProgram: expected.judge };
  const backend = { sha256: expected.backend };
  const verify = (api, timeoutMs = 2000) => verifyRuntime(api, runner, expected, stackDir, { pollMs: 1, timeoutMs });
  for (const announced of [expected.judge, "f".repeat(64)]) {
    const snapshots = [
      [],
      [{ online: false, build: "f".repeat(64) }],
      [{ online: true, build: null }],
      [{ online: true, build: announced }]
    ];
    const verified = verify(async (route, _, { signal }) => {
      assert.equal(route, "ai/deploymentIdentity");
      signal.throwIfAborted();
      return { backend, workers: snapshots.shift() };
    });
    if (announced === expected.judge) await verified;
    else await assert.rejects(verified, /JUDGE_BUILD_MISMATCH/);
    assert.equal(snapshots.length, 0);
  }
  await assert.rejects(
    verify(async () => ({ backend, workers: [] }), 20),
    /JUDGE_RECONNECT_TIMEOUT/
  );
  const stalled = apiClient(
    { url: "http://127.0.0.1:28400", timeoutMs: 30000 },
    (_, { signal }) =>
      new Promise((resolve, reject) =>
        signal.addEventListener("abort", () => reject(Error("HTTP aborted")), { once: true })
      )
  );
  await assert.rejects(verify(stalled, 20), /JUDGE_RECONNECT_TIMEOUT/);
  const duplicate = { online: true, build: expected.judge };
  await assert.rejects(
    verify(async () => ({ backend, workers: [duplicate, duplicate] })),
    /JUDGE_WORKER_COUNT_MISMATCH/
  );
});

test("the command imports TypeScript helpers without muting other Node warnings", t => {
  const script = 'import "./deploy/benchmark/ai/run.mjs"; process.emitWarning("visible",{code:"TEST_OTHER_WARNING"})';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-warnings-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const log = path.join(dir, "warnings");
  const fd = fs.openSync(log, "wx", 0o600);
  let output;
  try {
    output = childProcess.spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: root,
      stdio: ["ignore", "ignore", fd],
      env: { PATH: process.env.PATH }
    });
  } finally {
    fs.closeSync(fd);
  }
  const warnings = fs.readFileSync(log, "utf8");
  assert.ifError(output.error);
  assert.equal(output.status, 0, warnings);
  assert.doesNotMatch(warnings, /MODULE_TYPELESS_PACKAGE_JSON/);
  assert.match(warnings, /TEST_OTHER_WARNING/);
});

test("capacity runs the selected snapshot with the same B1 variant and refuses drift before startup", async t => {
  const { capacityStack, optionsFor } = await import("../judge-load.mjs");
  const { settingsFor, armEnvironment } = await import("./arms.mjs");
  const { tree, build } = fixture(t);
  buildStep("js", tree, build);
  buildStep("native", tree, build);
  const plan = optionsFor({
    tree,
    build,
    arm: "current",
    variant: "B1",
    rootfs: "/image",
    account: "testworker",
    adapter: "responses",
    timing: "realistic",
    "time-scale": "30",
    execution: "judges"
  });
  const provider = { url: "http://127.0.0.1:28771" };
  const target = capacityStack(plan, provider);
  const identity = identifyTree(tree, build);
  const settings = settingsFor("current", identity, "B1");
  assert.equal(target.tree, build);
  assert.equal(target.identity.buildRecord, identity.buildRecord);
  assert.deepEqual(target.identity.settings, settings);
  assert.equal(target.identity.adapter, "responses");
  assert.equal(target.env.LLMOJ_AI_SHARED_QUALIFICATION, "1");
  assert.equal(target.env.LLMOJ_AI_DEPENDENCY_RECEIPTS, "1");
  assert.equal(target.env.LLMOJ_AI_REMOTE_PROMOTION, "1");
  assert.deepEqual(target.env, armEnvironment(plan, settings, provider));
  target.verifyBuild();
  assert.throws(() => capacityStack({ ...plan, arm: "B1" }, provider), /FROZEN_ARM_TREE_MISMATCH/);
  write(tree, "apps/backend/src/example.ts", "changed source");
  assert.throws(target.verifyBuild, /BUILD_SOURCE_MISMATCH/);
});
