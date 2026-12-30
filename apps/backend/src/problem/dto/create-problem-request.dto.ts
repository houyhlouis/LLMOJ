import { ApiProperty } from "@nestjs/swagger";

import { ValidateNested, IsEnum, IsDefined, IsUUID, IsOptional, IsInt, Min } from "class-validator";
import { Type } from "class-transformer";

import { ProblemStatementDto } from "./problem-statement.dto";

import { ProblemType } from "../problem.entity";

export class CreateProblemRequestDto {
  @ApiProperty({ required: false })
  @IsOptional()
  @IsUUID()
  readonly operationId?: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsInt()
  @Min(1)
  readonly expectedOwnerId?: number;

  @ApiProperty()
  @IsEnum(ProblemType)
  readonly type: ProblemType;

  @ApiProperty()
  @IsDefined()
  @ValidateNested()
  @Type(() => ProblemStatementDto)
  readonly statement: ProblemStatementDto;
}
