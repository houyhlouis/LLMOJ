import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";

import { ArrayNotEmpty, Equals, IsArray, IsIn, IsInt, IsOptional, IsUUID, Matches, Min } from "class-validator";

import { itemStatuses, RejudgeItemStatus } from "./contest-rejudge.entity";

export class RejudgeContestDto {
  @ApiProperty() @IsInt() @Min(1) id: number;
}

export class StartRejudgeDto extends RejudgeContestDto {
  @ApiProperty() @IsUUID() operationId: string;

  @ApiPropertyOptional({ enum: ["official", "candidate"] }) @IsOptional() @IsIn(["official", "candidate"]) mode?:
    "official" | "candidate";

  @ApiPropertyOptional()
  @IsOptional()
  @IsArray()
  @ArrayNotEmpty()
  @IsInt({ each: true })
  @Min(1, { each: true })
  problemIds?: number[];
}

export class RejudgeBatchDto extends RejudgeContestDto {
  @ApiProperty() @IsInt() @Min(1) batchId: number;
}

export class RejudgePageDto extends RejudgeBatchDto {
  @ApiPropertyOptional() @IsOptional() @IsIn([...itemStatuses]) status?: RejudgeItemStatus;

  @ApiPropertyOptional() @IsOptional() @Matches(/^[1-9]\d{0,9}$/) cursor?: string;
}

export class RejudgeCandidatePageDto extends RejudgeBatchDto {
  @ApiPropertyOptional() @IsOptional() @Matches(/^[1-9]\d{0,9}$/) cursor?: string;
}

export class ApplyRejudgeDto extends RejudgeBatchDto {
  @ApiProperty() @Matches(/^[a-f0-9]{64}$/) digest: string;

  @ApiProperty() @Equals(true) confirm: boolean;
}
