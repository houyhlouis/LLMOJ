import { Body, Controller, Get, Header, Param, Post } from "@nestjs/common";
import { ApiOkResponse, ApiBody, ApiTags } from "@nestjs/swagger";

import { AiVerificationReportDto, AiVerificationApprovalDto } from "./goals-schema";
import { VerificationGoals } from "./goals.service";

import { respond } from "../v2/jobs.controller";
import { CurrentUser } from "../../common/user.decorator";
import type { UserEntity } from "../../user/user.entity";

@ApiTags("AI Jobs")
@Controller("ai/v2/jobs/:id")
export class VerificationReview {
  constructor(private readonly goals: VerificationGoals) {}
  @Get("verification-report")
  @ApiOkResponse({ type: AiVerificationReportDto })
  @Header("Cache-Control", "private, no-store")
  report(@CurrentUser() user: UserEntity, @Param("id") id: string) {
    return respond(id, () => this.goals.report(user, id));
  }
  @Get("review")
  @Header("Cache-Control", "private, no-store")
  review(@CurrentUser() user: UserEntity, @Param("id") id: string) {
    return respond(id, () => this.goals.candidate(user, id, "get"));
  }
  @Post("approve")
  @ApiBody({ type: AiVerificationApprovalDto })
  @Header("Cache-Control", "private, no-store")
  approve(@CurrentUser() user: UserEntity, @Param("id") id: string, @Body() body: unknown) {
    return respond(id, () => this.goals.candidate(user, id, "approve", body));
  }
  @Post("discard")
  @Header("Cache-Control", "private, no-store")
  discard(@CurrentUser() user: UserEntity, @Param("id") id: string, @Body() body: unknown) {
    return respond(id, () => this.goals.candidate(user, id, "discard", body));
  }
}
