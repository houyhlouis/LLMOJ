import { Injectable } from "@nestjs/common";
import { InjectDataSource } from "@nestjs/typeorm";

import { Redis } from "ioredis";
import { DataSource } from "typeorm";

import { SubmissionProgress, SubmissionProgressType } from "./submission-progress.interface";
import {
  parsePacket,
  pendingKey,
  pendingSnapshots,
  PENDING_SECONDS,
  ProgressAttempt
} from "./submission-progress-snapshot";
import { SubmissionProgressGateway } from "./submission-progress.gateway";

import { logger } from "../logger";
import { RedisService } from "../redis/redis.service";
import { writeWithLockLeases } from "../redis/lease-redis-command";

export enum SubmissionEventType {
  Progress,
  Canceled,
  Deleted
}

const REDIS_CHANNEL_SUBMISSION_EVENT = "submission-event";

@Injectable()
export class SubmissionProgressService {
  private readonly redisForSubscribe: Redis;

  private readonly redis: Redis;

  constructor(
    private readonly redisService: RedisService,
    private readonly submissionProgressGateway: SubmissionProgressGateway,
    @InjectDataSource() private readonly db: DataSource
  ) {
    this.redis = this.redisService.getClient();
    this.redisForSubscribe = this.redisService.getClient();

    this.redisForSubscribe.on("message", (_channel: string, message: string) => {
      const packet = parsePacket(message);
      if (packet)
        this.submissionProgressGateway
          .onSubmissionEvent(packet.submissionId, packet.type, packet.progress, packet.attempt)
          .catch(() => logger.warn("Progress event deferred"));
    });
    this.redisForSubscribe.subscribe(REDIS_CHANNEL_SUBMISSION_EVENT);
  }

  async emitSubmissionEvent(
    submissionId: number,
    type: SubmissionEventType,
    progress?: SubmissionProgress,
    attempt?: ProgressAttempt
  ): Promise<void> {
    if (type === SubmissionEventType.Progress && progress?.progressType !== SubmissionProgressType.Finished) {
      if (!attempt) return;
      const packet = JSON.stringify({
        submissionId,
        type,
        progress,
        attempt,
        expiresAt: Date.now() + 1000 * PENDING_SECONDS
      });
      await writeWithLockLeases(
        this.redis,
        "progress",
        pendingKey(submissionId),
        packet,
        REDIS_CHANNEL_SUBMISSION_EVENT,
        String(PENDING_SECONDS)
      );
      return;
    }

    // SQL is already committed. A terminal notification is just a wakeup. Do not
    // republish judge output or lose the notification if cache cleanup fails.
    try {
      await writeWithLockLeases(this.redis, "del", pendingKey(submissionId), `submission-progress:${submissionId}`);
    } catch {
      logger.warn("Failed to remove pending submission progress");
    }
    await writeWithLockLeases(
      this.redis,
      "publish",
      REDIS_CHANNEL_SUBMISSION_EVENT,
      JSON.stringify({ submissionId, type })
    );
  }

  async getPendingSubmissionProgressTypes(submissions: { id: number; taskId: string }[]) {
    const types = new Map<number, SubmissionProgressType>();
    for (const [id, progress] of await this.getPendingSubmissionProgresses(submissions.map(row => row.id)))
      types.set(id, progress.progressType);
    return types;
  }

  async getPendingSubmissionProgresses(ids: number[]) {
    return await pendingSnapshots(this.redis, this.db, ids);
  }

  async getPendingSubmissionProgress(submissionId: number): Promise<SubmissionProgress> {
    return (await this.getPendingSubmissionProgresses([submissionId])).get(submissionId) ?? null;
  }
}
