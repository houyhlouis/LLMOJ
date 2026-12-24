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

if (import.meta.main) {
  const require = createRequire(import.meta.url);
  const [socketPath, port, sampleFile] = process.argv.slice(2);
  const socket = fs.lstatSync(socketPath);
  if (!socket.isSocket() || socket.uid !== 0 || socket.gid !== process.getgid() || (socket.mode & 0o777) !== 0o660)
    throw new Error("Unsafe disposable storage socket.");
  require("axios").interceptors.request.use(config => routeStorage(config, socketPath, port));
  require("./src/index");
  if (sampleFile) sampleScheduler(require("./src/taskQueue").executionScheduler, sampleFile);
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
