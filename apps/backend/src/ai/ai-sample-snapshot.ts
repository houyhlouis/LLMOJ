import { randomUUID } from "crypto";
import { promises as fs } from "fs";
import path from "path";

import { aiContractDigest, type AiSampleSnapshot } from "@libreoj/judge-protocol";

import type { AiJobEntity } from "./ai.entity";
import { AiError } from "./ai.types";
import { recordObjectBytes } from "./ai-job-metrics";

import { hashLocalFile, type FileService } from "../file/file.service";

const MAX_SIDE = 256 * 1024 * 1024;
const MAX_TOTAL = 8 * 1024 * 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const sampleRoot = () => process.env.HYHOJ_AI_SAMPLE_INPUTS_DIR || "/opt/LLMOJ/data/ai-sample-inputs";

type Pair = { inputFile: string; outputFile: string };
type Stored = Pair & { inputUuid: string; outputUuid: string };
type Store = Pick<FileService, "getFileSizes" | "getContentHashes" | "downloadFileToPath" | "hashStoredObject">;
type Fence = () => Promise<unknown>;

export interface SampleLease {
  files: Stored[];
  snapshot?: AiSampleSnapshot;
  release?: () => Promise<void>;
}

interface Entry {
  ready: Promise<AiSampleSnapshot>;
  paths: string[];
  readers: number;
  closed: boolean;
}

// Claims are separate job instances even when recovering the same logical operation. The token also
// distinguishes a new claim in a caller that reuses an instance. Neither identity goes on the wire.
const attempts = new WeakMap<AiJobEntity, Map<string, Entry>>();

async function retire(entry: Entry) {
  entry.closed = true;
  if (entry.readers) return;
  // The launcher's existing per-job directory can also contain replays and a replacement claim's files.
  for (const file of entry.paths)
    // eslint-disable-next-line no-await-in-loop -- Keep filesystem concurrency bounded for large sample sets.
    await fs.rm(file, { force: true });
}

export async function releaseSamples(job: AiJobEntity) {
  const entries = attempts.get(job);
  attempts.delete(job);
  if (entries) await Promise.all([...entries.values()].map(retire));
}

export function localSampleName(snapshot: AiSampleSnapshot | undefined, name: string) {
  return snapshot ? `s-${snapshot.id}-${name}` : name;
}

async function populate(
  job: AiJobEntity,
  sides: [string, string][],
  recorded: Record<string, string>,
  store: Store,
  remote: boolean,
  checkJob: Fence,
  paths: string[]
) {
  const snapshot: AiSampleSnapshot = { id: randomUUID(), hashes: {} };
  const sizes = await store.getFileSizes(sides.map(([, uuid]) => uuid));
  if (
    sizes.length !== sides.length ||
    sizes.some(size => !Number.isSafeInteger(size) || size < 0 || size > MAX_SIDE) ||
    sizes.reduce((sum, size) => sum + size, 0) > MAX_TOTAL
  )
    throw new AiError("SAMPLE_SIZE_LIMIT");
  const directory = path.join(sampleRoot(), job.id);
  if (!remote) await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  let total = 0;
  for (const [index, [name, uuid]] of sides.entries()) {
    let digest = recorded[uuid];
    if (!remote) {
      // eslint-disable-next-line no-await-in-loop -- Check the claim before each bounded transfer.
      await checkJob();
      const target = path.join(directory, localSampleName(snapshot, name));
      paths.push(target);
      // eslint-disable-next-line no-await-in-loop -- Enforce both byte limits before opening another object.
      const size = await store.downloadFileToPath(uuid, target, Math.min(MAX_SIDE, MAX_TOTAL - total));
      total += recordObjectBytes(job, size);
      if (size < 0 || size > MAX_SIDE || !Number.isSafeInteger(size) || total > MAX_TOTAL)
        throw new AiError("SAMPLE_SIZE_LIMIT");
      // eslint-disable-next-line no-await-in-loop -- Only verified sides may enter the snapshot.
      const actual = await hashLocalFile(target);
      if (size !== sizes[index] || (digest && actual !== digest)) throw new AiError("FILE_HASH_MISMATCH");
      digest = actual;
      // eslint-disable-next-line no-await-in-loop -- Freeze the side before publishing the complete set.
      await fs.chmod(target, 0o400);
    } else if (!digest) {
      // A pre-hash installation can still have historical objects awaiting its background backfill.
      // eslint-disable-next-line no-await-in-loop -- At most one historical object stream at a time.
      await checkJob();
      // eslint-disable-next-line no-await-in-loop -- As above.
      const stored = await store.hashStoredObject(uuid, sizes[index]);
      total += recordObjectBytes(job, stored.size);
      if (stored.size > MAX_SIDE || total > MAX_TOTAL) throw new AiError("SAMPLE_SIZE_LIMIT");
      if (stored.size !== sizes[index]) throw new AiError("FILE_HASH_MISMATCH");
      digest = stored.sha256;
    }
    if (!/^[0-9a-f]{64}$/.test(digest)) throw new AiError("FILE_HASH_MISMATCH");
    snapshot.hashes[name] = digest;
  }
  Object.freeze(snapshot.hashes);
  return Object.freeze(snapshot);
}

/** Concurrent operations see one completed set, never a partially populated directory. */
export async function acquireSamples(
  job: AiJobEntity,
  pairs: Pair[],
  registered: { filename: string; uuid: string }[],
  store: Store,
  remote: boolean,
  checkJob: Fence,
  inline?: unknown
): Promise<SampleLease> {
  if (!pairs.length) return { files: [] };
  if (pairs.length > 1000 || !UUID.test(job.id)) throw new AiError("SAMPLE_SIZE_LIMIT");
  const stored = new Map(registered.map(file => [file.filename, file.uuid]));
  const sides: [string, string][] = [];
  const files = pairs.map((pair, index) => {
    const inputUuid = stored.get(pair.inputFile);
    const outputUuid = stored.get(pair.outputFile);
    if (!inputUuid || !outputUuid) throw new AiError("HIDDEN_SAMPLE_FILE_MISSING");
    const inputFile = `${index + 1}.in`;
    const outputFile = `${index + 1}.out`;
    sides.push([inputFile, inputUuid], [outputFile, outputUuid]);
    return { inputFile, outputFile, inputUuid, outputUuid };
  });
  await checkJob();
  const recorded = await store.getContentHashes(sides.map(([, uuid]) => uuid));
  const key = aiContractDigest({ token: job.runToken, pairs, files, inline, recorded, remote });
  const entries = attempts.get(job) || new Map<string, Entry>();
  attempts.set(job, entries);
  let entry = entries.get(key);
  if (!entry) {
    const paths: string[] = [];
    entry = { paths, ready: populate(job, sides, recorded, store, remote, checkJob, paths), readers: 0, closed: false };
    entries.set(key, entry);
  }
  entry.readers++;
  let held = true;
  const release = async () => {
    if (!held) return;
    held = false;
    entry.readers--;
    if (entry.closed) await retire(entry);
  };
  try {
    const snapshot = await entry.ready;
    await checkJob();
    return { files, snapshot, release };
  } catch (error) {
    if (entries.get(key) === entry) entries.delete(key);
    entry.closed = true;
    await release();
    throw error;
  }
}

/** Only scrub this feature's names, after a full retention window, on a job with no active claim. */
export async function pruneSampleInputs(active: (id: string) => Promise<boolean>, now = Date.now()) {
  const root = sampleRoot();
  const dirs = await fs.readdir(root, { withFileTypes: true }).catch(error => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  for (const dir of dirs) {
    if (!dir.isDirectory() || !UUID.test(dir.name)) continue;
    const directory = path.join(root, dir.name);
    // eslint-disable-next-line no-await-in-loop -- Inspect only backend-owned sample files.
    const names = await fs.readdir(directory);
    const stale: string[] = [];
    for (const name of names) {
      if (!/^s-[a-f0-9-]{36}-[1-9]\d{0,3}\.(in|out)$/.test(name)) continue;
      const file = path.join(directory, name);
      // eslint-disable-next-line no-await-in-loop -- Avoid issuing all filesystem calls at once.
      const stat = await fs.lstat(file).catch(() => null);
      if (stat?.isFile() && now - stat.mtimeMs > 86400000) stale.push(file);
    }
    // eslint-disable-next-line no-await-in-loop -- One projected ownership check per abandoned job.
    if (stale.length && !(await active(dir.name)))
      for (const file of stale)
        // eslint-disable-next-line no-await-in-loop -- Never remove the directory or a sibling's file.
        await fs.rm(file, { force: true });
  }
}
