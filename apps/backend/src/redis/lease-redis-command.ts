import type Redis from "ioredis";

import { currentLockLeases } from "./lock-lease";

// Redis may process an already-dispatched command after a pause or reconnect. Check every enclosing
// lease on the server in the same script as the write. A reader's score is its individual expiry in ms.
const WRITE_IF_HELD = `
  local n = tonumber(ARGV[1])
  local time = redis.call("TIME")
  local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
  for i = 1, n do
    local token = ARGV[2 * i]
    if ARGV[2 * i + 1] == "reader" then
      local expiry = redis.call("ZSCORE", KEYS[i], token)
      if not expiry or tonumber(expiry) <= now then return i end
    elseif redis.call("GET", KEYS[i]) ~= token then
      return i
    end
  end
  local command = ARGV[2 * n + 2]
  if command == "session" then
    if redis.call("GET", KEYS[n+1]) ~= ARGV[2*n+3] then return 0 end
    redis.call("MSET", KEYS[n+2], ARGV[2*n+4], KEYS[n+3], ARGV[2*n+5])
    return 0
  end
  if command == "progress" then
    local key = KEYS[n+1]
    local packet = ARGV[2*n+3]
    local previous = redis.call("GET",key)
    if previous then
      local old = cjson.decode(previous).attempt
      local next = cjson.decode(packet).attempt
      if old.taskId == next.taskId and (old.fence > next.fence or
        (old.fence == next.fence and old.sequence >= next.sequence)) then return 0 end
    end
    redis.call("SET",key,packet,"EX",ARGV[2*n+4])
    redis.call("PUBLISH",KEYS[n+2],packet)
    return 0
  end
  local args = {}
  for i = n + 1, #KEYS do
    table.insert(args, KEYS[i])
    if command ~= "del" then table.insert(args, ARGV[n + 2 + i]) end
  end
  redis.call(command, unpack(args))
  return 0
`;

/** A session write compares the first key/value before publishing the two remaining pairs. */
export async function writeWithLockLeases(
  client: Redis,
  command: "set" | "mset" | "del" | "publish" | "progress" | "session",
  ...args: string[]
): Promise<void> {
  const leases = currentLockLeases();
  if (!leases.length && command !== "progress" && command !== "session") {
    await (client[command] as (...values: string[]) => Promise<unknown>)(...args);
    return;
  }
  const keys = command === "del" ? args : args.filter((_, i) => i % 2 === 0);
  const values = command === "del" ? [] : args.filter((_, i) => i % 2 === 1);
  const failed = Number(
    await client.eval(
      WRITE_IF_HELD,
      leases.length + keys.length,
      ...leases.map(lease => lease.owner.key),
      ...keys,
      leases.length,
      ...leases.flatMap(({ owner }) => [owner.token, owner.reader ? "reader" : "exclusive"]),
      command,
      ...values
    )
  );
  if (failed) throw leases[failed - 1].lose(new Error("Redis refused a write by an expired lock owner"));
}
