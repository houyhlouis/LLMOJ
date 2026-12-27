import { ApiProperty } from "@nestjs/swagger";

import { IsEnum, IsInt, IsOptional, IsString, Length } from "class-validator";

import { DiscussionType } from "../discussion-type.enum";

import { CreateRequestDto } from "../../common/create-request.dto";

export class CreateDiscussionRequestDto extends CreateRequestDto {
  @IsEnum(DiscussionType)
  @IsOptional()
  @ApiProperty({ enum: DiscussionType, required: false })
  type?: DiscussionType;

  @IsInt()
  @IsOptional()
  @ApiProperty()
  problemId?: number;

  @IsString()
  @Length(0, 80)
  @ApiProperty()
  title: string;

  @IsString()
  @ApiProperty()
  content: string;

  @IsString()
  @IsOptional()
  @ApiProperty()
  isPublic?: boolean;
}
