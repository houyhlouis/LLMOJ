import { ApiProperty } from "@nestjs/swagger";

import { IsIn, IsInt, IsOptional, IsString, MaxLength, Min } from "class-validator";

export class GetUserListRequestDto {
  @ApiProperty({ enum: ["acceptedProblemCount", "rating"] })
  @IsIn(["acceptedProblemCount", "rating"])
  sortBy: "acceptedProblemCount" | "rating";

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  cursor?: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsInt()
  @Min(0)
  skipCount?: number;

  @ApiProperty()
  @IsInt()
  @Min(1)
  takeCount: number;
}
