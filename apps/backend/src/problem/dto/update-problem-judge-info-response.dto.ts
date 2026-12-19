import { ApiProperty } from "@nestjs/swagger";

import type { JudgeInfoRevisionField } from "../problem-judge-info-revision";
import type { ProblemType } from "../problem.entity";

export enum UpdateProblemJudgeInfoResponseError {
  NO_SUCH_PROBLEM = "NO_SUCH_PROBLEM",
  PERMISSION_DENIED = "PERMISSION_DENIED",
  JUDGE_INFO_CONFLICT = "JUDGE_INFO_CONFLICT",
  INVALID_JUDGE_INFO = "INVALID_JUDGE_INFO"
}

export class UpdateProblemJudgeInfoResponseDto {
  @ApiProperty()
  error?: UpdateProblemJudgeInfoResponseError;

  @ApiProperty({ type: [String] })
  judgeInfoError?: string[];

  @ApiProperty()
  currentType?: ProblemType;

  @ApiProperty()
  conflict?: { currentRevision: string; currentType: ProblemType; changed: JudgeInfoRevisionField[] };

  @ApiProperty()
  judgeInfoRevision?: string;
}
