import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import { InjectDataSource } from "@nestjs/typeorm";

import { DataSource } from "typeorm";

import { publishedGrades } from "./contest-publication";
import { ContestEntity } from "./contest.entity";
import { ContestProblemEntity } from "./contest-problem.entity";
import { ContestAccessService } from "./contest-access.service";
import { ContestRejudgeService } from "./contest-rejudge.service";
import { contestSubmissionFeedback } from "./contest-feedback";
import { contestViewerTime } from "./contest-virtual";
import { applyContestElapsedCutoff } from "./contest-virtual-timeline";
import {
  contestEnded,
  contestSubmissionsOpen,
  contestSubmissionsPublic,
  contestSubmissionVisibility
} from "./contest-policy";
import { requireContestSubmissionLanguage } from "./contest-languages";

import type { ContestRequestData } from "./contest-request.dto";

import { UserEntity } from "../user/user.entity";
import { UserPrivilegeType } from "../user/user-privilege.service";
import { ProblemService } from "../problem/problem.service";
import { ProblemLockService } from "../problem/problem-lock.service";
import type { Operation } from "../submission/operation-receipt";
import { submissionReceipt } from "../submission/submission-operation.service";
import { SubmissionService } from "../submission/submission.service";
import { SubmissionAccessService, SubmissionPermissionType } from "../submission/submission-access.service";
import { SubmissionJudgingService } from "../submission/submission-judging.service";
import { SubmissionEntity } from "../submission/submission.entity";

/**
 * Submissions in contests: taking them while the contest's time and language rules allow, listing and showing them
 * with what the contest's rule lets each viewer see (contest-policy.ts), and the contest's rejudges.
 */
@Injectable()
export class ContestSubmissionService {
  constructor(
    @InjectDataSource() private readonly db: DataSource,
    private readonly access: ContestAccessService,
    private readonly problems: ProblemService,
    private readonly problemLocks: ProblemLockService,
    private readonly submissions: SubmissionService,
    private readonly submissionAccess: SubmissionAccessService,
    private readonly submissionJudging: SubmissionJudgingService,
    private readonly rejudges: ContestRejudgeService
  ) {}

  async submit(
    user: UserEntity,
    id: number,
    slotId: number,
    data: ContestRequestData,
    prepare = false,
    operation?: Operation
  ) {
    await this.access.requirePrivilege(user, UserPrivilegeType.ParticipateContest);
    await this.access.requirePrivilege(user, UserPrivilegeType.SubmitProblem);
    const { contest, manager, virtualRun, now } = await this.access.get(user, id, true);
    if (!manager && contestEnded(contest, now)) throw new ForbiddenException("Contest has ended");
    const row = await this.db.getRepository(ContestProblemEntity).findOneBy({ id: slotId, contestId: id });
    if (!row) throw new NotFoundException();
    return await this.problemLocks.lockProblemById(row.problemId, "Read", async problem => {
      if (problem?.isArchived) return { error: "PROBLEM_ARCHIVED" };
      if (!problem || !(await this.problems.getProblemJudgeInfo(problem))[1])
        throw new BadRequestException("Problem cannot be submitted");
      const { content } = data;
      requireContestSubmissionLanguage(contest.languages, content);
      const errors = await this.submissions.validateSubmissionContent(problem, content);
      if (errors.length) throw new BadRequestException(errors);
      if (!contestSubmissionsOpen(contest, manager, contestViewerTime(contest, virtualRun)))
        throw new ForbiddenException("Contest has ended");
      if (prepare) {
        if (!Number.isInteger(data.fileSize) || data.fileSize < 0) throw new BadRequestException();
        const result = await this.submissions.prepareSubmissionFileUpload(problem, data.fileSize);
        return typeof result === "string" ? { error: result } : { signedUploadRequest: result };
      }
      const requestedSlot = { id: slotId, contestId: id, problemId: problem.id };
      const [error, submission] = await this.submissions.createSubmission(
        user,
        problem,
        content,
        data.uploadInfo,
        (transaction, observedAt) => this.access.admitSubmission(user, requestedSlot, content, transaction, observedAt),
        operation
      );
      if (error) return typeof error === "string" ? { error } : { signedUploadRequest: error };
      return submissionReceipt(submission, operation);
    });
  }

  async submissionList(user: UserEntity, id: number, page = 1, data: ContestRequestData = {}) {
    const { contest, manager, virtualRun, now } = await this.access.get(user, id, true);
    return await this.db.transaction("REPEATABLE READ", async snapshot => {
      const query = snapshot.getRepository(SubmissionEntity).createQueryBuilder("s").where("s.contestId = :id", { id });
      if (virtualRun) applyContestElapsedCutoff(query, contest, now - +contest.startTime);
      if (!contestSubmissionsPublic(contest, manager, now))
        query.andWhere("s.submitterId = :userId", { userId: user?.id ?? -1 });
      if (data.userId && Number.isSafeInteger(data.userId))
        query.andWhere("s.submitterId = :filterUser", { filterUser: data.userId });
      if (data.problemId && Number.isSafeInteger(data.problemId))
        query.andWhere("s.contestProblemId = :filterProblem", { filterProblem: data.problemId });
      const [rows, total] = await query
        .orderBy("s.id", "DESC")
        .skip((page - 1) * 50)
        .take(50)
        .getManyAndCount();
      await publishedGrades(snapshot, rows);
      return {
        total,
        submissions: await Promise.all(
          rows.map(async s => {
            const submitter = await s.submitter;
            return { ...this.safeSubmission(s, contest, manager, now), username: submitter.username };
          })
        )
      };
    });
  }

  private safeSubmission(s: SubmissionEntity, contest: ContestEntity, manager: boolean, now: number) {
    return contestSubmissionFeedback(s, contest.rule, contestEnded(contest, now), manager);
  }

  async submissionDetail(user: UserEntity, id: number, submissionId: number) {
    const { contest, manager, virtualRun, now } = await this.access.get(user, id, true);
    if (!Number.isSafeInteger(submissionId) || submissionId < 1) throw new BadRequestException();
    const grade = await this.db.transaction("REPEATABLE READ", async snapshot => {
      const repository = snapshot.getRepository(SubmissionEntity);
      const s = virtualRun
        ? await applyContestElapsedCutoff(
            repository
              .createQueryBuilder("s")
              .where("s.contestId = :id AND s.id = :submissionId", { id, submissionId }),
            contest,
            now - +contest.startTime
          ).getOne()
        : await repository.findOneBy({ id: submissionId, contestId: id });
      if (!s) throw new NotFoundException();
      const see = contestSubmissionVisibility(contest, s, { manager, userId: user?.id }, now);
      if (!see.visible) throw new ForbiddenException();
      const detail = await this.submissions.getSubmissionDetail(s, snapshot);
      await publishedGrades(snapshot, [s], detail);
      return { s, detail, see: contestSubmissionVisibility(contest, s, { manager, userId: user?.id }, now) };
    });
    const { s, detail, see } = grade;
    // Full judge results contain filenames and checker output, which are never public contest metadata.
    const { result } = detail;
    const subtasks = see.results
      ? result?.subtasks?.map(st => ({
          score: st.score,
          fullScore: st.fullScore,
          testcases: st.testcases?.map(ref => {
            const tc = result.testcaseResult?.[ref.testcaseHash];
            return { status: tc?.status, score: tc?.score, timeUsed: tc?.time, memoryUsed: tc?.memory };
          })
        }))
      : undefined;
    return {
      submission: this.safeSubmission(s, contest, manager, now),
      content: see.code ? detail.content : null,
      compile: see.compile ? result?.compile : undefined,
      subtasks,
      permissionFake:
        manager && (await this.submissionAccess.userHasPermission(user, s, SubmissionPermissionType.Fake)),
      permissionRejudge:
        manager && (await this.submissionAccess.userHasPermission(user, s, SubmissionPermissionType.Rejudge))
    };
  }

  async rejudge(user: UserEntity, id: number, submissionId?: number) {
    if (submissionId == null) return await this.rejudges.legacy(user, id);
    if (!(await this.access.get(user, id)).manager || !(await this.access.canRejudge(user)))
      throw new ForbiddenException();
    const submission = await this.db.getRepository(SubmissionEntity).findOneBy({ contestId: id, id: submissionId });
    if (!submission) return { count: 0 };
    if (
      ["Fake", "Hacked"].includes(submission.status) &&
      !(await this.submissionAccess.userHasPermission(user, submission, SubmissionPermissionType.Rejudge))
    )
      throw new ForbiddenException();
    await this.submissionJudging.rejudgeSubmission(submission, user);
    return { count: 1 };
  }
}
