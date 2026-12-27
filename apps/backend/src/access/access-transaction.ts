import type { ServerResponse } from "http";

import type { EntityManager } from "typeorm";

import { requestContext } from "../common/request-context";

export interface AccessSnapshot {
  readonly snapshot: EntityManager;
}

/** Mutations use current, locking reads. A read-only view must use consistent reads throughout. */
export type AccessTransaction = EntityManager | AccessSnapshot;

export function accessManager(transaction?: AccessTransaction) {
  if (!transaction) return undefined;
  return "snapshot" in transaction ? transaction.snapshot : transaction;
}

export function accessLock(transaction?: AccessTransaction) {
  return transaction && !("snapshot" in transaction) ? { lock: { mode: "pessimistic_read" as const } } : {};
}

const requests = new WeakMap<object, { scope?: object }>();

/** Background work inherits the request even when a disconnect prevented res.end(). */
function requestReads() {
  const request = requestContext.getStore() as { res?: ServerResponse; aborted?: boolean };
  const res = request?.res;
  if (!request || request.aborted || res?.writableEnded || res?.destroyed || res?.closed) return undefined;
  let reads = requests.get(request);
  if (!reads) {
    reads = { scope: {} };
    requests.set(request, reads);
    const retire = () => {
      // Keep the retired entry so inherited work cannot reopen it.
      reads.scope = undefined;
    };
    res?.once?.("finish", retire);
    res?.once?.("close", retire);
  }
  return reads;
}

export function answeringRequest() {
  return requestReads()?.scope;
}

/** Detach even in-flight lookups before authorizing a loaded response. */
export function refreshRequestAccess() {
  const reads = requestReads();
  if (reads?.scope) reads.scope = {};
}

/** Share pending reads too. A failed read can be retried within the same view. */
export function readOnce<K, V>(cache: Map<K, Promise<V>>, key: K, load: () => Promise<V>): Promise<V> {
  const existing = cache.get(key);
  if (existing) return existing;
  const pending = load();
  cache.set(key, pending);
  pending.catch(() => cache.get(key) === pending && cache.delete(key));
  return pending;
}
