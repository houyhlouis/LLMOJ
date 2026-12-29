// Run as the stack owner. Only the transient unit launcher and stop operation need root.
import fs from "node:fs";
import path from "node:path";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { readConnectedJudge, registerJudge } from "../bootstrap-services.mjs";
import {
  backendConfig,
  loadBackendConfig,
  portsFor,
  processRecord,
  saveJudgeAccount,
  stackDatabaseOptions,
  withStackState
} from "./stack.mjs";
import { assertListener, OwnershipError } from "./ownership.mjs";
import { AccountError, assertIdle, checkAccount, dedicatedName, inspectOwnership } from "./judge-account.mjs";

const root = path.resolve(import.meta.dirname, "../..");
const require = createRequire(path.join(root, "apps/backend/package.json"));
const usage = `After starting the stack and running node deploy/dev/stack.mjs backend --dir DIR, use the stack owner with a valid sudo ticket.
node deploy/dev/judge.mjs start --dir DIR --rootfs IMAGE --account USER [--tree DIR] [--slots 2] [--memory-mib 1024] [--ai-slots 1]
node deploy/dev/judge.mjs stop --dir DIR
Use a trusted checkout with native builds, a dedicated non-login account and private stack under /var/tmp.`;
const deps = ["node_modules/.pnpm", "apps/judge/node_modules", "packages/simple-sandbox/node_modules"];
const safePath = value =>
  typeof value === "string" && /^\/[a-zA-Z0-9_./-]+$/.test(value) && path.resolve(value) === value;
const validNumber = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;
const installation = value => value === "/opt/LLMOJ" || value.startsWith("/opt/LLMOJ/");
const unitFile = dir => path.join(dir, "judge-unit");
class JudgeError extends Error {}
function check(condition, message) {
  if (!condition) throw new JudgeError(message);
}

export function validateStack(dir, port) {
  check(
    safePath(dir) && !installation(dir) && Buffer.byteLength(dir) <= 76,
    "Choose a short, plain, absolute stack path."
  );
  const installedPorts = [2002, 2020, 3306, 6379, 13306, 16379, 19000, 19001, 29533];
  check(
    !Object.values(portsFor(port)).some(value => installedPorts.includes(value)),
    "Choose dedicated development ports."
  );
}

export function judgeOptions(options) {
  const { dir, tree = root, account, rootfs, slots = 2, memoryMiB = 1024, aiSlots = 1 } = options;
  check(safePath(tree) && !installation(tree) && safePath(rootfs), "Invalid checkout or image path.");
  check(!installation(rootfs) || rootfs === "/opt/LLMOJ/runtime/sandbox-rootfs", "Choose a standalone sandbox image.");
  if (!dedicatedName(account)) throw new AccountError();
  check(
    validNumber(slots, 1, 511) && validNumber(memoryMiB, 1, 1048576) && validNumber(aiSlots, 1, slots),
    "Invalid execution capacity."
  );
  return { dir, tree, rootfs, account, slots, memoryMiB, aiSlots: Math.min(aiSlots, Math.max(1, slots - 1)) };
}

// Retain pnpm's relative workspace links. The two local packages are copied
// into exactly the positions the judge's node_modules expects.
export function validateModules(tree) {
  for (const name of deps) {
    const directory = path.join(tree, name);
    const stat = fs.lstatSync(directory);
    check(stat.isDirectory() && (stat.mode & 0o005) === 0o005, "Judge dependencies must be readable by its account.");
  }
  for (const name of ["apps/judge", "packages/simple-sandbox"]) {
    const pkg = JSON.parse(fs.readFileSync(path.join(tree, name, "package.json"), "utf8"));
    for (const dep of Object.keys(pkg.dependencies)) {
      const link = path.join(tree, name, "node_modules", dep);
      const target = fs.readlinkSync(link);
      const relative = path.relative(tree, path.resolve(path.dirname(link), target));
      const local = {
        "@libreoj/judge-protocol": "packages/judge-protocol",
        "simple-sandbox": "packages/simple-sandbox"
      }[dep];
      check(
        !path.isAbsolute(target) && (local ? relative === local : relative.startsWith("node_modules/.pnpm/")),
        "Use a checkout with the project's pnpm dependency layout."
      );
      if (!local) {
        const real = fs.realpathSync(link);
        check(real.startsWith(path.join(tree, "node_modules/.pnpm/")), "Dependency outside the checkout.");
        for (let dir = real; dir !== path.join(tree, "node_modules/.pnpm"); dir = path.dirname(dir))
          check((fs.statSync(dir).mode & 0o005) === 0o005, "Judge dependency directory is private.");
      }
    }
  }
}

/** The checkout in whose installed packages a tree's own links end, if it isn't the tree itself */
function linkedCheckout(tree) {
  const { dependencies } = JSON.parse(fs.readFileSync(path.join(tree, "apps/judge/package.json"), "utf8"));
  for (const name of Object.keys(dependencies)) {
    const link = path.join(tree, "apps/judge/node_modules", name);
    if (!fs.existsSync(link)) continue;
    const [checkout, inside] = fs.realpathSync(link).split("/node_modules/.pnpm/");
    if (inside && checkout !== tree && safePath(checkout) && !installation(checkout)) return checkout;
  }
  return null;
}

export function dependenciesFor(tree) {
  try {
    validateModules(tree);
    return tree;
  } catch (error) {
    // A linked or private secondary worktree can use the dependency store of this checkout, or of the one its links
    // lead to, when both use exactly the same dependency definitions.
    const inputs = [
      "apps/judge/package.json",
      "packages/simple-sandbox/package.json",
      "pnpm-lock.yaml",
      "pnpm-workspace.yaml"
    ];
    const same = checkout =>
      inputs.every(file => fs.readFileSync(path.join(tree, file)).equals(fs.readFileSync(path.join(checkout, file))));
    const store = [root, linkedCheckout(tree)].find(checkout => checkout && checkout !== tree && same(checkout));
    if (!store) throw error;
    validateModules(store);
    return store;
  }
}

export function unitName({ dir, id }, uid) {
  return (
    "llmoj-dev-judge-" +
    createHash("sha256")
      .update(JSON.stringify([dir, id, uid]))
      .digest("hex")
      .slice(0, 24) +
    ".service"
  );
}

export function unitArguments(state, options, { uid, gid, node }) {
  const { dir, base } = state;
  validateStack(dir, base);
  const { tree, account, rootfs, slots, memoryMiB, aiSlots } = judgeOptions(options);
  check(
    dir === options.dir &&
      safePath(node) &&
      !installation(node) &&
      validNumber(uid, 1, 0xffffffff) &&
      validNumber(gid, 1, 0xffffffff) &&
      state.judgeAccount?.name === account &&
      validNumber(state.judgeAccount.uid, 1, 0xffffffff) &&
      validNumber(state.judgeAccount.gid, 1, 0xffffffff),
    "Unsafe launcher input."
  );
  const unit = unitName(state, uid);
  const runtime = unit.slice(0, -".service".length);
  const properties = [
    "Delegate=cpu memory pids",
    "DelegateSubgroup=supervisor",
    "OOMPolicy=continue",
    "LimitCORE=0",
    "TimeoutStopSec=15",
    "UMask=0022",
    "KillMode=mixed",
    "TasksMax=2048",
    "RuntimeMaxSec=14400",
    "MemoryAccounting=yes",
    "RuntimeDirectory=" + runtime,
    "RuntimeDirectoryMode=0711",
    // SWC needs an executable cache beneath non-replaceable ancestors, even
    // when the stack is under a batch directory owned by another account.
    `TemporaryFileSystem=/run/${runtime}/cache:rw,exec,nodev,nosuid,size=256M,mode=0711`,
    `StandardOutput=append:${dir}/judge.log`,
    "StandardError=inherit",
    "InaccessiblePaths=-/opt/LLMOJ",
    // Keep the developer's home and stack private. Bind only the runtime inputs, log and exchange paths.
    `TemporaryFileSystem=${dir}:size=4G,nodev,nosuid,mode=0711`,
    ...Array.from({ length: slots }, (_, i) => `TemporaryFileSystem=${dir}/slot-${i}:size=512M,nodev,nosuid,mode=0755`),
    `BindReadOnlyPaths=${node}:${dir}/node`,
    `BindReadOnlyPaths=${rootfs}:${dir}/image`,
    `BindReadOnlyPaths=${dir}/judge-program:${dir}/tree`,
    ...deps.map(name => `BindReadOnlyPaths=${tree}/${name}:${dir}/tree/${name}`),
    `BindReadOnlyPaths=${dir}/ai-sample-inputs`,
    `BindReadOnlyPaths=${dir}/backend-origin`,
    `BindReadOnlyPaths=${dir}/minio.pid`,
    `BindPaths=${dir}/judge.log`,
    `BindPaths=${dir}/judge-output`
  ];
  return [
    "--unit=" + unit,
    "--collect",
    "--quiet",
    "--no-ask-password",
    "--service-type=exec",
    ...properties.map(p => "--property=" + p),
    "--property=WorkingDirectory=" + dir + "/tree/apps/judge",
    "--setenv=LIBREOJ_JUDGE_USER=" + account,
    "--setenv=LLMOJ_DEV_STACK_ID=" + state.id,
    "--setenv=LLMOJ_DEV_UID=" + state.judgeAccount.uid,
    "--setenv=LLMOJ_DEV_GID=" + state.judgeAccount.gid,
    "--setenv=LLMOJ_DEV_MINIO_PORT=" + portsFor(base).minio,
    "--setenv=SWC_NATIVE_BINDING_CACHE=/run/" + runtime + "/cache/launcher",
    "--setenv=HYHOJ_AI_SAMPLE_INPUTS_DIR=" + dir + "/ai-sample-inputs",
    "--setenv=UV_THREADPOOL_SIZE=" + Math.max(16, 2 * slots + 2),
    "--setenv=HOME=" + dir + "/data",
    "--setenv=TMPDIR=" + dir + "/data",
    "--setenv=PATH=" + dir + ":/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    "/usr/bin/env",
    dir + "/node",
    "-r",
    "@swc-node/register",
    "judge-entry.mjs",
    dir,
    ...[
      uid,
      gid,
      base,
      slots,
      memoryMiB,
      aiSlots,
      options.aiBenchmark === "failover" ? 3 : options.aiBenchmark === "count" ? 2 : Number(options.sample === true)
    ].map(String)
  ];
}

function visit(source, name, file, folder) {
  const item = path.join(source, name);
  const info = fs.lstatSync(item);
  if (info.isDirectory()) {
    folder?.(name);
    for (const child of fs.readdirSync(item).sort()) visit(source, path.join(name, child), file, folder);
  } else {
    check(info.isFile(), "Judge program input must be a regular file or directory.");
    file(name, item);
  }
}

// Read-only checkouts need not be rebuilt if their native inputs are identical.
export function builtIn(tree, files, inputs, current = root) {
  if (files.every(file => fs.existsSync(path.join(tree, file)))) return tree;
  const fingerprint = source => {
    const hash = createHash("sha256");
    for (const name of inputs)
      visit(source, name, (relative, file) =>
        hash
          .update(relative)
          .update("\0")
          .update(createHash("sha256").update(fs.readFileSync(file)).digest())
      );
    return hash.digest("hex");
  };
  check(
    files.every(file => fs.existsSync(path.join(current, file))) && fingerprint(tree) === fingerprint(current),
    "Build the requested checkout's matching native modules and sandbox library first."
  );
  return current;
}

export function prepareProgram(dir, tree) {
  const target = path.join(dir, "judge-program");
  // The stack owner may build with umask 077. Make readable copies of the judge inputs only.
  const folder = name => {
    const full = path.join(target, name);
    fs.mkdirSync(full, { recursive: true });
    fs.chmodSync(full, 0o755);
  };
  const add = (name, source) => {
    const full = path.join(target, name);
    fs.copyFileSync(source, full, fs.constants.COPYFILE_EXCL);
    fs.chmodSync(full, name.endsWith("/builtin_checker") ? 0o755 : 0o644);
  };
  const sources = [
    "apps/judge/index.mjs",
    "apps/judge/tsconfig.json",
    "apps/judge/package.json",
    "apps/judge/src",
    "apps/judge/native",
    "apps/judge/vendor/testlib/testlib.h",
    "packages/simple-sandbox/package.json",
    "packages/simple-sandbox/src",
    "packages/simple-sandbox/native",
    "packages/judge-protocol/package.json",
    "packages/judge-protocol/dist",
    "packages/judge-protocol/src"
  ];
  const judge = ["posix.node", "fs_native.node", "builtin_checker"].map(f => "apps/judge/build/Release/" + f);
  const sandbox = ["packages/simple-sandbox/build/Release/sandbox.node"];
  const judged = builtIn(tree, judge, [
    "apps/judge/native",
    "apps/judge/CMakeLists.txt",
    "apps/judge/vendor/testlib/testlib.h"
  ]);
  const isolated = builtIn(tree, sandbox, ["packages/simple-sandbox/native", "packages/simple-sandbox/CMakeLists.txt"]);
  const library = builtIn(tree, ["packages/simple-sandbox/lib/index.js"], ["packages/simple-sandbox/src"]);
  fs.mkdirSync(target);
  for (const name of [
    "",
    "node_modules",
    "apps",
    "apps/judge",
    "apps/judge/vendor",
    "apps/judge/vendor/testlib",
    "apps/judge/build",
    "apps/judge/build/Release",
    "packages",
    "packages/simple-sandbox",
    "packages/simple-sandbox/build",
    "packages/simple-sandbox/build/Release",
    "packages/judge-protocol",
    ...deps
  ])
    folder(name);
  for (const file of sources) visit(tree, file, add, folder);
  for (const file of judge) visit(judged, file, add);
  visit(isolated, sandbox[0], add);
  visit(library, "packages/simple-sandbox/lib", add, folder);
  for (const helper of ["judge-entry.mjs", "judge-sampler.mjs", "judge-account.mjs", "ownership.mjs"])
    add("apps/judge/" + helper, path.join(import.meta.dirname, helper));
}

function privileged(command, args) {
  const response = spawnSync("sudo", ["-n", "--", command, ...args], {
    stdio: ["ignore", "inherit", "inherit"],
    timeout: 30000
  });
  check(response.status === 0, "Transient unit operation failed. Verify sudo access and systemd delegation.");
}

function inspect(unit) {
  const result = spawnSync(
    "systemctl",
    ["show", "--property=LoadState,Transient,ControlGroup,InvocationID,Description", unit],
    {
      encoding: "utf8",
      timeout: 5000
    }
  );
  const fields = Object.fromEntries((result.stdout || "").split("\n").map(s => s.split("=")));
  if (fields.LoadState === "not-found") return null;
  check(result.status === 0 && fields.Transient === "yes", "Expected a transient disposable judge unit.");
  return { group: fields.ControlGroup, invocation: fields.InvocationID, claim: fields.Description };
}

function cleanup(dir) {
  const socket = path.join(dir, "ai-runner.sock");
  if (
    fs.lstatSync(socket, { throwIfNoEntry: false })?.isSymbolicLink() &&
    fs.readlinkSync(socket) === "judge-output/runner.sock"
  )
    fs.unlinkSync(socket);
  fs.rmSync(path.join(dir, "judge-program"), { recursive: true, force: true });
}

function verifyInvocation(record, current) {
  if (
    !current ||
    !/^(?!0{32}$)[a-f0-9]{32}$/.test(current.invocation) ||
    record.claim !== current.claim ||
    (record.invocation && record.invocation !== current.invocation)
  )
    throw Object.assign(new JudgeError("Disposable judge invocation changed. Refusing to stop a different unit."), {
      code: "JUDGE_INVOCATION_MISMATCH"
    });
  return current;
}

export function launchUnit(state, args, { execute = privileged, show = inspect } = {}) {
  const unit = unitName(state, process.getuid());
  const claim = "llmoj-dev-" + randomUUID();
  execute("systemd-run", ["--description=" + claim, ...args]);
  let current;
  try {
    current = show(unit);
    if (!current) throw new JudgeError("The judge exited before registration.");
    const { invocation } = verifyInvocation({ claim }, current);
    const record = { stack: state.id, unit, claim, invocation };
    fs.writeFileSync(unitFile(state.dir), JSON.stringify(record), { flag: "wx", mode: 0o600 });
    return record;
  } catch (error) {
    // An uncertain acknowledgement cannot authorize either a stop or removing
    // the files a running unit may still have mounted.
    error.keepJudgeFiles = current !== null;
    throw error;
  }
}

export function stopUnit(state, { execute = privileged, show = inspect } = {}) {
  const { dir } = state;
  const unit = unitName(state, process.getuid());
  if (!fs.lstatSync(unitFile(dir), { throwIfNoEntry: false })) return;
  const fd = fs.openSync(unitFile(dir), fs.constants.O_NOFOLLOW | fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  let record;
  try {
    const info = fs.fstatSync(fd);
    if (info.isFile() && info.uid === process.getuid() && !(info.mode & 0o077) && info.size <= 1024)
      record = JSON.parse(fs.readFileSync(fd, "utf8"));
  } catch {
    record = null;
  } finally {
    fs.closeSync(fd);
  }
  check(
    record?.unit === unit &&
      record.stack === state.id &&
      /^llmoj-dev-[a-f0-9-]{36}$/.test(record.claim) &&
      /^(?!0{32}$)[a-f0-9]{32}$/.test(record.invocation),
    "This judge belongs to another stack."
  );
  const current = show(unit);
  if (current !== null) {
    verifyInvocation(record, current);
    execute("systemctl", ["stop", unit]);
  }
  cleanup(dir);
  fs.unlinkSync(unitFile(dir));
}

export function prepareJudgeLog(dir) {
  const log = path.join(dir, "judge.log");
  const fd = fs.openSync(
    log,
    fs.constants.O_WRONLY |
      fs.constants.O_CREAT |
      fs.constants.O_APPEND |
      fs.constants.O_NOFOLLOW |
      fs.constants.O_NONBLOCK,
    0o600
  );
  try {
    const stat = fs.fstatSync(fd);
    check(
      stat.isFile() && stat.uid === process.getuid() && !(stat.mode & 0o077) && stat.nlink === 1,
      "Use a private, singly linked judge log."
    );
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * A comparison also starts the judge of an earlier version, whose server doesn't record the live announcement yet, only
 * the session and what the judge announced last.
 */
export async function readEarlierJudge(redis, id) {
  const [session, live, announced] = await redis.mget(
    `judge-client-session-id:${id}`,
    `judge-client-live-capabilities:${id}`,
    `judge-client-capabilities:${id}`
  );
  return session && live === null ? { id, capabilities: JSON.parse(announced) } : null;
}

async function start(state, options) {
  const { dir, id, base } = state;
  const uid = process.getuid(),
    gid = process.getgid();
  const unit = unitName(state, uid);
  validateStack(dir, base);
  prepareJudgeLog(dir);
  check(
    fs.realpathSync(options.tree) === options.tree &&
      !fs.existsSync(path.join(options.tree, "config/install-complete.json")),
    "Use a trusted development checkout."
  );
  const dependencyRoot = dependenciesFor(options.tree);
  const user = spawnSync("getent", ["passwd", options.account], { encoding: "utf8" }).stdout?.trim().split(":");
  if (user?.[0] !== options.account) throw new AccountError();
  const account = checkAccount(
    { name: user[0], uid: Number(user[2]), gid: Number(user[3]), shell: user[6] },
    { uid, gid },
    state.judgeAccount
  );
  const primary = spawnSync("getent", ["passwd", String(account.uid)], { encoding: "utf8" });
  if (primary.status !== 0 || primary.stdout.split(":")[0] !== account.name) throw new AccountError();
  const group = spawnSync("getent", ["group", String(account.gid)], { encoding: "utf8" });
  if (
    group.status !== 0 ||
    !dedicatedName(group.stdout.split(":")[0]) ||
    ["adm", "wheel", "sudo", "docker", "disk", "shadow"].includes(group.stdout.split(":")[0])
  )
    throw new AccountError();
  assertIdle(account.uid);
  inspectOwnership(dir, uid, account.uid);
  for (const name of ["judge-unit", "judge-program", "ai-runner.sock"]) {
    check(
      !fs.lstatSync(path.join(dir, name), { throwIfNoEntry: false }),
      "Disposable judge already present. Stop it first."
    );
  }
  const ports = portsFor(base);
  const backend = processRecord(state, "backend");
  assertListener(backend, ports.backend);
  const config = loadBackendConfig(dir, backendConfig(ports, state.secrets, options.tree));
  const output = path.join(dir, "judge-output");
  const samples = path.join(dir, "ai-sample-inputs");
  for (const folder of [samples, output]) {
    if (!fs.lstatSync(folder, { throwIfNoEntry: false })) fs.mkdirSync(folder, { mode: 0o700 });
    const stat = fs.lstatSync(folder);
    check(stat.isDirectory() && stat.uid === uid && !(stat.mode & 0o022), "Unexpected judge exchange directory.");
  }
  fs.chmodSync(output, 0o711);
  const key = createHmac("sha256", state.secrets.maintenance)
    .update("judge/" + id)
    .digest()
    .subarray(0, 30)
    .toString("base64");
  const file = path.join(output, "client.key");
  if (!fs.existsSync(file)) fs.writeFileSync(file, key, { flag: "wx", mode: 0o600 });
  const args = unitArguments(
    { ...state, judgeAccount: account },
    { ...options, tree: dependencyRoot },
    { uid, gid, node: process.execPath }
  );
  assertListener(processRecord(state, "mariadb"), ports.mariadb);
  const db = await require("mariadb").createConnection(stackDatabaseOptions(config.services.database));
  const redis = new (require("ioredis"))(config.services.redis, { lazyConnect: true, retryStrategy: () => null });
  redis.on("error", () => {});
  try {
    const client = await registerJudge(db, key);
    assertListener(processRecord(state, "redis"), ports.redis);
    await redis.connect();
    let launch;
    try {
      prepareProgram(dir, options.tree);
      fs.symlinkSync("judge-output/runner.sock", path.join(dir, "ai-runner.sock"));
      assertListener(backend, ports.backend);
      launch = launchUnit(state, args);
      const deadline = performance.now() + 60000;
      while (performance.now() < deadline) {
        await delay(250);
        const current = inspect(unit);
        if (!current) break;
        const { group } = verifyInvocation(launch, current);
        assertListener(backend, ports.backend);
        const connected =
          (await readConnectedJudge(db, redis, key).catch(() => null)) ??
          (await readEarlierJudge(redis, client.id).catch(() => null));
        const caps = connected?.capabilities;
        if (
          connected?.id === client.id &&
          caps?.executionSlots === options.slots &&
          caps?.aiExecutionSlots === options.aiSlots &&
          caps?.memoryBudget === options.memoryMiB &&
          fs.statSync(path.join(dir, "ai-runner.sock"), { throwIfNoEntry: false })?.isSocket()
        ) {
          saveJudgeAccount(state, account);
          return {
            unit,
            group,
            judgeProgram: caps.runtime?.judgeProgram ?? null,
            sandboxImage: caps.runtime?.sandboxImage ?? null
          };
        }
      }
      throw new JudgeError("Judge failed to announce its capacity.");
    } catch (error) {
      if (launch) stopUnit(state);
      else if (!error.keepJudgeFiles) cleanup(dir);
      throw error;
    }
  } finally {
    redis.disconnect();
    await db.end();
  }
}

export async function judge(command, options) {
  check(process.platform === "linux" && process.getuid() !== 0, "Run as the ordinary Linux stack owner.");
  check(command === "start" || command === "stop", usage);
  check(safePath(options.dir) && !installation(options.dir), "Expected a disposable stack path.");
  try {
    return await withStackState(options.dir, command === "start", async state =>
      command === "stop"
        ? stopUnit(state)
        : start(state, { ...judgeOptions(options), sample: options.sample === true, aiBenchmark: options.aiBenchmark })
    );
  } catch (error) {
    const safe =
      error instanceof AccountError || error instanceof OwnershipError || error instanceof JudgeError
        ? error
        : new JudgeError("Verify the private stack, backend and native build.");
    safe.code ||= command === "start" ? "JUDGE_START_FAILED" : "JUDGE_STOP_FAILED";
    safe.logFile = path.join(options.dir, "judge.log");
    throw safe;
  }
}

if (import.meta.main) {
  try {
    const { positionals, values } = parseArgs({
      allowPositionals: true,
      options: {
        ...Object.fromEntries(
          ["dir", "tree", "account", "rootfs", "slots", "memory-mib", "ai-slots"].map(name => [
            name,
            { type: "string" }
          ])
        ),
        help: { type: "boolean" }
      }
    });
    if (values.help) console.log(usage);
    else {
      check(positionals.length === 1 && values.dir, usage);
      const result = await judge(positionals[0], {
        dir: path.resolve(values.dir),
        account: values.account,
        rootfs: values.rootfs,
        tree: path.resolve(values.tree || root),
        slots: Number(values.slots ?? 2),
        memoryMiB: Number(values["memory-mib"] ?? 1024),
        aiSlots: Number(values["ai-slots"] ?? 1)
      });
      console.log(result ? result.unit : "Disposable judge stopped.");
    }
  } catch (error) {
    console.error(
      error instanceof JudgeError || error instanceof OwnershipError || error instanceof AccountError
        ? [error.code, error.message, error.logFile && "Inspect " + error.logFile].filter(Boolean).join(" ")
        : "Judge operation failed. Verify the private stack, backend and native build."
    );
    process.exitCode = 1;
  }
}
