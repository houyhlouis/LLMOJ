import { AsyncLocalStorage } from "async_hooks";
import fs from "fs";
import crypto from "crypto";
import { setTimeout as delay } from "timers/promises";

import Queue from "promise-queue";
import winston from "winston";
import { LRUCache } from "lru-cache";

import { bindInvocation, startTiming, invocationId } from "./aiTelemetry";
import config from "./config";
import rpc from "./rpc";
import * as fsNative from "./fsNative";
import { download, safelyJoinPath } from "./utils";

/**
 * A stored file whose content isn't what the server recorded when it was uploaded, e.g. because it was changed in
 * storage afterwards. Judging with it could give a different result than other judges, so the task fails.
 */
export class FileContentError extends Error {}

interface CheckedFile {
  identity: string;
  digest?: string;
}

const checking = new Map<string, Promise<CheckedFile>>();
const transfers = new Queue(config.maxConcurrentDownloads, Infinity);
const stats = new Queue(16, Infinity);
const digests = new Queue(4, Infinity);
const taskFiles = new AsyncLocalStorage<Map<string, CheckedFile>>();

export function withTaskFiles<T>(run: () => Promise<T>) {
  return taskFiles.run(new Map(), run);
}

function statFile(filename: string): Promise<fs.BigIntStats> {
  return stats.add(() => fs.promises.stat(filename, { bigint: true }));
}

export function hashFileAtPath(filePath: string): Promise<string> {
  return digests.add(() => streamHash(filePath));
}

function streamHash(filePath: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const hash = crypto.createHash("sha256");

    const file = fs.createReadStream(filePath);
    file.pipe(hash);

    file.on("error", reject);
    hash.on("error", reject);

    hash.on("finish", () => resolve(hash.digest("hex")));
  });
}

export function fileContentMismatch(description: string, expected: string, actual: string): FileContentError {
  return new FileContentError(
    `${description} doesn't match its recorded content (SHA-256 ${expected.slice(0, 12)}…, but it is ${actual.slice(
      0,
      12
    )}…). It was probably changed in storage after it was uploaded; upload it again.`
  );
}

// BigInt stat keeps nanoseconds that a Number timestamp would round away.
function fileIdentity(stat: fs.BigIntStats) {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

const MAX_TICK_MS = 1001;

// A coarse filesystem can give two same-size writes exactly the same timestamps. Do not retain a
// digest observed during an open timestamp tick. Old files, and all certified hits, need only stat.
function openTimestampTick(stat: fs.BigIntStats) {
  // Linux filesystems can use a coarse clock whose tick has a non-round nanosecond value. A second
  // covers both that clock and second-resolution filesystems. Only newly changed files can wait.
  return Math.max(0, Math.min(MAX_TICK_MS, Number(stat.ctimeNs / 1_000_000n) + MAX_TICK_MS - Date.now()));
}

const fileHashCache = new LRUCache<string, { identity: string; digest: Promise<string> }>({ max: 1024 * 1024 });

async function downloadFile(url: string, fileUuid: string, expectedHash?: string) {
  winston.info("Downloading a task file from the server");
  const tempDir = safelyJoinPath(config.dataStore, "temp");
  await fsNative.ensureDir(tempDir);

  const tempFilename = safelyJoinPath(tempDir, fileUuid);

  const finish = startTiming("download");
  const digest = await download(url, tempFilename, `testdata file ${fileUuid}`, !!expectedHash).catch(error => {
    finish(true);
    throw error;
  });
  if (invocationId()) finish(false, Number((await statFile(tempFilename)).size));
  if (expectedHash && digest !== expectedHash) {
    await fs.promises.rm(tempFilename, { force: true });
    throw fileContentMismatch(`Test data file ${fileUuid}`, expectedHash, digest);
  }
  fileHashCache.delete(fileUuid);
  await fs.promises.rename(tempFilename, getFile(fileUuid));
  // The verified transfer used the temporary path. The first reader certifies the installed inode.
}

async function inspect(uuid: string, expected: string): Promise<CheckedFile> {
  try {
    if (!expected) return { identity: fileIdentity(await statFile(getFile(uuid))) };
    const checked = await readFileHash(uuid);
    if (checked.digest === expected) return checked;
    winston.warn("Cached file failed verification, downloading it again");
    fileHashCache.delete(uuid);
    await fs.promises.rm(getFile(uuid), { force: true });
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  return null;
}

async function install(uuid: string, url: string, expected: string): Promise<CheckedFile> {
  await transfers.add(bindInvocation(() => downloadFile(url, uuid, expected)));
  // Certify the installed inode outside the network slot.
  if (!expected) return { identity: fileIdentity(await statFile(getFile(uuid))) };
  const checked = await readFileHash(uuid);
  if (checked.digest !== expected) {
    fileHashCache.delete(uuid);
    await fs.promises.rm(getFile(uuid), { force: true });
    throw fileContentMismatch(`Test data file ${uuid}`, expected, checked.digest);
  }
  return checked;
}

async function prepare(uuids: string[], expected: (uuid: string) => string) {
  const inspected = await Promise.all(uuids.map(uuid => inspect(uuid, expected(uuid))));
  const missing = uuids.filter((_, i) => !inspected[i]);
  const urls = missing.length ? await rpc.requestFiles(missing) : [];
  let index = 0;
  return uuids.map((uuid, i) => inspected[i] ?? install(uuid, urls[index++], expected(uuid)));
}

/** Claim each UUID before inspecting it. Concurrent tasks join the same check
 * or repair, but each verifies the result against its own pinned digest. */
async function hydrate(unique: string[], expected: (uuid: string) => string, context: Map<string, CheckedFile>) {
  for (let offset = 0; offset < unique.length; offset += 512) {
    const batch = unique.slice(offset, offset + 512);
    const owned = batch.filter(uuid => !checking.has(uuid));
    if (owned.length) {
      const ready = prepare(owned, expected);
      owned.forEach((uuid, i) => {
        checking.set(
          uuid,
          ready.then(files => files[i]).finally(() => checking.delete(uuid))
        );
      });
    }
    // eslint-disable-next-line no-await-in-loop -- Bound pending promises and the file URL request.
    await Promise.all(
      batch.map(async uuid => {
        let checked = await checking.get(uuid);
        const hash = expected(uuid);
        if (hash) {
          if (!checked.digest) checked = await readFileHash(uuid);
          if (checked.digest !== hash) throw fileContentMismatch(`Test data file ${uuid}`, hash, checked.digest);
        }
        context.set(uuid, checked);
      })
    );
  }
}

async function unchanged(uuid: string, checked: CheckedFile) {
  try {
    const stat = await statFile(getFile(uuid));
    if (openTimestampTick(stat)) {
      fileHashCache.delete(uuid);
      if (checked.digest) return false;
    }
    if (checked.identity !== fileIdentity(stat)) return false;
    if (!checked.digest) return true;
    // Another task may have observed the reopened tick first.
    const cached = fileHashCache.peek(uuid);
    if (cached?.identity === checked.identity) return (await cached.digest) === checked.digest;
    // Eviction alone must not force a repair or require the whole task to fit in the cache.
    return (await readFileHash(uuid)).digest === checked.digest;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return false;
  }
}

export async function ensureFiles(fileUuids: string[], expectedHashes?: Record<string, string>) {
  const context = taskFiles.getStore() ?? new Map<string, CheckedFile>();
  const unique = [...new Set(fileUuids)];
  const expected = (uuid: string) =>
    (expectedHashes && Object.prototype.hasOwnProperty.call(expectedHashes, uuid) && expectedHashes[uuid]) ||
    context.get(uuid)?.digest;
  let pending = unique.filter(uuid => !context.has(uuid) || context.get(uuid).digest !== expected(uuid));
  // A later batch or repair can take seconds. Recheck the entire assignment after the last transfer.
  for (let round = 0; round < 3; round++) {
    // eslint-disable-next-line no-await-in-loop -- Repairs share the same transfer and verification limits.
    await hydrate(pending, expected, context);
    pending = [];
    for (let offset = 0; offset < unique.length; offset += 512) {
      const batch = unique.slice(offset, offset + 512);
      // eslint-disable-next-line no-await-in-loop -- Bound pending promises independently of task size.
      const valid = await Promise.all(batch.map(uuid => unchanged(uuid, context.get(uuid))));
      pending.push(...batch.filter((_, i) => !valid[i]));
    }
    if (!pending.length) return null;
  }
  throw new FileContentError("Task files kept changing during verification");
}

export function getFile(fileUuid: string) {
  return safelyJoinPath(config.dataStore, fileUuid);
}

const emptyDataHash = crypto.createHash("sha256").update("").digest("hex");
export async function getFileHash(fileUuid: string) {
  if (!fileUuid) return emptyDataHash;

  const context = taskFiles.getStore();
  const checked = context?.get(fileUuid);
  if (checked?.digest) {
    if (await unchanged(fileUuid, checked)) return checked.digest;
    await ensureFiles([fileUuid], { [fileUuid]: checked.digest });
    return context.get(fileUuid).digest;
  }
  const verified = await readFileHash(fileUuid);
  if (checked) context.set(fileUuid, verified);
  return verified.digest;
}

async function readFileHash(fileUuid: string) {
  const filename = getFile(fileUuid);
  // Timers can wake early relative to the filesystem clock. Bound the total
  // requested delay instead of assuming the second wake closed the tick.
  let remaining = 2 * MAX_TICK_MS;
  const closedIdentity = async (initial: fs.BigIntStats) => {
    let stat = initial;
    for (let wait = openTimestampTick(stat); wait; wait = openTimestampTick(stat)) {
      // A clock step can let an overwrite reproduce the old identity.
      fileHashCache.delete(fileUuid);
      if (wait > remaining) throw new FileContentError("Task file timestamp did not settle");
      remaining -= wait;
      // eslint-disable-next-line no-await-in-loop -- Wait for this inode's timestamp tick before verifying its bytes.
      await delay(wait);
      // eslint-disable-next-line no-await-in-loop -- The file may have been replaced during the wait.
      stat = await statFile(filename);
    }
    return fileIdentity(stat);
  };
  let identity: string;
  try {
    identity = await closedIdentity(await statFile(filename));
  } catch (error) {
    fileHashCache.delete(fileUuid);
    throw error;
  }
  const cached = fileHashCache.get(fileUuid);
  if (cached?.identity === identity) return { identity, digest: await cached.digest };

  const verify = async (canRecheck: boolean): Promise<string> => {
    const hash = await hashFileAtPath(filename);
    const verified = await statFile(filename);
    if (fileIdentity(verified) === identity) {
      if (!openTimestampTick(verified)) return hash;
      // A backwards clock step reopened the tick. Discard the uncertain read.
      if (canRecheck && (await closedIdentity(verified)) === identity) return await verify(false);
    }
    throw new FileContentError(`Test data file ${fileUuid} changed while it was being hashed`);
  };
  const digest = verify(true);
  fileHashCache.set(fileUuid, { identity, digest });
  try {
    return { identity, digest: await digest };
  } catch (error) {
    if (fileHashCache.peek(fileUuid)?.digest === digest) fileHashCache.delete(fileUuid);
    throw error;
  }
}
