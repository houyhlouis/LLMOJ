#!/usr/bin/env node
// Build into a new private directory, including for source trees mounted read-only.
import childProcess from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { createRequire } from "node:module";

// These workspace packages have no package.json module type. Use Node's
// synchronous loader for the two pure helpers without changing warning policy.
const require = createRequire(import.meta.url);
const { artifactIdentity } = require("../../../apps/backend/src/health/artifact-identity.ts");
const { judgeProgramDigest } = require("../../../apps/judge/src/judge-program.ts");

const kit = path.resolve(import.meta.dirname, "../../..");
const packages = ["apps/backend", "apps/judge", "packages/judge-protocol", "packages/simple-sandbox"];
const manifests = ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", ...packages.map(p => p + "/package.json")];
const javascript = ["apps/backend/dist", "packages/judge-protocol/dist", "packages/simple-sandbox/lib"];
const native = ["apps/judge/build/Release", "packages/simple-sandbox/build/Release"];
const digest = bytes => createHash("sha256").update(bytes).digest("hex");

export function inputs(tree) {
  return [
    ...manifests,
    ...packages.map(p => p + "/src"),
    "apps/backend/config-example.yaml",
    "apps/backend/tsconfig.json",
    "apps/backend/tsconfig.build.json",
    "apps/backend/nest-cli.json",
    "apps/judge/index.mjs",
    "apps/judge/tsconfig.json",
    "apps/judge/vendor/testlib/testlib.h",
    "packages/judge-protocol/tsconfig.json",
    "apps/judge/native",
    "apps/judge/CMakeLists.txt",
    "packages/simple-sandbox/native",
    "packages/simple-sandbox/CMakeLists.txt",
    ...fs
      .readdirSync(path.join(tree, "deploy"))
      .filter(file => file.endsWith("-schema.mjs"))
      .sort()
      .map(file => "deploy/" + file)
  ];
}

function hashFiles(base, paths, copyTo) {
  const hash = createHash("sha256");
  const visit = name => {
    const file = path.join(base, name);
    const stat = fs.lstatSync(file);
    if (stat.isDirectory()) {
      for (const child of fs.readdirSync(file).sort()) visit(name + "/" + child);
      return;
    }
    if (!stat.isFile() || fs.realpathSync(file) !== file) throw new Error("UNSAFE_BUILD_INPUT");
    // TypeScript records relative dependency paths here, which depend on the private
    // snapshot's depth. No compiler cache is executed by the backend or judge.
    if (paths === javascript && name.endsWith(".tsbuildinfo")) return;
    const bytes = fs.readFileSync(file);
    hash.update(JSON.stringify([name, digest(bytes)]) + "\n");
    if (copyTo) {
      const target = path.join(copyTo, name);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, bytes, { flag: "wx" });
    }
  };
  for (const file of paths) visit(file);
  return hash.digest("hex");
}

export function checkout(tree) {
  if (
    /^\/opt\/LLMOJ(?:\/|$)/.test(tree) ||
    fs.realpathSync(tree) !== tree ||
    fs.existsSync(path.join(tree, "config/install-complete.json"))
  )
    throw new Error("NOT_DISPOSABLE");
  const git = (...args) =>
    childProcess
      .execFileSync("git", ["--no-optional-locks", ...args], {
        cwd: tree,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"]
      })
      .trim();
  if (git("rev-parse", "--show-toplevel") !== tree) throw new Error("EXPECTED_CHECKOUT_ROOT");
  return {
    commit: git("rev-parse", "HEAD"),
    tree: git("rev-parse", "HEAD^{tree}"),
    modified: !!git("status", "--porcelain", "--ignored=matching", "--untracked-files=all", "--", ...inputs(tree))
  };
}

function privateDirectory(dir) {
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || fs.realpathSync(dir) !== dir || stat.uid !== process.getuid() || stat.mode & 0o077)
    throw new Error("EXPECTED_PRIVATE_BUILD");
}

// Share only pinned third-party modules: those installed here when both versions pin the same ones, else those
// installed in the measured checkout itself. Local imports, including the backend's @libreoj/judge-protocol, must
// resolve to this build's own workspace packages.
function dependencies(dir, tree, create) {
  const pinned = hashFiles(dir, manifests);
  const installed = [kit, tree].find(root => hashFiles(root, manifests) === pinned);
  if (!installed) throw new Error("DEPENDENCY_DEFINITIONS_DIFFER");
  for (const pkg of packages) {
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, pkg, "package.json")));
    for (const name of Object.keys({ ...manifest.dependencies, ...manifest.devDependencies })) {
      const local = {
        "@libreoj/judge-protocol": "packages/judge-protocol",
        "simple-sandbox": "packages/simple-sandbox"
      }[name];
      const target = local ? path.join(dir, local) : fs.realpathSync(path.join(installed, pkg, "node_modules", name));
      const link = path.join(dir, pkg, "node_modules", name);
      if (create) {
        fs.mkdirSync(path.dirname(link), { recursive: true });
        fs.symlinkSync(target, link);
      }
      if (fs.realpathSync(link) !== target) throw new Error("BUILD_DEPENDENCY_MISMATCH");
    }
  }
}

function save(dir, name, record) {
  fs.writeFileSync(path.join(dir, name), JSON.stringify(record) + "\n", { flag: "wx", mode: 0o600 });
}

function read(dir, name) {
  privateDirectory(dir);
  const file = path.join(dir, name);
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > 4096 || stat.uid !== process.getuid() || stat.mode & 0o077)
    throw new Error("EXPECTED_PRIVATE_BUILD_RECORD");
  return JSON.parse(fs.readFileSync(file));
}

function run(dir, binary, ...args) {
  childProcess.execFileSync(binary, args, {
    cwd: dir,
    stdio: "inherit",
    env: {
      PATH: path.dirname(process.execPath) + path.delimiter + process.env.PATH,
      HOME: dir,
      TMPDIR: dir,
      LANG: "C.UTF-8"
    }
  });
}

function compileJS(dir) {
  for (const pkg of ["packages/judge-protocol", "packages/simple-sandbox", "apps/backend"]) {
    const cwd = path.join(dir, pkg);
    if (pkg === "apps/backend") run(cwd, process.execPath, "node_modules/@nestjs/cli/bin/nest.js", "build");
    else
      run(
        cwd,
        process.execPath,
        "node_modules/typescript/bin/tsc",
        "-p",
        pkg === "packages/simple-sandbox" ? "src" : "tsconfig.json"
      );
  }
}

function compileNative(dir) {
  const headers = path.resolve(path.dirname(process.execPath), "../include/node");
  if (!fs.existsSync(path.join(headers, "node_api.h"))) throw new Error("REQUIRE_NODE_HEADERS");
  // Keep __FILE__ diagnostics and the resulting ELF identities reproducible
  // across directories. The judge project sets CMAKE_CXX_FLAGS itself.
  const flags = path.join(dir, "path-mapping.cmake");
  fs.writeFileSync(flags, 'add_compile_options("-ffile-prefix-map=' + dir + '=.")\n', { flag: "wx", mode: 0o600 });
  for (const pkg of ["packages/simple-sandbox", "apps/judge"]) {
    const cwd = path.join(dir, pkg);
    if (fs.existsSync(path.join(cwd, "build"))) throw new Error("NATIVE_BUILD_NOT_FRESH");
    run(
      cwd,
      "cmake",
      "-S",
      ".",
      "-B",
      "build",
      "-DCMAKE_BUILD_TYPE=Release",
      "-DCMAKE_PROJECT_INCLUDE=" + flags,
      "-DCMAKE_CXX_FLAGS=-DBUILDING_NODE_EXTENSION",
      "-DCMAKE_JS_INC=" + headers,
      "-DCMAKE_LIBRARY_OUTPUT_DIRECTORY=" + path.join(cwd, "build/Release")
    );
    run(cwd, "cmake", "--build", "build", "--parallel", "1");
  }
}

function verifySource(tree, dir, record) {
  if (
    record.version !== 1 ||
    record.arch !== process.arch ||
    record.node !== process.version ||
    record.source !== hashFiles(tree, inputs(tree)) ||
    record.source !== hashFiles(dir, inputs(dir))
  )
    throw new Error("BUILD_SOURCE_MISMATCH");
  if (record.javascript !== hashFiles(dir, javascript)) throw new Error("BUILD_JAVASCRIPT_MISMATCH");
}

export function buildStep(step, tree, dir) {
  if (!["js", "native", "verify"].includes(step)) throw new Error("EXPECTED_JS_NATIVE_OR_VERIFY");
  if (step === "verify") return identifyTree(tree, dir);
  const revision = checkout(tree);
  if (step === "js") {
    if (inputs(tree).some(name => dir.startsWith(path.join(tree, name) + path.sep)))
      throw new Error("BUILD_OVERLAPS_SOURCE");
    if (
      /^\/opt\/LLMOJ(?:\/|$)/.test(dir) ||
      fs.realpathSync(path.dirname(dir)) !== path.dirname(dir) ||
      !/^(?:\/[A-Za-z0-9_.-]+)+$/.test(dir)
    )
      throw new Error("INVALID_BUILD_DIRECTORY");
    fs.mkdirSync(dir, { mode: 0o700 });
    privateDirectory(dir);
    const source = hashFiles(tree, inputs(tree), dir);
    dependencies(dir, tree, true);
    compileJS(dir);
    const record = {
      version: 1,
      revision,
      arch: process.arch,
      node: process.version,
      source,
      javascript: hashFiles(dir, javascript)
    };
    verifySource(tree, dir, record);
    save(dir, "javascript-record.json", record);
    return record;
  }
  const record = read(dir, "javascript-record.json");
  if (!isDeepStrictEqual(record.revision, revision)) throw new Error("BUILD_REVISION_MISMATCH");
  verifySource(tree, dir, record);
  dependencies(dir, tree, false);
  compileNative(dir);
  verifySource(tree, dir, record);
  const output = buildOutputs(dir);
  const complete = { ...record, ...output };
  save(dir, "build-record.json", complete);
  return complete;
}

function buildOutputs(dir) {
  const backend = artifactIdentity(path.join(dir, "apps/backend/dist"));
  const required = [
    "apps/backend/dist/main.js",
    "packages/judge-protocol/dist/index.js",
    "packages/simple-sandbox/lib/index.js",
    ...["posix.node", "fs_native.node", "builtin_checker"].map(f => native[0] + "/" + f),
    native[1] + "/sandbox.node"
  ];
  if (!backend.sha256 || !required.every(name => fs.statSync(path.join(dir, name))?.size > 0))
    throw new Error("INCOMPLETE_BUILD");
  return {
    backend: backend.sha256,
    judge: judgeProgramDigest(dir),
    native: hashFiles(dir, native),
    libraries: hashFiles(dir, javascript.slice(1)),
    includeSpans: /\bincludeSpans\b/.test(fs.readFileSync(path.join(dir, "apps/backend/dist/ai/ai.dto.js"), "utf8"))
  };
}

export function identifyTree(tree, dir) {
  if (!dir) throw new Error("BUILD_REQUIRED");
  const record = read(dir, "build-record.json");
  const revision = checkout(tree);
  if (!isDeepStrictEqual(record.revision, revision)) throw new Error("BUILD_REVISION_MISMATCH");
  verifySource(tree, dir, record);
  dependencies(dir, tree, false);
  const output = buildOutputs(dir);
  if (!Object.entries(output).every(([field, value]) => record[field] === value))
    throw new Error("BUILD_OUTPUT_MISMATCH");
  return {
    ...revision,
    ...output,
    arch: record.arch,
    node: record.node,
    source: record.source,
    javascript: record.javascript,
    buildRecord: digest(JSON.stringify(record))
  };
}

export async function verifyRuntime(api, runner, expected, stackDir, { timeoutMs = 30000, pollMs = 250, signal } = {}) {
  // The judge's protocol digest covers native binaries and TS sources. Verify
  // the compiled workspace libraries in the actual read-only mount separately.
  if (hashFiles(path.join(stackDir, "judge-program"), javascript.slice(1)) !== expected.libraries)
    throw new Error("JUDGE_LIBRARY_MISMATCH");
  if (!runner?.judgeProgram) throw new Error("JUDGE_BUILD_UNANNOUNCED");
  if (runner.judgeProgram !== expected.judge) throw new Error("JUDGE_BUILD_MISMATCH");
  // The backend starts answering HTTP before the judge's new session publishes
  // capabilities. Bound both the polls and the wait between them.
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(new Error("JUDGE_RECONNECT_TIMEOUT")), timeoutMs);
  const stop = signal ? AbortSignal.any([deadline.signal, signal]) : deadline.signal;
  try {
    for (;;) {
      stop.throwIfAborted();
      const deployment = await api("ai/deploymentIdentity", {}, { signal: stop });
      stop.throwIfAborted();
      if (deployment?.backend?.sha256 !== expected.backend) throw new Error("BACKEND_BUILD_MISMATCH");
      const online = deployment.workers?.filter(row => row.online) || [];
      if (online.length > 1) throw new Error("JUDGE_WORKER_COUNT_MISMATCH");
      if (online[0]?.build) {
        if (online[0].build !== expected.judge) throw new Error("JUDGE_BUILD_MISMATCH");
        return;
      }
      await pause(pollMs, undefined, { signal: stop });
    }
  } catch (error) {
    stop.throwIfAborted();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      tree: { type: "string" },
      build: { type: "string" }
    }
  });
  if (!values.tree || !values.build || positionals.length !== 1)
    throw new Error("node deploy/benchmark/ai/build.mjs js|native|verify --tree DIR --build DIR");
  console.log(JSON.stringify(buildStep(positionals[0], path.resolve(values.tree), path.resolve(values.build))));
}
