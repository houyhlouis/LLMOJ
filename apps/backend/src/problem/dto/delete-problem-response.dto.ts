import { ApiProperty } from "@nestjs/swagger";

export enum DeleteProblemResponseError {
  PERMISSION_DENIED = "PERMISSION_DENIED",
  NO_SUCH_PROBLEM = "NO_SUCH_PROBLEM",
  PROBLEM_IN_USE = "PROBLEM_IN_USE"
}

export class ProblemDeletionSummaryDto {
  @ApiProperty() isArchived: boolean;
  @ApiProperty() canDelete: boolean;
  @ApiProperty() contests: number;
  @ApiProperty() retainedGrades: number;
  @ApiProperty() keptVersions: number;
  @ApiProperty() pendingWork: number;
  @ApiProperty() practiceSubmissions: number;
  @ApiProperty() hacks: number;
  @ApiProperty() selfEvals: number;
  @ApiProperty() selfEvalSets: number;
  @ApiProperty() aiJobs: number;
  @ApiProperty() teams: number;
  @ApiProperty() studyLists: number;
  @ApiProperty() discussions: number;
  @ApiProperty() files: number;
}

export class DeleteProblemResponseDto {
  @ApiProperty({ enum: DeleteProblemResponseError, required: false })
  error?: DeleteProblemResponseError;

  @ApiProperty({ required: false })
  summary?: ProblemDeletionSummaryDto;
}
