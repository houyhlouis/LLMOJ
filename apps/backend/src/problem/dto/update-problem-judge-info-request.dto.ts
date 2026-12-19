import { ApiProperty } from "@nestjs/swagger";

import { IsObject, IsInt, IsBoolean, IsString, IsOptional, MaxLength } from "class-validator";

import { ProblemJudgeInfo } from "../problem-judge-info.interface";

export class UpdateProblemJudgeInfoRequestDto {
  @ApiProperty()
  @IsInt()
  readonly problemId: number;

  @ApiProperty()
  @IsObject()
  readonly judgeInfo: ProblemJudgeInfo;

  @ApiProperty()
  @IsBoolean()
  readonly submittable: boolean;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  @MaxLength(512)
  readonly expectedRevision?: string;
}
