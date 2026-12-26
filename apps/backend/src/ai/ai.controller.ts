import { Body, Controller, Post } from "@nestjs/common";
import { ApiTags, ApiCreatedResponse } from "@nestjs/swagger";

import {
  AiJobSummaryResponseDto,
  AiImportPreflightResponseDto,
  AiRetryPreviewResponseDto,
  AiJobDetailResponseDto,
  AiAllocationApprovalResponseDto,
  AiDeploymentIdentityResponseDto,
  AiDiagnosticExportResponseDto
} from "./ai-job-view.dto";
import { AiJobViewService } from "./ai-job-view.service";
import { AiTestdataManifestService } from "./ai-testdata-manifest.service";
import { AiService } from "./ai.service";
import { AiError } from "./ai.types";
import {
  AiJobSummaryQueryDto,
  AiJobDetailDto,
  AiAllocationApprovalDto,
  AiDiagnosticExportDto,
  SaveAiConfigurationDto,
  StartAiJobDto,
  AiJobQueryDto,
  AiJobIdDto,
  AiTestDto,
  AiUsageQueryDto,
  AiPrepareAttachmentDto,
  AiRetryJobDto,
  AiFailuresDto,
  AiCandidateApprovalDto,
  AiFailureArtifactDto,
  AiReplayFailureDto,
  AiRepairChangeDto,
  AiTutorialStatusDto
} from "./ai.dto";

import { UserEntity } from "../user/user.entity";
import { CurrentUser } from "../common/user.decorator";

@ApiTags("AI")
@Controller("ai")
export class AiController {
  constructor(
    private readonly ai: AiService,
    private readonly views: AiJobViewService,
    private readonly manifests: AiTestdataManifestService
  ) {}

  /**
   * Expected AI failures use the existing POST response status (201), with an error code. Anything else is
   * a server error, which the global error filter logs (redacted) and answers with HTTP 500 and the request ID.
   */
  private async call<T>(work: () => Promise<T>) {
    try {
      return await work();
    } catch (error) {
      if (!(error instanceof AiError)) throw error;
      return {
        error: error.code,
        message: error.failure || error.code.startsWith("SANDBOX_") ? error.code : error.message
      };
    }
  }

  @Post("getConfiguration") getConfiguration(@CurrentUser() user: UserEntity) {
    return this.call(() => this.ai.getConfiguration(user));
  }

  @Post("saveConfiguration") saveConfiguration(@CurrentUser() user: UserEntity, @Body() body: SaveAiConfigurationDto) {
    return this.call(() => this.ai.saveConfiguration(user, body));
  }

  @Post("listEndpointUsage") listEndpointUsage(@CurrentUser() user: UserEntity) {
    return this.call(() => this.ai.endpointUsage(user));
  }

  @Post("models") models(@CurrentUser() user: UserEntity) {
    return this.call(() => this.ai.models(user));
  }

  @Post("test") test(@CurrentUser() user: UserEntity, @Body() body: AiTestDto) {
    return this.call(() => this.ai.test(user, body.target));
  }

  @Post("prepareAttachment") prepareAttachment(@CurrentUser() user: UserEntity, @Body() body: AiPrepareAttachmentDto) {
    return this.call(() => this.ai.prepareAttachment(user, body));
  }

  @Post("usage") usage(@CurrentUser() user: UserEntity, @Body() body: AiUsageQueryDto) {
    return this.call(() => this.ai.usageReport(user, body.days));
  }

  @ApiCreatedResponse({ type: AiImportPreflightResponseDto })
  @Post("importPreflight")
  importPreflight(@CurrentUser() user: UserEntity, @Body() body: StartAiJobDto) {
    return this.call(() => this.ai.importPreflight(user, body));
  }

  @Post("start") start(@CurrentUser() user: UserEntity, @Body() body: StartAiJobDto) {
    return this.call(() => this.ai.start(user, body));
  }

  @Post("jobs") jobs(@CurrentUser() user: UserEntity, @Body() body: AiJobQueryDto) {
    return this.call(() => this.ai.listJobs(user, body.problemId));
  }

  @ApiCreatedResponse({ type: AiJobSummaryResponseDto })
  @Post("jobsSummary")
  jobsSummary(@CurrentUser() user: UserEntity, @Body() body: AiJobSummaryQueryDto) {
    return this.call(() => this.views.summaries(user, body));
  }

  @ApiCreatedResponse({ type: AiJobDetailResponseDto })
  @Post("jobDetail")
  jobDetail(@CurrentUser() user: UserEntity, @Body() body: AiJobDetailDto) {
    return this.call(() => this.views.detail(user, body));
  }

  @ApiCreatedResponse({ type: AiAllocationApprovalResponseDto })
  @Post("approveAllocation")
  approveAllocation(@CurrentUser() user: UserEntity, @Body() body: AiAllocationApprovalDto) {
    return this.call(() => this.views.approveAllocation(user, body.id, body.digest));
  }

  @ApiCreatedResponse({ type: AiDeploymentIdentityResponseDto })
  @Post("deploymentIdentity")
  deploymentIdentity(@CurrentUser() user: UserEntity) {
    return this.call(() => this.views.deployment(user));
  }

  @ApiCreatedResponse({ type: AiDiagnosticExportResponseDto })
  @Post("exportDiagnostic")
  exportDiagnostic(@CurrentUser() user: UserEntity, @Body() body: AiDiagnosticExportDto) {
    return this.call(() => this.views.exportDiagnostic(user, body.id, body.includeRejectedProposal));
  }

  @Post("candidate") candidate(@CurrentUser() user: UserEntity, @Body() body: AiFailuresDto) {
    return this.call(() => this.manifests.candidate(user, body.jobId));
  }
  @Post("approveCandidate") approveCandidate(@CurrentUser() user: UserEntity, @Body() body: AiCandidateApprovalDto) {
    return this.call(() => this.manifests.candidate(user, body.jobId, "approve", body.digest, body.waiver));
  }
  @Post("discardCandidate") discardCandidate(@CurrentUser() user: UserEntity, @Body() body: AiFailuresDto) {
    return this.call(() => this.manifests.candidate(user, body.jobId, "discard"));
  }

  @Post("cancel") cancel(@CurrentUser() user: UserEntity, @Body() body: AiJobIdDto) {
    return this.call(() => this.ai.cancel(user, body.id));
  }

  @ApiCreatedResponse({ type: AiRetryPreviewResponseDto })
  @Post("retryPreview")
  retryPreview(@CurrentUser() user: UserEntity, @Body() body: AiRetryJobDto) {
    return this.call(() => this.ai.retryPreview(user, body.id, body.retryFrom, body.role));
  }

  @Post("retry") retry(@CurrentUser() user: UserEntity, @Body() body: AiRetryJobDto) {
    return this.call(() => this.ai.retry(user, body.id, body.retryFrom, body.role));
  }

  // A job's failed runs, with their evidence (owner only)
  @Post("failures") failures(@CurrentUser() user: UserEntity, @Body() body: AiFailuresDto) {
    return this.call(() => this.ai.failures(user, body.jobId));
  }

  @Post("failureArtifact") failureArtifact(@CurrentUser() user: UserEntity, @Body() body: AiFailureArtifactDto) {
    return this.call(() => this.ai.failureArtifact(user, body));
  }

  @Post("downloadFailureArtifact") downloadFailureArtifact(
    @CurrentUser() user: UserEntity,
    @Body() body: AiFailureArtifactDto
  ) {
    return this.call(() => this.ai.downloadFailureArtifact(user, body));
  }

  // Replaces a finished job's tutorials' code with its reference solution (owner only)
  @Post("correctTutorial") correctTutorial(@CurrentUser() user: UserEntity, @Body() body: AiJobIdDto) {
    return this.call(() => this.ai.correctTutorial(user, body.id));
  }

  // What an AI tutorial's code passed, for anyone who may read the tutorial
  @Post("tutorialStatus") tutorialStatus(@CurrentUser() user: UserEntity, @Body() body: AiTutorialStatusDto) {
    return this.call(() => this.ai.tutorialStatus(user, body.discussionId));
  }

  // Runs a failure's kept input again with the same check (owner only); the replay is kept with the failure
  @Post("replayFailure") replayFailure(@CurrentUser() user: UserEntity, @Body() body: AiReplayFailureDto) {
    return this.call(() => this.ai.replayFailure(user, body));
  }

  // What a repair changed in its program (owner only, as the failures)
  @Post("repairChange") repairChange(@CurrentUser() user: UserEntity, @Body() body: AiRepairChangeDto) {
    return this.call(() => this.ai.repairChange(user, body));
  }
}
