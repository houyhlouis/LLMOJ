import { Injectable, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { InjectDataSource } from "@nestjs/typeorm";

import { DataSource } from "typeorm";

import { AiStopWorker } from "./stopping";

import { AiCollection } from "../artifact/collection";
import { AiJobCoordinator } from "../ai-job-coordinator.service";
import { AiExecutionService } from "../ai-execution.service";
import { AiUsageService } from "../ai-usage.service";
import { FileService } from "../../file/file.service";
import { logger } from "../../logger";

@Injectable()
export class AiJobMaintenance implements OnModuleInit, OnModuleDestroy {
  private timer: ReturnType<typeof setInterval>;
  private busy = false;
  constructor(
    @InjectDataSource() private readonly db: DataSource,
    private readonly files: FileService,
    private readonly coordinator: AiJobCoordinator,
    private readonly execution: AiExecutionService,
    private readonly usage: AiUsageService
  ) {}
  onModuleInit() {
    this.coordinator.registerStops(new AiStopWorker(this.db, this.execution, this.usage));
    const collector = new AiCollection(this.db, this.files);
    this.timer = setInterval(() => {
      if (this.busy) return;
      this.busy = true;
      collector
        .sweep()
        .catch(() => logger.warn("AI workspace collection deferred"))
        .finally(() => {
          this.busy = false;
        });
    }, 60000);
    this.timer.unref();
  }
  onModuleDestroy() {
    clearInterval(this.timer);
  }
}
