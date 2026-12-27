// Disposable judge entry point for the unprivileged worker.
import fs from "node:fs";
import { createRequire } from "node:module";

export const sampleBytes = 256;

// The disposable judge is launched under a different uid from MinIO. Send
// signed requests only through the launcher's protected transport, retaining
// the original Host that was included in the signature.
export function routeStorage(config, socketPath, port) {
  if (!URL.canParse(config.url)) throw new Error("Invalid disposable storage URL.");
  const url = new URL(config.url);
  if (url.origin !== "http://127.0.0.1:" + port || url.username || url.password || url.hash)
    throw new Error("Unexpected disposable storage origin.");
  config.headers.set("Host", url.host);
  config.socketPath = socketPath;
  config.allowedSocketPaths = [socketPath];
  config.proxy = false;
  config.maxRedirects = 0;
  return config;
}

export function recordScheduler(fd, scheduler, at = Date.now()) {
  const { slots, freeSlots, memoryBudget, freeMemory, runningAi, waiting } = scheduler.status;
  const reading = JSON.stringify({
    at,
    slots: slots - freeSlots,
    reservedMiB: memoryBudget - freeMemory,
    runningAi,
    waiting
  });
  if (reading.length <= sampleBytes) fs.writeSync(fd, reading.padEnd(sampleBytes), 0, "utf8");
}

function sampleScheduler(executionScheduler, sampleFile) {
  const fd = fs.openSync(sampleFile, fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  const timer = setInterval(() => {
    try {
      recordScheduler(fd, executionScheduler);
    } catch {
      clearInterval(timer);
      fs.closeSync(fd);
    }
  }, 100);
  timer.unref();
}

// A dedicated single-job run uses the same protected inode instead of the
// ordinary scheduler sample. Only counters survive a lost worker. The replacement
// continues the series without retaining task arguments, files or URLs.
const fields = ["programs", "compilers", "isolated", "downloads", "downloadBytes", "kills"];
function readCounters(fd) {
  const bytes = Buffer.alloc(8 * fields.length);
  const stat = fs.fstatSync(fd);
  if (
    !stat.isFile() ||
    stat.nlink !== 1 ||
    stat.size !== bytes.length ||
    fs.readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length
  )
    throw new Error("INVALID_JUDGE_SAMPLE");
  const counters = Object.fromEntries(fields.map((k, i) => [k, bytes.readDoubleLE(i * 8)]));
  if (Object.values(counters).some(n => !Number.isSafeInteger(n) || n < 0) || counters.kills > 1)
    throw new Error("INVALID_JUDGE_SAMPLE");
  return counters;
}

export function executionCounts(file, before) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const counts = readCounters(fd);
    if (before)
      for (const key of fields) {
        counts[key] -= before[key];
        if (!Number.isSafeInteger(counts[key]) || counts[key] < 0) throw new Error("LOST_JUDGE_SAMPLE");
      }
    return counts;
  } finally {
    fs.closeSync(fd);
  }
}

export function observeLaunches(fd, launcher, children, http, failover, interrupt) {
  const counts = fs.fstatSync(fd).size ? readCounters(fd) : Object.fromEntries(fields.map(k => [k, 0]));
  const bytes = Buffer.alloc(fields.length * 8);
  const save = () => {
    fields.forEach((key, i) => bytes.writeDoubleLE(counts[key], i * 8));
    if (fs.writeSync(fd, bytes, 0, bytes.length, 0) !== bytes.length) throw new Error("SHORT_SAMPLE");
  };
  save();
  const start = launcher.startSandbox.bind(launcher);
  launcher.startSandbox = async (request, descriptors) => {
    const sandbox = await start(request, descriptors);
    const compiler = request.strategy === "Compiler";
    counts[compiler ? "compilers" : "programs"]++;
    // Kill this unprivileged worker only, while it still owns a running assignment.
    if (failover && !compiler && counts.programs === 12 && !counts.kills) {
      counts.kills++;
      save();
      interrupt();
    } else save();
    return sandbox;
  };
  const spawn = children.spawn;
  children.spawn = function (file, ...args) {
    const child = spawn.call(this, file, ...args);
    if (file.endsWith("/build/Release/builtin_checker") && child.pid) {
      counts.isolated++;
      save();
    }
    return child;
  };
  http.interceptors.response.use(response => {
    if (response.config.method === "get") {
      counts.downloads++;
      counts.downloadBytes += Number(response.headers["content-length"]);
      save();
    }
    return response;
  });
}

if (import.meta.main) {
  const require = createRequire(import.meta.url);
  const [socketPath, port, sampleFile, mode] = process.argv.slice(2);
  const socket = fs.lstatSync(socketPath);
  if (!socket.isSocket() || socket.uid !== 0 || socket.gid !== process.getgid() || (socket.mode & 0o777) !== 0o660)
    throw new Error("Unsafe disposable storage socket.");
  require("axios").interceptors.request.use(config => routeStorage(config, socketPath, port));
  const observed = mode === "2" || mode === "3";
  if (observed) {
    const fd = fs.openSync(sampleFile, fs.constants.O_RDWR | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    observeLaunches(
      fd,
      require("./src/launcherClient").launcher(),
      require("node:child_process"),
      require("axios"),
      mode === "3",
      () => process.kill(process.pid, "SIGKILL")
    );
  }
  require("./src/index");
  if (sampleFile && !observed) sampleScheduler(require("./src/taskQueue").executionScheduler, sampleFile);
}
