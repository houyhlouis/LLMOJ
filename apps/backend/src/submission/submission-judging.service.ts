import {
  Injectable,
  Inject,
  forwardRef,
  ForbiddenException,
  ServiceUnavailableException,
  OnModuleInit
} from "@nestjs/common";
import { InjectRepository, InjectDataSource } from "@nestjs/typeorm";

import { Repository, DataSource, EntityManager } from "typeorm";
import { v4 as uuid } from "uuid";

import { JudgeTaskType, SubmissionStatus } from "@libreoj/judge-protocol";

import {
  SubmissionFinishedProgress,
  SubmissionProgress,
  SubmissionProgressType
} from "./submission-progress.interface";

import type { ShadowSubmissionHandler } from "./shadow-submission";
import { projectContestResult } from "./contest-score-projection";
import { SubmissionContent } from "./submission-content.interface";
import { admissionTransaction, SubmissionAdmissionMetrics } from "./submission-admission";
import { SubmissionOccupancyService } from "./submission-occupancy.service";
import { makeSubmissionPriority } from "./submission-priority";

import { SubmissionProgressService, SubmissionEventType } from "./submission-progress.service";
import { SubmissionStatisticsService } from "./submission-statistics.service";
import { SubmissionAccessService, SubmissionPermissionType } from "./submission-access.service";

import { SubmissionEntity } from "./submission.entity";
import { SubmissionDetailEntity } from "./submission-detail.entity";
import { SubmissionResultHistoryEntity } from "./submission-result-history.entity";
import { StatisticsOutboxService } from "./statistics-outbox.service";

import { requireMaterialized } from "../contest/contest-publication";
import { taskArchitectures } from "../judge/judge-architecture";
import { judgeTaskFiles } from "../judge/judge-task-files";

import type { ProblemJudgeInfoTraditional } from "../problem-type/types/traditional/problem-judge-info.interface";

import { isTransactionConflict } from "../database/transaction-retry";
import { logger } from "../logger";
import { ProblemService } from "../problem/problem.service";
import { ProblemFileService } from "../problem/problem-file.service";
import { ProblemLockService } from "../problem/problem-lock.service";
import { UserEntity } from "../user/user.entity";
import { ProblemEntity, ProblemType } from "../problem/problem.entity";
import {
  JudgeQueueService,
  JudgeTaskPriorityType,
  JudgeTask,
  JudgeTaskExtraInfo,
  judgeTaskPriorityTypeOf
} from "../judge/judge-queue.service";
import { JudgeTaskCompletion, JudgeTaskService, MissingJudgeDataError } from "../judge/judge-task-service.interface";
import { ProblemFileType } from "../problem/problem-file.entity";
import { ProblemDataVersionService } from "../problem/problem-data-version.service";
import { ProblemDataVersionEntity, ProblemDataVersionFile } from "../problem/problem-data-version.entity";
import { ProblemJudgeInfo } from "../problem/problem-judge-info.interface";
import { ProblemSampleData } from "../problem/problem-sample-data.interface";
import { LockService } from "../redis/lock.service";
import { LockLeaseLostError } from "../redis/lock-lease";
import { JudgeGateway } from "../judge/judge.gateway";
import { JudgeJobEntity, JudgeJobState } from "../judge/judge-job.entity";
import { ProblemTypeFactoryService } from "../problem-type/problem-type-factory.service";
import { MinioSignFor, FileService, JUDGE_FILE_DOWNLOAD_EXPIRE_TIME } from "../file/file.service";
import { ConfigService } from "../config/config.service";

import { MetricsService } from "../metrics/metrics.service";

export interface SubmissionTaskExtraInfo extends JudgeTaskExtraInfo {
  problemType: ProblemType;
  judgeInfo: ProblemJudgeInfo;
  samples?: (ProblemSampleData[number] | { inputFileUuid: string; outputFileUuid: string; hidden: true })[];
  testData: Record<string, string>; // filename -> uuid
  submissionContent: SubmissionContent;
  file?: {
    uuid: string;
    url: string;
  };
}

/** Contest I/O and scoring are captured on the submission. Private comparisons use exactly the same slot rules. */
export function submissionJudgeInfo(base: ProblemJudgeInfoTraditional, submission: SubmissionEntity) {
  return submission.contestId
    ? {
        ...base,
        ...(submission.contestSubtaskAllOrNothing
          ? {
              subtasks: base.subtasks?.map(subtask => ({
                ...subtask,
                scoringType: "GroupMin" as const,
                allOrNothing: true
              }))
            }
          : {}),
        fileIo: submission.contestInputFilename
          ? { inputFilename: submission.contestInputFilename, outputFilename: submission.contestOutputFilename }
          : null
      }
    : base;
}

// The judge task's lease ended before its result was stored: the result is discarded.
class ObsoleteResultError extends Error {}

// Results replaced by rejudges kept per submission
const RESULT_HISTORY_KEPT = 5;

/**
 * A submission's judging: its judge task in the durable queue (queued, sent to judges, rejudged, canceled), the
 * progress judges report, and its final result. It also owns the submission lock that orders judging against the
 * other changes to a submission's verdict (fake, hack, deletion).
 */
@Injectable()
export class SubmissionJudgingService
  implements JudgeTaskService<SubmissionProgress, SubmissionTaskExtraInfo>, OnModuleInit
{
  constructor(
    @InjectDataSource()
    private connection: DataSource,
    @InjectRepository(SubmissionEntity)
    private readonly submissionRepository: Repository<SubmissionEntity>,
    @InjectRepository(SubmissionDetailEntity)
    private readonly submissionDetailRepository: Repository<SubmissionDetailEntity>,
    private readonly problemService: ProblemService,
    private readonly problemFiles: ProblemFileService,
    private readonly problemLocks: ProblemLockService,
    private readonly problemTypeFactoryService: ProblemTypeFactoryService,
    private readonly judgeQueueService: JudgeQueueService,
    private readonly lockService: LockService,
    private readonly submissionProgressService: SubmissionProgressService,
    private readonly submissionStatisticsService: SubmissionStatisticsService,
    private readonly submissionAccessService: SubmissionAccessService,
    private readonly judgeGateway: JudgeGateway,
    private readonly fileService: FileService,
    private readonly configService: ConfigService,
    private readonly metricsService: MetricsService,
    @Inject(forwardRef(() => ProblemDataVersionService))
    private readonly problemDataVersionService: ProblemDataVersionService,
    private readonly statisticsOutboxService: StatisticsOutboxService,
    private readonly occupancy: SubmissionOccupancyService,
    private readonly admissionMetrics: SubmissionAdmissionMetrics
  ) {}

  onModuleInit() {
    // Shadow handlers are registered on the resolved Nest instance.
    this.judgeQueueService.registerTaskType(JudgeTaskType.Submission, this);
  }

  private shadowHandlers: Map<string, ShadowSubmissionHandler>;

  registerShadowHandler(prefix: string, handler: ShadowSubmissionHandler) {
    this.shadowHandlers ??= new Map();
    this.shadowHandlers.set(prefix, handler);
  }

  private shadowHandler(taskId: string) {
    return taskId?.[14] === "8" ? this.shadowHandlers?.get(taskId.slice(0, 8)) : undefined;
  }

  private readonly metricSubmissionJudgeTime = this.metricsService.histogram(
    "libreoj_submission_judge_time_seconds",
    this.metricsService.histogram.BUCKETS_TIME_10M_30
  );

  private async findSubmissionById(submissionId: number): Promise<SubmissionEntity> {
    return await this.submissionRepository.findOneBy({ id: submissionId });
  }

  private async findSubmissionByTaskId(taskId: string): Promise<SubmissionEntity> {
    return await this.submissionRepository.findOneBy({ taskId });
  }

  private async getSubmissionDetail(submission: SubmissionEntity): Promise<SubmissionDetailEntity> {
    return await this.submissionDetailRepository.findOneBy({ submissionId: submission.id });
  }

  /**
   * Judges the submission again with the problem's current data. Its result is kept in its history.
   *
   * @param submission Must be locked.
   */
  async judgeSubmission(
    submission: SubmissionEntity,
    isRejudge: boolean,
    problem: ProblemEntity,
    actingUserId?: number
  ): Promise<void> {
    const notify = await admissionTransaction(this.connection, this.admissionMetrics, async (manager, afterCommit) => {
      const pin = await this.dataVersionToPin(
        problem,
        manager,
        isRejudge ? { rejudgeFrom: submission.problemDataVersionId } : "pin"
      );
      const attempt = Object.assign(new SubmissionEntity(), submission);
      const publish = await this.queuePinnedSubmission(manager, attempt, pin.id, isRejudge, actingUserId);
      afterCommit(() => Object.assign(submission, attempt));
      return publish;
    });
    await notify();
  }

  /** Caller holds the submission lock. The returned notifications run only once its transaction commits. */
  async queuePinnedSubmission(
    manager: EntityManager,
    submission: SubmissionEntity,
    dataVersionId: number,
    isRejudge: boolean,
    actingUserId?: number,
    retryTaskId?: string
  ): Promise<() => Promise<void>> {
    const oldSubmission = { ...submission };
    submission.problemDataVersionId = dataVersionId;
    // Reuse the detail needed for result history. A retry keeps the original job and its requirements.
    const detail =
      isRejudge && !retryTaskId
        ? await manager.findOneBy(SubmissionDetailEntity, { submissionId: submission.id })
        : null;
    // On explicit retry the original operation already kept the old result. Reuse its durable job and fence sequence.
    const countAdmission = await this.queueJudgeTask(submission, isRejudge, manager, retryTaskId, detail?.content);
    if (isRejudge && !retryTaskId) await this.retainResult(manager, oldSubmission, actingUserId, detail);
    if (retryTaskId) await manager.update(SubmissionDetailEntity, { submissionId: submission.id }, { result: null });
    const countChanges = await this.statisticsOutboxService.record(manager, oldSubmission, submission);
    return async () => {
      countAdmission?.();
      await this.submissionStatisticsService.onSubmissionUpdated(oldSubmission, submission);
      if (oldSubmission.taskId && oldSubmission.taskId !== retryTaskId)
        await this.judgeGateway.notifyCancellation(oldSubmission.taskId);
      this.judgeQueueService.notifyJobsAvailable();
      await this.statisticsOutboxService.apply(countChanges);
    };
  }

  /** Candidate review and rollback must order against fakes, hacks and replacements which read under this lock. */
  async withPublicationLocks<T>(problemIds: number[], publish: () => Promise<T>): Promise<T> {
    const ordered = [...new Set(problemIds)].sort((a, b) => a - b);
    const lock = (index: number): Promise<T> =>
      index === ordered.length
        ? publish()
        : this.problemLocks.lockProblemById(ordered[index], "Write", () => lock(index + 1));
    return await lock(0);
  }

  async enqueueShadow(manager: EntityManager, id: number, taskId: string, retry: boolean) {
    if (retry) await this.judgeQueueService.retryFailedJob(manager, taskId);
    else
      await this.judgeQueueService.enqueue(
        taskId,
        JudgeTaskType.Submission,
        makeSubmissionPriority(id, 0, 0, 0, 0, JudgeTaskPriorityType.Low),
        manager
      );
    return async () => this.judgeQueueService.notifyJobsAvailable();
  }

  async cancelShadow(manager: EntityManager, taskId: string) {
    await this.judgeQueueService.cancel(taskId, manager, JudgeTaskType.Submission);
  }

  async publishContestResult(
    manager: EntityManager,
    submission: SubmissionEntity,
    image: Pick<
      SubmissionEntity,
      "status" | "score" | "timeUsed" | "memoryUsed" | "totalOccupiedTime" | "problemDataVersionId" | "judgeRuntimeId"
    > &
      Pick<SubmissionDetailEntity, "result">,
    actorId: number,
    activatedAt?: Date
  ) {
    const old = { ...submission };
    await this.retainResult(manager, submission, actorId, undefined, activatedAt);
    const { result, ...columns } = image;
    await manager.update(SubmissionEntity, submission.id, columns);
    await manager.update(SubmissionDetailEntity, submission.id, { result });
    if (activatedAt) {
      // A released generation already advanced its revisions at activation.
      await projectContestResult(manager, { ...old, ...columns }, result);
      return;
    }
    // Contest grades have no practice counters. record coalesces score-revision invalidation by contest and audience.
    await this.statisticsOutboxService.record(manager, old, { ...old, ...columns }, result);
  }

  async hasCurrentPin(manager: EntityManager, problemId: number, dataVersionId: number) {
    const version = await manager.findOneBy(ProblemDataVersionEntity, { id: dataVersionId, problemId });
    return (
      !!version &&
      (await this.problemDataVersionService.isCurrent(
        manager.create(ProblemEntity, { id: problemId }),
        version,
        manager
      ))
    );
  }

  /** Every new submission and rejudge must have a pin before its transaction may replace any result. */
  async dataVersionToPin(
    problem: ProblemEntity,
    manager: EntityManager,
    mode: "pin" | { rejudgeFrom: number | null } = "pin"
  ): Promise<Pick<ProblemDataVersionEntity, "id" | "digest">> {
    try {
      const version = await this.problemDataVersionService.current(problem, manager, mode);
      if (!version?.id) throw new Error("No current data version");
      return version;
    } catch (error) {
      if (error instanceof LockLeaseLostError || isTransactionConflict(error)) throw error;
      logger.error(`Couldn't take the data version of problem ${problem.id}`);
      throw new ServiceUnavailableException({
        error: "DATA_VERSION_UNAVAILABLE",
        message: "The problem's judging data is temporarily unavailable. Retry the request."
      });
    }
  }

  /**
   * Before a rejudge, in its transaction: keeps the submission's result in its history (the most recent
   * `RESULT_HISTORY_KEPT`) and clears it.
   */
  private async retainResult(
    manager: EntityManager,
    submission: SubmissionEntity,
    actingUserId?: number,
    submissionDetail?: SubmissionDetailEntity,
    replacedAt = new Date()
  ): Promise<void> {
    if (submissionDetail === undefined)
      submissionDetail = await manager.findOneBy(SubmissionDetailEntity, { submissionId: submission.id });
    if (submission.status !== SubmissionStatus.Pending) {
      await manager.insert(SubmissionResultHistoryEntity, {
        submissionId: submission.id,
        problemDataVersionId: submission.problemDataVersionId ?? null,
        judgeRuntimeId: submission.judgeRuntimeId ?? null,
        status: submission.status,
        score: submission.score,
        timeUsed: submission.timeUsed,
        memoryUsed: submission.memoryUsed,
        totalOccupiedTime: submission.totalOccupiedTime,
        result: submissionDetail?.result ?? null,
        replacedAt,
        replacedBy: actingUserId ?? null
      });
      const kept: { id: number }[] = await manager
        .createQueryBuilder(SubmissionResultHistoryEntity, "history")
        .select("history.id", "id")
        .where("history.submissionId = :submissionId", { submissionId: submission.id })
        .orderBy("history.id", "DESC")
        .limit(RESULT_HISTORY_KEPT)
        .getRawMany();
      await manager
        .createQueryBuilder()
        .delete()
        .from(SubmissionResultHistoryEntity)
        .where("submissionId = :submissionId", { submissionId: submission.id })
        .andWhere("id NOT IN (:...kept)", { kept: kept.map(row => row.id) })
        .execute();
    }
    if (submissionDetail && submissionDetail.result != null) {
      submissionDetail.result = null;
      await manager.save(submissionDetail);
    }
  }

  /**
   * Save the submission and job together. Publish its priority count only after commit.
   */
  async queueJudgeTask(
    submission: SubmissionEntity,
    isRejudge: boolean,
    transactionalEntityManager: EntityManager,
    retryTaskId?: string,
    content?: unknown
  ): Promise<(() => void) | undefined> {
    if (submission.taskId && submission.taskId !== retryTaskId)
      await this.judgeQueueService.cancel(submission.taskId, transactionalEntityManager, JudgeTaskType.Submission);
    submission.taskId = retryTaskId ?? uuid();
    submission.score = null;
    submission.status = SubmissionStatus.Pending;
    submission.timeUsed = null;
    submission.memoryUsed = null;
    submission.judgeRuntimeId = null;
    if (retryTaskId) {
      await transactionalEntityManager.save(submission);
      await this.judgeQueueService.retryFailedJob(transactionalEntityManager, retryTaskId);
      return undefined;
    }

    const priorityType = isRejudge
      ? JudgeTaskPriorityType.Medium
      : (await this.isLiveContestSubmission(submission, transactionalEntityManager))
        ? JudgeTaskPriorityType.LiveContest
        : JudgeTaskPriorityType.High;
    const dynamic = !isRejudge && this.configService.config.preference.serverSideOnly.dynamicTaskPriority;
    const recent = dynamic ? this.occupancy.get(submission.submitterId) : null;
    // New submissions were inserted pending earlier in this transaction. No
    // snapshot means static class and ID order, with no extra admission query.
    const pending = recent
      ? await transactionalEntityManager.countBy(SubmissionEntity, {
          status: SubmissionStatus.Pending,
          submitterId: submission.submitterId
        })
      : 0;
    const priority = makeSubmissionPriority(
      submission.id,
      pending,
      recent?.total ?? 0,
      recent?.average ?? 0,
      recent?.deviation ?? 0,
      priorityType
    );
    submission.judgePriority = priority;
    submission.judgePriorityTaskId = submission.taskId;
    await transactionalEntityManager.save(submission);
    await this.judgeQueueService.enqueue(
      submission.taskId,
      JudgeTaskType.Submission,
      priority,
      transactionalEntityManager,
      taskArchitectures(content)
    );
    const source = recent ? "snapshot" : dynamic ? "fallback" : "static";
    return () => this.admissionMetrics?.priorities.inc({ source });
  }

  /** A new submission to a contest that hasn't ended is judged before practice (see JudgeTaskPriorityType). */
  private async isLiveContestSubmission(submission: SubmissionEntity, manager: EntityManager): Promise<boolean> {
    if (!submission.contestId) return false;
    const rows: unknown[] = await manager.query(
      "SELECT 1 FROM contest WHERE id = ? AND endTime > NOW() LOCK IN SHARE MODE",
      [submission.contestId]
    );
    return rows.length > 0;
  }

  async rejudgeSubmission(submission: SubmissionEntity, actingUser?: UserEntity): Promise<void> {
    // eslint-disable-next-line @typescript-eslint/no-shadow
    await this.lockSubmission(submission, true, async (submission, problem) => {
      if (!submission) return;

      // A fake may have been applied after the caller's initial permission check.
      if (
        [SubmissionStatus.Fake, SubmissionStatus.Hacked].includes(submission.status) &&
        (!actingUser ||
          !(await this.submissionAccessService.userHasPermission(
            actingUser,
            submission,
            SubmissionPermissionType.Rejudge
          )))
      )
        throw new ForbiddenException("Restoring a fake submission requires disqualification permission");

      await this.judgeSubmission(submission, true, problem, actingUser?.id);
    });
  }

  async cancelSubmission(submission: SubmissionEntity): Promise<void> {
    // eslint-disable-next-line @typescript-eslint/no-shadow
    const canceled = await this.lockSubmission(submission, true, async submission => {
      if (!submission || !submission.taskId) return false;

      const oldSubmission = { ...submission };

      submission.taskId = null;
      submission.score = null;
      submission.status = SubmissionStatus.Canceled;
      submission.timeUsed = null;
      submission.memoryUsed = null;

      const submissionDetail = await this.getSubmissionDetail(submission);
      submissionDetail.result = null;

      let countChanges: number[] = [];
      await this.connection.transaction("READ COMMITTED", async transactionalEntityManager => {
        await this.judgeQueueService.cancel(oldSubmission.taskId, transactionalEntityManager, JudgeTaskType.Submission);
        await transactionalEntityManager.save(submission);
        await transactionalEntityManager.save(submissionDetail);
        countChanges = await this.statisticsOutboxService.record(
          transactionalEntityManager,
          oldSubmission,
          submission,
          submissionDetail.result
        );
      });
      await this.submissionStatisticsService.onSubmissionUpdated(oldSubmission, submission);
      await this.judgeGateway.notifyCancellation(oldSubmission.taskId);
      await this.statisticsOutboxService.apply(countChanges);

      return true;
    });

    if (!canceled) return;

    await this.submissionProgressService.emitSubmissionEvent(submission.id, SubmissionEventType.Canceled);
  }

  /**
   * This function updates related info, the problem must be locked for Read first, then the submission must be locked.
   */
  private async onSubmissionFinished(
    submission: SubmissionEntity,
    problem: ProblemEntity,
    progress: SubmissionFinishedProgress,
    completion?: JudgeTaskCompletion
  ): Promise<boolean> {
    const oldSubmission = { ...submission };

    const submissionDetail = await this.getSubmissionDetail(submission);
    const { result, ...fields } = this.finishedVerdict(problem.type, submission.taskId, progress, completion);
    submissionDetail.result = result;
    Object.assign(submission, fields, { taskId: null });

    let countChanges: number[] = [];
    try {
      await this.connection.transaction("READ COMMITTED", async transactionalEntityManager => {
        // Finish the judge task's job first: if the reporting judge client's lease isn't current, store nothing
        if (completion && !(await completion.confirm(transactionalEntityManager))) throw new ObsoleteResultError();
        await transactionalEntityManager.save(submission);
        await transactionalEntityManager.save(submissionDetail);
        countChanges = await this.statisticsOutboxService.record(
          transactionalEntityManager,
          oldSubmission,
          submission,
          submissionDetail.result
        );
      });
    } catch (e) {
      if (!(e instanceof ObsoleteResultError)) throw e;
      Object.assign(submission, oldSubmission);
      logger.warn(`Ignored the result of submission ${submission.id} from an obsolete judge task lease`);
      return false;
    }

    logger.log(`Submission ${submission.id} finished with status ${submission.status}`);
    await this.submissionStatisticsService.onSubmissionUpdated(oldSubmission, submission);
    await this.statisticsOutboxService.apply(countChanges);
    return true;
  }

  finishedVerdict(
    type: ProblemType,
    taskId: string,
    progress: SubmissionFinishedProgress,
    completion?: JudgeTaskCompletion
  ) {
    const result = {
      ...progress,
      completion: {
        judgedAt: new Date().toISOString(),
        judgeMachineId: completion?.judgeClientId ?? null,
        ...(completion?.scoring && { scoring: completion.scoring }),
        ...(completion?.fence != null && { fence: completion.fence }),
        taskId
      }
    };
    const { timeUsed, memoryUsed } = this.problemTypeFactoryService
      .type(type)
      .getTimeAndMemoryUsedFromFinishedSubmissionProgress(result);
    return {
      result,
      status: progress.status,
      score: progress.score,
      totalOccupiedTime: progress.totalOccupiedTime,
      judgeRuntimeId: completion?.judgeRuntimeId ?? null,
      timeUsed: timeUsed ?? null,
      memoryUsed: memoryUsed ?? null
    };
  }

  /**
   * @return `false` means the task is canceled.
   */
  async onTaskProgress(
    taskId: string,
    progress: SubmissionProgress,
    completion?: JudgeTaskCompletion,
    _manager?: EntityManager,
    attempt?: { fence: number; sequence: number }
  ): Promise<boolean> {
    const shadow = this.shadowHandler(taskId);
    if (shadow) return await shadow.progress(taskId, progress, completion);
    const submission = await this.findSubmissionByTaskId(taskId);
    if (!submission) {
      logger.warn(`Invalid task Id ${taskId} of task progress, maybe there's a too-early rejudge?`);
      return false;
    }

    const finished = progress.progressType === SubmissionProgressType.Finished;

    // Don't lock the problem if not finished since we don't modify the database.
    // eslint-disable-next-line @typescript-eslint/no-shadow
    const accepted = await this.lockSubmission(submission, finished, async (submission, problem?) => {
      if (!submission || submission.taskId !== taskId) {
        logger.warn(`Invalid task Id ${taskId} of task progress, maybe there's a too-early rejudge?`);
        return false;
      }

      // First update database, then report progress
      if (finished && !(await this.onSubmissionFinished(submission, problem, progress, completion))) return false;

      await this.submissionProgressService.emitSubmissionEvent(
        submission.id,
        SubmissionEventType.Progress,
        progress,
        attempt && { taskId, ...attempt }
      );
      return true;
    });

    if (accepted && finished) this.metricSubmissionJudgeTime.observe(progress.totalOccupiedTime / 1000);

    return accepted;
  }

  /** Only historical null pins use live data. A contest slot overlays its saved I/O and scoring policy. */
  async resolveJudgingData(submission: SubmissionEntity, problem: ProblemEntity) {
    const pin = submission.problemDataVersionId;
    const version = pin == null ? null : await this.problemDataVersionService.findById(pin, "dispatch");
    if (pin != null && (!version || version.problemId !== problem.id))
      throw new MissingJudgeDataError(
        `Pinned data version ${pin} is missing for problem ${problem.id}, submission ${submission.id}`
      );

    const base = version
      ? (version.judgeInfo as ProblemJudgeInfoTraditional)
      : ((await this.problemService.getProblemPreprocessedJudgeInfo(problem))[0] as ProblemJudgeInfoTraditional);
    const judgeInfo = submissionJudgeInfo(base, submission);
    const testData: ProblemDataVersionFile[] = version
      ? version.testData
      : await this.problemFiles.getProblemFiles(problem, ProblemFileType.TestData);
    const samples = judgeInfo?.runSamples
      ? [
          ...(version
            ? ((version.samples as ProblemSampleData) ?? [])
            : (await this.problemService.getProblemSamples(problem)).slice(
                0,
                this.configService.config.resourceLimit.problemSamplesToRun
              )),
          ...(judgeInfo.hiddenSamples || []).map(sample => ({
            inputFileUuid: testData.find(file => file.filename === sample.inputFile)?.uuid,
            outputFileUuid: testData.find(file => file.filename === sample.outputFile)?.uuid,
            hidden: true as const
          }))
        ]
      : null;
    return { problemType: (version?.problemType as ProblemType) ?? problem.type, judgeInfo, testData, samples };
  }

  /**
   * Returns `null` if the task no longer exists. Other errors are thrown, so the judge queue retries the task.
   */
  async getTaskToBeSentToJudgeByTaskId(taskId: string, priotity: number): Promise<JudgeTask<SubmissionTaskExtraInfo>> {
    const shadow = this.shadowHandler(taskId);
    if (shadow) return await shadow.prepare(taskId, priotity);
    try {
      const submission = await this.findSubmissionByTaskId(taskId);
      if (!submission) return null;

      const submissionDetail = await this.getSubmissionDetail(submission);

      const problem = await this.problemService.findProblemById(submission.problemId);
      if (!problem) {
        logger.warn(`Problem ${submission.problemId} of judge task ${taskId} no longer exists`);
        return null;
      }
      return await this.buildSubmissionTask(
        taskId,
        priotity,
        submissionDetail,
        await this.resolveJudgingData(submission, problem)
      );
    } catch (e) {
      logger.error(`Error in getTaskById("${taskId}"): ${e}`);
      throw e;
    }
  }

  async buildSubmissionTask(
    taskId: string,
    priority: number,
    submissionDetail: Pick<SubmissionDetailEntity, "content" | "fileUuid">,
    { problemType, judgeInfo, testData, samples }: Awaited<ReturnType<SubmissionJudgingService["resolveJudgingData"]>>
  ) {
    const problemTypeService = this.problemTypeFactoryService.type(problemType);

    const files = judgeTaskFiles(
      { judgeInfo, testData: Object.fromEntries(testData.map(file => [file.filename, file.uuid])) },
      { kind: "submission", problemType, content: submissionDetail.content }
    );
    const task = new JudgeTask<SubmissionTaskExtraInfo>(
      taskId,
      JudgeTaskType.Submission,
      judgeTaskPriorityTypeOf(priority),
      priority,
      {
        problemType,
        ...files,
        samples: (submissionDetail.content as { skipSamples?: boolean })?.skipSamples ? null : samples,
        submissionContent: submissionDetail.content,
        file: problemTypeService.shouldUploadAnswerFile()
          ? {
              uuid: submissionDetail.fileUuid,
              url: await this.fileService.signDownloadLink({
                uuid: submissionDetail.fileUuid,
                downloadFilename: null,
                expiresSeconds: JUDGE_FILE_DOWNLOAD_EXPIRE_TIME,
                signFor: MinioSignFor.Judge
              })
            }
          : null
      }
    );
    // The version's hashes were checked at resolution. Forward only those the task needs.
    const pinnedHashes = testData
      .filter(file => file.sha256 && files.testData[file.filename] === file.uuid)
      .map(file => [file.uuid, file.sha256]);
    if (pinnedHashes.length !== 0) task.fileHashes = Object.fromEntries(pinnedHashes);
    return task;
  }

  async listActiveTasks(): Promise<{ taskId: string; priority: number }[]> {
    const submissions = await this.submissionRepository
      .createQueryBuilder()
      .select(["id", "taskId", "judgePriority", "judgePriorityTaskId"])
      .where("taskId IS NOT NULL")
      .getRawMany<Pick<SubmissionEntity, "id" | "taskId" | "judgePriority" | "judgePriorityTaskId">>();
    const official = submissions.map(({ id, taskId, judgePriority, judgePriorityTaskId }) => ({
      taskId,
      priority:
        judgePriorityTaskId === taskId && judgePriority != null && Number.isFinite(Number(judgePriority))
          ? Number(judgePriority)
          : makeSubmissionPriority(id, 0, 0, 0, 0, JudgeTaskPriorityType.Medium)
    }));
    const shadows = await Promise.all([...(this.shadowHandlers?.values() ?? [])].map(handler => handler.active()));
    return official.concat(...shadows);
  }

  /**
   * The judge queue gave up on the submission's task: show a system error, which can be rejudged.
   */
  async onTaskFailed(taskId: string, message: string): Promise<void> {
    const shadow = this.shadowHandler(taskId);
    if (shadow) {
      await shadow.failed?.(taskId, message);
      return;
    }
    const submission = await this.findSubmissionByTaskId(taskId);
    if (!submission) return;
    // eslint-disable-next-line @typescript-eslint/no-shadow
    await this.lockSubmission(submission, true, async submission => {
      if (!submission || submission.taskId !== taskId) return;
      // A delayed failure notification can survive an explicit retry of the same batch task. The submission
      // lock orders retry and failure; a queued or leased job now belongs to the new attempt.
      if (this.connection.hasMetadata?.(JudgeJobEntity)) {
        const job = await this.connection.manager.findOne(JudgeJobEntity, { where: { taskId }, select: ["state"] });
        if (job?.state === JudgeJobState.Queued || job?.state === JudgeJobState.Leased) return;
      }
      const oldSubmission = { ...submission };
      const submissionDetail = await this.getSubmissionDetail(submission);
      const result: SubmissionFinishedProgress = {
        progressType: SubmissionProgressType.Finished,
        status: SubmissionStatus.SystemError,
        score: 0,
        totalOccupiedTime: 0,
        systemMessage: message
      };
      submissionDetail.result = {
        ...result,
        completion: { judgedAt: new Date().toISOString(), judgeMachineId: null, taskId }
      };
      submission.taskId = null;
      submission.status = SubmissionStatus.SystemError;
      submission.score = 0;
      submission.totalOccupiedTime = 0;
      submission.timeUsed = null;
      submission.memoryUsed = null;
      submission.judgeRuntimeId = null;
      let countChanges: number[] = [];
      await this.connection.transaction("READ COMMITTED", async transactionalEntityManager => {
        await transactionalEntityManager.save(submission);
        await transactionalEntityManager.save(submissionDetail);
        countChanges = await this.statisticsOutboxService.record(
          transactionalEntityManager,
          oldSubmission,
          submission,
          submissionDetail.result
        );
      });
      await this.submissionStatisticsService.onSubmissionUpdated(oldSubmission, submission);
      await this.statisticsOutboxService.apply(countChanges);
      logger.error(`Submission ${submission.id} could not be judged: ${message}`);
      await this.submissionProgressService.emitSubmissionEvent(submission.id, SubmissionEventType.Progress, result);
    });
  }

  /**
   * Lock a submission and its problem (optionally). Ensure the submission's `taskId` is not changed and its problem exists.
   */
  async lockSubmission<T>(
    submission: Pick<SubmissionEntity, "id" | "problemId">,
    lockProblem: boolean,
    callback: (submission: SubmissionEntity, problem?: ProblemEntity) => Promise<T>
  ): Promise<T> {
    if (lockProblem) {
      return await this.problemLocks.lockProblemById(submission.problemId, "Read", async problem => {
        if (!problem) return await callback(null);
        return await this.lockService.lock(`Submission_${submission.id}`, async () => {
          // Publication and copying take the opposing problem lock. Only hand a
          // writer the physical row if it represents the currently visible grade.
          const row = await this.findSubmissionById(submission.id);
          if (row?.contestId) await requireMaterialized(this.submissionRepository.manager, row.contestId, row.id);
          return await callback(row, problem);
        });
      });
    }
    return await this.lockService.lock(
      `Submission_${submission.id}`,
      async () => await callback(await this.findSubmissionById(submission.id))
    );
  }
}
