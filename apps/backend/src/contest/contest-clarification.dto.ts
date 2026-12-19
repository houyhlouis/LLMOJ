import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";

import { IsBoolean, IsEnum, IsIn, IsInt, IsObject, IsOptional, IsString, Matches, Min } from "class-validator";

import type { AnswerVisibility, ClarificationTexts } from "./contest-clarification.entity";

import { Locale } from "../common/locale.type";

export class ClarificationContestDto {
  @ApiProperty() @IsInt() @Min(1) id: number;
}

export class ListClarificationsDto extends ClarificationContestDto {
  @ApiPropertyOptional() @IsOptional() @Matches(/^[1-9]\d{0,9}$/) cursor?: string;

  @ApiPropertyOptional({ enum: Locale }) @IsOptional() @IsEnum(Locale) locale?: Locale;
}

export class AskClarificationDto extends ClarificationContestDto {
  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(1) problemId?: number;

  @ApiProperty() @IsString() content: string;
}

export class AnswerClarificationDto extends ClarificationContestDto {
  @ApiProperty() @IsInt() @Min(1) clarificationId: number;

  @ApiProperty() @IsString() content: string;

  @ApiProperty({ enum: ["private", "public"] }) @IsIn(["private", "public"]) visibility: AnswerVisibility;

  @ApiPropertyOptional({ enum: Locale }) @IsOptional() @IsEnum(Locale) locale?: Locale;
}

export class AnnounceDto extends ClarificationContestDto {
  @ApiProperty({ type: Object }) @IsObject() contents: ClarificationTexts;
}

export class SetClarificationHiddenDto extends ClarificationContestDto {
  @ApiProperty() @IsInt() @Min(1) clarificationId: number;

  @ApiProperty() @IsBoolean() hidden: boolean;
}
