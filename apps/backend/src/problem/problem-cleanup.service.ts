import { Injectable, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { InjectDataSource } from "@nestjs/typeorm";

import { DataSource, In, LessThanOrEqual } from "typeorm";

import { ProblemCleanupEntity } from "./problem-cleanup.entity";

import { FileService } from "../file/file.service";
import { JudgeGateway } from "../judge/judge.gateway";
import { logger } from "../logger";

@Injectable()
export class ProblemCleanupService implements OnModuleInit, OnModuleDestroy {
  private timer: ReturnType<typeof setInterval>;

  constructor(
    @InjectDataSource() private readonly db: DataSource,
    private readonly files: FileService,
    private readonly judge: JudgeGateway
  ) {}

  onModuleInit() {
    this.timer = setInterval(() => {
      this.sweep().catch(error => logger.error(`Problem cleanup deferred: ${error}`));
    }, 60000);
    this.timer.unref();
  }

  onModuleDestroy() {
    clearInterval(this.timer);
  }

  /** Claim a short batch. Both operations are idempotent after losing a reply or a process. */
  async sweep(now = new Date()) {
    const work = await this.db.transaction("READ COMMITTED", async manager => {
      const rows = await manager
        .createQueryBuilder(ProblemCleanupEntity, "work")
        .where({ availableAt: LessThanOrEqual(now) })
        .orderBy("work.availableAt")
        .take(250)
        .setLock("pessimistic_write")
        .getMany();
      if (rows.length)
        await manager.update(
          ProblemCleanupEntity,
          rows.map(({ kind, uuid }) => ({ kind, uuid })),
          { availableAt: new Date(+now + 60000) }
        );
      return rows;
    });
    const repository = this.db.getRepository(ProblemCleanupEntity);
    const files = work.filter(row => row.kind === "file").map(row => row.uuid);
    let failure: unknown;
    if (files.length) {
      try {
        await this.files.discardUnregisteredObjects(files);
        await repository.delete({ kind: "file", uuid: In(files) });
      } catch (error) {
        // Storage outages must not delay queue cancellations.
        failure = error;
      }
    }
    for (const { kind, uuid } of work) {
      if (kind !== "task") continue;
      try {
        // eslint-disable-next-line no-await-in-loop -- Acknowledge each successful cancellation independently.
        await this.judge.cancelTask(uuid, true);
        // eslint-disable-next-line no-await-in-loop
        await repository.delete({ kind, uuid });
      } catch (error) {
        failure ??= error;
      }
    }
    if (failure) throw failure;
    return work.length;
  }
}
