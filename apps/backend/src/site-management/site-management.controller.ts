import { Body, Controller, Get, Header, Post, Req } from "@nestjs/common";
import { ApiBearerAuth, ApiCreatedResponse, ApiOperation, ApiTags } from "@nestjs/swagger";

import { Request } from "express";

import {
  AiEndpointPolicyDto,
  AiPolicyDto,
  JudgePolicyDto,
  SiteManagementSettingsDto,
  TestDataRetentionPolicyDto,
  TestDataRetentionReportDto,
  UpdateRegistrationModeRequestDto
} from "./site-management.dto";

import { DiagnosticBundleRequestDto, DiagnosticBundleResponseDto } from "./diagnostic-bundle.dto";
import { DiagnosticBundleService } from "./diagnostic-bundle.service";

import { RequestWithId } from "../common/request-id.middleware";
import { RegistrationSettingsService } from "../settings/registration-settings.service";
import { AiRolloutService } from "../ai/rollout/rollout.service";
import { AiRolloutDto, UpdateAiRolloutDto, ReportAiIncidentDto } from "../ai/rollout/rollout.dto";
import { AiPolicyService } from "../settings/ai-policy.service";
import { JudgePolicyService } from "../settings/judge-policy.service";
import { AiEndpointPolicyService } from "../settings/ai-endpoint-policy.service";
import { TestDataRetentionPolicyService } from "../settings/test-data-retention-policy.service";
import { SWEEP_INTERVAL, TestDataRetentionService } from "../problem/test-data-retention.service";
import { CurrentUser } from "../common/user.decorator";
import { UserEntity } from "../user/user.entity";
import { AuthSessionService } from "../auth/auth-session.service";
import { RequestWithSession } from "../auth/auth.middleware";

@ApiTags("SiteManagement")
@ApiBearerAuth()
@Controller("site-management")
export class SiteManagementController {
  constructor(
    private readonly registrationSettings: RegistrationSettingsService,
    private readonly aiPolicy: AiPolicyService,
    private readonly judgePolicy: JudgePolicyService,
    private readonly aiEndpoints: AiEndpointPolicyService,
    private readonly sessions: AuthSessionService,
    private readonly testDataRetentionPolicy: TestDataRetentionPolicyService,
    private readonly testDataRetention: TestDataRetentionService,
    private readonly diagnosticBundles: DiagnosticBundleService,
    private readonly rollout: AiRolloutService
  ) {}

  /** Site settings change for everyone at once, so administrators confirm their password first. */
  private async confirmAdministrator(user: UserEntity, request: Request): Promise<void> {
    // Others are refused by the settings services, without being asked for a password.
    if (user?.isAdmin)
      await this.sessions.requireRecentAuthentication(user, (request as RequestWithSession)?.session?.sessionId);
  }

  @Post("diagnosticBundle")
  @Header("Cache-Control", "no-store")
  @ApiOperation({ summary: "Export bounded diagnostic metadata (site administrators only)." })
  @ApiCreatedResponse({ type: DiagnosticBundleResponseDto })
  async diagnosticBundle(
    @CurrentUser() user: UserEntity,
    @Body() body: DiagnosticBundleRequestDto,
    @Req() request: RequestWithId
  ): Promise<DiagnosticBundleResponseDto> {
    return await this.diagnosticBundles.export(user, body, request.requestId);
  }

  @Get("getSettings")
  @ApiOperation({ summary: "Get the effective registration mode and its source (site administrators only)." })
  async getSettings(@CurrentUser() user: UserEntity): Promise<SiteManagementSettingsDto> {
    return await this.registrationSettings.getForAdministrator(user);
  }

  @Post("updateRegistrationMode")
  @ApiOperation({ summary: "Change registration mode immediately or restore YAML (site administrators only)." })
  async updateRegistrationMode(
    @CurrentUser() user: UserEntity,
    @Body() body: UpdateRegistrationModeRequestDto,
    @Req() request: Request
  ): Promise<SiteManagementSettingsDto> {
    await this.confirmAdministrator(user, request);
    return await this.registrationSettings.updateRegistrationMode(user, body.registrationMode, request.ip);
  }

  @Get("getAiRollout")
  @Header("Cache-Control", "no-store")
  async getAiRollout(@CurrentUser() user: UserEntity): Promise<AiRolloutDto> {
    return await this.rollout.get(user);
  }

  @Post("updateAiRollout")
  @Header("Cache-Control", "no-store")
  async updateAiRollout(
    @CurrentUser() user: UserEntity,
    @Body() body: UpdateAiRolloutDto,
    @Req() request: Request
  ): Promise<AiRolloutDto> {
    await this.confirmAdministrator(user, request);
    return await this.rollout.update(user, body, request.ip);
  }

  @Post("reportAiIncident")
  @Header("Cache-Control", "no-store")
  async reportAiIncident(
    @CurrentUser() user: UserEntity,
    @Body() body: ReportAiIncidentDto,
    @Req() request: Request
  ): Promise<AiRolloutDto> {
    await this.confirmAdministrator(user, request);
    return await this.rollout.update(user, body, request.ip);
  }

  @Get("getAiPolicy")
  @ApiOperation({ summary: "Get the site's AI pause switch and limits (site administrators only)." })
  async getAiPolicy(@CurrentUser() user: UserEntity): Promise<AiPolicyDto> {
    return await this.aiPolicy.getForAdministrator(user);
  }

  @Post("updateAiPolicy")
  @ApiOperation({ summary: "Pause AI or change its limits, effective immediately (site administrators only)." })
  async updateAiPolicy(
    @CurrentUser() user: UserEntity,
    @Body() body: AiPolicyDto,
    @Req() request: Request
  ): Promise<AiPolicyDto> {
    await this.confirmAdministrator(user, request);
    return await this.aiPolicy.update(user, body, request.ip);
  }

  @Get("getJudgePolicy")
  @ApiOperation({ summary: "Get how judge machines choose their tasks (site administrators only)." })
  async getJudgePolicy(@CurrentUser() user: UserEntity): Promise<JudgePolicyDto> {
    return await this.judgePolicy.getForAdministrator(user);
  }

  @Post("updateJudgePolicy")
  @ApiOperation({ summary: "Change how judge machines choose their tasks, within seconds (site administrators only)." })
  async updateJudgePolicy(
    @CurrentUser() user: UserEntity,
    @Body() body: JudgePolicyDto,
    @Req() request: Request
  ): Promise<JudgePolicyDto> {
    await this.confirmAdministrator(user, request);
    return await this.judgePolicy.update(user, body, request.ip);
  }

  @Get("getAiEndpointPolicy")
  @ApiOperation({ summary: "Get the approved AI addresses and whether others may be used (site administrators only)." })
  async getAiEndpointPolicy(@CurrentUser() user: UserEntity): Promise<AiEndpointPolicyDto> {
    return await this.aiEndpoints.getForAdministrator(user);
  }

  @Post("updateAiEndpointPolicy")
  @ApiOperation({ summary: "Change the approved AI addresses, effective within seconds (site administrators only)." })
  async updateAiEndpointPolicy(
    @CurrentUser() user: UserEntity,
    @Body() body: AiEndpointPolicyDto,
    @Req() request: Request
  ): Promise<AiEndpointPolicyDto> {
    await this.confirmAdministrator(user, request);
    return await this.aiEndpoints.update(user, body, request.ip);
  }

  @Get("getTestDataRetention")
  @ApiOperation({
    summary:
      "Get how long removed test data stays, and what the next cleanup would delete or keep and why (site " +
      "administrators only)."
  })
  async getTestDataRetention(@CurrentUser() user: UserEntity): Promise<TestDataRetentionReportDto> {
    const policy = await this.testDataRetentionPolicy.getForAdministrator(user);
    return {
      policy,
      ...(await this.testDataRetention.describeReport(500)),
      cleanupMinutes: SWEEP_INTERVAL / 60000
    };
  }

  @Post("updateTestDataRetention")
  @ApiOperation({
    summary: "Change how long removed test data stays, from the next cleanup (site administrators only)."
  })
  async updateTestDataRetention(
    @CurrentUser() user: UserEntity,
    @Body() body: TestDataRetentionPolicyDto,
    @Req() request: Request
  ): Promise<TestDataRetentionPolicyDto> {
    await this.confirmAdministrator(user, request);
    return await this.testDataRetentionPolicy.update(user, body, request.ip);
  }
}
