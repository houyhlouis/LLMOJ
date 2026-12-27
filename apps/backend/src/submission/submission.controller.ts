import { Controller, Post, Body, Req, BadRequestException } from "@nestjs/common";
import { ApiOperation, ApiBearerAuth, ApiTags } from "@nestjs/swagger";

import { SubmissionStatus } from "@libreoj/judge-protocol";

import { canViewSubmissionEvidence, withoutTestData } from "./submission-redaction";
import { submissionDisplayProgress } from "./submission-display-progress";
import { SubmissionStatisticsService } from "./submission-statistics.service";

import { SubmissionProgressService } from "./submission-progress.service";

import { SubmissionProgressGateway, SubmissionProgressSubscriptionType } from "./submission-progress.gateway";

import { submissionReceipt, SubmissionOperationService } from "./submission-operation.service";
import { SubmissionService } from "./submission.service";
import { SubmissionAccessService, SubmissionPermissionType } from "./submission-access.service";
import { SubmissionJudgingService } from "./submission-judging.service";

import {
  GetSubmissionReceiptRequestDto,
  SubmitRequestDto,
  SubmitResponseDto,
  SubmitResponseError,
  QuerySubmissionRequestDto,
  QuerySubmissionResponseDto,
  QuerySubmissionResponseError,
  SubmissionMetaDto,
  GetSubmissionDetailRequestDto,
  GetSubmissionDetailResponseDto,
  GetSubmissionDetailResponseError,
  DownloadSubmissionFileRequestDto,
  DownloadSubmissionFileResponseDto,
  DownloadSubmissionFileResponseError,
  QuerySubmissionStatisticsRequestDto,
  QuerySubmissionStatisticsResponseDto,
  QuerySubmissionStatisticsResponseError,
  RejudgeSubmissionRequestDto,
  RejudgeSubmissionResponseDto,
  RejudgeSubmissionResponseError,
  CancelSubmissionRequestDto,
  CancelSubmissionResponseDto,
  CancelSubmissionResponseError,
  SetSubmissionPublicRequestDto,
  SetSubmissionPublicResponseDto,
  SetSubmissionPublicResponseError,
  DeleteSubmissionRequestDto,
  DeleteSubmissionResponseDto,
  DeleteSubmissionResponseError,
  FakeSubmissionRequestDto,
  FakeSubmissionResponseDto,
  FakeSubmissionResponseError,
  PrepareSubmissionFileUploadRequestDto
} from "./dto";

import { CaptchaContract } from "../captcha/captcha.decorator";
import { CaptchaAction } from "../captcha/captcha-action.enum";
import { ProofOfWork, ProofOfWorkContract } from "../proof-of-work/proof-of-work.decorator";
import { ProofOfWorkAction } from "../proof-of-work/proof-of-work-action.enum";

import { RequestWithSession } from "../auth/auth.middleware";

import { CurrentUser } from "../common/user.decorator";
import { UserEntity } from "../user/user.entity";
import { ProblemService } from "../problem/problem.service";
import { ProblemAccessService, ProblemPermissionType } from "../problem/problem-access.service";
import { ProblemLockService } from "../problem/problem-lock.service";
import { UserService } from "../user/user.service";
import { UserPrivilegeService, UserPrivilegeType } from "../user/user-privilege.service";
import { ConfigService } from "../config/config.service";
import { ProblemEntity } from "../problem/problem.entity";
import { AuditLogObjectType, AuditService } from "../audit/audit.service";
import { MinioSignFor, FileService } from "../file/file.service";
import { ProblemTypeFactoryService } from "../problem-type/problem-type-factory.service";

@ApiTags("Submission")
@Controller("submission")
export class SubmissionController {
  constructor(
    private readonly submissionService: SubmissionService,
    private readonly problemService: ProblemService,
    private readonly problemAccess: ProblemAccessService,
    private readonly problemLocks: ProblemLockService,
    private readonly problemTypeFactoryService: ProblemTypeFactoryService,
    private readonly userService: UserService,
    private readonly userPrivilegeService: UserPrivilegeService,
    private readonly configService: ConfigService,
    private readonly submissionProgressGateway: SubmissionProgressGateway,
    private readonly submissionProgressService: SubmissionProgressService,
    private readonly submissionStatisticsService: SubmissionStatisticsService,
    private readonly auditService: AuditService,
    private readonly fileService: FileService,
    private readonly submissionAccessService: SubmissionAccessService,
    private readonly submissionJudgingService: SubmissionJudgingService,
    private readonly operations: SubmissionOperationService
  ) {}

  private async withSubmittableProblem(
    currentUser: UserEntity,
    problemId: number,
    callback: (problem: ProblemEntity) => Promise<SubmitResponseDto>
  ): Promise<SubmitResponseDto> {
    if (!currentUser) return { error: SubmitResponseError.PERMISSION_DENIED };
    // Unauthorized callers never take the lock
    const current = await this.problemService.findProblemById(problemId);
    if (!current) return { error: SubmitResponseError.NO_SUCH_PROBLEM };
    if (!(await this.problemAccess.userHasPermission(currentUser, current, ProblemPermissionType.View)))
      return { error: SubmitResponseError.PERMISSION_DENIED };

    return await this.problemLocks.lockProblemById<SubmitResponseDto>(
      problemId,
      "Read",
      async problem => {
        if (!problem) return { error: SubmitResponseError.NO_SUCH_PROBLEM };
        if (!(await this.problemAccess.userHasPermission(currentUser, problem, ProblemPermissionType.View)))
          return { error: SubmitResponseError.PERMISSION_DENIED };

        if (problem.isArchived) return { error: SubmitResponseError.PROBLEM_ARCHIVED };
        const [, submittable] = await this.problemService.getProblemJudgeInfo(problem);
        if (!submittable) return { error: SubmitResponseError.PERMISSION_DENIED };
        return await callback(problem);
      },
      currentUser
    );
  }

  @ApiOperation({ summary: "Prepare an answer-file upload for a submission." })
  @ProofOfWork(ProofOfWorkAction.PrepareSubmissionFileUpload)
  @ApiBearerAuth()
  @Post("prepareFileUpload")
  async prepareFileUpload(
    @CurrentUser() currentUser: UserEntity,
    @Body() request: PrepareSubmissionFileUploadRequestDto
  ): Promise<SubmitResponseDto> {
    return await this.withSubmittableProblem(currentUser, request.problemId, async problem => {
      const validationErrors = await this.submissionService.validateSubmissionContent(problem, request.content);
      if (validationErrors.length > 0) throw new BadRequestException(validationErrors);

      const result = await this.submissionService.prepareSubmissionFileUpload(problem, request.fileSize);
      return typeof result === "string" ? { error: result as SubmitResponseError } : { signedUploadRequest: result };
    });
  }

  @Post("getSubmissionReceipt")
  @ApiBearerAuth()
  async getSubmissionReceipt(
    @CurrentUser() user: UserEntity,
    @Body() request: GetSubmissionReceiptRequestDto
  ): Promise<SubmitResponseDto> {
    return await this.operations.lookup(user, request);
  }

  @CaptchaContract(CaptchaAction.SubmitProblem)
  @ProofOfWorkContract(ProofOfWorkAction.SubmitProblem)
  @ApiOperation({
    summary: "Submit code to a problem."
  })
  @ApiBearerAuth()
  @Post("submit")
  async submit(
    @CurrentUser() currentUser: UserEntity,
    @Body() request: SubmitRequestDto,
    @Req() req: RequestWithSession
  ): Promise<SubmitResponseDto> {
    return await this.operations.admit(currentUser, { problemId: request.problemId }, request, req, operation =>
      this.withSubmittableProblem(currentUser, request.problemId, async problem => {
        const validationErrors = await this.submissionService.validateSubmissionContent(problem, request.content);
        if (validationErrors.length > 0) throw new BadRequestException(validationErrors);

        const [fileErrorOrUploadRequest, submission] = await this.submissionService.createSubmission(
          currentUser,
          problem,
          request.content,
          request.uploadInfo,
          undefined,
          operation
        );

        if (typeof fileErrorOrUploadRequest === "string")
          return {
            error: fileErrorOrUploadRequest as SubmitResponseError
          };
        else if (fileErrorOrUploadRequest)
          throw new BadRequestException("File uploads must be prepared before submitting");

        return submissionReceipt(submission, operation);
      })
    );
  }

  @ApiOperation({
    summary: "Query the submissions."
  })
  @ApiBearerAuth()
  @Post("querySubmission")
  async querySubmission(
    @CurrentUser() currentUser: UserEntity,
    @Body() request: QuerySubmissionRequestDto,
    @Req() req: RequestWithSession
  ): Promise<QuerySubmissionResponseDto> {
    let filterProblem: ProblemEntity = null;
    if (request.problemId || request.problemDisplayId) {
      filterProblem = request.problemId
        ? await this.problemService.findProblemById(request.problemId)
        : await this.problemService.findProblemByDisplayId(request.problemDisplayId);
      if (!filterProblem)
        return {
          error: QuerySubmissionResponseError.NO_SUCH_PROBLEM
        };
    }

    let filterSubmitter: UserEntity = null;
    if (request.submitter) {
      filterSubmitter = await this.userService.findUserByUsername(request.submitter);
      if (!filterSubmitter)
        return {
          error: QuerySubmissionResponseError.NO_SUCH_USER
        };
    }

    const hasManageProblemPrivilege = await this.userPrivilegeService.userHasPrivilege(
      currentUser,
      UserPrivilegeType.ManageProblem
    );
    const hasViewProblemPermission =
      hasManageProblemPrivilege ||
      (filterProblem &&
        (await this.problemAccess.userHasPermission(currentUser, filterProblem, ProblemPermissionType.View)));
    const isSubmissionsOwned = filterSubmitter && currentUser && filterSubmitter.id === currentUser.id;
    const queryResult = await this.submissionService.querySubmissions(
      filterProblem ? filterProblem.id : null,
      filterSubmitter ? filterSubmitter.id : null,
      request.codeLanguage,
      request.status,
      request.minId,
      request.maxId,
      !(hasManageProblemPrivilege || hasViewProblemPermission || isSubmissionsOwned),
      request.takeCount > this.configService.config.queryLimit.submissions
        ? this.configService.config.queryLimit.submissions
        : request.takeCount,
      currentUser
    );

    const submissionMetas: SubmissionMetaDto[] = new Array(queryResult.result.length);
    const [problems, submitters] = await Promise.all([
      this.problemService.findProblemsByExistingIds(queryResult.result.map(submission => submission.problemId)),
      this.userService.findUsersByExistingIds(queryResult.result.map(submission => submission.submitterId))
    ]);
    const pendingSubmissionIds: number[] = [];
    await Promise.all(
      queryResult.result.map(async (_, i) => {
        const submission = queryResult.result[i];
        const titleLocale = problems[i].locales.includes(request.locale) ? request.locale : problems[i].locales[0];

        submissionMetas[i] = {
          id: submission.id,
          isPublic: submission.isPublic,
          codeLanguage: submission.codeLanguage,
          answerSize: submission.answerSize,
          score: submission.score,
          status: submission.status,
          submitTime: submission.submitTime,
          problem: await this.problemService.getProblemMeta(problems[i]),
          problemTitle: await this.problemService.getProblemLocalizedTitle(problems[i], titleLocale),
          submitter: await this.userService.getUserMeta(submitters[i], currentUser),
          timeUsed: submission.timeUsed,
          memoryUsed: submission.memoryUsed
        };

        // For progress reporting
        const progress =
          submission.status === SubmissionStatus.Pending &&
          (await this.submissionProgressService.getPendingSubmissionProgress(submission.id));

        if (progress) {
          submissionMetas[i].progressType = progress.progressType;
        }

        if (submission.status === SubmissionStatus.Pending) {
          pendingSubmissionIds.push(submission.id);
        }
      })
    );

    return {
      submissions: submissionMetas,
      progressSubscriptionKey:
        pendingSubmissionIds.length === 0
          ? null
          : this.submissionProgressGateway.encodeSubscription({
              type: SubmissionProgressSubscriptionType.Meta,
              submissionIds: pendingSubmissionIds,
              userId: currentUser?.id ?? null,
              sessionId: req?.session?.sessionId ?? null
            }),
      hasSmallerId: queryResult.hasSmallerId,
      hasLargerId: queryResult.hasLargerId
    };
  }

  private async responseAccess(currentUser: UserEntity, id: number) {
    const current = await this.submissionService.readForResponse(id, currentUser);
    if (
      !current ||
      !(await this.userPrivilegeService.userHasPrivilege(currentUser, UserPrivilegeType.ViewSite)) ||
      !(await this.submissionAccessService.userHasPermission(
        currentUser,
        current.submission,
        SubmissionPermissionType.View,
        current.problem
      ))
    )
      return null;
    return current;
  }

  @ApiOperation({
    summary: "Get the meta, content and result of a submission."
  })
  @ApiBearerAuth()
  @Post("getSubmissionDetail")
  async getSubmissionDetail(
    @CurrentUser() currentUser: UserEntity,
    @Body() request: GetSubmissionDetailRequestDto,
    @Req() req: RequestWithSession
  ): Promise<GetSubmissionDetailResponseDto> {
    let submission = await this.submissionService.findSubmissionById(Number(request.submissionId), true);
    if (!submission) return { error: GetSubmissionDetailResponseError.NO_SUCH_SUBMISSION };

    const initialProblem = await submission.problem;
    if (
      !(await this.submissionAccessService.userHasPermission(
        currentUser,
        submission,
        SubmissionPermissionType.View,
        initialProblem
      ))
    )
      return { error: GetSubmissionDetailResponseError.PERMISSION_DENIED };
    const reviewingContest = submission.contestId != null;
    const snapshot = reviewingContest ? await this.submissionService.contestGradeSnapshot(submission) : null;
    if (reviewingContest && !snapshot) return { error: GetSubmissionDetailResponseError.NO_SUCH_SUBMISSION };
    if (snapshot) submission = snapshot.submission;
    const titleLocale = initialProblem.locales.includes(request.locale) ? request.locale : initialProblem.locales[0];
    const pending = submission.status === SubmissionStatus.Pending;
    // Avoid loading the private history for ordinary viewers. This only selects
    // what to fetch. The response below uses current permissions for every field.
    const history = async () => {
      if (
        !(await this.submissionAccessService.userHasPermission(
          currentUser,
          submission,
          SubmissionPermissionType.Rejudge,
          initialProblem
        )) ||
        !(await canViewSubmissionEvidence(this.problemAccess, currentUser, initialProblem))
      )
        return null;
      const [dataVersion, earlierResults, judgeRuntime] = await Promise.all([
        this.submissionService.getSubmissionDataVersion(submission, initialProblem),
        this.submissionService.getEarlierResults(submission, snapshot?.history),
        this.submissionService.getSubmissionJudgeRuntime(submission)
      ]);
      return { dataVersion, earlierResults, judgeRuntime };
    };
    const [submitter, submissionDetail, progress, problemTitle, loadedHistory] = await Promise.all([
      this.userService.findUserById(submission.submitterId),
      snapshot ? snapshot.detail : this.submissionService.getSubmissionDetail(submission),
      pending && this.submissionProgressService.getPendingSubmissionProgress(submission.id),
      this.problemService.getProblemLocalizedTitle(initialProblem, titleLocale),
      history()
    ]);

    const current = await this.responseAccess(currentUser, submission.id);
    if (!current) return { error: GetSubmissionDetailResponseError.PERMISSION_DENIED };
    const { problem } = current;
    const allowed = (type: SubmissionPermissionType) =>
      this.submissionAccessService.userHasPermission(currentUser, current.submission, type, problem);
    const [
      canReadTestData,
      permissionRejudge,
      permissionCancel,
      permissionSetPublic,
      permissionDelete,
      permissionFake
    ] = await Promise.all([
      canViewSubmissionEvidence(this.problemAccess, currentUser, problem),
      allowed(SubmissionPermissionType.Rejudge),
      allowed(SubmissionPermissionType.Cancel),
      allowed(SubmissionPermissionType.ManagePublicness),
      allowed(SubmissionPermissionType.Delete),
      allowed(SubmissionPermissionType.Fake)
    ]);
    const displayedProgress = submissionDisplayProgress(submission, progress || submissionDetail.result);
    const evidence = permissionRejudge && canReadTestData ? loadedHistory : null;
    return {
      meta: {
        id: submission.id,
        isPublic: current.submission.isPublic,
        codeLanguage: submission.codeLanguage,
        answerSize: submission.answerSize,
        score: submission.score,
        status: submission.status,
        submitTime: submission.submitTime,
        problem: await this.problemService.getProblemMeta(problem),
        problemTitle,
        submitter: await this.userService.getUserMeta(submitter, currentUser),
        timeUsed: submission.timeUsed,
        memoryUsed: submission.memoryUsed
      },
      content: submissionDetail.content,
      progress: canReadTestData ? displayedProgress : withoutTestData(displayedProgress),
      progressSubscriptionKey: !pending
        ? null
        : this.submissionProgressGateway.encodeSubscription({
            type: canReadTestData
              ? SubmissionProgressSubscriptionType.Detail
              : SubmissionProgressSubscriptionType.DetailWithoutTestData,
            submissionIds: [submission.id],
            userId: currentUser?.id ?? null,
            sessionId: req?.session?.sessionId ?? null
          }),
      permissionRejudge,
      permissionCancel,
      permissionSetPublic,
      permissionDelete,
      permissionFake,
      dataVersion: evidence?.dataVersion ?? undefined,
      judgeRuntime: evidence?.judgeRuntime ?? undefined,
      earlierResults: evidence?.earlierResults ?? undefined
    };
  }

  @ApiOperation({
    summary: "Get the meta, content and result of a submission."
  })
  @ApiBearerAuth()
  @Post("downloadSubmissionFile")
  async downloadSubmissionFile(
    @CurrentUser() currentUser: UserEntity,
    @Body() request: DownloadSubmissionFileRequestDto
  ): Promise<DownloadSubmissionFileResponseDto> {
    const submission = await this.submissionService.findSubmissionById(request.submissionId);
    if (!submission)
      return {
        error: DownloadSubmissionFileResponseError.NO_SUCH_SUBMISSION
      };

    if (!(await this.submissionAccessService.userHasPermission(currentUser, submission, SubmissionPermissionType.View)))
      return {
        error: DownloadSubmissionFileResponseError.PERMISSION_DENIED
      };

    const submissionDetail = await this.submissionService.getSubmissionDetail(submission);
    if (!(await this.responseAccess(currentUser, submission.id)))
      return { error: DownloadSubmissionFileResponseError.PERMISSION_DENIED };
    if (!submissionDetail.fileUuid)
      return {
        error: DownloadSubmissionFileResponseError.NO_SUCH_FILE
      };

    return {
      url: await this.fileService.signDownloadLink({
        uuid: submissionDetail.fileUuid,
        downloadFilename: request.filename,
        signFor: MinioSignFor.UserDownload
      })
    };
  }

  @ApiOperation({
    summary: "Query a problem's submission statistics, i.e. the ranklist of each user's best submissions"
  })
  @ApiBearerAuth()
  @Post("querySubmissionStatistics")
  async querySubmissionStatistics(
    @CurrentUser() currentUser: UserEntity,
    @Body() request: QuerySubmissionStatisticsRequestDto
  ): Promise<QuerySubmissionStatisticsResponseDto> {
    if (request.takeCount > this.configService.config.queryLimit.submissionStatistics)
      return {
        error: QuerySubmissionStatisticsResponseError.TAKE_TOO_MANY
      };

    let problem: ProblemEntity;
    if (request.problemId) problem = await this.problemService.findProblemById(request.problemId);
    if (request.problemDisplayId) problem = await this.problemService.findProblemByDisplayId(request.problemDisplayId);
    if (!problem)
      return {
        error: QuerySubmissionStatisticsResponseError.NO_SUCH_PROBLEM
      };

    if (
      !this.problemTypeFactoryService.type(problem.type).enableStatistics() ||
      !(await this.problemAccess.userHasPermission(currentUser, problem, ProblemPermissionType.View))
    )
      return {
        error: QuerySubmissionStatisticsResponseError.PERMISSION_DENIED
      };

    const titleLocale = problem.locales.includes(request.locale) ? request.locale : problem.locales[0];

    const [[submissions, count], scores, problemTitle] = await Promise.all([
      this.submissionStatisticsService.querySubmissionStatisticsAndCount(
        problem,
        request.statisticsType,
        request.skipCount,
        request.takeCount
      ),
      this.submissionStatisticsService.querySubmissionScoreStatistics(problem),
      this.problemService.getProblemLocalizedTitle(problem, titleLocale)
    ]);

    const submissionMetas: SubmissionMetaDto[] = new Array(submissions.length);
    const submitters = await this.userService.findUsersByExistingIds(
      submissions.map(submission => submission.submitterId)
    );

    await Promise.all(
      submissions.map(async (submission, i) => {
        submissionMetas[i] = {
          id: submission.id,
          isPublic: submission.isPublic,
          codeLanguage: submission.codeLanguage,
          answerSize: submission.answerSize,
          score: submission.score,
          status: submission.status,
          submitTime: submission.submitTime,
          problem: await this.problemService.getProblemMeta(problem),
          problemTitle,
          submitter: await this.userService.getUserMeta(submitters[i], currentUser),
          timeUsed: submission.timeUsed,
          memoryUsed: submission.memoryUsed
        };
      })
    );

    return {
      submissions: submissionMetas,
      scores,
      count
    };
  }

  @ApiOperation({
    summary: "Rejudge a submission."
  })
  @ApiBearerAuth()
  @Post("rejudgeSubmission")
  async rejudgeSubmission(
    @CurrentUser() currentUser: UserEntity,
    @Body() request: RejudgeSubmissionRequestDto
  ): Promise<RejudgeSubmissionResponseDto> {
    if (!currentUser)
      return {
        error: RejudgeSubmissionResponseError.PERMISSION_DENIED
      };

    const submission = await this.submissionService.findSubmissionById(request.submissionId);
    if (!submission)
      return {
        error: RejudgeSubmissionResponseError.NO_SUCH_SUBMISSION
      };

    if (
      !(await this.submissionAccessService.userHasPermission(currentUser, submission, SubmissionPermissionType.Rejudge))
    )
      return {
        error: RejudgeSubmissionResponseError.PERMISSION_DENIED
      };

    const isPreviouslyPending = !!submission.taskId;
    const previousStatus = submission.status;
    const previousScore = submission.score;

    await this.submissionJudgingService.rejudgeSubmission(submission, currentUser);

    await this.auditService.log("submission.rejudge", AuditLogObjectType.Submission, submission.id, {
      isPreviouslyPending,
      previousStatus,
      previousScore
    });

    return {};
  }

  @ApiOperation({
    summary: "Disqualify a submission, retaining its code and judge result with an effective score of zero."
  })
  @ApiBearerAuth()
  @Post("fakeSubmission")
  async fakeSubmission(
    @CurrentUser() currentUser: UserEntity,
    @Body() request: FakeSubmissionRequestDto
  ): Promise<FakeSubmissionResponseDto> {
    if (!currentUser) return { error: FakeSubmissionResponseError.PERMISSION_DENIED };
    const submission = await this.submissionService.findSubmissionById(request.submissionId);
    if (!submission) return { error: FakeSubmissionResponseError.NO_SUCH_SUBMISSION };
    if (!(await this.submissionAccessService.userHasPermission(currentUser, submission, SubmissionPermissionType.Fake)))
      return { error: FakeSubmissionResponseError.PERMISSION_DENIED };
    if (!(await this.submissionService.fakeSubmission(submission, currentUser.id)))
      return { error: FakeSubmissionResponseError.NO_SUCH_SUBMISSION };
    return {};
  }

  @ApiOperation({
    summary:
      "Cancel a submission if it is running. Cancel a non-running submission will result in not error and no effect."
  })
  @ApiBearerAuth()
  @Post("cancelSubmission")
  async cancelSubmission(
    @CurrentUser() currentUser: UserEntity,
    @Body() request: CancelSubmissionRequestDto
  ): Promise<CancelSubmissionResponseDto> {
    if (!currentUser)
      return {
        error: CancelSubmissionResponseError.PERMISSION_DENIED
      };

    const submission = await this.submissionService.findSubmissionById(request.submissionId);
    if (!submission)
      return {
        error: CancelSubmissionResponseError.NO_SUCH_SUBMISSION
      };

    if (
      !(await this.submissionAccessService.userHasPermission(currentUser, submission, SubmissionPermissionType.Cancel))
    )
      return {
        error: CancelSubmissionResponseError.PERMISSION_DENIED
      };

    const { taskId } = submission;

    await this.submissionJudgingService.cancelSubmission(submission);

    await this.auditService.log("submission.cancel", AuditLogObjectType.Submission, submission.id, {
      taskId
    });

    return {};
  }

  @ApiOperation({
    summary: "Set if a submission is public or not."
  })
  @ApiBearerAuth()
  @Post("setSubmissionPublic")
  async setSubmissionPublic(
    @CurrentUser() currentUser: UserEntity,
    @Body() request: SetSubmissionPublicRequestDto
  ): Promise<SetSubmissionPublicResponseDto> {
    if (!currentUser)
      return {
        error: SetSubmissionPublicResponseError.PERMISSION_DENIED
      };

    const submission = await this.submissionService.findSubmissionById(request.submissionId);
    if (!submission)
      return {
        error: SetSubmissionPublicResponseError.NO_SUCH_SUBMISSION
      };

    if (
      !(await this.submissionAccessService.userHasPermission(
        currentUser,
        submission,
        SubmissionPermissionType.ManagePublicness
      ))
    )
      return {
        error: SetSubmissionPublicResponseError.PERMISSION_DENIED
      };

    const changed = await this.submissionService.setSubmissionPublic(submission, request.isPublic);

    if (changed)
      await this.auditService.log(
        request.isPublic ? "submission.set_public" : "submission.set_non_public",
        AuditLogObjectType.Submission,
        submission.id
      );

    return {};
  }

  @ApiOperation({
    summary: "Delete a submission."
  })
  @ApiBearerAuth()
  @Post("deleteSubmission")
  async deleteSubmission(
    @CurrentUser() currentUser: UserEntity,
    @Body() request: DeleteSubmissionRequestDto
  ): Promise<DeleteSubmissionResponseDto> {
    if (!currentUser)
      return {
        error: DeleteSubmissionResponseError.PERMISSION_DENIED
      };

    const submission = await this.submissionService.findSubmissionById(request.submissionId);
    if (!submission)
      return {
        error: DeleteSubmissionResponseError.NO_SUCH_SUBMISSION
      };

    if (
      !(await this.submissionAccessService.userHasPermission(currentUser, submission, SubmissionPermissionType.Delete))
    )
      return {
        error: DeleteSubmissionResponseError.PERMISSION_DENIED
      };

    const submissionDetail = await this.submissionService.getSubmissionDetail(submission);

    await this.submissionService.deleteSubmission(submission);

    await this.auditService.log("submission.delete", AuditLogObjectType.Submission, submission.id, {
      problemId: submission.problemId,
      submitterId: submission.submitterId,
      submissionContent: submissionDetail.content
    });

    return {};
  }
}
