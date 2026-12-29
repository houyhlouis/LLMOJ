import { randomUUID } from "crypto";
import { setTimeout as sleep } from "timers/promises";

import { Injectable, OnModuleDestroy } from "@nestjs/common";

import type { Response } from "express"; // eslint-disable-line import/no-extraneous-dependencies
import type Redis from "ioredis";

import { AiJobReader, jobScope } from "../v2/read";
import type { JobEvent } from "../v2/contracts";
import { serial, uuid } from "../v2/schema";
import { AiError } from "../ai.types";
import { AuthSessionService } from "../../auth/auth-session.service";
import { requestContext } from "../../common/request-context";
import { RedisService } from "../../redis/redis.service";

const personLimit = 4;
const processLimit = 64;
const leaseMs = 30000;
// Redis time makes an expired slot safe to reclaim across processes with different clocks.
const slot = `
local t = redis.call('TIME')
local now = t[1]*1000 + math.floor(t[2]/1000)
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
if not redis.call('ZSCORE', KEYS[1], ARGV[1]) and
  (ARGV[4]=='renew' or redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[2])) then return 0 end
redis.call('ZADD', KEYS[1], now + tonumber(ARGV[3]), ARGV[1])
redis.call('PEXPIRE', KEYS[1], ARGV[3])
return 1`;

export function cursorFor(query: unknown, last: unknown) {
  const value = last ?? query;
  if (value == null) return "0";
  try {
    return serial.parse(value);
  } catch {
    throw new AiError("INVALID_JOB_CURSOR");
  }
}

export function frames(events: JobEvent[]) {
  // Keep phase, terminal and cancellation order. Only replace adjacent reports of the same counter.
  const keep = events.filter(({ payload }, i) => {
    const next = events[i + 1]?.payload;
    return (
      payload.kind !== "progress" ||
      next?.kind !== "progress" ||
      payload.attempt !== next.attempt ||
      payload.obligation !== next.obligation
    );
  });
  return keep.map(event => `id: ${event.id}\nevent: change\ndata: ${JSON.stringify(event)}\n\n`).join("");
}

@Injectable()
export class AiJobStreams implements OnModuleDestroy {
  private readonly active = new Set<AbortController>();
  private readonly client: Redis;
  constructor(
    private readonly reader: AiJobReader,
    private readonly sessions: AuthSessionService,
    redisService: RedisService
  ) {
    this.client = redisService.getClient({ commandTimeout: 4000, maxRetriesPerRequest: 1 });
  }
  onModuleDestroy() {
    for (const stream of this.active) stream.abort();
    this.client.disconnect();
  }

  private async authorize(ownerId: number, sessionId: number, id: string) {
    // HTTP capabilities are cached on one request. A long-lived request needs a new cache on every check.
    return await requestContext.run({}, async () => {
      const user = await this.sessions.accessSessionById(ownerId, sessionId);
      if (!user || user.id !== ownerId) throw new AiError("PERMISSION_DENIED");
      return await this.reader.head(user, id, "progress");
    });
  }

  async open(ownerId: number, sessionId: number, id: string, cursor: string, res: Response) {
    if (!ownerId || sessionId == null) throw new AiError("PERMISSION_DENIED");
    uuid.parse(id);
    if (this.active.size >= processLimit) throw new AiError("STREAM_LIMIT");
    const controller = new AbortController();
    const { signal } = controller;
    const close = () => controller.abort();
    this.active.add(controller);
    res.once("close", close);
    res.once("error", close);
    const token = randomUUID();
    const key = `ai:v2:streams:${ownerId}`;
    let acquired = false;
    let renewed = 0;
    let started = false;
    const authorize = () => this.authorize(ownerId, sessionId, id);
    const renew = async () => {
      const start = performance.now();
      const granted = await this.client.eval(slot, 1, key, token, personLimit, leaseMs, acquired ? "renew" : "open");
      if (granted !== 1) throw new AiError("STREAM_LIMIT");
      acquired = true;
      renewed = start;
    };
    try {
      let head = await authorize();
      if (signal.aborted) return;
      await renew();
      const scope = jobScope(head);
      let revision = 0;
      let { progressOnly } = head;
      let heartbeat = 0;
      let checkedPublication = 0;
      let connecting = true;
      while (!signal.aborted && !res.destroyed) {
        /* eslint-disable no-await-in-loop -- Never overlap a read with its permission check, write or successor. */
        if (performance.now() - renewed >= 10000) await renew();
        if (!connecting) head = await authorize();
        const now = performance.now();
        let block = "";
        const changed = revision !== head.revision || progressOnly !== head.progressOnly;
        const periodic = head.status === "completed" && now - checkedPublication >= 30000;
        if (connecting || changed || periodic) {
          const valid = cursor === "0" ? !connecting : await this.reader.log.retained(scope, cursor);
          const events = valid ? await this.reader.log.after(scope, cursor, 65) : [];
          if (events.length <= 64) block = frames(events);
          let snapshot;
          try {
            snapshot = await this.reader.snapshot(head);
          } catch (error) {
            if (error instanceof AiError && error.code === "STALE_REVISION") {
              head = await authorize();
              continue;
            }
            throw error;
          }
          // Never acknowledge a new high-water mark without its snapshot. SQL commits that raced this
          // read will appear after that cursor on the next iteration.
          const gap = (cursor !== "0" && !valid) || events.length > 64;
          block += `id: ${snapshot.cursor}\nevent: ${gap ? "reset" : "snapshot"}\ndata: ${JSON.stringify(snapshot)}\n\n`;
          cursor = snapshot.cursor;
          revision = snapshot.revision;
          progressOnly = head.progressOnly;
          checkedPublication = now;
        }
        if (!block && now - heartbeat >= 12000) block = ": heartbeat\n\n";
        if (block) {
          const fresh = await authorize();
          if (signal.aborted || res.destroyed) return;
          if (
            fresh.problemId !== head.problemId ||
            fresh.progressOnly !== head.progressOnly ||
            performance.now() - renewed >= leaseMs
          )
            throw new AiError("STALE_REVISION");
          if (!started) {
            res.status(200).set({
              "Content-Type": "text/event-stream; charset=utf-8",
              "Cache-Control": "private, no-store, no-transform",
              "X-Accel-Buffering": "no",
              "X-Content-Type-Options": "nosniff"
            });
            res.flushHeaders();
            started = true;
            block = `retry: 3000\n\n${block}`;
          }
          // A slow reader reconnects with its last processed cursor instead of accumulating private data in memory.
          if (!res.write(block)) return;
          heartbeat = performance.now();
        }
        connecting = false;
        await sleep(2000, undefined, { signal });
        /* eslint-enable no-await-in-loop */
      }
    } catch (error) {
      if (!started && !signal.aborted) throw error;
    } finally {
      this.active.delete(controller);
      res.off("close", close);
      res.off("error", close);
      if (started && !res.destroyed && !res.writableEnded) res.end();
      if (acquired) await this.client.zrem(key, token).catch(() => undefined);
    }
  }
}
