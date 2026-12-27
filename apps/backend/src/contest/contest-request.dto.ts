import { ApiPropertyOptional, IntersectionType } from "@nestjs/swagger";

import { IsInt, IsObject, IsOptional, IsString, MaxLength, Min, Max } from "class-validator";

import type { ContestRuleOptions } from "./contest-rules";

import { CreateRequestDto } from "../common/create-request.dto";
import type { SubmissionContent } from "../submission/submission-content.interface";
import type { FileUploadInfoDto } from "../file/dto";
import type { Locale } from "../common/locale.type";

export interface ContestRequestData {
  operationId?: string;
  expectedOwnerId?: number;
  title?: string;
  subtitle?: string;
  description?: string;
  rule?: string;
  ruleOptions?: ContestRuleOptions;
  startTime?: string;
  endTime?: string;
  isPublic?: boolean;
  hideStatistics?: boolean;
  adminIds?: number[];
  languages?: string[];
  position?: number;
  weight?: number;
  subtaskAllOrNothing?: boolean;
  inputFilename?: string;
  outputFilename?: string;
  filename?: string;
  uploadInfo?: FileUploadInfoDto;
  fileSize?: number;
  content?: SubmissionContent | string;
  problemId?: number;
  userId?: number;
  /** Include virtual participants in the contest ranklist. */
  virtual?: boolean;
  locale?: Locale;
  /** The viewer's time zone (IANA), for times in downloaded statements */
  timeZone?: string;
  problems?: Array<{ contestProblemId: number; content: string; minutes: number }>;
}

export class ContestRequestDto {
  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(1) id?: number;

  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(1) problemId?: number;

  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(1) submissionId?: number;

  @ApiPropertyOptional({ description: "Ranklist uses this page only with pageSize. The first page is 1." })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100000)
  page?: number;

  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(64) cursor?: string;

  @ApiPropertyOptional({
    description: "Enables ranklist paging. Omit for the complete board.",
    minimum: 1,
    maximum: 200
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(200)
  pageSize?: number;

  @ApiPropertyOptional() @IsOptional() @IsObject() data?: ContestRequestData;
}

export class ContestSaveRequestDto extends IntersectionType(ContestRequestDto, CreateRequestDto) {}
