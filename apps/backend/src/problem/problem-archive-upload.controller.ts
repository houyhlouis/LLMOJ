import { Body, Controller, Post, BadRequestException } from "@nestjs/common";
import { ApiBearerAuth, ApiProperty, ApiTags } from "@nestjs/swagger";

import { Equals, IsInt, IsOptional, IsString, IsUUID, MaxLength, Min } from "class-validator";

import { PACKAGE_UPLOAD_SCOPE, ProblemArchiveUploadService } from "./problem-archive-upload.service";

import { ArchiveError } from "../archive/safe-zip";
import { CurrentUser } from "../common/user.decorator";
import { ProofOfWork } from "../proof-of-work/proof-of-work.decorator";
import { ProofOfWorkAction } from "../proof-of-work/proof-of-work-action.enum";
import { UserEntity } from "../user/user.entity";

class PrepareArchiveDto {
  @ApiProperty({ required: false }) @IsOptional() @IsInt() @Min(1) problemId?: number;
  @ApiProperty({ required: false, enum: ["package"] }) @IsOptional() @Equals("package") purpose?: "package";
  @ApiProperty() @IsInt() size: number;
  @ApiProperty({ required: false }) @IsOptional() @IsString() @MaxLength(64) sha256?: string;
}

class ArchiveSessionDto {
  @ApiProperty({ required: false }) @IsOptional() @IsInt() @Min(1) problemId?: number;
  @ApiProperty() @IsUUID("4") uuid: string;
}

class ArchivePartDto extends ArchiveSessionDto {
  @ApiProperty() @IsInt() part: number;
}

async function response<T>(result: Promise<T>, status = false) {
  try {
    return await result;
  } catch (error) {
    const code =
      error instanceof ArchiveError ? error.code : error instanceof BadRequestException ? error.message : null;
    if (!code) throw error;
    return {
      error: code,
      ...(status && code === "UPLOAD_SESSION_EXPIRED" ? { state: "expired", uploadedParts: [] } : {})
    };
  }
}

@ApiTags("Problem")
@ApiBearerAuth()
@Controller("problem/archiveUpload")
export class ProblemArchiveUploadController {
  constructor(private readonly uploads: ProblemArchiveUploadService) {}

  @Post("prepare")
  @ProofOfWork(ProofOfWorkAction.AddProblemFile)
  prepare(@CurrentUser() user: UserEntity, @Body() req: PrepareArchiveDto) {
    if ((req.purpose === "package") !== (req.problemId == null)) return { error: "INVALID_UPLOAD_SCOPE" };
    return response(this.uploads.prepare(user, req.problemId ?? PACKAGE_UPLOAD_SCOPE, req.size, req.sha256));
  }

  @Post("part")
  part(@CurrentUser() user: UserEntity, @Body() req: ArchivePartDto) {
    return response(this.uploads.part(user, req.problemId ?? PACKAGE_UPLOAD_SCOPE, req.uuid, req.part));
  }

  @Post("status")
  status(@CurrentUser() user: UserEntity, @Body() req: ArchiveSessionDto) {
    return response(this.uploads.status(user, req.problemId ?? PACKAGE_UPLOAD_SCOPE, req.uuid), true);
  }

  @Post("complete")
  complete(@CurrentUser() user: UserEntity, @Body() req: ArchiveSessionDto) {
    return response(this.uploads.complete(user, req.problemId ?? PACKAGE_UPLOAD_SCOPE, req.uuid));
  }

  @Post("cancel")
  cancel(@CurrentUser() user: UserEntity, @Body() req: ArchiveSessionDto) {
    return response(this.uploads.cancel(user, req.problemId ?? PACKAGE_UPLOAD_SCOPE, req.uuid));
  }
}
