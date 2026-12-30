// Matched runs use fresh data and the requested checkout's own schema initializer.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { fileCredentialStore } from "../bootstrap-admin.mjs";
import {
  assertServices,
  backendConfig,
  backendVariables,
  launchBackend,
  loadBackendConfig,
  openState,
  portsFor,
  processRecord,
  stackDatabaseOptions
} from "./stack.mjs";
import { assertConnected, assertListener, ownershipCounts, OwnershipError, processStamp } from "./ownership.mjs";
import { judge, judgeOptions, validateStack } from "./judge.mjs";

const root = path.resolve(import.meta.dirname, "../..");
const require = createRequire(path.join(root, "apps/backend/package.json"));
const phases = new Set([
  "STACK_START_FAILED",
  "STACK_STOP_FAILED",
  "MINIO_BINARY_UNAVAILABLE",
  "SEED_FAILED",
  "DATABASE_CONNECT_FAILED",
  "QUERY_FAILED",
  "BACKEND_START_FAILED",
  "BACKEND_RESTART_FAILED",
  "BACKEND_STOP_FAILED",
  "JUDGE_START_FAILED",
  "JUDGE_RECONNECT_TIMEOUT",
  "JUDGE_STOP_FAILED",
  "SOCKET_OWNERSHIP_NOT_PROVEN",
  "JUDGE_ACCOUNT_UNSAFE",
  "JUDGE_INVOCATION_MISMATCH"
]);

/** Caller-visible reason only. Never forward SQL, process arguments or driver diagnostics. */
export function stackFailure(error) {
  return phases.has(error?.code) ? error.code : null;
}

async function phase(code, work, logFile) {
  try {
    return await work();
  } catch (error) {
    if (stackFailure(error)) throw error;
    throw Object.assign(new Error(code + (logFile ? ". Inspect " + logFile : "")), { code, logFile });
  }
}

export function readQuery(db, sql, values = []) {
  return phase("QUERY_FAILED", () => {
    if (!/^\s*SELECT\s/i.test(sql) || sql.includes(";")) throw new Error("Expected a read-only benchmark query.");
    return db.query(sql, values);
  });
}

export function benchmarkEnvironment({ dir, execution = "local", env = {} }) {
  if (!["local", "judges"].includes(execution)) throw new Error("Unsupported judge transport.");
  const variables = {
    ...backendVariables(dir),
    PATH: process.env.PATH,
    HOME: dir,
    LANG: "C.UTF-8",
    NODE_ENV: "production",
    LIBREOJ_CONFIG_FILE: path.join(dir, "benchmark-backend.yaml"),
    LLMOJ_AI_EXECUTION: execution
  };
  for (const [key, value] of Object.entries(env)) {
    if (
      !/^(?:LLMOJ_AI_[A-Z_0-9]+|HYHOJ_AI_PRIVATE_HOSTS|NODE_OPTIONS)$/.test(key) ||
      key === "LLMOJ_AI_EXECUTION" ||
      typeof value !== "string"
    )
      throw new Error("Unexpected backend setting.");
    if (key === "HYHOJ_AI_PRIVATE_HOSTS" && !/^127\.0\.0\.1:\d+$/.test(value))
      throw new Error("Specify the exact scripted provider endpoint.");
    variables[key] = value;
  }
  return variables;
}

export function benchmarkConfig(config) {
  // Avoid throttling a synthetic workload from a single IP. Exercise the regular proof and login code.
  return {
    ...config,
    security: {
      ...config.security,
      rateLimit: { maxRequests: 5000, durationSeconds: 10 },
      proofOfWork: { difficulty: 2, expensiveActionDifficulty: 2 }
    }
  };
}

async function command(script, args, dir, env) {
  // Let setup publish its PID records before handling an interrupt in the parent.
  const child = spawn(process.execPath, [script, ...args], {
    cwd: dir,
    env,
    detached: true,
    stdio: ["ignore", "ignore", "inherit"]
  });
  const [code] = await once(child, "exit");
  if (code === 76) throw new OwnershipError("A disposable service did not prove ownership of its listener.");
  if (code !== 0) throw new Error(path.basename(script) + " failed. Inspect the disposable stack logs.");
}

async function stopChild(child, signal) {
  if (!child || child.exitCode !== null || child.signalCode !== null || !child.pid) return;
  const exited = once(child, "exit");
  child.kill(signal);
  const timeout = setTimeout(() => child.kill("SIGKILL"), 5000);
  try {
    await exited;
  } finally {
    clearTimeout(timeout);
  }
}

export async function ready(child, record, url, withJudge, signal, { proc, fetchImpl = fetch } = {}) {
  const port = Number(new URL(url).port);
  const deadline = performance.now() + 30000;
  while (performance.now() < deadline && child.exitCode === null && child.signalCode === null) {
    signal.throwIfAborted();
    if (!assertListener(record, port, { pending: true, proc })) {
      await delay(100);
      continue;
    }
    try {
      const response = await fetchImpl(url, { signal: AbortSignal.timeout(1500), redirect: "error" });
      const text = await response.text();
      if (response.ok && (!withJudge || /^libreoj_judge_clients\{state="accepting"\}\s+[1-9]/m.test(text)))
        return assertListener(record, port, { proc });
    } catch (error) {
      if (error instanceof OwnershipError) throw error;
      // The backend may still be initializing.
    }
    await delay(200);
  }
  throw new Error("Backend not ready. Check backend.log in the disposable stack directory.");
}

export function credentialGuard(ports, backendRecord, storage, controller, proc = "/proc", counts) {
  const abort = error => {
    // Propagate through clients that classify network errors or count them as failed visits.
    controller.abort(error);
    throw error;
  };
  return (port = ports.backend, socket) => {
    controller.signal.throwIfAborted();
    try {
      if (![ports.backend, ports.metrics, ports.minio].includes(port))
        throw new OwnershipError("Unknown benchmark listener.", port);
      const owner = port === ports.minio ? storage : backendRecord();
      return socket
        ? assertConnected(owner, port, socket, { proc, counts }).catch(abort)
        : assertListener(owner, port, { proc });
    } catch (error) {
      return abort(error);
    }
  };
}

export async function withStack(options, work) {
  if (process.platform !== "linux" || process.getuid() === 0) throw new Error("Use the ordinary Linux stack owner.");
  const tree = path.resolve(options.tree || root);
  const dir = options.dir ? path.resolve(options.dir) : fs.mkdtempSync("/var/tmp/llmoj-bench-");
  const basePort = options.basePort ?? 28400;
  const ports = portsFor(basePort);
  const plan = judgeOptions({ ...options, dir, tree });
  validateStack(dir, basePort);
  if (fs.realpathSync(tree) !== tree || fs.existsSync(path.join(tree, "config/install-complete.json")))
    throw new Error("Use a trusted development checkout.");
  if (fs.realpathSync(path.dirname(dir)) !== path.dirname(dir))
    throw new Error("Use a canonical stack parent directory.");
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || stat.mode & 0o077 || fs.readdirSync(dir).length)
    throw new Error("Use a fresh private stack directory.");
  const env = benchmarkEnvironment({ ...options, dir });
  const owner = { pid: process.pid, stamp: processStamp(process.pid) };
  const providerPort = env.HYHOJ_AI_PRIVATE_HOSTS ? Number(env.HYHOJ_AI_PRIVATE_HOSTS.split(":")[1]) : undefined;
  const services = {
    PATH: process.env.PATH,
    LANG: "C.UTF-8",
    HOME: dir,
    TMPDIR: dir,
    LLMOJ_MINIO_BINARY: process.env.LLMOJ_MINIO_BINARY || path.join(root, "runtime/minio")
  };
  await phase("MINIO_BINARY_UNAVAILABLE", () => {
    const binary = services.LLMOJ_MINIO_BINARY;
    if (
      !path.isAbsolute(binary) ||
      path.resolve(binary).startsWith("/opt/LLMOJ/") ||
      fs.realpathSync(binary).startsWith("/opt/LLMOJ/") ||
      !fs.statSync(binary).isFile()
    )
      throw new Error("Set LLMOJ_MINIO_BINARY to an independent executable.");
    fs.accessSync(binary, fs.constants.X_OK);
  });
  const stackScript = path.join(import.meta.dirname, "stack.mjs");
  const stackCommand = (commandName, ...args) =>
    command(stackScript, [commandName, "--dir", dir, ...args], dir, services);
  const apiUrl = "http://127.0.0.1:" + ports.backend + "/api";
  const metricsUrls = ["http://127.0.0.1:" + ports.metrics + "/metrics"];
  const controller = new AbortController();
  const interrupt = () => controller.abort(new Error("Benchmark interrupted."));
  const { signal } = controller;
  let backend,
    record,
    state,
    db,
    runner,
    started = false;
  const boot = async () => {
    if (providerPort) assertListener(owner, providerPort);
    const fd = fs.openSync(
      path.join(dir, "backend.log"),
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW,
      0o600
    );
    try {
      ({ child: backend, record } = await launchBackend(state, tree, env, ["ignore", fd, fd], providerPort));
    } finally {
      fs.closeSync(fd);
    }
    await ready(backend, record, apiUrl + "/auth/getSessionInfo", false, signal);
    if (runner)
      await phase(
        "JUDGE_RECONNECT_TIMEOUT",
        () => ready(backend, record, metricsUrls[0], true, signal),
        path.join(dir, "judge.log")
      );
  };
  const startBackend = async () => {
    await options.verifyBuild?.();
    return phase(runner ? "BACKEND_RESTART_FAILED" : "BACKEND_START_FAILED", boot, path.join(dir, "backend.log"));
  };
  options.deadline?.throwIfAborted();
  options.deadline?.addEventListener("abort", interrupt, { once: true });
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  let failed = false;
  try {
    await options.verifyBuild?.();
    await phase("STACK_START_FAILED", () => stackCommand("start", "--base-port", String(basePort), "--tree", tree));
    started = true;
    signal.throwIfAborted();
    const disposable = await phase("STACK_START_FAILED", () => {
      state = openState(dir, false, basePort);
      const config = benchmarkConfig(loadBackendConfig(dir, backendConfig(ports, state.secrets, tree)));
      fs.writeFileSync(env.LIBREOJ_CONFIG_FILE, JSON.stringify(config), { mode: 0o600, flag: "wx" });
      return config;
    });
    if (options.seed !== undefined) {
      assertServices(state);
      await phase("SEED_FAILED", () =>
        command(
          path.join(root, "deploy/benchmark/seed.mjs"),
          ["--config", env.LIBREOJ_CONFIG_FILE, "--scale", "0.005", "--contests", "2", "--seed", String(options.seed)],
          dir,
          services
        )
      );
      await options.verifyBuild?.();
      await phase("SEED_FAILED", () => stackCommand("seed", "--tree", tree));
    }
    const { username, password } = await phase("STACK_START_FAILED", async () => {
      const credentials = await fileCredentialStore(path.join(dir, "admin-credentials.json")).load();
      if (!credentials) throw new Error("Missing stack owner.");
      return credentials;
    });
    assertServices(state);
    db = await phase("DATABASE_CONNECT_FAILED", () =>
      require("mariadb").createConnection(stackDatabaseOptions(disposable.services.database))
    );
    let ordinary;
    if (options.seed !== undefined) {
      const [{ problemId }] = await readQuery(
        db,
        "SELECT p.id AS problemId FROM problem p JOIN user u ON u.id=p.ownerId WHERE p.isPublic=1 AND u.username='dev_student'"
      );
      ordinary = { problemId };
      if (options.contest) {
        const slot = await phase("QUERY_FAILED", () =>
          db.query(
            "INSERT INTO contest_problem (contestId,problemId,position,title,attachments) VALUES (1,?,7,'Double 7','[]')",
            [problemId]
          )
        );
        ordinary.slotId = Number(slot.insertId);
        if (options.paired) {
          const ended = await phase("QUERY_FAILED", () =>
            db.query(
              "INSERT INTO contest_problem (contestId,problemId,position,title,attachments) VALUES (2,?,7,'Double 7','[]')",
              [problemId]
            )
          );
          ordinary.endedSlotId = Number(ended.insertId);
        }
      }
    }
    await phase("QUERY_FAILED", () => db.query("SET SESSION TRANSACTION READ ONLY"));
    const query = (sql, values) => readQuery(db, sql, values);
    const ownership = ownershipCounts();
    const assertOwnership = credentialGuard(
      ports,
      () => record,
      processRecord(state, "minio"),
      controller,
      undefined,
      ownership
    );
    await startBackend();
    const startRunner = () =>
      judge("start", { ...plan, sample: options.seed !== undefined, aiBenchmark: options.aiBenchmark });
    runner = await startRunner();
    await phase(
      "JUDGE_START_FAILED",
      () => ready(backend, record, metricsUrls[0], true, signal),
      path.join(dir, "judge.log")
    );
    const restartBackend = async () => {
      await phase("BACKEND_RESTART_FAILED", () => stopChild(backend, "SIGKILL"), path.join(dir, "backend.log"));
      await startBackend();
      assertOwnership();
    };
    const interrupted = new Promise((_, reject) =>
      signal.addEventListener("abort", () => reject(signal.reason), { once: true })
    );
    signal.throwIfAborted();
    return await Promise.race([
      interrupted,
      work({
        tree,
        dir,
        basePort,
        apiUrl,
        metricsUrls,
        minioPort: ports.minio,
        login: username,
        password,
        query,
        assertOwnership,
        ownership,
        restartBackend,
        async restartJudge() {
          if (options.aiBenchmark !== "failover" || options.execution !== "judges")
            throw new Error("UNEXPECTED_FAILOVER");
          signal.throwIfAborted();
          assertOwnership();
          await judge("stop", plan);
          await options.verifyBuild?.();
          runner = await startRunner();
          assertOwnership();
          return runner;
        },
        runner,
        signal,
        ordinary,
        proofOfWork: disposable.security.proofOfWork,
        rateLimit: disposable.security.rateLimit
      })
    ]);
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    options.deadline?.removeEventListener("abort", interrupt);
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
    // A teardown failure must not hide the original measurement failure.
    let cleanup;
    for (const stop of [
      () => runner && judge("stop", plan),
      () => phase("BACKEND_STOP_FAILED", () => stopChild(backend, "SIGTERM"), path.join(dir, "backend.log")),
      () => phase("STACK_STOP_FAILED", () => db?.end()),
      () =>
        started &&
        !fs.existsSync(path.join(dir, "judge-unit")) &&
        !fs.existsSync(path.join(dir, "judge-program")) &&
        phase("STACK_STOP_FAILED", () => stackCommand("stop"))
    ]) {
      try {
        await stop();
      } catch (error) {
        if (failed || cleanup) console.error(stackFailure(error) || "STACK_STOP_FAILED");
        cleanup ||= error;
      }
    }
    if (!failed && cleanup) throw cleanup;
  }
}
