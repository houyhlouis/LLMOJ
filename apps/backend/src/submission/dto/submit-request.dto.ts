import { ApiProperty } from "@nestjs/swagger";

import { Type } from "class-transformer";
import { IsInt, IsObject, IsOptional, IsUUID, Min, ValidateNested } from "class-validator";

import { FileUploadInfoDto } from "../../file/dto";

export class GetSubmissionReceiptRequestDto {
  @ApiProperty({ required: false })
  @IsOptional()
  @IsInt()
  @Min(1)
  readonly expectedOwnerId?: number;

  @ApiProperty()
  @IsUUID()
  readonly operationId: string;

  @ApiProperty()
  @IsInt()
  @Min(1)
  readonly problemId: number;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsInt()
  @Min(1)
  readonly contestId?: number;
}

export class SubmitRequestDto {
  @ApiProperty({ required: false })
  @IsOptional()
  @IsInt()
  @Min(1)
  readonly expectedOwnerId?: number;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsUUID()
  readonly operationId?: string;

  @ApiProperty()
  @IsInt()
  readonly problemId: number;

  @ApiProperty()
  @IsObject()
  readonly content: unknown;

  @ApiProperty()
  @ValidateNested()
  @Type(() => FileUploadInfoDto)
  @IsOptional()
  readonly uploadInfo?: FileUploadInfoDto;
}
