import { Body, Controller, Header, Post } from "@nestjs/common";
import { ApiBody, ApiCreatedResponse, ApiResponse, ApiTags } from "@nestjs/swagger";

import { SolutionAdmission } from "./admission";
import {
  AiEstimateV2Dto,
  AiStartV2Dto,
  AiEstimateViewV2Dto,
  AiAdmittedV2Dto,
  estimateRequest,
  startRequest
} from "./admission-schema";

import { respond } from "../v2/jobs.controller";
import { AiConflictV2Dto } from "../v2/views";
import { CurrentUser } from "../../common/user.decorator";
import type { UserEntity } from "../../user/user.entity";

@ApiTags("AI Jobs")
@ApiResponse({ status: 403, description: "Current owner and problem access required" })
@ApiResponse({ status: 409, type: AiConflictV2Dto })
@Controller("ai/v2")
export class AiStartController {
  constructor(private readonly service: SolutionAdmission) {}
  @Post("estimate")
  @Header("Cache-Control", "private, no-store")
  @ApiBody({ type: AiEstimateV2Dto })
  @ApiCreatedResponse({ type: AiEstimateViewV2Dto })
  estimate(@CurrentUser() user: UserEntity, @Body() body: unknown) {
    return respond(null, () => this.service.estimate(user, estimateRequest.parse(body)));
  }
  @Post("jobs")
  @Header("Cache-Control", "private, no-store")
  @ApiBody({ type: AiStartV2Dto })
  @ApiCreatedResponse({ type: AiAdmittedV2Dto })
  start(@CurrentUser() user: UserEntity, @Body() body: unknown) {
    return respond(null, () => this.service.start(user, startRequest.parse(body)));
  }
}
