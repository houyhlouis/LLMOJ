import { ApiProperty } from "@nestjs/swagger";

export enum CreateProblemResponseError {
  PERMISSION_DENIED = "PERMISSION_DENIED",
  NO_SUCH_PROBLEM_TAG = "NO_SUCH_PROBLEM_TAG",
  OPERATION_CONFLICT = "OPERATION_CONFLICT",
  OPERATION_OWNER_CHANGED = "OPERATION_OWNER_CHANGED",
  FAILED = "FAILED"
}

export class CreateProblemResponseDto {
  @ApiProperty({ enum: CreateProblemResponseError })
  error?: CreateProblemResponseError;

  @ApiProperty()
  id?: number;

  @ApiProperty({ required: false })
  operationId?: string;

  @ApiProperty({ required: false })
  acceptedAt?: Date;

  @ApiProperty({ required: false })
  replayed?: boolean;
}
