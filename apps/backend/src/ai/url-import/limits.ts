import { randomUUID } from "crypto";

import type Redis from "ioredis";

import { UrlImportError } from "./types";

export const PREVIEW_MS = 10000;
export const MAX_RETRY_SECONDS = 3600;
const MAX_COMMANDS = 64;
const ACCOUNT_PER_MINUTE = 10;
const HOST_PER_MINUTE = 30;

// Each member expires independently on the Redis clock. Check both active counts and both
// rolling windows before charging any of them, including when two replicas race.
const acquire = `
local pause = redis.call('PTTL', KEYS[5])
if pause > 0 then return {5, math.ceil(pause/1000)} end
local t = redis.call('TIME')
local now = t[1]*1000 + math.floor(t[2]/1000)
for i = 1,4 do
  local key = KEYS[i]
  redis.call('ZREMRANGEBYSCORE', key, '-inf', now)
  if redis.call('ZCARD', key) >= tonumber(ARGV[i+2]) then
    local first = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
    return {i, math.ceil((first[2]-now)/1000)}
  end
end
for i = 1,4 do
  local key = KEYS[i]
  local ttl = i <= 2 and tonumber(ARGV[2]) or 60000
  redis.call('ZADD', key, now+ttl, ARGV[1])
  redis.call('PEXPIRE', key, ttl)
end
return {0,0}`;

const release = `
for i = 1,2 do redis.call('ZREM', KEYS[i], ARGV[1]) end
local pause = tonumber(ARGV[2])
if pause > 0 and pause > redis.call('PTTL', KEYS[3]) then
  redis.call('SET', KEYS[3], '1', 'PX', pause)
end
return 1`;

async function releaseSlot(client: Redis, keys: string[], token: string, pause: number) {
  if (client.commandQueue.length < MAX_COMMANDS) await client.eval(release, 3, ...keys, token, pause);
}

/** Stop waiting for a shared or already dispatched operation without exposing the caller's abort reason. */
export async function interruptible<T>(signal: AbortSignal, pending: Promise<T>): Promise<T> {
  let stop: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    stop = () => reject(new UrlImportError("URL_TIMEOUT", "timeout"));
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
  });
  try {
    return await Promise.race([cancelled, pending]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

export async function withPreviewSlot(
  client: Redis,
  userId: number,
  host: string,
  signal: AbortSignal,
  read: () => Promise<string>
): Promise<string> {
  // ioredis keeps timed-out commands in the response queue. Leave room for their releases.
  if (client.commandQueue.length >= MAX_COMMANDS / 2) throw new UrlImportError("URL_TIMEOUT", "unreachable");
  const token = randomUUID();
  const keys = [`ai:url:account:${userId}`, `ai:url:host:${host}`];
  const cooldown = `${keys[1]}:cooldown`;
  let denied = false;
  let pause = 0;
  try {
    const result = await interruptible(
      signal,
      client.eval(
        acquire,
        5,
        ...keys,
        ...keys.map(key => `${key}:minute`),
        cooldown,
        token,
        PREVIEW_MS,
        1,
        2,
        ACCOUNT_PER_MINUTE,
        HOST_PER_MINUTE
      )
    );
    if (
      !Array.isArray(result) ||
      result.length !== 2 ||
      !Number.isInteger(result[0]) ||
      result[0] < 0 ||
      result[0] > 5 ||
      !Number.isInteger(result[1]) ||
      result[1] < 0 ||
      result[1] > (result[0] === 5 ? MAX_RETRY_SECONDS : 60)
    )
      throw new UrlImportError("URL_TIMEOUT", "unreachable");
    if (result[0]) {
      denied = true;
      const reason = result[0] === 5 ? "upstream" : result[0] % 2 ? "account" : "judge";
      throw new UrlImportError("URL_RATE_LIMITED", reason, undefined, result[1]);
    }
    signal.throwIfAborted();
    return await read();
  } catch (error) {
    if (error instanceof UrlImportError && error.reason === "upstream") pause = error.retryAfterSeconds * 1000;
    throw error;
  } finally {
    // Send this even if the acknowledgement was lost. It follows the acquire on the same
    // connection and can remove only our token. A disconnected client leaves a bounded lease.
    if (!denied) releaseSlot(client, [...keys, cooldown], token, pause).catch(() => undefined);
  }
}
