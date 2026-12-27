import { Injectable } from "@nestjs/common";

import { FileService } from "./file/file.service";
import { LockService } from "./redis/lock.service";
import { logger } from "./logger";

const REDIS_LOCK_MAINTAINCE_TASKS = "maintaince-tasks";

@Injectable()
export class AppService {
  constructor(
    private readonly lockService: LockService,
    private readonly fileService: FileService
  ) {}

  // TODO: Make the site read-only while running maintaince tasks.
  async runMaintainceTasks(): Promise<void> {
    await this.lockService.lock(REDIS_LOCK_MAINTAINCE_TASKS, async () => {
      const { checked, requested, deleted } = await this.fileService.runMaintainceTasks();
      logger.log(`Maintenance checked ${checked} objects, requested ${requested} removals and confirmed ${deleted}`);
    });
  }
}
