// The mount namespace gives the launcher and its worker the same private paths.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import net from "node:net";
import { once } from "node:events";
import {
  assertConnected,
  assertJudgePeer,
  assertListener,
  forwardVerified,
  OwnershipError,
  storageRelay
} from "./ownership.mjs";
import {
  AccountError,
  assertIdle,
  checkAccount,
  inspectOwnership,
  prepareExchange,
  reserveAccount
} from "./judge-account.mjs";

export function judgeConfig({ dir, port, key, gid, slots, memoryMiB, aiSlots, rootfsId }) {
  return {
    serverUrl: `http://127.0.0.1:${port}`,
    key,
    dataStore: path.join(dir, "data"),
    binaryCacheStore: path.join(dir, "cache"),
    binaryCacheMaxSize: 512 * 1024 * 1024,
    // The remote queue reserves a consumer thread for ordinary submissions.
    taskConsumingThreads: aiSlots + 1,
    maxConcurrentDownloads: Math.min(4, slots),
    maxConcurrentTasks: slots,
    taskWorkingDirectories: Array.from({ length: slots }, (_, i) => path.join(dir, "slot-" + i)),
    memoryBudget: memoryMiB,
    aiExecutionSlots: aiSlots,
    aiRunnerSocket: path.join(dir, "judge-output", "runner.sock"),
    aiGeneratedDirectory: path.join(dir, "judge-output", "generated"),
    aiRunnerGid: gid,
    rpcTimeout: 30000,
    downloadTimeout: 20000,
    downloadRetry: 3,
    sandbox: {
      rootfs: path.join(dir, "image"),
      rootfsId,
      user: "sandbox",
      hostname: "llmoj-dev",
      immutable: true,
      syscallFilter: true,
      environments: {
        PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
        HOME: "/sandbox",
        LC_ALL: "en_US.UTF-8"
      }
    }
  };
}

function readKey(file, uid) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== uid || stat.mode & 0o077 || stat.size !== 40)
      throw new Error("Invalid judge credential.");
    return fs.readFileSync(fd, "utf8");
  } finally {
    fs.closeSync(fd);
  }
}

function verifyService(file, name, uid, port, stack, proc, socket) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== uid || stat.mode & 0o077 || stat.size > 1024)
      throw new OwnershipError("Invalid service process record.");
    const record = JSON.parse(fs.readFileSync(fd, "utf8"));
    if (record.name !== name || record.stack !== stack) throw new OwnershipError("Wrong stack service.");
    return socket ? assertConnected(record, port, socket, { uid, proc }) : assertListener(record, port, { uid, proc });
  } finally {
    fs.closeSync(fd);
  }
}

export function verifyBackend(dir, uid, port, stack, proc = "/proc", socket) {
  return verifyService(path.join(dir, "backend-origin", "backend.pid"), "backend", uid, port, stack, proc, socket);
}

export function verifyStorage(dir, uid, port, stack, proc = "/proc", socket) {
  return verifyService(path.join(dir, "minio.pid"), "minio", uid, port, stack, proc, socket);
}

export function workerCache(root, account) {
  const stat = fs.lstatSync(root);
  if (!stat.isDirectory() || fs.realpathSync(root) !== root || stat.uid !== process.getuid() || stat.mode & 0o022)
    throw new Error("Invalid private runtime directory.");
  const folder = path.join(root, "worker");
  fs.mkdirSync(folder, { mode: 0o700 });
  fs.chownSync(folder, account.uid, account.gid);
  return folder;
}

// Socket.IO can retry even its initial connection. Hold the handshake bytes
// until the exact client peer and the current backend have both been verified.
export function forwardWorker(client, { port, judgeUid, verify, connect = net.createConnection, proc, launcher }) {
  try {
    assertJudgePeer(client, judgeUid, { proc, launcher });
    verify();
    forwardVerified(client, port, verify, connect);
  } catch {
    client.destroy();
  }
}

async function workerRelay(port, judgeUid, verify) {
  const server = net.createServer({ pauseOnConnect: true }, client =>
    forwardWorker(client, { port, judgeUid, verify })
  );
  server.maxConnections = 8;
  server.listen({ host: "127.0.0.1", port: 0, exclusive: true });
  await once(server, "listening");
  return server;
}

if (import.meta.main) {
  try {
    const [dir, ...args] = process.argv.slice(2);
    const [uid, gid, port, slots, memoryMiB, aiSlots, sample] = args.map(Number);
    const require = createRequire(path.join(process.cwd(), "package.json"));
    const { userEntry } = require("./src/launcher/native");
    const { runLauncher } = require("./src/launcher/main");
    const name = process.env.LIBREOJ_JUDGE_USER;
    const expected = { name, uid: Number(process.env.LLMOJ_DEV_UID), gid: Number(process.env.LLMOJ_DEV_GID) };
    const account = checkAccount({ name, ...userEntry(name) }, { uid, gid }, expected);
    const lock = await reserveAccount(account.uid);
    assertIdle(account.uid);
    inspectOwnership(dir, uid, account.uid, true);
    prepareExchange(path.join(dir, "judge-output"), uid, gid, account.uid, sample);
    const runtime = path.dirname(process.env.SWC_NATIVE_BINDING_CACHE);
    if (!/^\/run\/llmoj-dev-judge-[a-f0-9]{24}\/cache$/.test(runtime)) throw new Error("Unexpected judge cache root.");
    process.env.SWC_NATIVE_BINDING_CACHE = workerCache(runtime, account);
    const socketPath = path.join(runtime, "storage.sock");
    const minioPort = Number(process.env.LLMOJ_DEV_MINIO_PORT);
    if (minioPort !== port + 5) throw new OwnershipError("Unexpected storage port.");
    const verifyMinio = socket => verifyStorage(dir, uid, minioPort, process.env.LLMOJ_DEV_STACK_ID, "/proc", socket);
    verifyMinio();
    const storage = await storageRelay(socketPath, minioPort, account.gid, verifyMinio);
    const program = {
      worker: "judge-sampler.mjs",
      args: [
        socketPath,
        String(minioPort),
        ...(sample ? [path.join(dir, "judge-output", "scheduler"), String(sample)] : [])
      ]
    };
    const rootfsId = fs.readFileSync(path.join(dir, "image/etc/libreoj-rootfs-id"), "utf8").trim();
    const verify = socket => verifyBackend(dir, uid, port, process.env.LLMOJ_DEV_STACK_ID, "/proc", socket);
    verify();
    const relay = await workerRelay(port, account.uid, verify);
    checkAccount({ name, ...userEntry(name) }, { uid, gid }, expected);
    assertIdle(account.uid);
    const key = readKey(path.join(dir, "judge-output/client.key"), uid);
    const config = judgeConfig({ dir, port: relay.address().port, key, gid, slots, memoryMiB, aiSlots, rootfsId });
    const status = await runLauncher({ configText: JSON.stringify(config), ...program, restart: true });
    relay.close();
    storage.close();
    lock.close();
    process.exit(status);
  } catch (error) {
    console.error(
      error instanceof AccountError || error instanceof OwnershipError
        ? error.message
        : "Could not launch the disposable judge. Check account, native modules, image ID and directory access.\n" +
            // The log belongs to the owner of this private stack
            (error?.stack ?? error)
    );
    process.exit(1);
  }
}
