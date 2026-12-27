import type Redis from "ioredis";

import type { RedisService } from "../redis/redis.service";

const channel = "judge-jobs-available";
const prefix = "ai-finished:";

/** Only a hint. Subscribe before reading SQL so a commit during that
 * read cannot leave the waiter asleep until its next fallback poll. */
export class AiCompletion {
  private readonly pending = new Map<string, Set<() => void>>();
  private subscriber: Redis;
  private publisher: Redis;

  constructor(redisService?: RedisService) {
    if (!redisService) return;
    this.subscriber = redisService.getClient();
    this.publisher = redisService.getClient({ enableOfflineQueue: false });
    this.subscriber.on("message", (name: string, message: string) => {
      if (name === channel && message.startsWith(prefix)) this.wake(message.slice(prefix.length));
    });
    this.subscriber.subscribe(channel).catch(() => undefined);
  }
  close() {
    this.subscriber?.disconnect();
    this.publisher?.disconnect();
    for (const task of this.pending.keys()) this.wake(task);
  }
  private wake(task: string) {
    for (const done of this.pending.get(task) || []) done();
  }
  complete(task: string) {
    this.wake(task);
    this.publisher?.publish(channel, prefix + task).catch(() => undefined);
  }
  register(task: string, signal?: AbortSignal) {
    let release: () => void;
    const ready = new Promise<void>(resolve => {
      release = resolve;
    });
    const set = this.pending.get(task) || new Set<() => void>();
    this.pending.set(task, set);
    set.add(release);
    signal?.addEventListener("abort", release, { once: true });
    let timer: ReturnType<typeof setTimeout>;
    return {
      wait: () => {
        if (signal?.aborted) release();
        timer = setTimeout(release, 4500 + Math.floor(1000 * Math.random()));
        return ready;
      },
      dispose: () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", release);
        set.delete(release);
        if (!set.size) this.pending.delete(task);
      }
    };
  }
}
