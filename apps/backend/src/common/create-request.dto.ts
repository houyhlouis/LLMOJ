import { ApiPropertyOptional } from "@nestjs/swagger";

import { IsInt, IsOptional, IsUUID, Min } from "class-validator";

export class CreateRequestDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  operationId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(1)
  expectedOwnerId?: number;
}
