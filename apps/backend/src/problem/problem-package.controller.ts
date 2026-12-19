import { Body, Controller, Post } from "@nestjs/common";
import { ApiBearerAuth, ApiProperty, ApiTags } from "@nestjs/swagger";

import { IsInt, IsUUID, Matches, Min } from "class-validator";

import { ProblemPackageService } from "./problem-package.service";

import { ArchiveError } from "../archive/safe-zip";
import { CurrentUser } from "../common/user.decorator";
import { UserEntity } from "../user/user.entity";

class ExportPackageDto {
  @ApiProperty() @IsInt() @Min(1) problemId: number;
}

class InspectPackageDto {
  @ApiProperty() @IsUUID("4") uploadSessionId: string;
}

class PackagePlanDto {
  @ApiProperty() @IsUUID("4") planId: string;
}

class ImportPackageDto extends PackagePlanDto {
  @ApiProperty() @Matches(/^[a-f0-9]{64}$/) digest: string;
}

async function response<T>(action: Promise<T>) {
  try {
    return await action;
  } catch (error) {
    if (error instanceof ArchiveError) return { error: error.code };
    throw error;
  }
}

@ApiTags("Problem")
@ApiBearerAuth()
@Controller("problem")
export class ProblemPackageController {
  constructor(private readonly packages: ProblemPackageService) {}

  @Post("exportPackage")
  export(@CurrentUser() user: UserEntity, @Body() body: ExportPackageDto) {
    return response(this.packages.export(user, body.problemId));
  }

  @Post("inspectPackage")
  inspect(@CurrentUser() user: UserEntity, @Body() body: InspectPackageDto) {
    return response(this.packages.inspect(user, body.uploadSessionId));
  }

  @Post("importPackage")
  import(@CurrentUser() user: UserEntity, @Body() body: ImportPackageDto) {
    return response(this.packages.import(user, body.planId, body.digest));
  }

  @Post("discardPackage")
  discard(@CurrentUser() user: UserEntity, @Body() body: PackagePlanDto) {
    return response(this.packages.discard(user, body.planId));
  }
}
