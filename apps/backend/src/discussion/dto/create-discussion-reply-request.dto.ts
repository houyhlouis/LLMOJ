import { ApiProperty } from "@nestjs/swagger";

import { IsInt, IsOptional, IsString } from "class-validator";

import { CreateRequestDto } from "../../common/create-request.dto";

export class CreateDiscussionReplyRequestDto extends CreateRequestDto {
  @IsInt()
  @ApiProperty()
  discussionId: number;

  @IsString()
  @ApiProperty()
  content: string;

  @IsString()
  @IsOptional()
  @ApiProperty()
  isPublic?: boolean;
}
