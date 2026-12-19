import { ApiProperty } from "@nestjs/swagger";

import { Type } from "class-transformer";
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Matches,
  Min,
  ValidateNested
} from "class-validator";

import { ProblemJudgeInfo } from "../problem-judge-info.interface";
import { ZIP_LIMITS } from "../../archive/safe-zip";

class JudgeDataProblemDto {
  @ApiProperty() @IsInt() @Min(1) readonly problemId: number;
}

export class ValidateJudgeDataDto extends JudgeDataProblemDto {
  @ApiProperty({ required: false }) @IsOptional() @IsObject() readonly judgeInfo?: ProblemJudgeInfo;
  @ApiProperty({ required: false }) @IsOptional() @IsBoolean() readonly submittable?: boolean;
}

export class InspectTestDataZipDto extends JudgeDataProblemDto {
  @ApiProperty() @IsUUID("4") readonly uploadSessionId: string;
  @ApiProperty({ required: false }) @IsOptional() @IsBoolean() readonly replaceExisting?: boolean;
}

export class TestDataZipPlanDto extends JudgeDataProblemDto {
  @ApiProperty() @IsUUID("4") readonly planId: string;
}

export class ArchivePairChoiceDto {
  @ApiProperty() @IsString() @Length(1, 256) readonly input: string;
  @ApiProperty() @IsString() @Length(1, 256) readonly output: string;
}

export class ApplyTestDataZipDto extends TestDataZipPlanDto {
  @ApiProperty() @Matches(/^[a-f0-9]{64}$/) readonly digest: string;
  @ApiProperty({ required: false, type: [ArchivePairChoiceDto] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(ZIP_LIMITS.files)
  @ValidateNested({ each: true })
  @Type(() => ArchivePairChoiceDto)
  readonly choices?: ArchivePairChoiceDto[];
}
