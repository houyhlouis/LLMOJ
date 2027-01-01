import { Body, ConflictException, Controller, Header, Post, Res } from "@nestjs/common";
import {
  ApiBody,
  ApiCreatedResponse,
  ApiExtraModels,
  ApiProperty,
  ApiResponse,
  ApiSchema,
  ApiTags,
  getSchemaPath
} from "@nestjs/swagger";

import type { Response } from "express"; // eslint-disable-line import/no-extraneous-dependencies

import { SolutionAdmission } from "./admission";

import {
  AiEstimateViewV2Dto,
  AiAdmittedV2Dto,
  admittedView,
  solutionEstimates,
  solutionStarts
} from "./admission-schema";

import { authoringEstimates, authoringRequest, authoringStarts } from "../ai-import-goals";
import { AiImportPreflightResponseDto } from "../ai-job-view.dto";
import { AiService } from "../ai.service";
import { AiError } from "../ai.types";
import { urlReviewView } from "../ai-url-material";
import { URL_PROBLEMS } from "../url-import/types";
import { protocolChoice, protocolEstimate, protocolStart } from "../protocol/schema";
import { goalEstimate, goalStart, isVerificationChoice } from "../verification/goals-schema";
import { respond } from "../v2/jobs.controller";
import { check, choice as oneOf, dto, integer, object, optional, string, uuid, type Schema } from "../v2/schema";
import { CurrentUser } from "../../common/user.decorator";
import type { UserEntity } from "../../user/user.entity";

const estimates = { ...solutionEstimates, ...authoringEstimates };
const starts = { ...solutionStarts, ...authoringStarts };
type Goal = keyof typeof estimates;

// The generated client follows component references for both the body and the response.
function requestModel(action: string, schemas: Record<Goal, Schema<object>>) {
  const variants = new Map<string, ReturnType<typeof dto>[]>();
  function add(goal: string, schema: Schema<object>, prefix = "") {
    const name = `Ai${prefix}${goal[0].toUpperCase()}${goal.slice(1)}${action}V2Dto`;
    const group = variants.get(goal) ?? [];
    group.push(dto(name, schema));
    variants.set(goal, group);
  }
  for (const [goal, schema] of Object.entries(schemas)) add(goal, schema);
  for (const [prefix, contract] of [
    ["Verification", action === "Start" ? goalStart : goalEstimate],
    ["Protocol", action === "Start" ? protocolStart : protocolEstimate]
  ] as const) {
    const { spec } = contract;
    const goals = spec.properties.goal as { enum: string[] };
    for (const goal of goals.enum)
      add(
        goal,
        {
          ...contract,
          spec: { ...spec, properties: { ...spec.properties, goal: { type: "string", enum: [goal] } } }
        },
        prefix
      );
  }
  const models = [...variants].map(([goal, choices]) => {
    if (choices.length === 1) return choices[0];
    // With no explicit protocol fields the saved problem type selects the matching form.
    const name = `Ai${goal[0].toUpperCase()}${goal.slice(1)}${action}ChoiceV2Dto`;
    const variantsSchema = { name, anyOf: choices.map(model => ({ $ref: getSchemaPath(model) })) };
    @ApiExtraModels(...choices)
    @ApiSchema(variantsSchema)
    class Choice {}
    return Choice;
  });
  const mapping = Object.fromEntries([...variants.keys()].map((goal, i) => [goal, getSchemaPath(models[i])]));
  const schema = {
    name: `Ai${action}V2Dto`,
    discriminator: { propertyName: "goal", mapping },
    oneOf: models.map(model => ({ $ref: getSchemaPath(model) }))
  };
  @ApiExtraModels(...models)
  @ApiSchema(schema)
  class Request {}
  return Request;
}

const AiEstimateV2Dto = requestModel("Estimate", estimates);
const AiStartV2Dto = requestModel("Start", starts);
const AiStartErrorV2Dto = dto(
  "AiStartErrorV2Dto",
  object({
    statusCode: integer(),
    error: string(80),
    requestId: uuid,
    message: optional(oneOf(...Object.keys(URL_PROBLEMS))),
    reason: optional(oneOf(...Object.values(URL_PROBLEMS).flat())),
    sample: optional(integer(1, 100)),
    retryAfter: optional(integer())
  })
);

const AiUrlReviewDto = dto("AiUrlReviewDto", urlReviewView);
class AiAuthoringEstimateV2Dto extends AiImportPreflightResponseDto {
  @ApiProperty({ type: Object, required: false }) judging?: ReturnType<
    typeof import("../ai-judge-review").judgePreview
  >;
  @ApiProperty({ enum: Object.keys(authoringEstimates) }) goal: keyof typeof authoringEstimates;
  @ApiProperty({ type: AiUrlReviewDto, required: false }) urlReview?: InstanceType<typeof AiUrlReviewDto>;
}
const estimateResult = {
  name: "AiEstimateResultV2Dto",
  oneOf: [AiEstimateViewV2Dto, AiAuthoringEstimateV2Dto].map(model => ({ $ref: getSchemaPath(model) }))
};
@ApiExtraModels(AiEstimateViewV2Dto, AiAuthoringEstimateV2Dto)
@ApiSchema(estimateResult)
class AiEstimateResultV2Dto {}

function goalOf(body: unknown) {
  const goal = (body as { goal?: unknown })?.goal;
  check(typeof goal === "string" && Object.prototype.hasOwnProperty.call(estimates, goal));
  return goal as Goal;
}
function pilot(goal: Goal): goal is keyof typeof solutionEstimates {
  return Object.prototype.hasOwnProperty.call(solutionEstimates, goal);
}

function authoringConfirmation(body: unknown) {
  const { operationId, ...rest } = body as Record<string, unknown>;
  if (operationId === undefined) return rest;
  check(typeof operationId === "string");
  if (rest.clientOperationId !== undefined && rest.clientOperationId !== operationId.toLowerCase())
    throw new AiError("AI_OPERATION_CONFLICT");
  return { ...rest, clientOperationId: operationId.toLowerCase() };
}

@ApiTags("AI Jobs")
@ApiResponse({ status: 400, type: AiStartErrorV2Dto })
@ApiResponse({ status: 403, type: AiStartErrorV2Dto })
@ApiResponse({ status: 404, type: AiStartErrorV2Dto })
@ApiResponse({ status: 409, type: AiStartErrorV2Dto })
@ApiResponse({ status: 429, type: AiStartErrorV2Dto, headers: { "Retry-After": { schema: { type: "integer" } } } })
@Controller("ai/v2")
export class AiStartController {
  constructor(
    private readonly service: SolutionAdmission,
    private readonly authoring: AiService
  ) {}

  @Post("estimate")
  @Header("Cache-Control", "private, no-store")
  @ApiBody({ type: AiEstimateV2Dto })
  @ApiCreatedResponse({ type: AiEstimateResultV2Dto })
  @ApiResponse({ status: 504, type: AiStartErrorV2Dto })
  estimate(@CurrentUser() user: UserEntity, @Body() body: unknown, @Res({ passthrough: true }) response?: Response) {
    return respond(null, async () => {
      if (protocolChoice(body)) return await this.service.estimate(user, protocolEstimate.parse(body));
      if (isVerificationChoice(body)) return await this.service.estimate(user, goalEstimate.parse(body));
      const goal = goalOf(body);
      if (pilot(goal)) return await this.service.estimate(user, estimates[goal].parse(body));
      const choice = estimates[goal].parse(body);
      if (!user || (choice.expectedOwnerId !== undefined && choice.expectedOwnerId !== user.id))
        throw new AiError("PERMISSION_DENIED");
      const input = authoringRequest(choice, false);
      if (!input.problemUrl || !response) return { goal, ...(await this.authoring.estimateAuthoring(user, input)) };
      const abort = new AbortController();
      const close = () => abort.abort();
      response.once("close", close);
      if (response.destroyed) close();
      try {
        return { goal, ...(await this.authoring.estimateAuthoring(user, input, abort.signal)) };
      } finally {
        response.off("close", close);
      }
    });
  }

  @Post("jobs")
  @Header("Cache-Control", "private, no-store")
  @ApiBody({ type: AiStartV2Dto })
  @ApiCreatedResponse({ type: AiAdmittedV2Dto })
  start(@CurrentUser() user: UserEntity, @Body() body: unknown) {
    return respond(null, async () => {
      try {
        if (protocolChoice(body)) return await this.service.start(user, protocolStart.parse(body));
        if (isVerificationChoice(body)) return await this.service.start(user, goalStart.parse(body));
        const goal = goalOf(body);
        if (pilot(goal)) return await this.service.start(user, starts[goal].parse(body));
        const choice = starts[goal].parse(authoringConfirmation(body));
        if (!user || user.id !== choice.expectedOwnerId) throw new AiError("PERMISSION_DENIED");
        const { job } = await this.authoring.start(user, authoringRequest(choice, true), "v2");
        return admittedView.parse({ version: 1, id: job.id, revision: job.revision });
      } catch (error) {
        if (
          error instanceof ConflictException &&
          (error.getResponse() as { error?: string }).error === "OPERATION_CONFLICT"
        )
          throw new AiError("AI_OPERATION_CONFLICT");
        throw error;
      }
    });
  }
}
