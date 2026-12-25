import { ApiProperty } from "@nestjs/swagger";

import { SignedFileUploadRequestDto } from "../../file/dto";

export enum SubmitResponseError {
  PERMISSION_DENIED = "PERMISSION_DENIED",
  NO_SUCH_PROBLEM = "NO_SUCH_PROBLEM",
  PROBLEM_ARCHIVED = "PROBLEM_ARCHIVED",
  OPERATION_OWNER_CHANGED = "OPERATION_OWNER_CHANGED",
  OPERATION_CONFLICT = "OPERATION_CONFLICT",
  RECEIPT_NOT_FOUND = "RECEIPT_NOT_FOUND",
  FILE_TOO_LARGE = "FILE_TOO_LARGE",

  // Below only happen when user uploaded the file and call this API twice.
  FILE_UUID_EXISTS = "FILE_UUID_EXISTS",
  FILE_NOT_UPLOADED = "FILE_NOT_UPLOADED"
}

export class SubmitResponseDto {
  @ApiProperty({ enum: SubmitResponseError, required: false })
  error?: SubmitResponseError;

  @ApiProperty({ required: false })
  operationId?: string;

  @ApiProperty({ required: false })
  acceptedAt?: Date;

  @ApiProperty({ required: false })
  replayed?: boolean;

  @ApiProperty()
  submissionId?: number;

  @ApiProperty()
  signedUploadRequest?: SignedFileUploadRequestDto;
}
