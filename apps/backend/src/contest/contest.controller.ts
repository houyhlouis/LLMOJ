import { BadRequestException, Body, Controller, Post, Req } from "@nestjs/common";
import { ApiBearerAuth, ApiTags } from "@nestjs/swagger";

import { ContestService } from "./contest.service";
import { ContestProblemService } from "./contest-problem.service";
import { ContestSubmissionService } from "./contest-submission.service";
import { ContestStatementService } from "./contest-statement.service";
import { ContestRejudgeService } from "./contest-rejudge.service";
import { ContestClarificationService } from "./contest-clarification.service";
import {
  AnnounceDto,
  AnswerClarificationDto,
  AskClarificationDto,
  ListClarificationsDto,
  SetClarificationHiddenDto
} from "./contest-clarification.dto";
import {
  ApplyRejudgeDto,
  RejudgeCandidatePageDto,
  RejudgeContestDto,
  RejudgeBatchDto,
  RejudgePageDto,
  StartRejudgeDto
} from "./contest-rejudge.dto";
import { ContestRequestDto, ContestSaveRequestDto } from "./contest-request.dto";
import { StartVirtualRequestDto, StartVirtualResponseDto } from "./contest-virtual.dto";

import { CurrentUser } from "../common/user.decorator";
import { UserEntity } from "../user/user.entity";
import { RequestWithSession } from "../auth/auth.middleware";
import { SubmissionOperationService } from "../submission/submission-operation.service";
import { ProofOfWork, ProofOfWorkContract } from "../proof-of-work/proof-of-work.decorator";
import { ProofOfWorkAction } from "../proof-of-work/proof-of-work-action.enum";

@ApiTags("Contest")
@ApiBearerAuth()
@Controller("contest")
export class ContestController {
  constructor(
    private readonly service: ContestService,
    private readonly contestProblems: ContestProblemService,
    private readonly contestSubmissions: ContestSubmissionService,
    private readonly statements: ContestStatementService,
    private readonly rejudges: ContestRejudgeService,
    private readonly clarificationService: ContestClarificationService,
    private readonly operations: SubmissionOperationService
  ) {}

  @Post("list") list(@CurrentUser() u: UserEntity, @Body() r: ContestRequestDto) {
    return this.service.list(u, r.page, r.cursor);
  }

  @Post("detail") detail(@CurrentUser() u: UserEntity, @Body() r: ContestRequestDto) {
    return this.service.detail(u, r.id);
  }

  @Post("startVirtual")
  async startVirtual(
    @CurrentUser() user: UserEntity,
    @Body() request: StartVirtualRequestDto
  ): Promise<StartVirtualResponseDto> {
    return await this.service.startVirtual(user, request.id);
  }

  @Post("save") save(@CurrentUser() u: UserEntity, @Body() r: ContestSaveRequestDto) {
    return this.service.save(u, r.id, {
      ...r.data,
      operationId: r.operationId ?? r.data?.operationId,
      expectedOwnerId: r.expectedOwnerId ?? r.data?.expectedOwnerId
    });
  }

  @Post("delete") delete(@CurrentUser() u: UserEntity, @Body() r: ContestRequestDto) {
    return this.service.delete(u, r.id);
  }

  @Post("saveProblem") saveProblem(@CurrentUser() u: UserEntity, @Body() r: ContestRequestDto) {
    return this.contestProblems.saveProblem(u, r.id, r.data ?? {});
  }

  @Post("removeProblem") removeProblem(@CurrentUser() u: UserEntity, @Body() r: ContestRequestDto) {
    return this.contestProblems.removeProblem(u, r.id, r.problemId);
  }

  @Post("problem") problem(@CurrentUser() u: UserEntity, @Body() r: ContestRequestDto) {
    return this.contestProblems.problem(u, r.id, r.problemId, r.data?.locale);
  }

  /** One contest problem's statement as Markdown */
  @Post("statement") statement(@CurrentUser() u: UserEntity, @Body() r: ContestRequestDto) {
    return this.statements.markdown(u, r.id, r.problemId, r.data?.locale);
  }

  /** The contest's statements PDF and what goes in each problem's folder of its archive */
  @Post("archive") archive(@CurrentUser() u: UserEntity, @Body() r: ContestRequestDto) {
    return this.statements.archive(u, r.id, r.data?.locale, r.data?.timeZone);
  }

  @Post("attachment") attachment(@CurrentUser() u: UserEntity, @Body() r: ContestRequestDto) {
    return this.contestProblems.attachment(u, r.id, r.problemId, r.data ?? {});
  }

  @Post("removeAttachment") removeAttachment(@CurrentUser() u: UserEntity, @Body() r: ContestRequestDto) {
    return this.contestProblems.removeAttachment(u, r.id, r.problemId, r.data?.filename);
  }

  @Post("download") download(@CurrentUser() u: UserEntity, @Body() r: ContestRequestDto) {
    return this.contestProblems.download(u, r.id, r.problemId, r.data?.filename);
  }

  @ProofOfWorkContract(ProofOfWorkAction.SubmitProblem)
  @Post("submit")
  submit(@CurrentUser() u: UserEntity, @Body() r: ContestRequestDto, @Req() req: RequestWithSession) {
    if (r.id == null || r.problemId == null) throw new BadRequestException();
    return this.operations.admit(u, { contestId: r.id, problemId: r.problemId }, r.data ?? {}, req, operation =>
      this.contestSubmissions.submit(u, r.id, r.problemId, r.data ?? {}, false, operation)
    );
  }

  @ProofOfWork(ProofOfWorkAction.PrepareSubmissionFileUpload)
  @Post("prepareUpload")
  prepareUpload(@CurrentUser() u: UserEntity, @Body() r: ContestRequestDto) {
    return this.contestSubmissions.submit(u, r.id, r.problemId, r.data ?? {}, true);
  }

  @Post("submissions") submissions(@CurrentUser() u: UserEntity, @Body() r: ContestRequestDto) {
    return this.contestSubmissions.submissionList(u, r.id, r.page, r.data);
  }

  @Post("submission") submission(@CurrentUser() u: UserEntity, @Body() r: ContestRequestDto) {
    return this.contestSubmissions.submissionDetail(u, r.id, r.submissionId);
  }

  @Post("ranklist") ranklist(@CurrentUser() u: UserEntity, @Body() r: ContestRequestDto) {
    return this.service.ranklist(u, r.id, r.data?.virtual === true, r.page, r.pageSize);
  }

  @Post("export") export(@CurrentUser() u: UserEntity, @Body() r: ContestRequestDto) {
    return this.service.export(u, r.id);
  }

  @Post("rejudge") rejudge(@CurrentUser() u: UserEntity, @Body() r: ContestRequestDto) {
    return this.contestSubmissions.rejudge(u, r.id, r.submissionId);
  }

  @Post("startRejudge") startRejudge(@CurrentUser() u: UserEntity, @Body() r: StartRejudgeDto) {
    return this.rejudges.start(u, r.id, r.operationId, r.problemIds, r.mode);
  }

  @Post("rejudgeBatches") rejudgeBatches(@CurrentUser() u: UserEntity, @Body() r: RejudgeContestDto) {
    return this.rejudges.list(u, r.id);
  }

  @Post("rejudgeBatch") rejudgeBatch(@CurrentUser() u: UserEntity, @Body() r: RejudgePageDto) {
    return this.rejudges.page(u, r.id, r.batchId, r.status, r.cursor);
  }

  @Post("resumeRejudge") resumeRejudge(@CurrentUser() u: UserEntity, @Body() r: RejudgeBatchDto) {
    return this.rejudges.change(u, r.id, r.batchId, "resume");
  }

  @Post("cancelRejudge") cancelRejudge(@CurrentUser() u: UserEntity, @Body() r: RejudgeBatchDto) {
    return this.rejudges.change(u, r.id, r.batchId, "cancel");
  }

  @Post("rejudgeCandidate") rejudgeCandidate(@CurrentUser() u: UserEntity, @Body() r: RejudgeCandidatePageDto) {
    return this.rejudges.candidatePage(u, r.id, r.batchId, r.cursor);
  }

  @Post("applyRejudge") applyRejudge(@CurrentUser() u: UserEntity, @Body() r: ApplyRejudgeDto) {
    return this.rejudges.decide(u, r.id, r.batchId, "apply", r.digest, r.confirm);
  }

  @Post("discardRejudge") discardRejudge(@CurrentUser() u: UserEntity, @Body() r: RejudgeBatchDto) {
    return this.rejudges.decide(u, r.id, r.batchId, "discard");
  }

  @Post("revertRejudge") revertRejudge(@CurrentUser() u: UserEntity, @Body() r: RejudgeBatchDto) {
    return this.rejudges.decide(u, r.id, r.batchId, "revert");
  }

  @Post("clarifications") clarifications(@CurrentUser() u: UserEntity, @Body() r: ListClarificationsDto) {
    return this.clarificationService.list(u, r.id, r.cursor, r.locale);
  }

  @Post("ask") ask(@CurrentUser() u: UserEntity, @Body() r: AskClarificationDto) {
    return this.clarificationService.ask(u, r);
  }

  @Post("answerClarification") answerClarification(@CurrentUser() u: UserEntity, @Body() r: AnswerClarificationDto) {
    return this.clarificationService.answer(u, r);
  }

  @Post("announce") announce(@CurrentUser() u: UserEntity, @Body() r: AnnounceDto) {
    return this.clarificationService.announce(u, r);
  }

  @Post("setClarificationHidden") setClarificationHidden(
    @CurrentUser() u: UserEntity,
    @Body() r: SetClarificationHiddenDto
  ) {
    return this.clarificationService.setHidden(u, r);
  }

  @Post("summary") summary(@CurrentUser() u: UserEntity, @Body() r: ContestRequestDto) {
    return this.service.summary(u, r.id);
  }

  @Post("saveSummary") saveSummary(@CurrentUser() u: UserEntity, @Body() r: ContestRequestDto) {
    return this.service.summary(u, r.id, r.data ?? {});
  }

  @Post("summaries") summaries(@CurrentUser() u: UserEntity, @Body() r: ContestRequestDto) {
    return this.service.summaries(u, r.page);
  }
}
