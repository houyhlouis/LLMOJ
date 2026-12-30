import { ForbiddenException, Injectable, NotFoundException, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { InjectDataSource } from "@nestjs/typeorm";

import { DataSource } from "typeorm";

import type { GetSubmissionReceiptRequestDto } from "./dto/submit-request.dto";
import { SubmitResponseDto, SubmitResponseError } from "./dto/submit-response.dto";
import { SubmissionAccessService, SubmissionPermissionType } from "./submission-access.service";
import {
  admitOperation,
  expireOperations,
  lookupOperation,
  Operation,
  operationDigest,
  OperationRequest,
  OperationScope,
  Receipt,
  receiptFields
} from "./operation-receipt";
import { SubmissionEntity } from "./submission.entity";

import type { RequestWithSession } from "../auth/auth.middleware";
import { CaptchaAction } from "../captcha/captcha-action.enum";
import { CaptchaGuard } from "../captcha/captcha.guard";
import { ContestAccessService } from "../contest/contest-access.service";
import { contestSubmissionVisibility } from "../contest/contest-policy";
import { applyContestElapsedCutoff } from "../contest/contest-virtual-timeline";
import type { FileUploadInfoDto } from "../file/dto";
import { logger } from "../logger";
import { ProofOfWorkAction } from "../proof-of-work/proof-of-work-action.enum";
import { ProofOfWorkGuard } from "../proof-of-work/proof-of-work.guard";
import { LockService } from "../redis/lock.service";
import { CREATE_RECEIPT_AGE } from "../common/create-operation";
import { UserEntity } from "../user/user.entity";
import { UserPrivilegeService, UserPrivilegeType } from "../user/user-privilege.service";

type Target = Pick<GetSubmissionReceiptRequestDto, "problemId" | "contestId">;
type Payload = OperationRequest & { content?: unknown; uploadInfo?: FileUploadInfoDto };

function scope({ contestId, problemId }: Target): OperationScope {
  return contestId != null ? ["contest", contestId, problemId] : ["practice", problemId];
}

export function submissionReceipt(submission: SubmissionEntity, operation?: Operation): SubmitResponseDto {
  return { submissionId: submission.id, ...receiptFields(operation, submission.submitTime) };
}

export function submissionDigest({ content, uploadInfo }: Payload) {
  // Transport credentials never enter the digest.
  return operationDigest({
    content,
    uploadInfo: uploadInfo ? { uuid: uploadInfo.uuid, size: uploadInfo.size } : null
  });
}

@Injectable()
export class SubmissionOperationService implements OnModuleInit, OnModuleDestroy {
  private timer: ReturnType<typeof setInterval>;

  constructor(
    @InjectDataSource() private readonly db: DataSource,
    private readonly locks: LockService,
    private readonly privileges: UserPrivilegeService,
    private readonly access: SubmissionAccessService,
    private readonly contests: ContestAccessService,
    private readonly proof: ProofOfWorkGuard,
    private readonly captcha: CaptchaGuard
  ) {}

  onModuleInit() {
    this.timer = setInterval(() => {
      this.expire().catch(error => logger.error(`Submission receipt expiry deferred: ${error}`));
    }, 60000);
    this.timer.unref();
  }

  onModuleDestroy() {
    clearInterval(this.timer);
  }

  async expire() {
    await expireOperations(this.db);
    await this.db.query("DELETE FROM site_operation WHERE acceptedAt<=? ORDER BY acceptedAt LIMIT 5000", [
      new Date(Date.now() - CREATE_RECEIPT_AGE)
    ]);
  }

  async lookup(user: UserEntity, request: GetSubmissionReceiptRequestDto): Promise<SubmitResponseDto> {
    return (
      (await lookupOperation(this.db, user, request, {
        scope: scope(request),
        replay: receipt => this.replay(user, request, receipt)
      })) ?? { error: SubmitResponseError.RECEIPT_NOT_FOUND }
    );
  }

  private async replay(user: UserEntity, target: Target, receipt: Receipt): Promise<SubmitResponseDto> {
    if (!(await this.privileges.userHasPrivilege(user, UserPrivilegeType.ViewSubmission)))
      throw new ForbiddenException();
    const submissions = this.db.getRepository(SubmissionEntity);
    const { id: submissionId, operationId, acceptedAt } = receipt;
    if (target.contestId != null) {
      const { contest, manager, virtualRun, now } = await this.contests.get(user, target.contestId, true);
      const query = submissions.createQueryBuilder("s").where({
        id: submissionId,
        submitterId: user.id,
        contestId: target.contestId,
        contestProblemId: target.problemId
      });
      if (virtualRun) applyContestElapsedCutoff(query, contest, now - +contest.startTime);
      const submission = await query.getOne();
      if (!submission) throw new NotFoundException();
      if (!contestSubmissionVisibility(contest, submission, { manager, userId: user.id }, now).visible)
        throw new ForbiddenException();
    } else {
      const submission = await submissions.findOneBy({
        id: submissionId,
        submitterId: user.id,
        problemId: target.problemId
      });
      if (!submission || submission.contestId != null) throw new NotFoundException();
      if (!(await this.access.userHasPermission(user, submission, SubmissionPermissionType.View)))
        throw new ForbiddenException();
    }
    return { operationId, submissionId, acceptedAt, replayed: true };
  }

  async admit<T>(
    user: UserEntity,
    target: Target,
    payload: Payload,
    request: RequestWithSession,
    create: (operation?: Operation) => Promise<T>
  ): Promise<T | SubmitResponseDto> {
    return await admitOperation(this.db, this.locks, user, payload, {
      scope: scope(target),
      socket: request?.socket,
      digest: () => submissionDigest(payload),
      replay: receipt => this.replay(user, target, receipt),
      create: async operation => {
        if (!user || !(await this.privileges.userHasPrivilege(user, UserPrivilegeType.SubmitProblem)))
          throw new ForbiddenException();
        if (!(await this.proof.verify(request, ProofOfWorkAction.SubmitProblem))) throw new ForbiddenException();
        if (target.contestId == null && !(await this.captcha.verify(request, CaptchaAction.SubmitProblem)))
          throw new ForbiddenException();
        return await create(operation);
      }
    });
  }
}
