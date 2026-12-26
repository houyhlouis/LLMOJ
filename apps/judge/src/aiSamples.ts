import crypto from "crypto";
import fs from "fs";
import path from "path";

import { aiContractDigest, type AiSampleSnapshot } from "@libreoj/judge-protocol";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RETENTION = 24 * 60 * 60 * 1000;
const MAX_SIDE = 256 * 1024 * 1024;
const MAX_TOTAL = 8 * 1024 * 1024 * 1024;

export function sampleBytes(total: number, size: number) {
  if (!Number.isSafeInteger(size) || size < 0 || size > MAX_SIDE)
    throw new Error("Invalid sample file or sample exceeds 256 MiB");
  if (total + size > MAX_TOTAL) throw new Error("Samples exceed 8 GiB");
  return total + size;
}

const sampleName = (i: number) => `${1 + Math.floor(i / 2)}.${i % 2 ? "out" : "in"}`;

export function checkSnapshot(binding: AiSampleSnapshot, names: string[]) {
  if (
    !binding ||
    typeof binding.id !== "string" ||
    !UUID.test(binding.id) ||
    !binding.hashes ||
    typeof binding.hashes !== "object" ||
    !names.length ||
    names.length % 2 ||
    names.length > 2000 ||
    names.length !== Object.keys(binding.hashes).length ||
    (binding.protectedInputs !== undefined &&
      (!Array.isArray(binding.protectedInputs) ||
        binding.protectedInputs.length > names.length / 2 ||
        binding.protectedInputs.some(
          name => typeof name !== "string" || !name.endsWith(".in") || !names.includes(name)
        ))) ||
    names.some((name, i) => {
      const digest = binding.hashes[name];
      return name !== sampleName(i) || typeof digest !== "string" || !/^[0-9a-f]{64}$/.test(digest);
    })
  )
    throw new Error("Invalid sample snapshot");
}

interface Entry {
  jobId: string;
  directory: string;
  ready: Promise<string[]>;
  readers: number;
  discard: boolean;
  lastUse: number;
}

// Only live writers can vouch for a snapshot. A restart never adopts a previous process's
// partially populated directory. A fresh random directory keeps simultaneous attempts apart.
const snapshots = new Map<string, Entry>();

async function verify(directory: string, hashes: Record<string, string>, checkCanceled: () => void) {
  let bytes = 0;
  for (const [name, expected] of Object.entries(hashes)) {
    checkCanceled();
    const file = await fs.promises.open(
      path.join(directory, name),
      // eslint-disable-next-line no-bitwise
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK
    );
    try {
      const stat = await file.stat();
      if (!stat.isFile()) throw new Error("Invalid sample file");
      bytes = sampleBytes(bytes, stat.size);
      const hash = crypto.createHash("sha256");
      let read = 0;
      for await (const chunk of file.createReadStream({ autoClose: false })) {
        checkCanceled();
        read += chunk.length;
        if (read > stat.size) throw new Error("Sample changed while reading");
        hash.update(chunk);
      }
      if (read !== stat.size || hash.digest("hex") !== expected) throw new Error("Sample digest mismatch");
    } finally {
      await file.close();
    }
  }
}

async function discardEntry(key: string, entry: Entry) {
  entry.discard = true;
  if (entry.readers) return;
  if (snapshots.get(key) === entry) snapshots.delete(key);
  await fs.promises.rm(entry.directory, { recursive: true, force: true });
}

/** The producer streams each side once and returns the digests of the bytes it wrote in request order. */
export async function acquireSampleSnapshot(
  root: string,
  jobId: string,
  binding: AiSampleSnapshot,
  create: (directory: string) => Promise<string[]>,
  checkCanceled: () => void
) {
  checkCanceled();
  if (!UUID.test(jobId)) throw new Error("Invalid job UUID");
  const names = Object.keys(binding.hashes).map((_, i) => sampleName(i));
  checkSnapshot(binding, names);
  const key = aiContractDigest({ root, jobId, binding });
  let entry = snapshots.get(key);
  const fresh = !entry;
  if (fresh) {
    const directory = path.join(root, "ai-samples", crypto.randomUUID());
    const ready = (async () => {
      await fs.promises.mkdir(directory, { recursive: true, mode: 0o700 });
      const hashes = await create(directory);
      if (hashes.length !== names.length || names.some((name, i) => hashes[i] !== `${name}:${binding.hashes[name]}`))
        throw new Error("Sample digest mismatch");
      return hashes;
    })();
    entry = { jobId, directory, ready, readers: 0, discard: false, lastUse: Date.now() };
    snapshots.set(key, entry);
  }
  entry.readers++;
  let held = true;
  const release = async (discard = false) => {
    if (!held) return;
    held = false;
    entry.readers--;
    entry.lastUse = Date.now();
    if (discard || entry.discard) await discardEntry(key, entry);
  };
  try {
    const hashes = await entry.ready;
    checkCanceled();
    if (!fresh) await verify(entry.directory, binding.hashes, checkCanceled);
    return { directory: entry.directory, hashes, release };
  } catch (error) {
    await release(true);
    throw error;
  }
}

export async function discardSampleSnapshots(jobId: string) {
  for (const [key, entry] of snapshots) if (entry.jobId === jobId) await discardEntry(key, entry);
}

export async function pruneSampleSnapshots(root: string, now = Date.now()) {
  const base = path.join(root, "ai-samples");
  for (const [key, entry] of snapshots)
    if (path.dirname(entry.directory) === base && !entry.readers && now - entry.lastUse > RETENTION)
      await discardEntry(key, entry);
  const dirs = await fs.promises.readdir(base, { withFileTypes: true }).catch(error => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const live = new Set([...snapshots.values()].map(entry => entry.directory));
  for (const entry of dirs) {
    if (!entry.isDirectory() || !UUID.test(entry.name)) continue;
    const directory = path.join(base, entry.name);
    if (live.has(directory)) continue;
    const stat = await fs.promises.lstat(directory).catch(() => null);
    if (stat?.isDirectory() && stat.uid === process.getuid() && now - stat.mtimeMs > RETENTION)
      await fs.promises.rm(directory, { recursive: true, force: true });
  }
}
