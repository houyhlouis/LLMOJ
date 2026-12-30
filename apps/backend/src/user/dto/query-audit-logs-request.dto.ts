import { ApiProperty } from "@nestjs/swagger";

import { IsEnum, IsISO8601, IsInt, Matches, IsOptional, IsString, Length, MaxLength, Min } from "class-validator";

import { Locale } from "../../common/locale.type";
import { IsUsername } from "../../common/validators";

export class QueryAuditLogsRequestDto {
  @ApiProperty()
  @IsInt()
  @IsOptional()
  userId?: number;

  @ApiProperty()
  @IsUsername()
  @IsOptional()
  username?: string;

  @ApiProperty({
    description: "The query string for action field, will be matching as prefix."
  })
  @Length(0, 40)
  @IsOptional()
  actionQuery?: string;

  @ApiProperty()
  @IsString()
  @IsOptional()
  ip?: string;

  @ApiProperty()
  @IsInt()
  @IsOptional()
  firstObjectId?: number;

  @ApiProperty()
  @IsInt()
  @IsOptional()
  secondObjectId?: number;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsISO8601({ strict: true, strictSeparator: true })
  @Matches(/T.*(?:Z|[+-]\d{2}:\d{2})$/)
  from?: string;
  @ApiProperty({ required: false })
  @IsOptional()
  @IsISO8601({ strict: true, strictSeparator: true })
  @Matches(/T.*(?:Z|[+-]\d{2}:\d{2})$/)
  until?: string;
  @ApiProperty({ required: false })
  @IsOptional()
  @IsInt()
  @Min(1)
  detailId?: number;

  @ApiProperty()
  @IsEnum(Locale)
  locale: Locale;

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
