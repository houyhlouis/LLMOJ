import { Module, forwardRef } from "@nestjs/common";
import { TypeOrmModule } from "@nestjs/typeorm";

import { ProblemArchivePlanService } from "./problem-archive-plan.service";
import { ProblemArchivePlanEntity } from "./problem-archive-plan.entity";
import { ProblemArchiveUploadService } from "./problem-archive-upload.service";
import { ProblemArchiveUploadEntity } from "./problem-archive-upload.entity";
import { ProblemArchiveUploadController } from "./problem-archive-upload.controller";
import { ProblemArchiveService } from "./problem-archive.service";
import { ProblemPackageService } from "./problem-package.service";
import { ProblemPackageController } from "./problem-package.controller";

import { ProblemService } from "./problem.service";
import { ProblemAccessService } from "./problem-access.service";
import { ProblemFileService } from "./problem-file.service";
import { ProblemTagService } from "./problem-tag.service";
import { ProblemLockService } from "./problem-lock.service";
import { ProblemDataVersionService } from "./problem-data-version.service";
import { ProblemDataVersionEntity } from "./problem-data-version.entity";
import { TestDataRetentionService } from "./test-data-retention.service";

import { ProblemLifecycleService } from "./problem-lifecycle.service";
import { ProblemCleanupService } from "./problem-cleanup.service";
import { ProblemController } from "./problem.controller";

import { ProblemTagMapEntity } from "./problem-tag-map.entity";

import { ProblemTagEntity } from "./problem-tag.entity";

import { ProblemFileEntity } from "./problem-file.entity";

import { ProblemSampleEntity } from "./problem-sample.entity";

import { ProblemJudgeInfoEntity } from "./problem-judge-info.entity";

import { ProblemEntity } from "./problem.entity";

import { LocalizedContentModule } from "../localized-content/localized-content.module";
import { UserModule } from "../user/user.module";
import { GroupModule } from "../group/group.module";
import { PermissionModule } from "../permission/permission.module";
import { FileModule } from "../file/file.module";
import { ProofOfWorkModule } from "../proof-of-work/proof-of-work.module";
import { RedisModule } from "../redis/redis.module";
import { SubmissionModule } from "../submission/submission.module";
import { ProblemTypeModule } from "../problem-type/problem-type.module";
import { AuditModule } from "../audit/audit.module";
import { DiscussionModule } from "../discussion/discussion.module";
import { JudgeModule } from "../judge/judge.module";
import { MetricsModule } from "../metrics/metrics.module";
import { SettingsModule } from "../settings/settings.module";

@Module({
  imports: [
    TypeOrmModule.forFeature([ProblemEntity, ProblemArchivePlanEntity, ProblemArchiveUploadEntity]),
    TypeOrmModule.forFeature([ProblemJudgeInfoEntity]),
    TypeOrmModule.forFeature([ProblemSampleEntity]),
    TypeOrmModule.forFeature([ProblemFileEntity]),
    TypeOrmModule.forFeature([ProblemTagEntity]),
    TypeOrmModule.forFeature([ProblemTagMapEntity]),
    TypeOrmModule.forFeature([ProblemDataVersionEntity]),
    forwardRef(() => LocalizedContentModule),
    forwardRef(() => UserModule),
    forwardRef(() => GroupModule),
    forwardRef(() => PermissionModule),
    forwardRef(() => FileModule),
    forwardRef(() => RedisModule),
    forwardRef(() => SubmissionModule),
    forwardRef(() => ProblemTypeModule),
    forwardRef(() => AuditModule),
    forwardRef(() => DiscussionModule),
    forwardRef(() => JudgeModule),
    ProofOfWorkModule,
    SettingsModule,
    MetricsModule
  ],
  providers: [
    ProblemLifecycleService,
    ProblemCleanupService,
    ProblemAccessService,
    ProblemLockService,
    ProblemTagService,
    ProblemFileService,
    ProblemService,
    ProblemArchiveService,
    ProblemArchivePlanService,
    ProblemArchiveUploadService,
    ProblemPackageService,
    ProblemDataVersionService,
    TestDataRetentionService
  ],
  controllers: [ProblemController, ProblemArchiveUploadController, ProblemPackageController],
  exports: [
    ProblemAccessService,
    ProblemLockService,
    ProblemTagService,
    ProblemFileService,
    ProblemService,
    ProblemArchiveService,
    ProblemDataVersionService,
    TestDataRetentionService
  ]
})
export class ProblemModule {}
