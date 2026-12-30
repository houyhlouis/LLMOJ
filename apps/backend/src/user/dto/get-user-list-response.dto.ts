import { ApiProperty } from "@nestjs/swagger";

import { UserMetaDto } from "./user-meta.dto";

export enum GetUserListResponseError {
  TAKE_TOO_MANY = "TAKE_TOO_MANY"
}

export class RankedUserMetaDto extends UserMetaDto {
  @ApiProperty()
  rank: number;
}

export class GetUserListResponseDto {
  @ApiProperty()
  error?: GetUserListResponseError;

  @ApiProperty({ type: [RankedUserMetaDto] })
  userMetas?: RankedUserMetaDto[];

  @ApiProperty()
  count?: number;

  @ApiProperty({ required: false, nullable: true, type: String })
  nextCursor?: string | null;

  @ApiProperty({ required: false, nullable: true, type: String })
  previousCursor?: string | null;
}
