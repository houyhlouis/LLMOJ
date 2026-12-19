import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";

export class LogoutResponseDto {
  @ApiProperty({ enum: ["revoked", "pending", "not_signed_in"] })
  outcome: "revoked" | "pending" | "not_signed_in";

  @ApiPropertyOptional({ enum: ["SESSION_REVOCATION_PENDING", "SESSION_REVOCATION_UNAVAILABLE"] })
  error?: string;
}
