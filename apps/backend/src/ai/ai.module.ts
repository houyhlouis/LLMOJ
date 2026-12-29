import { Module, forwardRef } from "@nestjs/common";
import { TypeOrmModule } from "@nestjs/typeorm";

import { startAiConfiguration } from "./configuration/site";

import { AiConfigurationEntity, AiJobEntity } from "./ai.entity";
import { AiUsageEntity, AiResponseCheckpointEntity } from "./ai-usage.entity";
import { AiUsageService } from "./ai-usage.service";
import { AiAdmissionService } from "./ai-admission.service";
import { AiReservationEntity } from "./ai-reservation.entity";
import { AiJobActionEntity } from "./ai-job-action.entity";
import { AiJobViewService } from "./ai-job-view.service";
import { AiService } from "./ai.service";
import { AiConfigurationService } from "./ai-configuration.service";
import { AiJobCoordinator } from "./ai-job-coordinator.service";
import { AiArtifactPublisher } from "./ai-artifact-publisher.service";
import { AiWorkflowService } from "./ai-workflow.service";
import { AiExecutionEntity } from "./ai-execution.entity";
import { AiExecutionService } from "./ai-execution.service";
import { AiObservationEntity } from "./ai-observation.entity";
import { AiEvidenceService } from "./ai-evidence.service";
import { AiReplayService } from "./ai-replay.service";
import { AiTestdataManifestService } from "./ai-testdata-manifest.service";
import { AiCandidateScoreService } from "./ai-candidate-score.service";
import { AiCandidateScoreEntity, AiTestdataManifestEntity, AiManifestFileEntity } from "./ai-testdata-manifest.entity";
import { AiJobLifecycle } from "./events/lifecycle";
import { AiJobMaintenance } from "./events/maintenance";
import { AiJobStreams } from "./events/streams";
import { AiJobReader } from "./v2/read";
import { AiJobActions } from "./v2/actions";
import { AiJobsController } from "./v2/jobs.controller";
import { VerificationGoals } from "./verification/goals.service";
import { VerificationReview } from "./verification/review.controller";
import { AiStartController } from "./agent/start.controller";
import { SolutionAdmission } from "./agent/admission";
import { AiController } from "./ai.controller";
import { AiModelSettingsController } from "./ai-model-settings.controller";

import { UrlTransport } from "./url-import/transport";
import { UrlImportService } from "./url-import/url-import.service";

import { AuthModule } from "../auth/auth.module";
import { AuditModule } from "../audit/audit.module";
import { ProblemModule } from "../problem/problem.module";
import { UserModule } from "../user/user.module";
import { FileModule } from "../file/file.module";
import { DiscussionModule } from "../discussion/discussion.module";
import { SettingsModule } from "../settings/settings.module";
import { MetricsModule } from "../metrics/metrics.module";
import { JudgeModule } from "../judge/judge.module";
import { SubmissionModule } from "../submission/submission.module";
import { ProblemTypeModule } from "../problem-type/problem-type.module";
import { RedisModule } from "../redis/redis.module";

@Module({
  imports: [
    forwardRef(() => AuthModule),
    AuditModule,
    SettingsModule,
    MetricsModule,
    TypeOrmModule.forFeature([
      AiConfigurationEntity,
      AiJobEntity,
      AiJobActionEntity,
      AiUsageEntity,
      AiResponseCheckpointEntity,
      AiReservationEntity,
      AiExecutionEntity,
      AiObservationEntity,
      AiTestdataManifestEntity,
      AiManifestFileEntity,
      AiCandidateScoreEntity
    ]),
    forwardRef(() => ProblemModule),
    forwardRef(() => UserModule),
    forwardRef(() => FileModule),
    forwardRef(() => DiscussionModule),
    forwardRef(() => JudgeModule),
    forwardRef(() => SubmissionModule),
    ProblemTypeModule,
    RedisModule
  ],
  providers: [
    AiJobLifecycle,
    AiJobMaintenance,
    AiJobStreams,
    AiJobReader,
    SolutionAdmission,
    VerificationGoals,
    AiJobActions,
    AiConfigurationService,
    AiJobCoordinator,
    AiArtifactPublisher,
    AiWorkflowService,
    AiService,
    AiJobViewService,
    AiUsageService,
    AiAdmissionService,
    AiExecutionService,
    AiEvidenceService,
    AiReplayService,
    AiTestdataManifestService,
    AiCandidateScoreService,
    UrlTransport,
    UrlImportService
  ],
  controllers: [AiController, AiJobsController, AiModelSettingsController, AiStartController, VerificationReview],
  exports: [AiService]
})
export class AiModule {
  constructor() {
    startAiConfiguration();
  }
}
