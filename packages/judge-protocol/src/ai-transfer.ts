// Long decimal inputs such as 10^30000000 need more space than a result
// bundle. A large input travels separately and is still hashed end to end.
export const AI_INPUT_BYTES = 32 * 1024 * 1024;
export const AI_OUTPUT_BYTES = 16 * 1024 * 1024;
export const generatedFileLimit = (name: string) => (/^[1-9]\d*\.in$/.test(name) ? AI_INPUT_BYTES : AI_OUTPUT_BYTES);
export const AI_BUNDLE = "results-v1.bundle";
export const AI_BUNDLE_LIMIT = 16 * 1024 * 1024;
export const AI_BUNDLE_DATA = 12 * 1024 * 1024;
export const AI_BUNDLE_MEMBER = 1024 * 1024;

export interface AiResultFile {
  name: string;
  size: number;
  sha256: string;
}

export interface AiBundleIdentity {
  jobId: string;
  operationKey: string;
  taskId: string;
  attemptId: string;
}
export interface AiBundle extends AiBundleIdentity {
  version: 1;
  size: number;
}

export function bundleMembers(files: Pick<AiResultFile, "name" | "size">[]) {
  let bytes = 0;
  const names = new Set<string>();
  for (const { name, size } of files)
    if (size <= AI_BUNDLE_MEMBER && bytes + size <= AI_BUNDLE_DATA && names.size < 10000) {
      names.add(name);
      bytes += size;
    }
  return { names, bytes };
}

/** Canonical trailer includes the separate objects too. Never parse names or
 * offsets supplied by object storage. Reconstruct it from the fenced reply. */
export function bundleTrailer(identity: AiBundleIdentity, files: AiResultFile[], names: Set<string>) {
  const { jobId, operationKey, taskId, attemptId } = identity;
  const members = files.map(({ name, size, sha256 }) => ({
    name,
    size,
    sha256,
    role: /^\d+\.in$/.test(name) ? "input" : /^\d+\.out$/.test(name) ? "output" : "source",
    packed: names.has(name)
  }));
  return Buffer.from(JSON.stringify({ version: 1, jobId, operationKey, taskId, attemptId, members }));
}

export const STORAGE_LEGS = ["upload", "download", "copy", "readback"] as const;
export type StorageLeg = (typeof STORAGE_LEGS)[number];
export type AiStorage = Record<StorageLeg, { requests: number; bytes: number }>;
export function storageCounts(): AiStorage {
  return {
    upload: { requests: 0, bytes: 0 },
    download: { requests: 0, bytes: 0 },
    copy: { requests: 0, bytes: 0 },
    readback: { requests: 0, bytes: 0 }
  };
}

export function validStorage(counts: AiStorage) {
  return (
    counts &&
    Object.keys(counts).length === STORAGE_LEGS.length &&
    STORAGE_LEGS.every(key => {
      const count = counts[key];
      return (
        count &&
        Object.keys(count).length === 2 &&
        Number.isSafeInteger(count.requests) &&
        count.requests >= 0 &&
        count.requests <= 1000000 &&
        Number.isSafeInteger(count.bytes) &&
        count.bytes >= 0 &&
        count.bytes <= 2 ** 42 &&
        (count.requests || count.bytes === 0)
      );
    })
  );
}
