import { Module, forwardRef } from "@nestjs/common";
import { TypeOrmModule } from "@nestjs/typeorm";

import { ContestEntity } from "./contest.entity";
import { ContestProblemEntity } from "./contest-problem.entity";
import { ContestSummaryEntity } from "./contest-summary.entity";
import { ContestVirtualParticipationEntity } from "./contest-virtual-participation.entity";
import { ContestService } from "./contest.service";
import { ContestAccessService } from "./contest-access.service";
import { ContestScoreService } from "./contest-score.service";
import { ContestProblemService } from "./contest-problem.service";
import { ContestSubmissionService } from "./contest-submission.service";
import { ContestStatementService } from "./contest-statement.service";
import { ContestClarificationService } from "./contest-clarification.service";
import {
  ContestClarificationEntity,
  ContestClarificationAnswerEntity,
  ContestClarificationReadEntity
} from "./contest-clarification.entity";
import { ContestRejudgeCandidateEntity, ContestRejudgeCandidateResultEntity } from "./contest-rejudge-candidate.entity";
import { ContestRejudgeService } from "./contest-rejudge.service";
import { ContestRejudgeBatchEntity, ContestRejudgeItemEntity } from "./contest-rejudge.entity";
import { ContestController } from "./contest.controller";

import { ProblemModule } from "../problem/problem.module";
import { SubmissionModule } from "../submission/submission.module";
import { UserModule } from "../user/user.module";
import { FileModule } from "../file/file.module";
import { StatementExportModule } from "../statement-export/statement-export.module";

@Module({
  imports: [
    TypeOrmModule.forFeature([
      ContestEntity,
      ContestProblemEntity,
      ContestSummaryEntity,
      ContestVirtualParticipationEntity,
      ContestRejudgeBatchEntity,
      ContestRejudgeItemEntity,
      ContestRejudgeCandidateEntity,
      ContestRejudgeCandidateResultEntity,
      ContestClarificationEntity,
      ContestClarificationAnswerEntity,
      ContestClarificationReadEntity
    ]),
    forwardRef(() => ProblemModule),
    forwardRef(() => SubmissionModule),
    forwardRef(() => UserModule),
    forwardRef(() => FileModule),
    StatementExportModule
  ],
  providers: [
    ContestAccessService,
    ContestClarificationService,
    ContestRejudgeService,
    ContestScoreService,
    ContestProblemService,
    ContestSubmissionService,
    ContestStatementService,
    ContestService
  ],
  controllers: [ContestController],
  exports: [ContestAccessService, ContestSubmissionService]
})
export class ContestModule {}
