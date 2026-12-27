import { Injectable, Inject, forwardRef, Optional } from "@nestjs/common";
import { InjectRepository, InjectDataSource } from "@nestjs/typeorm";

import { Repository, DataSource, IsNull, EntityManager } from "typeorm";
import { ValidationError } from "class-validator";

import { JudgeTaskType, SubmissionStatus } from "@libreoj/judge-protocol";

import { SubmissionContent } from "./submission-content.interface";
import { submissionDisplayProgress } from "./submission-display-progress";

import { ProgressRead, progressRows } from "./submission-progress-reader";
import { SubmissionProgressService, SubmissionEventType } from "./submission-progress.service";

import { SubmissionStatisticsService } from "./submission-statistics.service";
import { admissionTransaction, SubmissionAdmissionMetrics } from "./submission-admission";
import { SubmissionJudgingService } from "./submission-judging.service";

import { SubmissionEntity } from "./submission.entity";
import { Operation, saveOperation } from "./operation-receipt";
import { hackTargetFingerprint } from "./submission-fingerprint";

import { SubmissionDetailEntity } from "./submission-detail.entity";
import { SubmissionResultHistoryEntity } from "./submission-result-history.entity";
import { StatisticsOutboxService } from "./statistics-outbox.service";

import {
  SubmissionBasicMetaDto,
  SubmissionDataVersionDto,
  SubmissionEarlierResultDto,
  SubmissionJudgeRuntimeDto
} from "./dto";

import { logger } from "../logger";
import { activityDays } from "../user/activity-days";
import { publishedGrades } from "../contest/contest-publication";
import { UserEntity } from "../user/user.entity";
import { ProblemEntity } from "../problem/problem.entity";
import { readWithViewer } from "../problem/problem-access-read";
import { JudgeQueueService } from "../judge/judge-queue.service";
import { ProblemDataVersionService } from "../problem/problem-data-version.service";
import { TestDataRetentionService } from "../problem/test-data-retention.service";
import { JudgeGateway } from "../judge/judge.gateway";
import { JudgeRuntimeService } from "../judge/judge-runtime.service";
import { ProblemTypeFactoryService } from "../problem-type/problem-type-factory.service";
import { AuditLogObjectType, AuditService } from "../audit/audit.service";
import { FileService, RegisterUpload } from "../file/file.service";
import { ConfigService } from "../config/config.service";
import { FileEntity } from "../file/file.entity";
import { UserPrivilegeService, UserPrivilegeType } from "../user/user-privilege.service";

import { teamResourceVisibilitySql } from "../team/team-access";

import { FileUploadInfoDto, SignedFileUploadRequestDto } from "../file/dto";

type ContestAdmission = Pick<
  SubmissionEntity,
  | "submitTime"
  | "contestId"
  | "contestProblemId"
  | "contestInputFilename"
  | "contestOutputFilename"
  | "contestSubtaskAllOrNothing"
>;

type CreateSubmissionResult = [
  fileUploadErrorOrRequest:
    "PROBLEM_ARCHIVED" | "FILE_UUID_EXISTS" | "FILE_NOT_UPLOADED" | "FILE_TOO_LARGE" | SignedFileUploadRequestDto,
  submission: SubmissionEntity
];

const listColumns = [
  "id",
  "problemId",
  "submitterId",
  "isPublic",
  "codeLanguage",
  "answerSize",
  "timeUsed",
  "memoryUsed",
  "score",
  "status",
  "submitTime"
].map(column => `submission.${column}`);

/**
 * Submissions: taking them (admission), reading and listing them, and the changes people make to them (publicness,
 * fake, hack, deletion). Who may do what is `SubmissionAccessService`; judging and results are
 * `SubmissionJudgingService`.
 */
@Injectable()
export class SubmissionService {
  @Optional() @Inject(JudgeRuntimeService) private readonly judgeRuntimeService: JudgeRuntimeService;

  constructor(
    @InjectDataSource()
    private connection: DataSource,
    @InjectRepository(SubmissionEntity)
    private readonly submissionRepository: Repository<SubmissionEntity>,
    @InjectRepository(SubmissionDetailEntity)
    private readonly submissionDetailRepository: Repository<SubmissionDetailEntity>,
    private readonly problemTypeFactoryService: ProblemTypeFactoryService,
    private readonly judgeQueueService: JudgeQueueService,
    private readonly submissionJudgingService: SubmissionJudgingService,
    private readonly submissionProgressService: SubmissionProgressService,
    private readonly submissionStatisticsService: SubmissionStatisticsService,
    private readonly judgeGateway: JudgeGateway,
    private readonly auditService: AuditService,
    private readonly fileService: FileService,
    private readonly configService: ConfigService,
    @Inject(forwardRef(() => UserPrivilegeService))
    private readonly userPrivilegeService: UserPrivilegeService,
    @Inject(forwardRef(() => ProblemDataVersionService))
    private readonly problemDataVersionService: ProblemDataVersionService,
    private readonly statisticsOutboxService: StatisticsOutboxService,
    @Inject(forwardRef(() => TestDataRetentionService))
    private readonly testDataRetentionService: TestDataRetentionService,
    private readonly admissionMetrics: SubmissionAdmissionMetrics
  ) {
    this.auditService.registerObjectTypeQueryHandler(AuditLogObjectType.Submission, async (ids, locale, viewer) => {
      if (!(await this.userPrivilegeService.userHasPrivilege(viewer, UserPrivilegeType.ViewSubmission)))
        return new Map();
      const query = this.submissionRepository
        .createQueryBuilder("submission")
        .select(listColumns)
        .where("submission.id IN (:...ids)", { ids })
        .andWhere(teamResourceVisibilitySql("problem", "submission.problemId", viewer));
      // Contest feedback is filtered on its own pages. Never include a contestant's hidden grades here.
      if (!viewer.isAdmin) {
        query.andWhere("submission.contestId IS NULL");
        if (
          !(await this.userPrivilegeService.permissionDecision(viewer, UserPrivilegeType.ReadAnySubmissionCode, false))
        ) {
          const publicAllowed = await this.userPrivilegeService.permissionDecision(
            viewer,
            UserPrivilegeType.ReadAnySubmissionCode,
            true
          );
          query.andWhere(
            publicAllowed
              ? "(submission.submitterId=:viewer OR submission.isPublic=1)"
              : "submission.submitterId=:viewer",
            { viewer: viewer.id }
          );
        }
      }
      const rows = await query.getMany();
      return new Map(
        await Promise.all(rows.map(async row => [row.id, await this.getSubmissionBasicMeta(row)] as const))
      );
    });
  }

  async findSubmissionById(submissionId: number, withProblem = false): Promise<SubmissionEntity> {
    if (withProblem)
      return await this.submissionRepository
        .createQueryBuilder("submission")
        .innerJoinAndSelect("submission.problem", "problem")
        .where("submission.id = :submissionId", { submissionId })
        .getOne();
    const row = await this.submissionRepository.findOneBy({ id: submissionId });
    if (row?.contestId) await publishedGrades(this.submissionRepository.manager, [row]);
    return row;
  }

  /** Reread publicness and the current viewer without replacing a contest grade snapshot. */
  async readForResponse(id: number, user: UserEntity) {
    const query = this.submissionRepository
      .createQueryBuilder("submission")
      .innerJoinAndSelect("submission.problem", "problem")
      .where("submission.id = :id", { id });
    const submission = await readWithViewer(query, user, ["submission", "problem"]);
    return submission ? { submission, problem: await submission.problem } : null;
  }

  async findSubmissionByTaskId(taskId: string): Promise<SubmissionEntity> {
    return await this.submissionRepository.findOneBy({
      taskId
    });
  }

  async findSubmissionsByExistingIds(submissionIds: number[], progress?: ProgressRead): Promise<SubmissionEntity[]> {
    if (submissionIds.length === 0) return [];
    const uniqueIds = Array.from(new Set(submissionIds));
    const records = progress
      ? await progressRows(this.submissionRepository, uniqueIds, progress)
      : await this.submissionRepository.findByIds(uniqueIds);
    const map = Object.fromEntries(records.map(record => [record.id, record]));
    return submissionIds.map(submissionId => map[submissionId]);
  }

  async querySubmissions(
    problemId: number,
    submitterId: number,
    codeLanguage: string,
    status: SubmissionStatus,
    minId: number,
    maxId: number,
    publicOnly: boolean,
    takeCount: number,
    currentUser?: UserEntity
  ): Promise<{ result: SubmissionEntity[]; hasSmallerId: boolean; hasLargerId: boolean }> {
    const queryBuilder = this.submissionRepository
      .createQueryBuilder("submission")
      .select([...listColumns, "submission.taskId"])
      .andWhere("contestId IS NULL")
      .andWhere(teamResourceVisibilitySql("problem", "submission.problemId", currentUser));

    if (publicOnly) {
      queryBuilder.andWhere("isPublic = :isPublic", {
        isPublic: true
      });
    }

    if (problemId) {
      queryBuilder.andWhere("problemId = :problemId", {
        problemId
      });
    }

    if (submitterId) {
      queryBuilder.andWhere("submitterId = :submitterId", {
        submitterId
      });
    }

    if (codeLanguage) {
      queryBuilder.andWhere("codeLanguage = :codeLanguage", {
        codeLanguage
      });
    }

    if (status) {
      queryBuilder.andWhere("status = :status", {
        status
      });
    }

    const queryBuilderWithoutPagination = queryBuilder.clone();

    let reversed = false;
    if (minId != null) {
      queryBuilder.andWhere("id >= :minId", {
        minId
      });
      queryBuilder.orderBy("id", "ASC");
      reversed = true;
    } else if (maxId != null) {
      queryBuilder.andWhere("id <= :maxId", {
        maxId
      });
      queryBuilder.orderBy("id", "DESC");
    } else {
      queryBuilder.orderBy("id", "DESC");
    }

    queryBuilder.take(takeCount + 1);

    const result = await queryBuilder.getMany();
    const hasMore = result.length > takeCount;
    if (hasMore) result.pop();
    if (reversed) result.reverse();

    if (result.length === 0)
      return {
        result: [],
        hasSmallerId: false,
        hasLargerId: false
      };

    // A lookahead answers the forward direction. Only bounded pages need a reverse probe.
    const opposite =
      (minId != null || maxId != null) &&
      !!(await queryBuilderWithoutPagination
        .select("1")
        .andWhere(reversed ? "id < :boundary" : "id > :boundary", {
          boundary: reversed ? result[result.length - 1].id : result[0].id
        })
        .take(1)
        .getRawOne());

    return {
      result,
      hasSmallerId: reversed ? opposite : hasMore,
      hasLargerId: reversed ? hasMore : opposite
    };
  }

  /**
   * @param problem Should be locked by `ProblemService.lockProblemById(id, "Read")`.
   */
  async validateSubmissionContent(problem: ProblemEntity, content: SubmissionContent): Promise<ValidationError[]> {
    return await this.problemTypeFactoryService.type(problem.type).validateSubmissionContent(content);
  }

  async prepareSubmissionFileUpload(
    problem: ProblemEntity,
    size: number
  ): Promise<"FILE_TOO_LARGE" | SignedFileUploadRequestDto> {
    if (!this.problemTypeFactoryService.type(problem.type).shouldUploadAnswerFile()) {
      throw new Error("Cannot prepare a submission file upload for a problem that does not accept answer files");
    }
    return await this.fileService.prepareUploadRequest(size, fileSize =>
      fileSize <= this.configService.config.resourceLimit.submissionFileSize ? null : "FILE_TOO_LARGE"
    );
  }

  /**
   * @param problem Should be locked by `ProblemService.lockProblemById(id, "Read")`.
   * @param content Should be validated with `validateSubmissionContent` before calling this method.
   */
  async createSubmission(
    submitter: UserEntity,
    problem: ProblemEntity,
    content: SubmissionContent,
    uploadInfo: FileUploadInfoDto,
    admitToContest?: (transaction: EntityManager, observedAt?: number) => Promise<ContestAdmission>,
    operation?: Operation
  ): Promise<CreateSubmissionResult> {
    if (problem.isArchived) return ["PROBLEM_ARCHIVED", null];
    const problemTypeService = this.problemTypeFactoryService.type(problem.type);
    let countChanges: number[] = [];

    const needsFile = problemTypeService.shouldUploadAnswerFile();
    const insert = (registerFile?: RegisterUpload<"FILE_TOO_LARGE">, observedAt?: number) =>
      admissionTransaction<CreateSubmissionResult>(
        this.connection,
        this.admissionMetrics,
        async (transactionalEntityManager, afterCommit) => {
          // Admission precedes registration. The slot and language policy stay locked through commit.
          const submission = new SubmissionEntity();
          submission.isPublic = admitToContest ? false : problem.isPublic;
          if (admitToContest) Object.assign(submission, await admitToContest(transactionalEntityManager, observedAt));
          const dataVersion = await this.submissionJudgingService.dataVersionToPin(problem, transactionalEntityManager);
          let file: FileEntity = null;
          if (registerFile) {
            const result = await registerFile(transactionalEntityManager);
            if (result instanceof FileEntity) file = result;
            else return [result, null];
          }

          const pair = await problemTypeService.getCodeLanguageAndAnswerSizeFromSubmissionContentAndFile(content, file);
          submission.codeLanguage = pair.language;
          submission.answerSize = pair.answerSize;
          submission.score = null;
          submission.status = SubmissionStatus.Pending;
          submission.submitTime ??= new Date(observedAt ?? Date.now());
          submission.problemId = problem.id;
          submission.submitterId = submitter.id;
          submission.problemDataVersionId = dataVersion.id;
          await transactionalEntityManager.save(submission);

          const submissionDetail = new SubmissionDetailEntity();
          submissionDetail.submissionId = submission.id;
          submissionDetail.content = content;
          // The sealed copy of the answer, not the upload
          submissionDetail.fileUuid = file?.uuid;
          submissionDetail.result = null;
          await transactionalEntityManager.save(submissionDetail);
          await saveOperation(transactionalEntityManager, operation, submission.id, submission.submitTime);

          // The submission and its judge task are committed together, so a new submission is never left unjudged.
          const countAdmission = await this.submissionJudgingService.queueJudgeTask(
            submission,
            false,
            transactionalEntityManager,
            undefined,
            content
          );
          const changes = await this.statisticsOutboxService.record(transactionalEntityManager, null, submission);
          afterCommit(() => {
            countChanges = changes;
            countAdmission?.();
          });

          return [null, submission];
        }
      );

    const checkSize = (size: number): "FILE_TOO_LARGE" | null =>
      size <= this.configService.config.resourceLimit.submissionFileSize ? null : "FILE_TOO_LARGE";
    let result: CreateSubmissionResult;
    if (!needsFile) result = await insert();
    else result = await this.fileService.withPreparedUpload(uploadInfo, checkSize, insert, "answer");
    const [, saved] = result;
    if (saved) {
      this.judgeQueueService.notifyJobsAvailable();
      await this.statisticsOutboxService.apply(countChanges);
    }
    return result;
  }

  async getSubmissionBasicMeta(submission: SubmissionEntity): Promise<SubmissionBasicMetaDto> {
    return {
      id: submission.id,
      isPublic: submission.isPublic,
      codeLanguage: submission.codeLanguage,
      answerSize: submission.answerSize,
      score: submission.score,
      status: submission.status,
      submitTime: submission.submitTime,
      timeUsed: submission.timeUsed,
      memoryUsed: submission.memoryUsed
    };
  }

  async getSubmissionDetail(submission: SubmissionEntity, manager?: EntityManager): Promise<SubmissionDetailEntity> {
    return await (manager?.getRepository(SubmissionDetailEntity) ?? this.submissionDetailRepository).findOneBy({
      submissionId: submission.id
    });
  }

  /** The caller has checked View. Do not follow a submission moved to another owner, contest or problem since that check. */
  async contestGradeSnapshot(viewed: SubmissionEntity) {
    return await this.connection.transaction("REPEATABLE READ", async manager => {
      const submission = await manager.findOneBy(SubmissionEntity, {
        id: viewed.id,
        submitterId: viewed.submitterId,
        contestId: viewed.contestId,
        problemId: viewed.problemId
      });
      if (!submission) return null;
      const detail = await this.getSubmissionDetail(submission, manager);
      if (!detail) return null;
      // The historical DTO only uses these fields; do not copy old hidden judge logs into the snapshot.
      const history = await manager.find(SubmissionResultHistoryEntity, {
        where: { submissionId: submission.id },
        order: { id: "DESC" },
        select: [
          "id",
          "status",
          "score",
          "timeUsed",
          "memoryUsed",
          "problemDataVersionId",
          "judgeRuntimeId",
          "replacedAt"
        ]
      });
      await publishedGrades(manager, [submission], detail, history);
      return { submission, detail, history };
    });
  }

  async getUserRecentlySubmissionCountPerDay(
    user: UserEntity,
    days: number,
    timezone: string,
    now: string
  ): Promise<number[] | null> {
    const calendar = activityDays(timezone, now, days);
    if (!calendar) return null;
    const rows = await this.submissionRepository
      .createQueryBuilder()
      .select(calendar.expression, "dayIndex")
      .addSelect("COUNT(*)", "count")
      .where("submitterId = :submitterId", { submitterId: user.id })
      .andWhere("contestId IS NULL")
      .andWhere("submitTime >= :firstDay AND submitTime < :afterLastDay", calendar.parameters)
      .groupBy("dayIndex")
      .getRawMany<{ dayIndex: number | string; count: string }>();
    const result = new Array<number>(days).fill(0);
    for (const row of rows) {
      const index = Number(row.dayIndex);
      if (row.dayIndex == null || !Number.isInteger(index) || index < 0 || index >= days) return null;
      result[index] = Number(row.count);
    }
    return result;
  }

  async setSubmissionPublic(submission: SubmissionEntity, isPublic: boolean): Promise<boolean> {
    // Match only a real transition, including when the controller's visibility snapshot is stale.
    const { affected } = await this.submissionRepository.update(
      { id: submission.id, isPublic: !isPublic },
      { isPublic }
    );
    return affected > 0;
  }

  async fakeSubmission(submission: SubmissionEntity, actingUserId: number): Promise<boolean> {
    // Share the same locks as judge completion/rejudge, and re-read the effective verdict.
    return await this.submissionJudgingService.lockSubmission(submission, true, async lockedSubmission => {
      if (!lockedSubmission) return false;
      if (lockedSubmission.status === SubmissionStatus.Fake) return true;
      const oldSubmission = { ...lockedSubmission };
      lockedSubmission.taskId = null;
      lockedSubmission.status = SubmissionStatus.Fake;
      lockedSubmission.score = 0;
      // Code, uploaded files, execution resources and original judge result remain intact.
      let countChanges: number[] = [];
      await this.connection.transaction("READ COMMITTED", async manager => {
        if (oldSubmission.taskId)
          await this.judgeQueueService.cancel(oldSubmission.taskId, manager, JudgeTaskType.Submission);
        await manager.save(lockedSubmission);
        countChanges = await this.statisticsOutboxService.record(manager, oldSubmission, lockedSubmission);
      });
      await this.submissionStatisticsService.onSubmissionUpdated(oldSubmission, lockedSubmission);
      if (oldSubmission.taskId) await this.judgeGateway.notifyCancellation(oldSubmission.taskId);
      await this.statisticsOutboxService.apply(countChanges);
      await this.auditService.log(actingUserId, "submission.fake", AuditLogObjectType.Submission, lockedSubmission.id, {
        previousStatus: oldSubmission.status,
        previousScore: oldSubmission.score,
        previousTaskId: oldSubmission.taskId
      });
      const detail = await this.getSubmissionDetail(lockedSubmission);
      await this.submissionProgressService.emitSubmissionEvent(
        lockedSubmission.id,
        SubmissionEventType.Progress,
        submissionDisplayProgress(lockedSubmission, detail.result)
      );
      return true;
    });
  }

  async setSubmissionsPublic(problemId: number, isPublic: boolean, manager?: EntityManager): Promise<void> {
    const repository = manager ? manager.getRepository(SubmissionEntity) : this.submissionRepository;
    await repository.update({ problemId, contestId: IsNull() }, { isPublic });
  }

  async markSubmissionHacked(
    submission: SubmissionEntity,
    hackerId: number,
    hackId: number,
    fingerprint: string,
    persistHack?: (manager: EntityManager) => Promise<void>
  ): Promise<boolean> {
    return await this.submissionJudgingService.lockSubmission(submission, true, async locked => {
      if (!locked || locked.taskId || [SubmissionStatus.Fake, SubmissionStatus.Hacked].includes(locked.status))
        return false;
      const detail = await this.getSubmissionDetail(locked);
      if (hackTargetFingerprint(locked, detail) !== fingerprint) return false;
      const old = { ...locked };
      locked.status = SubmissionStatus.Hacked;
      locked.score = 0;
      let countChanges: number[] = [];
      await this.connection.transaction("READ COMMITTED", async manager => {
        await manager.save(locked);
        if (persistHack) await persistHack(manager);
        countChanges = await this.statisticsOutboxService.record(manager, old, locked);
      });
      await this.submissionStatisticsService.onSubmissionUpdated(old, locked);
      await this.statisticsOutboxService.apply(countChanges);
      await this.auditService.log(hackerId, "submission.hacked", AuditLogObjectType.Submission, locked.id, {
        hackId,
        previousStatus: old.status,
        previousScore: old.score
      });
      await this.submissionProgressService.emitSubmissionEvent(
        locked.id,
        SubmissionEventType.Progress,
        submissionDisplayProgress(locked, detail.result)
      );
      return true;
    });
  }

  async deleteSubmission(submission: SubmissionEntity): Promise<void> {
    // This function updates related info, lock the problem for Read first, then lock the submission
    let deleteFileActually: () => Promise<void> = null;
    // eslint-disable-next-line @typescript-eslint/no-shadow
    await this.submissionJudgingService.lockSubmission(submission, true, async submission => {
      if (!submission) return;

      const { id, taskId } = submission;
      const before = { ...submission, id };
      let countChanges: number[] = [];
      await this.connection.transaction("READ COMMITTED", async transactionalEntityManager => {
        // record checks for a released verdict. TypeORM clears the ID on remove.
        countChanges = await this.statisticsOutboxService.record(transactionalEntityManager, before, null);
        const submissionDetail = await this.getSubmissionDetail(submission);
        if (submissionDetail.fileUuid)
          deleteFileActually = await this.fileService.deleteFile(
            submissionDetail.fileUuid,
            transactionalEntityManager,
            true
          );

        if (taskId) await this.judgeQueueService.cancel(taskId, transactionalEntityManager, JudgeTaskType.Submission);
        await transactionalEntityManager.remove(submission);
      });
      await this.submissionStatisticsService.onSubmissionUpdated(before, null);
      if (taskId) {
        await this.judgeGateway.notifyCancellation(taskId);
        await this.submissionProgressService.emitSubmissionEvent(id, SubmissionEventType.Deleted);
      }
      await this.statisticsOutboxService.apply(countChanges);
    });
    if (deleteFileActually) await deleteFileActually();
  }

  async getSubmissionDataVersion(
    submission: SubmissionEntity,
    problem: ProblemEntity
  ): Promise<SubmissionDataVersionDto> {
    const dataVersion = await this.problemDataVersionService.findById(submission.problemDataVersionId);
    if (!dataVersion) return null;
    let current = false;
    try {
      current = await this.problemDataVersionService.isCurrent(problem, dataVersion);
    } catch (e) {
      logger.warn(`Couldn't compare the data version of submission ${submission.id}: ${e}`);
    }
    const testData = (await this.testDataRetentionService.describeAvailability([dataVersion.id])).get(dataVersion.id);
    return { version: dataVersion.version, current, testData };
  }

  /** What the submission's result was judged with, or `null` if it isn't recorded. */
  async getSubmissionJudgeRuntime(submission: SubmissionEntity): Promise<SubmissionJudgeRuntimeDto> {
    if (!submission.judgeRuntimeId || !this.judgeRuntimeService) return null;
    return (
      (await this.judgeRuntimeService.describe([submission.judgeRuntimeId])).get(submission.judgeRuntimeId) ?? null
    );
  }

  /** The results rejudges replaced, the most recent first. */
  async getEarlierResults(
    submission: SubmissionEntity,
    snapshot?: SubmissionResultHistoryEntity[]
  ): Promise<SubmissionEarlierResultDto[]> {
    const history =
      snapshot ??
      (await this.connection.getRepository(SubmissionResultHistoryEntity).find({
        where: { submissionId: submission.id },
        order: { id: "DESC" }
      }));
    const versionIds = history.map(result => result.problemDataVersionId);
    const [versions, testData, runtimes] = await Promise.all([
      this.problemDataVersionService.findVersionNumbers(versionIds),
      this.testDataRetentionService.describeAvailability(versionIds),
      this.judgeRuntimeService?.describe(history.map(result => result.judgeRuntimeId)) ?? new Map()
    ]);
    return history.map(result => ({
      status: result.status as SubmissionStatus,
      score: result.score,
      timeUsed: result.timeUsed,
      memoryUsed: result.memoryUsed,
      dataVersion: versions.get(result.problemDataVersionId) ?? null,
      testData: testData.get(result.problemDataVersionId),
      judgeRuntime: runtimes.get(result.judgeRuntimeId) ?? null,
      replacedAt: result.replacedAt
    }));
  }

  async getUserLatestSubmissionByProblems(
    user: UserEntity,
    problems: ProblemEntity[],
    acceptedOnly?: boolean | "preferAccepted"
  ): Promise<Map<number, SubmissionEntity>> {
    if (
      problems.length === 0 ||
      !(await this.userPrivilegeService.userHasPrivilege(user, UserPrivilegeType.ViewSubmission))
    )
      return new Map();

    const latest = this.submissionRepository
      .createQueryBuilder("history")
      .select(
        acceptedOnly === "preferAccepted"
          ? "COALESCE(MAX(CASE WHEN history.status = :accepted THEN history.id END), MAX(history.id))"
          : "MAX(history.id)",
        "id"
      )
      .where("history.submitterId = :submitterId", { submitterId: user.id })
      .andWhere("history.problemId IN (:...problemIds)", { problemIds: problems.map(problem => problem.id) })
      .andWhere("history.contestId IS NULL")
      .andWhere(acceptedOnly === true ? "history.status = :accepted" : "history.status != :pending", {
        accepted: SubmissionStatus.Accepted,
        pending: SubmissionStatus.Pending
      })
      .groupBy("history.problemId");
    const submissions = await this.submissionRepository
      .createQueryBuilder("submission")
      .select(listColumns)
      .innerJoin(`(${latest.getQuery()})`, "chosen", "chosen.id = submission.id")
      .setParameters(latest.getParameters())
      .getMany();
    return new Map(submissions.map(submission => [submission.problemId, submission]));
  }

  async problemHasAnySubmission(problem: ProblemEntity): Promise<boolean> {
    return (
      (await this.submissionRepository.countBy({
        problemId: problem.id
      })) !== 0
    );
  }

  /**
   * Do some cleanups AFTER a problem is deleted.
   */
  async onProblemDeleted(problemId: number): Promise<void> {
    await this.submissionStatisticsService.onProblemDeleted(problemId);
  }
}
