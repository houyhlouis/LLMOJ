import { AsyncLocalStorage } from "async_hooks";

import { storageCounts, type AiStorage, type StorageLeg } from "@libreoj/judge-protocol";

export const storageMeter = new AsyncLocalStorage<AiStorage>();

export function transferStarted(kind: StorageLeg | "listing") {
  const count = kind !== "listing" && storageMeter.getStore()?.[kind];
  if (count) count.requests++;
  return (size: number) => {
    if (count && Number.isSafeInteger(size) && size >= 0) count.bytes += size;
  };
}

// A private snapshot may be shared between calls. Its actual read belongs
// to the first operation that consumes it in this claim.
const pending = new WeakMap<object, AiStorage>();
export function sampleReads<T>(job: object, work: () => Promise<T>) {
  if (!pending.has(job)) pending.set(job, storageCounts());
  return storageMeter.run(pending.get(job), work);
}
export function takeReads(job: object) {
  const counts = pending.get(job);
  pending.delete(job);
  return counts;
}
