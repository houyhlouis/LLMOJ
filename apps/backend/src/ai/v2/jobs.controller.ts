import {
  Body,
  Controller,
  Get,
  Header,
  Headers,
  HttpException,
  Param,
  Post,
  Query,
  Req,
  Res,
  StreamableFile
} from "@nestjs/common";
import {
  ApiBody,
  ApiCreatedResponse,
  ApiExtraModels,
  ApiHeader,
  ApiOkResponse,
  ApiParam,
  ApiQuery,
  ApiResponse,
  ApiTags,
  getSchemaPath
} from "@nestjs/swagger";

import type { Response } from "express"; // eslint-disable-line import/no-extraneous-dependencies

import { AiJobReader } from "./read";
import { AiJobActions, JobFinished } from "./actions";
import { AiJobEventDto } from "./contracts";
import { positive, uuid, digest } from "./schema";
import {
  AiArtifactsV2Dto,
  AiCancelledV2Dto,
  AiConflictV2Dto,
  conflictCode,
  conflictView,
  AiCancelV2Dto,
  AiJobStatusV2Dto,
  AiRetriedV2Dto,
  AiRetryPreviewV2Dto,
  AiRetryV2Dto,
  AiUnchangedV2Dto,
  AiVerificationV2Dto,
  cancelRequest,
  retryChoice,
  retryMode,
  retryRequest
} from "./views";

import { AiJobStreams, cursorFor } from "../events/streams";
import { AiError } from "../ai.types";
import { ProtocolProblem } from "../ai-protocol-execution";
import { jobErrorCode, urlErrorBody } from "../ai-error-code";
import { UrlImportError } from "../url-import/types";
import type { UserEntity } from "../../user/user.entity";
import { CurrentUser } from "../../common/user.decorator";
import type { RequestWithSession } from "../../auth/auth.middleware";

const errors: Record<string, number> = {
  ...Object.fromEntries(conflictCode.spec.enum.map(code => [code, 409])),
  PERMISSION_DENIED: 403,
  NO_SUCH_JOB: 404,
  NO_SUCH_PROBLEM: 404,
  STREAM_LIMIT: 429,
  TOO_MANY_ACTIVE_JOBS: 429,
  INVALID_JOB_CURSOR: 400,
  INVALID_AI_CONTRACT: 400,
  INVALID_RETRY_MODE: 400
};
export async function respond<T>(id: string | null, work: () => Promise<T>) {
  try {
    if (id !== null) uuid.parse(id);
    return await work();
  } catch (error) {
    if (!(error instanceof AiError)) throw error;
    if (!id && error instanceof UrlImportError) {
      const body = urlErrorBody(error);
      const status = body.error === "URL_RATE_LIMITED" ? 429 : body.error === "URL_TIMEOUT" ? 504 : 400;
      throw new HttpException(body, status, { cause: error });
    }
    if (!id && error instanceof ProtocolProblem)
      throw new HttpException({ error: error.code, message: error.reason }, 400);
    const known = Object.prototype.hasOwnProperty.call(errors, error.code);
    const code = known ? error.code : jobErrorCode(error.code);
    const status = known ? errors[code] : 400;
    const body = {
      error: code,
      message: code,
      ...(error instanceof JobFinished && { publication: error.publication })
    };
    throw new HttpException(status === 409 ? conflictView.parse(body) : body, status);
  }
}
const privateResponse = () => Header("Cache-Control", "private, no-store");
const schema = (model: Function) => ({ $ref: getSchemaPath(model) });

@ApiTags("AI Jobs")
@ApiExtraModels(AiJobStatusV2Dto, AiUnchangedV2Dto, AiJobEventDto)
@ApiParam({ name: "id", type: String, format: "uuid" })
@ApiResponse({ status: 403, description: "Current session or access required" })
@ApiResponse({ status: 404, description: "No job in this account" })
@ApiResponse({ status: 409, type: AiConflictV2Dto, description: "Revision, preview or action conflict" })
@Controller("ai/v2/jobs/:id")
export class AiJobsController {
  constructor(
    private readonly reader: AiJobReader,
    private readonly actions: AiJobActions,
    private readonly streams: AiJobStreams
  ) {}

  @Get()
  @privateResponse()
  @ApiQuery({ name: "ifRevision", required: false, type: Number })
  @ApiOkResponse({ schema: { oneOf: [schema(AiJobStatusV2Dto), schema(AiUnchangedV2Dto)] } })
  status(@CurrentUser() user: UserEntity, @Param("id") id: string, @Query("ifRevision") revision?: string) {
    return respond(id, async () => {
      if (revision != null && (typeof revision !== "string" || !/^[1-9][0-9]{0,9}$/.test(revision)))
        throw new AiError("INVALID_AI_CONTRACT");
      return await this.reader.read(user, id, revision == null ? undefined : positive.parse(Number(revision)));
    });
  }

  @Get("events")
  @ApiQuery({ name: "cursor", required: false, type: String })
  @ApiHeader({ name: "Last-Event-ID", required: false })
  @ApiOkResponse({
    content: { "text/event-stream": { schema: { oneOf: [schema(AiJobStatusV2Dto), schema(AiJobEventDto)] } } }
  })
  @ApiResponse({ status: 429, description: "Too many open streams" })
  events(
    @Req() req: RequestWithSession,
    @Res() res: Response,
    @Param("id") id: string,
    @Query("cursor") cursor?: string,
    @Headers("last-event-id") last?: string
  ) {
    return respond(id, () =>
      this.streams.open(req.session?.user?.id, req.session?.sessionId, id, cursorFor(cursor, last), res)
    );
  }

  @Get("artifacts")
  @privateResponse()
  @ApiOkResponse({ type: AiArtifactsV2Dto })
  artifacts(@CurrentUser() user: UserEntity, @Param("id") id: string) {
    return respond(id, () => this.reader.artifacts(user, id));
  }

  @Get("solution")
  @privateResponse()
  @Header("X-Content-Type-Options", "nosniff")
  @ApiQuery({ name: "digest", type: String })
  @ApiOkResponse({ content: { "application/octet-stream": { schema: { type: "string", format: "binary" } } } })
  solution(@CurrentUser() user: UserEntity, @Param("id") id: string, @Query("digest") expected: string) {
    return respond(
      id,
      async () =>
        new StreamableFile(await this.reader.solution(user, id, digest.parse(expected)), {
          disposition: 'attachment; filename="solution.cpp"',
          type: "application/octet-stream"
        })
    );
  }

  @Get("verification")
  @privateResponse()
  @ApiOkResponse({ type: AiVerificationV2Dto })
  verification(@CurrentUser() user: UserEntity, @Param("id") id: string) {
    return respond(id, () => this.reader.verification(user, id));
  }

  @Get("retry")
  @privateResponse()
  @ApiQuery({ name: "mode", required: true, enum: retryMode.spec.enum })
  @ApiQuery({ name: "role", required: false, type: String })
  @ApiQuery({ name: "review", required: false, enum: ["required"] })
  @ApiOkResponse({ type: AiRetryPreviewV2Dto })
  preview(@CurrentUser() user: UserEntity, @Param("id") id: string, @Query() choice: unknown) {
    return respond(id, () => this.actions.preview(user, id, retryChoice.parse(choice)));
  }

  @Post("retry")
  @privateResponse()
  @ApiBody({ type: AiRetryV2Dto })
  @ApiCreatedResponse({ type: AiRetriedV2Dto })
  retry(@CurrentUser() user: UserEntity, @Param("id") id: string, @Body() body: unknown) {
    return respond(id, () => this.actions.retry(user, id, retryRequest.parse(body)));
  }

  @Post("cancel")
  @privateResponse()
  @ApiBody({ type: AiCancelV2Dto })
  @ApiCreatedResponse({ type: AiCancelledV2Dto })
  cancel(@CurrentUser() user: UserEntity, @Param("id") id: string, @Body() body: unknown) {
    return respond(id, () => {
      const { expectedRevision, attempt } = cancelRequest.parse(body);
      return this.actions.cancel(user, id, expectedRevision, attempt);
    });
  }
}
