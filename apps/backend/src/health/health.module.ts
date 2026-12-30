import { Module } from "@nestjs/common";

import { CapacityService } from "./capacity.service";
import { CapacityController } from "./capacity.controller";
import { HealthController } from "./health.controller";
import { HealthService } from "./health.service";

import { JudgeModule } from "../judge/judge.module";
import { FileModule } from "../file/file.module";
import { RedisModule } from "../redis/redis.module";

@Module({
  imports: [FileModule, RedisModule, JudgeModule],
  controllers: [HealthController, CapacityController],
  providers: [HealthService, CapacityService],
  exports: [HealthService]
})
export class HealthModule {}
