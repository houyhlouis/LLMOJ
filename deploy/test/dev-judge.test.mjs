import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { EventEmitter, once } from "node:events";
import net from "node:net";
import test from "node:test";
import {
  backendConfig,
  backendVariables,
  newSecrets,
  openState,
  portsFor,
  run,
  processRecord,
  saveJudgeAccount,
  stackDatabaseOptions
} from "../dev/stack.mjs";
import {
  builtIn,
  dependenciesFor,
  judge,
  judgeOptions,
  launchUnit,
  prepareJudgeLog,
  prepareProgram,
  readEarlierJudge,
  stopUnit,
  unitArguments,
  unitName,
  validateModules,
  validateStack
} from "../dev/judge.mjs";
import { forwardWorker, judgeConfig, verifyBackend, workerCache } from "../dev/judge-entry.mjs";
import {
  benchmarkConfig,
  benchmarkEnvironment,
  credentialGuard,
  readQuery,
  ready,
  stackFailure,
  withStack
} from "../dev/benchmark-stack.mjs";
import {
  checkAccount,
  assertIdle,
  inspectOwnership,
  prepareExchange,
  reserveAccount,
  verifyOwnedFiles
} from "../dev/judge-account.mjs";
import { assertConnected, assertListener, peerHttp, processStamp } from "../dev/ownership.mjs";
import { client } from "../benchmark/ai/site.mjs";
import { readConnectedJudge, verifyJudgeSession } from "../bootstrap-services.mjs";

const dir = "/var/tmp/fixture",
  tree = "/home/contributor/code";
const state = { dir, base: 28500, id: "local-fixture", judgeAccount: { uid: 1234, gid: 1235, name: "fixture-runner" } };
const options = { dir, tree, account: "fixture-runner", rootfs: "/srv/sandbox-image" };
const caller = { uid: 1001, gid: 1002, node: "/usr/bin/node" };
function temporary(t) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "judge-dev-"));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  return folder;
}

test("judge startup requires fresh presence and an announcement from the registered session", async () => {
  const values = new Map([["judge-client-session-id:4", "current"]]);
  const redis = { get: key => values.get(key), mget: (...keys) => keys.map(key => values.get(key) ?? null) };
  const account = randomUUID();
  const check = () => verifyJudgeSession({ query: async () => [{ id: 4 }] }, redis, account);
  await assert.rejects(check(), /not connected/);
  const heartbeat = (sessionId, seenAt = Date.now()) =>
    values.set("judge-client-last-seen:4", JSON.stringify({ sessionId, seenAt }));
  const announce = (sessionId, capabilities) =>
    values.set("judge-client-live-capabilities:4", JSON.stringify({ sessionId, capabilities }));
  values.set("judge-client-session-revoked:4", "0");
  heartbeat("old");
  announce("current", null);
  await assert.rejects(check(), /not connected/);
  heartbeat("current", Date.now() - 61000);
  await assert.rejects(check(), /not connected/);
  heartbeat("current");
  assert.equal(await check(), 4);
  announce("old", { executionSlots: 3 });
  await assert.rejects(check(), /not connected/);
  announce("current", { executionSlots: 2 });
  assert.equal(await check(), 4);
  values.set("judge-client-capabilities:4", JSON.stringify({ executionSlots: 3 }));
  assert.deepEqual(await readConnectedJudge({ query: async () => [{ id: 4 }] }, redis, account),
    { id: 4, capabilities: { executionSlots: 2 } });
  values.set("judge-client-session-revoked:4", "1");
  await assert.rejects(check(), /not connected/);
});

test("a comparison recognizes the judge of a version that records only the session and its capabilities", async () => {
  const values = new Map();
  const redis = { mget: (...keys) => keys.map(key => values.get(key) ?? null) };
  assert.equal(await readEarlierJudge(redis, 4), null);
  values.set("judge-client-session-id:4", "current");
  assert.deepEqual(await readEarlierJudge(redis, 4), { id: 4, capabilities: null });
  values.set("judge-client-capabilities:4", JSON.stringify({ executionSlots: 3 }));
  assert.deepEqual(await readEarlierJudge(redis, 4), { id: 4, capabilities: { executionSlots: 3 } });
  // The current version says itself what's connected now
  values.set("judge-client-live-capabilities:4", JSON.stringify({ sessionId: "old", capabilities: {} }));
  assert.equal(await readEarlierJudge(redis, 4), null);
});

test("transient unit isolates the checkout, slots, image, data and private local exchange", () => {
  const args = unitArguments(state, options, caller);
  const unit = unitName(state, caller.uid);
  const runtime = unit.slice(0, -".service".length);
  assert.match(unit, /^llmoj-dev-judge-[0-9a-f]{24}\.service$/);
  assert.notEqual(unitName({ ...state, id: "different" }, caller.uid), unit);
  assert.notEqual(unitName(state, 1003), unit);
  for (const required of [
    "--unit=" + unit,
    "--collect",
    "--property=Delegate=cpu memory pids",
    "--property=DelegateSubgroup=supervisor",
    "--property=RuntimeDirectory=" + runtime,
    "--property=RuntimeDirectoryMode=0711",
    "--property=TemporaryFileSystem=/run/" + runtime + "/cache:rw,exec,nodev,nosuid,size=256M,mode=0711",
    "--setenv=SWC_NATIVE_BINDING_CACHE=/run/" + runtime + "/cache/launcher",
    "--property=StandardOutput=append:" + dir + "/judge.log",
    "--property=StandardError=inherit",
    "--property=BindPaths=" + dir + "/judge.log",
    "--property=BindReadOnlyPaths=" + dir + "/minio.pid",
    "--setenv=LLMOJ_DEV_MINIO_PORT=28505",
    "--property=BindReadOnlyPaths=" + options.rootfs + ":" + dir + "/image",
    "--property=BindReadOnlyPaths=" + dir + "/ai-sample-inputs",
    "--property=BindReadOnlyPaths=" + dir + "/backend-origin",
    "--property=InaccessiblePaths=-/opt/LLMOJ",
    "--property=BindPaths=" + dir + "/judge-output",
    "--setenv=LIBREOJ_JUDGE_USER=" + options.account,
    "--setenv=LLMOJ_DEV_UID=1234",
    "--property=WorkingDirectory=" + dir + "/tree/apps/judge"
  ])
    assert.ok(args.includes(required), required);
  assert.ok(
    !args.some(
      arg =>
        arg.includes(tree + ":") ||
        arg.includes("CPUAccounting=") ||
        arg.includes("SKIP_SECURITY_CHECK") ||
        /libreoj-judge\.service/.test(arg) ||
        (arg.includes("/opt/LLMOJ") && arg !== "--property=InaccessiblePaths=-/opt/LLMOJ")
    )
  );
  const [uid, gid, port, slots, memoryMiB, aiSlots, sample] = args.slice(-7).map(Number);
  assert.equal(sample, 0);
  assert.equal(unitArguments(state, { ...options, sample: true }, caller).at(-1), "1");
  assert.equal(uid, caller.uid);
  const config = judgeConfig({ dir, port, gid, slots, memoryMiB, aiSlots, rootfsId: "a".repeat(64) });
  assert.equal(config.serverUrl, "http://127.0.0.1:28500");
  assert.deepEqual(config.taskWorkingDirectories, [dir + "/slot-0", dir + "/slot-1"]);
  for (const folder of config.taskWorkingDirectories)
    assert.ok(args.some(arg => arg.startsWith("--property=TemporaryFileSystem=" + folder + ":size=512M,")));
  assert.equal(config.maxConcurrentTasks, 2);
  assert.equal(config.memoryBudget, 1024);
  assert.equal(config.aiExecutionSlots, 1);
  assert.ok(config.taskConsumingThreads > config.aiExecutionSlots);
  assert.equal(config.sandbox.syscallFilter, true);
  assert.equal(config.sandbox.rootfs, dir + "/image");
  assert.equal(config.aiRunnerGid, caller.gid);
  assert.equal(config.aiGeneratedDirectory, backendVariables(dir).HYHOJ_AI_GENERATED_DIR);
  assert.equal(config.aiRunnerSocket, dir + "/judge-output/runner.sock");
});

test("real SWC startup uses private cache roots despite an unsafe stack ancestor and a service without HOME uses sticky temp", t => {
  const checkout = path.resolve(import.meta.dirname, "../..");
  const trusted = [checkout, os.tmpdir(), "/var/tmp"].find(folder => {
    if (!fs.existsSync(folder) || fs.realpathSync(folder) !== folder) return false;
    for (let dir = folder; dir !== "/"; dir = path.dirname(dir)) {
      const stat = fs.statSync(dir);
      if (![0, process.getuid()].includes(stat.uid) || (stat.mode & 0o022 && !(stat.mode & 0o1000))) return false;
    }
    return true;
  });
  assert.ok(trusted, "SWC requires a secure temporary directory.");
  const scratch = fs.mkdtempSync(path.join(trusted, ".swc-probe-"));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const runtime = path.join(scratch, "cache");
  fs.mkdirSync(runtime, { mode: 0o711 });
  const writable = path.join(scratch, "untrusted");
  fs.mkdirSync(writable);
  fs.chmodSync(writable, 0o777);
  const stackHome = path.join(writable, "stack");
  fs.mkdirSync(stackHome, { mode: 0o700 });
  const productionTmp = path.join(scratch, "sticky");
  fs.mkdirSync(productionTmp);
  fs.chmodSync(productionTmp, 0o1777);
  const probe = env => {
    const log = path.join(scratch, "probe.log");
    const fd = fs.openSync(log, "w", 0o600);
    try {
      const run = spawnSync(
        process.execPath,
        [
          "-r",
          "@swc-node/register",
          "-e",
          'require("@swc/core").transformSync("const n:number = 2;", {jsc:{parser:{syntax:"typescript"}}});'
        ],
        {
          cwd: path.join(checkout, "apps/judge"),
          env: { PATH: process.env.PATH, ...env },
          stdio: ["ignore", fd, fd],
          timeout: 15000
        }
      );
      return { code: run.status, output: fs.readFileSync(log, "utf8") };
    } finally {
      fs.closeSync(fd);
    }
  };
  const original = { HOME: stackHome, TMPDIR: stackHome };
  const failed = probe(original);
  assert.notEqual(failed.code, 0);
  assert.match(failed.output, /cache root has a parent writable|ERR_SWC_NATIVE_CACHE/);
  const worker = workerCache(runtime, { uid: process.getuid(), gid: process.getgid() });
  assert.equal(fs.statSync(worker).mode & 0o777, 0o700);
  for (const root of [path.join(runtime, "launcher"), worker]) {
    const launch = probe({ ...original, SWC_NATIVE_BINDING_CACHE: root });
    assert.equal(launch.code, 0, launch.output);
    assert.ok(fs.readdirSync(root, { recursive: true }).some(file => file.endsWith(".node")));
  }
  assert.throws(() => workerCache(writable, { uid: process.getuid(), gid: process.getgid() }), /Invalid private/);
  for (const unit of ["deploy/systemd/libreoj-judge.service", "deploy/judge_units.py"]) {
    const text = fs.readFileSync(path.join(checkout, unit), "utf8");
    assert.match(text, /-r @swc-node\/register index.mjs/);
    assert.doesNotMatch(text, /Environment=(?:HOME|TMPDIR|SWC_NATIVE_BINDING_CACHE|XDG_CACHE_HOME)=/);
  }
  const installed = probe({ TMPDIR: productionTmp, NODE_ENV: "production" });
  assert.equal(installed.code, 0, installed.output);
  const unavailableHome = path.join(scratch, "no-home");
  fs.writeFileSync(unavailableHome, "");
  const serviceWorker = probe({ HOME: unavailableHome, TMPDIR: productionTmp, NODE_ENV: "production" });
  assert.equal(serviceWorker.code, 0, serviceWorker.output);
  const accountCache = path.join(productionTmp, "swc-native-" + process.getuid());
  assert.equal(fs.statSync(accountCache).mode & 0o777, 0o700);
});

test("only the active stack and its privileged exchange are scanned for judge-owned files", t => {
  const batch = temporary(t);
  const stack = path.join(batch, "trial");
  const other = path.join(batch, "unrelated");
  for (const pathName of [stack, other, path.join(stack, "judge-output")]) fs.mkdirSync(pathName);
  fs.writeFileSync(path.join(other, "leftover"), "unrelated");
  fs.symlinkSync(other, path.join(stack, "link"));
  const user = process.getuid();
  const unusedUid = user === 60002 ? 60003 : 60002;
  inspectOwnership(stack, user, unusedUid);
  inspectOwnership(stack, user, unusedUid, true);
  assert.throws(() => inspectOwnership(stack, unusedUid, user), /unrelated stack files/);
});

test("benchmark collection survives a minute of idle time, bounds each query and suppresses driver errors", async () => {
  const database = backendConfig(portsFor(state.base), newSecrets()).services.database;
  const opts = stackDatabaseOptions(database);
  const now = { ms: 0 };
  const secret = randomUUID();
  let last = 0;
  const connection = {
    async query(statement, [duration]) {
      if (opts.socketTimeout && now.ms - last > opts.socketTimeout) throw new Error("ER_CMD_CONNECTION_CLOSED");
      if (opts.queryTimeout && duration > opts.queryTimeout)
        throw Object.assign(new Error(secret), { code: "ER_QUERY_TIMEOUT" });
      last = now.ms + duration;
      return [{ statement }];
    }
  };
  assert.equal(opts.connectTimeout, 5000);
  assert.equal(opts.queryTimeout, 10000);
  now.ms += 60000;
  assert.deepEqual(await readQuery(connection, "SELECT 1", [10]), [{ statement: "SELECT 1" }]);
  await assert.rejects(
    readQuery(connection, "SELECT 1", [10001]),
    error => stackFailure(error) === "QUERY_FAILED" && !error.message.includes(secret)
  );
  await assert.rejects(readQuery(connection, "UPDATE item SET x=0"), /QUERY_FAILED/);
  assert.equal(stackFailure({ code: secret }), null);
});

test("the transient judge log is private and refuses symbolic links and unrelated hard links", t => {
  const folder = temporary(t);
  const log = path.join(folder, "judge.log"),
    target = path.join(folder, "leave-alone");
  prepareJudgeLog(folder);
  assert.equal(fs.statSync(log).mode & 0o777, 0o600);
  fs.writeFileSync(log, "first boot");
  prepareJudgeLog(folder);
  assert.equal(fs.readFileSync(log, "utf8"), "first boot");
  fs.renameSync(log, target);
  fs.symlinkSync(target, log);
  assert.throws(() => prepareJudgeLog(folder));
  fs.unlinkSync(log);
  fs.linkSync(target, log);
  assert.throws(() => prepareJudgeLog(folder));
  assert.equal(fs.readFileSync(target, "utf8"), "first boot");
});

test("unit arguments reject installed ports, related services, unsafe paths and invalid capacity", () => {
  for (const port of [80, 1996, 2020, 13306, 16379, 19000, 29533, 65530]) assert.throws(() => validateStack(dir, port));
  for (const invalid of [
    { rootfs: "/path:/" },
    { rootfs: "/a b" },
    { rootfs: "/" },
    { tree: "/foo\n--property=User=root" },
    { account: "root" },
    { account: "libreoj-judge" },
    { account: "-flag" },
    { tree: "/opt/LLMOJ" },
    { tree: "/home/%n" },
    { tree: "/home/../home" },
    { slots: 0 },
    { slots: 512 },
    { slots: 1, aiSlots: 2 },
    { memoryMiB: 0 },
    { memoryMiB: 1.25 },
    { aiSlots: 0 }
  ])
    assert.throws(() => judgeOptions({ ...options, ...invalid }));
  for (const input of [{ uid: 0 }, { gid: 0 }, { node: "/bad:node" }])
    assert.throws(() => unitArguments(state, options, { ...caller, ...input }));
  assert.equal(judgeOptions({ ...options, slots: 1, aiSlots: 1 }).aiSlots, 1);
  assert.equal(judgeOptions({ ...options, slots: 3, aiSlots: 3 }).aiSlots, 2);
  const args = unitArguments(state, { ...options, slots: 10 }, caller);
  assert.ok(args.includes("--setenv=UV_THREADPOOL_SIZE=22"));
});

test("only matching native inputs allow a prebuilt module on a read-only checkout", t => {
  const current = temporary(t),
    other = temporary(t);
  for (const folder of [current, other]) {
    fs.mkdirSync(path.join(folder, "src"));
    fs.writeFileSync(path.join(folder, "src/module.cc"), "native");
  }
  fs.writeFileSync(path.join(current, "built"), "output");
  assert.equal(builtIn(other, ["built"], ["src"], current), current);
  fs.writeFileSync(path.join(other, "src/module.cc"), "different");
  assert.throws(() => builtIn(other, ["built"], ["src"], current), /matching/);
  assert.deepEqual(fs.readdirSync(other), ["src"]);
});

test("the mounted dependency paths resolve pnpm links to the sandbox, protocol and registry packages", () => {
  const root = path.resolve(import.meta.dirname, "../..");
  validateModules(root);
  const args = unitArguments(state, { ...options, tree: root }, caller);
  for (const name of ["node_modules/.pnpm", "apps/judge/node_modules", "packages/simple-sandbox/node_modules"])
    assert.ok(args.includes("--property=BindReadOnlyPaths=" + root + "/" + name + ":" + dir + "/tree/" + name));
});

test("a build of another version runs on the packages of the checkout its links lead to, if both pin the same", t => {
  const checkout = temporary(t),
    build = temporary(t);
  const installed = "node_modules/.pnpm/dep@1/node_modules/dep";
  for (const dir of [checkout, build]) {
    for (const name of ["apps/judge/node_modules", "packages/simple-sandbox/node_modules"])
      fs.mkdirSync(path.join(dir, name), { recursive: true });
    fs.writeFileSync(path.join(dir, "apps/judge/package.json"), JSON.stringify({ dependencies: { dep: "1" } }));
    fs.writeFileSync(path.join(dir, "packages/simple-sandbox/package.json"), JSON.stringify({ dependencies: {} }));
    for (const name of ["pnpm-lock.yaml", "pnpm-workspace.yaml"]) fs.writeFileSync(path.join(dir, name), "pins");
  }
  fs.mkdirSync(path.join(checkout, installed), { recursive: true });
  const link = path.join("apps/judge/node_modules/dep");
  fs.symlinkSync(path.join("../../..", installed), path.join(checkout, link));
  fs.symlinkSync(path.join(checkout, installed), path.join(build, link));
  assert.equal(dependenciesFor(build), checkout);
  assert.equal(dependenciesFor(checkout), checkout);
  fs.writeFileSync(path.join(checkout, "pnpm-lock.yaml"), "other pins");
  assert.throws(() => dependenciesFor(build));
});

test("judge snapshot copies the runtime only, handles restrictive builder modes and refuses links", t => {
  const target = temporary(t),
    source = temporary(t);
  const files = [
    "apps/judge/index.mjs",
    "apps/judge/package.json",
    "apps/judge/tsconfig.json",
    "apps/judge/src/index.ts",
    "apps/judge/native/posix.cc",
    "apps/judge/vendor/testlib/testlib.h",
    "apps/judge/build/Release/posix.node",
    "apps/judge/build/Release/fs_native.node",
    "apps/judge/build/Release/builtin_checker",
    "packages/simple-sandbox/package.json",
    "packages/simple-sandbox/src/index.ts",
    "packages/simple-sandbox/native/addon.cc",
    "packages/simple-sandbox/lib/index.js",
    "packages/simple-sandbox/build/Release/sandbox.node",
    "packages/judge-protocol/package.json",
    "packages/judge-protocol/dist/index.js",
    "packages/judge-protocol/src/index.ts"
  ];
  for (const name of [...files, "private", "apps/judge/local.yaml"]) {
    const file = path.join(source, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, name, { mode: 0o600 });
  }
  prepareProgram(target, source);
  const snapshot = path.join(target, "judge-program");
  for (const name of files) {
    assert.equal(fs.readFileSync(path.join(snapshot, name), "utf8"), name);
    assert.equal(fs.statSync(path.join(snapshot, name)).mode & 0o777, name.endsWith("builtin_checker") ? 0o755 : 0o644);
    assert.equal(fs.statSync(path.join(source, name)).mode & 0o777, 0o600);
  }
  for (const name of ["private", "apps/judge/local.yaml"])
    assert.equal(fs.existsSync(path.join(snapshot, name)), false);
  fs.symlinkSync(path.join(source, "private"), path.join(source, "apps/judge/src/link"));
  assert.throws(() => prepareProgram(temporary(t), source), /regular file/);
});

test("benchmark environment confines backend paths and never inherits unrelated service settings", () => {
  const host = "127.0.0.1:41111";
  const env = benchmarkEnvironment({ dir, execution: "judges", env: { HYHOJ_AI_PRIVATE_HOSTS: host } });
  assert.equal(env.LLMOJ_AI_EXECUTION, "judges");
  assert.equal(env.HYHOJ_AI_PRIVATE_HOSTS, host);
  assert.equal(env.LIBREOJ_SCHEMA_SYNC, "0");
  for (const key of [
    "TMPDIR",
    "LIBREOJ_CONFIG_FILE",
    "HYHOJ_AI_STATE_DIR",
    "HYHOJ_AI_GENERATED_DIR",
    "HYHOJ_AI_SAMPLE_INPUTS_DIR",
    "HYHOJ_AI_RUNNER_SOCKET",
    "HYHOJ_ARCHIVE_WORK_DIRECTORY",
    "HYHOJ_PUBLIC_DIR"
  ])
    assert.ok(env[key].startsWith(dir + "/"));
  for (const env of [
    { LIBREOJ_CONFIG_FILE: "other" },
    { LLMOJ_AI_EXECUTION: "judges" },
    { HYHOJ_AI_PRIVATE_HOSTS: "127.0.0.1" }
  ])
    assert.throws(() => benchmarkEnvironment({ dir, env }));
  const config = backendConfig(portsFor(state.base), newSecrets());
  const copy = benchmarkConfig(config);
  assert.deepEqual(copy.services, config.services);
  assert.equal(config.security.proofOfWork.difficulty, 4);
  assert.equal(copy.security.proofOfWork.difficulty, 2);
});

test(
  "a marked judge blocks reset and an unrelated directory cannot be stopped or benchmarked",
  {
    skip: process.platform !== "linux" || process.getuid?.() === 0
  },
  async t => {
    const saved = process.umask();
    t.after(() => process.umask(saved));
    const dir = temporary(t);
    openState(dir, true);
    fs.writeFileSync(path.join(dir, "judge-unit"), "unrelated");
    await assert.rejects(run({ command: "reset", dir }), /Stop the disposable judge/);
    await assert.rejects(
      judge("stop", { dir }),
      error =>
        /another stack/.test(error.message) &&
        stackFailure(error) === "JUDGE_STOP_FAILED" &&
        error.logFile === path.join(dir, "judge.log")
    );
    const empty = temporary(t);
    await assert.rejects(
      judge("start", { ...options, dir: empty }),
      error => stackFailure(error) === "JUDGE_START_FAILED" && error.logFile === path.join(empty, "judge.log")
    );
    await assert.rejects(
      withStack({ ...options, dir, tree: process.cwd() }, () => assert.fail()),
      /fresh private/
    );
    assert.equal(fs.readFileSync(path.join(dir, "judge-unit"), "utf8"), "unrelated");
  }
);

function procTree(t) {
  const proc = temporary(t);
  const boot = randomUUID();
  const write = (name, text) => {
    const file = path.join(proc, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };
  write("sys/kernel/random/boot_id", boot + "\n");
  write("net/tcp", "");
  const listen = (port, inode, ipv6 = false, address = ipv6 ? "0000000000000000FFFF00000100007F" : "0100007F") => {
    const table = "net/" + (ipv6 ? "tcp6" : "tcp");
    write(table, ` 0: ${address}:${port.toString(16)} 00000000:0000 0A 0:0 0:0 0 1001 0 ${inode}\n`);
  };
  const task = (pid, inode, parent = 1, children = [], start = 42, uid = 1001) => {
    const fields = ["S", parent, ...Array(17).fill(0), start];
    write(pid + "/stat", pid + " (child w) ith spaces) " + fields.join(" ") + " 0\n");
    write(pid + "/status", "Name: child\nUid:\t" + [uid, uid, uid, uid].join(" ") + "\n");
    write(pid + "/task/" + pid + "/children", children.join(" "));
    const folder = path.join(proc, String(pid), "fd");
    fs.mkdirSync(folder, { recursive: true });
    fs.symlinkSync("socket:[" + inode + "]", path.join(folder, String(inode)));
    return { pid, stamp: boot + ":" + start };
  };
  return { proc, task, listen, write };
}

test("a dedicated account is mandatory and stays pinned to its stack, including after the judge exits", t => {
  const temp = temporary(t);
  const marker = openState(temp, true);
  const good = { uid: 701, gid: 702, name: "llmoj-dev-judge", shell: "/usr/sbin/nologin" };
  for (const bad of [
    { name: "root" },
    { name: "libreoj" },
    { name: "libreoj-judge" },
    { name: "mysql" },
    { name: "redis" },
    { name: "www-data" },
    { name: "minio" },
    { name: "nobody" },
    { name: "" },
    { uid: 0 },
    { uid: caller.uid },
    { gid: caller.gid },
    { gid: 0 },
    { shell: "/bin/bash" },
    { shell: "/tmp/false" }
  ])
    assert.throws(() => checkAccount({ ...good, ...bad }, caller));
  const pin = checkAccount(good, caller);
  saveJudgeAccount(marker, pin);
  const stored = openState(temp, false).judgeAccount;
  assert.deepEqual(stored, pin);
  assert.deepEqual(checkAccount(good, caller, stored), pin);
  for (const change of [{ name: "other" }, { uid: 710 }, { gid: 710 }])
    assert.throws(() => checkAccount({ ...good, ...change }, caller, stored), /changed/);
  const { proc, task } = procTree(t);
  task(201, 455, 1, [], 2, caller.uid);
  assertIdle(good.uid, proc);
  task(202, 456, 1, [], 3, good.uid);
  assert.throws(() => assertIdle(good.uid, proc), /outside this unit/);
});

test("owned files require a privileged proof for this account and the original directory inodes", t => {
  const folder = path.join(temporary(t), "judge-output");
  fs.mkdirSync(folder);
  const file = path.join(folder, "generated", "answer");
  const proof = path.join(folder, "origin.json");
  const check = files => verifyOwnedFiles(files, caller.uid, 702);
  assert.throws(() => check(["/home/unrelated.txt"]), /unrelated/);
  assert.throws(() => check([file]));
  prepareExchange(folder, caller.uid, caller.gid, 702, false);
  fs.writeFileSync(file, "fixture");
  if (process.getuid() !== 0) assert.throws(() => check([file]));
  const realStat = fs.fstatSync;
  t.mock.method(fs, "fstatSync", fd => {
    const stat = realStat(fd);
    if (stat.ino === fs.lstatSync(proof).ino) stat.uid = 0;
    return stat;
  });
  check([file]);
  assert.throws(() => verifyOwnedFiles([file], caller.uid, 703));
  assert.throws(() => check([path.join(folder, "scheduler")]));
  fs.renameSync(path.dirname(file), path.dirname(file) + ".old");
  fs.mkdirSync(path.dirname(file));
  assert.throws(() => check([file]));
});

test("failed launch never stops a same-name service and only the registered invocation can be stopped", t => {
  const stack = openState(temporary(t), true);
  const launches = [],
    stops = [];
  let current = { invocation: "1".repeat(32), claim: "other" };
  const control = {
    show: () => current,
    execute(program, args) {
      if (program === "systemd-run") {
        launches.push(args);
        if (launches.length === 1) throw new Error("already running");
        current.claim = args.find(a => a.startsWith("--description=")).split("=")[1];
      } else stops.push([program, ...args]);
    }
  };
  const marker = path.join(stack.dir, "judge-unit");
  assert.throws(() => launchUnit(stack, [], control), /already running/);
  assert.equal(fs.existsSync(marker), false);
  stopUnit(stack, control);
  assert.deepEqual(stops, []);
  const record = launchUnit(stack, [], control);
  assert.equal(JSON.parse(fs.readFileSync(marker, "utf8")).invocation, current.invocation);
  current.invocation = "2".repeat(32);
  assert.throws(() => stopUnit(stack, control), /invocation changed/);
  assert.ok(fs.existsSync(marker));
  assert.deepEqual(stops, []);
  current = { ...record, claim: "other" };
  assert.throws(() => stopUnit(stack, control), /invocation changed/);
  assert.deepEqual(stops, []);
  current = record;
  stopUnit(stack, control);
  assert.deepEqual(stops, [["systemctl", "stop", unitName(stack, process.getuid())]]);
  assert.equal(fs.existsSync(marker), false);
});

test("only listeners held by the exact process family qualify, including dual-stack and PID reuse cases", t => {
  const { proc, task, listen, write } = procTree(t);
  const port = 28600;
  const backend = task(111, 99, 1, [123]);
  assert.equal(processStamp(111, proc), backend.stamp);
  assert.equal(assertListener(backend, port, { proc, pending: true }), false);
  listen(port, 90);
  task(123, 90, 111);
  assert.equal(assertListener(backend, port, { proc }), true);
  listen(port, 99, true);
  assert.equal(assertListener(backend, port, { proc }), true);
  // A second listener can accept some requests even though one valid listener remains.
  listen(port, 101, true, "0".repeat(32));
  assert.throws(() => assertListener(backend, port, { proc }), /listening socket/);
  write("net/tcp6", "");
  task(123, 91, 110);
  assert.throws(() => assertListener(backend, port, { proc }), /listening socket/);
  listen(port, 99);
  task(111, 111, 1, [], 50);
  assert.throws(() => assertListener(backend, port, { proc }), /listening socket/);
});

test("manual attachment and benchmark boot reject an answering impostor before a credential is sent", async t => {
  const { proc, task, listen } = procTree(t);
  const stack = openState(temporary(t), true);
  const port = stack.base;
  const origin = path.join(stack.dir, "backend-origin");
  const marker = path.join(origin, "backend.pid");
  const register = (pid, inode) => {
    const record = { ...task(pid, inode), name: "backend", stack: stack.id };
    fs.writeFileSync(marker, JSON.stringify(record), { mode: 0o600 });
    return record;
  };
  assert.throws(() => processRecord(stack, "backend"), /stack.mjs backend/);
  fs.mkdirSync(origin, { mode: 0o700 });
  let current = register(100, 221);
  const manual = () => verifyBackend(stack.dir, process.getuid(), port, stack.id, proc);
  const requests = [];
  const fake = t.mock.method(peerHttp, "fetch", async (url, init) => {
    const route = new URL(url).pathname;
    requests.push(route);
    if (route.endsWith("issueChallenge"))
      return Response.json({
        id: "proof",
        difficulty: 1,
        randomData: "fixture",
        expiresAt: Date.now() + 30000
      });
    if (route.endsWith("login")) return Response.json({ token: randomUUID() });
    return Response.json({ ok: true });
  });
  const url = "http://127.0.0.1:" + port + "/api";
  const connect = () =>
    client({
      url,
      username: "fixture",
      password: randomUUID(),
      assertOwnership: p => assertListener(current, p, { proc })
    });
  const checkReady = () =>
    ready({ exitCode: null, signalCode: null }, current, url, false, new AbortController().signal, {
      proc,
      fetchImpl: fake
    });
  listen(port, 222);
  assert.throws(manual, /listening socket/);
  await assert.rejects(checkReady(), /listening socket/);
  await assert.rejects(connect(), /listening socket/);
  assert.deepEqual(requests, []);
  listen(port, 221);
  assert.equal(manual(), true);
  await checkReady();
  const api = await connect();
  const accepted = requests.length;
  current = register(101, 225);
  assert.throws(manual, /listening socket/);
  await assert.rejects(checkReady(), /listening socket/);
  await assert.rejects(api("ai/saveConfiguration", { llm: { apiKey: randomUUID() } }), /listening socket/);
  assert.equal(requests.length, accepted);
  listen(port, 225);
  await checkReady();
  assert.equal(manual(), true);
  await api("ai/jobDetail", {});
  assert.equal(requests.at(-1), "/api/ai/jobDetail");
});

test("the launcher's handshake relay admits only a proved judge peer and rechecks every initial reconnect before bytes flow", async t => {
  const { proc, task, write } = procTree(t);
  const launcher = 501,
    judgeUid = 775,
    port = 28700;
  const backend = task(502, 220);
  fs.symlinkSync("socket:[226]", path.join(proc, "502/fd/226"));
  task(launcher, 221, 1, [503], 42, 0);
  task(503, 222, launcher, [], 43, judgeUid);
  task(504, 223, 1, [], 44, judgeUid);
  const arrange = (inode, uid, server, accepted = 226) =>
    write(
      "net/tcp",
      [
        `0: 0100007F:1234 0100007F:5678 01 0:0 0:0 0 ${uid} 0 ${inode}`,
        `1: 0100007F:${port.toString(16)} 00000000:0000 0A 0:0 0:0 0 1001 0 ${server}`,
        `2: 0100007F:${port.toString(16)} 0100007F:6789 01 0:0 0:0 0 ${process.getuid()} 0 ${accepted}`
      ].join("\n")
    );
  let connections = 0,
    pipes = 0,
    upstream;
  const socket = () =>
    Object.assign(new EventEmitter(), {
      remotePort: 0x1234,
      localPort: 0x5678,
      remoteAddress: "127.0.0.1",
      localAddress: "127.0.0.1",
      writable: true,
      destroy() {
        this.destroyed = true;
        this.emit("destroyed");
      },
      pipe() {
        pipes++;
      }
    });
  const attach = () => {
    const peer = socket();
    forwardWorker(peer, {
      proc,
      launcher,
      port,
      judgeUid,
      verify: connection =>
        connection ? assertConnected(backend, port, connection, { proc }) : assertListener(backend, port, { proc }),
      connect: target => {
        assert.deepEqual(target, { port, host: "127.0.0.1" });
        connections++;
        upstream = Object.assign(socket(), { remotePort: port, localPort: 0x6789 });
        return upstream;
      }
    });
    return peer;
  };
  arrange(223, judgeUid, 220);
  assert.ok(attach().destroyed, "an unrelated process with the same uid never reaches the backend");
  arrange(222, judgeUid + 1, 220);
  assert.ok(attach().destroyed);
  arrange(222, judgeUid, 224);
  assert.ok(attach().destroyed);
  assert.equal(connections, 0);
  arrange(222, judgeUid, 220);
  const peer = attach();
  assert.equal(connections, 1);
  assert.equal(pipes, 0);
  arrange(222, judgeUid, 225, 224);
  const denied = once(peer, "destroyed");
  upstream.emit("connect");
  await denied;
  assert.ok(peer.destroyed);
  assert.ok(attach().destroyed, "an automatic retry must pass a fresh ownership check");
  assert.equal(connections, 1);
  assert.equal(pipes, 0);
  arrange(222, judgeUid, 220, 224);
  const swapped = attach();
  const rejected = once(swapped, "destroyed");
  upstream.emit("connect");
  await rejected;
  assert.ok(swapped.destroyed);
  assert.equal(pipes, 0);
  arrange(222, judgeUid, 220);
  attach();
  upstream.emit("connect");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(connections, 3);
  assert.equal(pipes, 2);
});

test("competing stacks cannot both pass a silent account check before their workers start", async t => {
  const locks = new Set();
  t.mock.method(net, "createServer", () => {
    const server = new EventEmitter();
    server.listen = address => {
      assert.ok(address.startsWith("\0llmoj-dev-judge-account-"));
      if (locks.has(address)) queueMicrotask(() => server.emit("error", new Error("occupied")));
      else {
        locks.add(address);
        server.close = () => locks.delete(address);
        queueMicrotask(() => server.emit("listening"));
      }
    };
    return server;
  });
  const first = await reserveAccount(901);
  await assert.rejects(reserveAccount(901), /another disposable/i);
  (await reserveAccount(902)).close();
  first.close();
  (await reserveAccount(901)).close();
  assert.equal(locks.size, 0);
});

test("the credential guard follows the replacement backend and aborts on a lost storage listener", t => {
  const { proc, task, listen } = procTree(t);
  let current = task(301, 331);
  const store = task(302, 335);
  const ports = portsFor(28550);
  const controller = new AbortController();
  const check = credentialGuard(ports, () => current, store, controller, proc);
  listen(ports.backend, 331);
  assert.ok(check());
  current = task(303, 332);
  listen(ports.backend, 332);
  assert.ok(check(ports.backend));
  listen(ports.minio, 335);
  assert.ok(check(ports.minio));
  listen(ports.minio, 336);
  assert.throws(() => check(ports.minio), /listening socket/);
  assert.equal(controller.signal.reason.code, "SOCKET_OWNERSHIP_NOT_PROVEN");
  assert.equal(controller.signal.reason.port, ports.minio);
  listen(ports.backend, 332);
  assert.throws(() => check(ports.backend), /listening socket/);
});
