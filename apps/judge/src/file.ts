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

const downloadingFiles: Map<string, Promise<void>> = new Map();
const queue = new Queue(config.maxConcurrentDownloads, Infinity);

async function fileExists(fileUuid: string): Promise<boolean> {
  return await fsNative.exists(safelyJoinPath(config.dataStore, fileUuid));
}

export function hashFileAtPath(filePath: string): Promise<string> {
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

// A coarse filesystem can give two same-size writes exactly the same timestamps. Do not retain a
// digest observed during an open timestamp tick. Old files, and all certified hits, need only stat.
function openTimestampTick(stat: fs.BigIntStats) {
  // Linux filesystems can use a coarse clock whose tick has a non-round nanosecond value. A second
  // covers both that clock and second-resolution filesystems. Only newly changed files can wait.
  return Math.max(0, Math.min(1001, Number(stat.ctimeNs / 1_000_000n) + 1001 - Date.now()));
}

const fileHashCache = new LRUCache<string, { identity: string; digest: Promise<string> }>({ max: 1024 * 1024 });

async function downloadFile(url: string, fileUuid: string, expectedHash?: string) {
  winston.info(`Downloading file ${fileUuid} from server`);
  const tempDir = safelyJoinPath(config.dataStore, "temp");
  await fsNative.ensureDir(tempDir);

  const tempFilename = safelyJoinPath(tempDir, fileUuid);

  const finish = startTiming("download");
  const digest = await download(url, tempFilename, `testdata file ${fileUuid}`, !!expectedHash).catch(error => {
    finish(true);
    throw error;
  });
  if (invocationId()) finish(false, (await fs.promises.stat(tempFilename)).size);
  if (expectedHash && digest !== expectedHash) {
    await fs.promises.rm(tempFilename, { force: true });
    throw fileContentMismatch(`Test data file ${fileUuid}`, expectedHash, digest);
  }
  fileHashCache.delete(fileUuid);
  await fs.promises.rename(tempFilename, getFile(fileUuid));
  // The verified transfer used the temporary path. The first reader certifies the installed inode.
}

/**
 * Downloads the files that aren't kept yet. With `expectedHashes` (SHA-256 by UUID, as sent with the task), a kept
 * file that doesn't match is downloaded again, and a file that still doesn't match fails the task.
 */
export async function ensureFiles(fileUuids: string[], expectedHashes?: Record<string, string>) {
  fileUuids = Array.from(new Set(fileUuids));
  const expectedHashOf = (fileUuid: string) =>
    expectedHashes && Object.prototype.hasOwnProperty.call(expectedHashes, fileUuid) ? expectedHashes[fileUuid] : null;

  const missing = (
    await Promise.all(
      fileUuids.map(async uuid => {
        if (downloadingFiles.has(uuid)) return uuid;
        if (!(await fileExists(uuid))) return uuid;
        const expected = expectedHashOf(uuid);
        if (!expected || (await getFileHash(uuid)) === expected) return null;
        winston.warn(`Kept file ${uuid} doesn't match its recorded SHA-256, downloading it again`);
        return uuid;
      })
    )
  ).filter(uuid => uuid != null);

  const newFiles = missing.filter(uuid => !downloadingFiles.has(uuid));
  if (newFiles.length) {
    const urls = rpc.requestFiles(newFiles);
    newFiles.forEach((uuid, index) => {
      const expected = expectedHashOf(uuid);
      const transfer = queue
        .add(
          bindInvocation(async () => {
            const url = (await urls)[index];
            if (expected && (await fileExists(uuid))) {
              // A concurrent caller may have finished repairing this file after our first check.
              if ((await getFileHash(uuid)) === expected) return;
              fileHashCache.delete(uuid);
              await fs.promises.rm(getFile(uuid), { force: true });
            }
            await downloadFile(url, uuid, expected);
          })
        )
        .then(async () => {
          // Release the network slot before certifying newly installed disk content. Other readers
          // of this UUID still wait for this verification, including readers with no expected hash.
          if (!expected) return;
          const digest = await getFileHash(uuid);
          if (digest !== expected) {
            fileHashCache.delete(uuid);
            await fs.promises.rm(getFile(uuid), { force: true });
            throw fileContentMismatch(`Test data file ${uuid}`, expected, digest);
          }
        })
        .finally(() => downloadingFiles.delete(uuid));
      downloadingFiles.set(uuid, transfer);
    });
  }
  await Promise.all(missing.map(uuid => downloadingFiles.get(uuid)));

  // Also the files another task downloaded meanwhile
  await Promise.all(
    fileUuids.map(async fileUuid => {
      const expectedHash = expectedHashOf(fileUuid);
      if (!expectedHash) return;
      const actualHash = await getFileHash(fileUuid);
      if (actualHash !== expectedHash)
        throw fileContentMismatch(`Test data file ${fileUuid}`, expectedHash, actualHash);
    })
  );
  return null;
}

export function getFile(fileUuid: string) {
  return safelyJoinPath(config.dataStore, fileUuid);
}

const emptyDataHash = crypto.createHash("sha256").update("").digest("hex");
export async function getFileHash(fileUuid: string) {
  if (!fileUuid) return emptyDataHash;

  const filename = getFile(fileUuid);
  let identity: string;
  try {
    let stat = await fs.promises.stat(filename, { bigint: true });
    for (let attempt = 0; attempt < 2; attempt++) {
      const wait = openTimestampTick(stat);
      if (!wait) break;
      // eslint-disable-next-line no-await-in-loop -- Wait for this inode's timestamp tick before verifying its bytes.
      await delay(wait);
      // eslint-disable-next-line no-await-in-loop -- The file may have been replaced during the wait.
      stat = await fs.promises.stat(filename, { bigint: true });
    }
    identity = fileIdentity(stat);
  } catch (error) {
    fileHashCache.delete(fileUuid);
    throw error;
  }
  const cached = fileHashCache.get(fileUuid);
  if (cached?.identity === identity) return await cached.digest;

  const digest = hashFileAtPath(filename).then(async hash => {
    const verified = await fs.promises.stat(filename, { bigint: true });
    if (openTimestampTick(verified) || fileIdentity(verified) !== identity)
      throw new FileContentError(`Test data file ${fileUuid} changed while it was being hashed`);
    return hash;
  });
  fileHashCache.set(fileUuid, { identity, digest });
  try {
    return await digest;
  } catch (error) {
    if (fileHashCache.peek(fileUuid)?.digest === digest) fileHashCache.delete(fileUuid);
    throw error;
  }
}
