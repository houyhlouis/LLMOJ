import { ApiProperty } from "@nestjs/swagger";

import { ProblemLocalizedContentDto } from "./problem-statement.dto";
import { ProblemSampleDataMemberDto } from "./problem-sample-data-member.dto";

export class ProblemStatementSnapshotDto {
  @ApiProperty()
  revision: string;

  @ApiProperty({ type: ProblemLocalizedContentDto, isArray: true })
  localizedContents: ProblemLocalizedContentDto[];

  @ApiProperty({ type: ProblemSampleDataMemberDto, isArray: true })
  samples: ProblemSampleDataMemberDto[];

  @ApiProperty({ type: [Number] })
  problemTagIds: number[];

  @ApiProperty({ type: Number, nullable: true })
  difficulty: number | null;

  @ApiProperty()
  originalProblem: string;
}

export enum UpdateProblemStatementResponseError {
  STATEMENT_CHANGED = "STATEMENT_CHANGED",
  PERMISSION_DENIED = "PERMISSION_DENIED",
  NO_SUCH_PROBLEM = "NO_SUCH_PROBLEM",
  NO_SUCH_PROBLEM_TAG = "NO_SUCH_PROBLEM_TAG",
  FAILED = "FAILED"
}

export class UpdateProblemStatementResponseDto {
  @ApiProperty({ required: false })
  revision?: string;

  @ApiProperty({ required: false })
  current?: ProblemStatementSnapshotDto;

  @ApiProperty({ enum: UpdateProblemStatementResponseError })
  error?: UpdateProblemStatementResponseError;
}
