import { Injectable, OnModuleInit } from "@nestjs/common";
import { InjectDataSource } from "@nestjs/typeorm";

import { DataSource, EntityManager, In, IsNull, Not } from "typeorm";

import { JudgeTaskType, SubmissionProgressType } from "@libreoj/judge-protocol";

import {
  AiCandidateScoreEntity,
  AiManifestFileEntity,
  AiTestdataManifestEntity,
  ComparisonRequest
} from "./ai-testdata-manifest.entity";
import {
  comparable,
  comparisonRequests,
  comparisonSummary,
  submissionDigest,
  usableGrade
} from "./ai-candidate-comparisons";
import { AiJobEntity } from "./ai.entity";
import { AiArtifactPublisher } from "./ai-artifact-publisher.service";
import { AiJobCoordinator } from "./ai-job-coordinator.service";
import { compatibleLegacyJudging, manifestLayout, matchesPublicationBase } from "./ai-testdata-plan";
import { AiError } from "./ai.types";

import { type AfterCommit, transactionWithRetry } from "../database/transaction-retry";
import { ConfigService } from "../config/config.service";
import { ProblemEntity } from "../problem/problem.entity";
import { ProblemFileEntity, ProblemFileType } from "../problem/problem-file.entity";
import { ProblemTypeFactoryService } from "../problem-type/problem-type-factory.service";
import type { ProblemJudgeInfoTraditional } from "../problem-type/types/traditional/problem-judge-info.interface";
import { UserEntity } from "../user/user.entity";
import { JudgeQueueService, JudgeTaskPriorityType } from "../judge/judge-queue.service";
import { JudgeJobEntity, JudgeJobState } from "../judge/judge-job.entity";
import { JudgeTaskCompletion } from "../judge/judge-task-service.interface";
import { ShadowSubmissionHandler, shadowTaskId } from "../submission/shadow-submission";
import { SubmissionJudgingService, submissionJudgeInfo } from "../submission/submission-judging.service";
import { SubmissionAccessService, SubmissionPermissionType } from "../submission/submission-access.service";
import { SubmissionEntity } from "../submission/submission.entity";
import { SubmissionDetailEntity } from "../submission/submission-detail.entity";
import { SubmissionProgress } from "../submission/submission-progress.interface";

const PREFIX = "a1ca5e01";
const priority = JudgeTaskPriorityType.Lowest;
const enabled = () => process.env.LLMOJ_AI_TESTDATA_MANIFEST !== "0";

type Subject = { submission: SubmissionEntity; detail: SubmissionDetailEntity } | "revoked" | "failed";
type Task = { manifest: AiTestdataManifestEntity; problem: ProblemEntity; subject: Subject };

@Injectable()
export class AiCandidateScoreService implements ShadowSubmissionHandler, OnModuleInit {
  constructor(
    @InjectDataSource() private readonly db: DataSource,
    private readonly judging: SubmissionJudgingService,
    private readonly queue: JudgeQueueService,
    private readonly access: SubmissionAccessService,
    private readonly publisher: AiArtifactPublisher,
    private readonly coordinator: AiJobCoordinator,
    private readonly types: ProblemTypeFactoryService,
    private readonly config: ConfigService
  ) {}
  onModuleInit() {
    this.judging.registerShadowHandler(PREFIX, this);
  }

  wake() {
    this.queue.notifyJobsAvailable();
  }

  private canView(manager: EntityManager, user: UserEntity, s: SubmissionEntity, problem: ProblemEntity) {
    return this.access.userHasPermission(user, s, SubmissionPermissionType.View, problem, undefined, manager);
  }

  async enqueue(
    manager: EntityManager,
    job: AiJobEntity,
    user: UserEntity,
    problem: ProblemEntity,
    manifestId: string
  ): Promise<ComparisonRequest[]> {
    const selected = job.input.candidateSubmissionIds;
    if (selected && !selected.length) return [];
    const submissions = await manager.find(SubmissionEntity, {
      where: {
        problemId: problem.id,
        taskId: IsNull(),
        status: In(comparable),
        score: Not(IsNull()),
        ...(selected ? { id: In(selected) } : { contestId: IsNull() })
      },
      order: { id: "DESC" },
      take: selected?.length ?? 5
    });
    const admitted = new Map<number, ComparisonRequest>();
    // The selection, admission proofs, tasks and pending transition all share the manifest transaction.
    /* eslint-disable no-await-in-loop */
    for (const s of submissions) {
      if (!usableGrade(s) || !(await this.canView(manager, user, s, problem))) continue;
      const detail = await manager.findOneBy(SubmissionDetailEntity, { submissionId: s.id });
      if (!detail) continue;
      const taskId = shadowTaskId(PREFIX);
      await manager.insert(AiCandidateScoreEntity, {
        manifestId,
        submissionId: s.id,
        taskId,
        before: { status: s.status, score: s.score },
        after: null,
        active: true
      });
      await this.queue.enqueue(taskId, JudgeTaskType.Submission, priority, manager);
      admitted.set(s.id, {
        caseOrigin: "shadow",
        submissionId: s.id,
        taskId,
        submissionDigest: submissionDigest(s, detail)
      });
    }
    /* eslint-enable no-await-in-loop */
    return selected
      ? selected.map(submissionId => admitted.get(submissionId) ?? { submissionId, taskId: null })
      : [...admitted.values()];
  }

  private async subject(
    manager: EntityManager,
    score: AiCandidateScoreEntity,
    request: ComparisonRequest,
    user: UserEntity,
    problem: ProblemEntity
  ): Promise<Subject> {
    const submission = await manager.findOneBy(SubmissionEntity, { id: score.submissionId, problemId: problem.id });
    if (!submission || !(await this.canView(manager, user, submission, problem))) return "revoked";
    if (submission.taskId || submission.status !== score.before.status || submission.score !== score.before.score)
      return "failed";
    const detail = await manager.findOneBy(SubmissionDetailEntity, { submissionId: score.submissionId });
    if (!detail || (request?.submissionDigest && request.submissionDigest !== submissionDigest(submission, detail)))
      return "failed";
    return { submission, detail };
  }

  /** Called inside the serializable decision transaction, including for a read of the candidate. */
  async review(
    manager: EntityManager,
    manifest: AiTestdataManifestEntity,
    job: AiJobEntity,
    user: UserEntity,
    problem: ProblemEntity,
    manage: boolean
  ) {
    const scores = await manager.find(AiCandidateScoreEntity, {
      where: { manifestId: manifest.id },
      order: { taskId: "ASC" }
    });
    const plan = comparisonRequests(manifest, job.input.candidateSubmissionIds, scores);
    // Visit task IDs in the same order as retirement. A terminal queue row can outlive a lost failure callback.
    /* eslint-disable no-await-in-loop */
    for (const request of plan.requests) {
      if (request.taskId && !scores.some(score => score.taskId === request.taskId))
        await this.queue.cancel(request.taskId, manager, JudgeTaskType.Submission);
    }
    for (const score of scores) {
      if (score.after?.outcome === "revoked") continue;
      const request = plan.requests.find(r => r.taskId === score.taskId && r.submissionId === score.submissionId);
      const subject = await this.subject(manager, score, request, user, problem);
      if (typeof subject === "string") {
        if (score.after?.outcome !== subject || score.active) await this.stop(manager, score, subject);
      } else if (score.active) {
        const queued = await manager.findOneBy(JudgeJobEntity, { taskId: score.taskId });
        if (
          manifest.state !== "pending" ||
          (queued?.state !== JudgeJobState.Queued && queued?.state !== JudgeJobState.Leased)
        )
          await this.stop(manager, score, "failed");
      }
    }
    /* eslint-enable no-await-in-loop */
    return comparisonSummary(manifest, plan, scores, manage);
  }

  async active() {
    if (!enabled()) return [];
    return (await this.db.manager.find(AiCandidateScoreEntity, { where: { active: true }, select: ["taskId"] })).map(
      ({ taskId }) => ({ taskId, priority })
    );
  }
  async failed(taskId: string) {
    if (enabled())
      await this.db.manager.update(
        AiCandidateScoreEntity,
        { taskId, active: true },
        {
          active: false,
          after: { outcome: "failed" }
        }
      );
  }

  private async stop(manager: EntityManager, score: AiCandidateScoreEntity, outcome: "failed" | "revoked") {
    const { active } = score;
    score.active = false;
    score.after = { outcome };
    await manager.update(AiCandidateScoreEntity, score.taskId, { active: false, after: score.after });
    if (active) await this.queue.cancel(score.taskId, manager, JudgeTaskType.Submission);
  }

  async cancel(manager: EntityManager, taskId: string) {
    const score = await manager.findOne(AiCandidateScoreEntity, {
      where: { taskId, active: true },
      lock: { mode: "pessimistic_write" }
    });
    if (score) await this.stop(manager, score, "failed");
  }

  private async withTask<T>(
    taskId: string,
    work: (manager: EntityManager, score: AiCandidateScoreEntity, task: Task, afterCommit: AfterCommit) => Promise<T>
  ) {
    // Look up lock keys only. Re-read the owners and receipt in publication order before taking the queue fence.
    const hint = await this.db.manager.findOneBy(AiCandidateScoreEntity, { taskId, active: true });
    if (!hint) return null;
    const owner = await this.db.manager.findOne(AiTestdataManifestEntity, {
      where: { id: hint.manifestId },
      select: ["jobId", "problemId"]
    });
    if (!owner) return null;
    return await transactionWithRetry(this.db, "SERIALIZABLE", async (manager, afterCommit) => {
      const problem = await manager.findOneBy(ProblemEntity, { id: owner.problemId });
      const job = await manager.findOne(AiJobEntity, {
        where: { id: owner.jobId },
        select: ["id", "ownerId", "problemId", "status"]
      });
      const manifest = await manager.findOneBy(AiTestdataManifestEntity, {
        id: hint.manifestId,
        jobId: owner.jobId,
        problemId: owner.problemId,
        state: "pending"
      });
      const score = await manager.findOne(AiCandidateScoreEntity, {
        where: { taskId, active: true, manifestId: hint.manifestId },
        lock: { mode: "pessimistic_write" }
      });
      if (!score) return null;
      const task = (subject: Subject) => work(manager, score, { manifest, problem, subject }, afterCommit);
      if (!manifest || +manifest.expiresAt <= Date.now() || job?.status === "cancelled") return await task("failed");
      const user = job && (await manager.findOneBy(UserEntity, { id: job.ownerId }));
      try {
        await this.coordinator.assertCandidateAccess(user, job, problem, manager);
      } catch (error) {
        if (!(error instanceof AiError)) throw error;
        return await task("revoked");
      }
      const plan = manifest.evidence.comparisons;
      const request = plan?.requests.find(r => r.taskId === taskId && r.submissionId === score.submissionId);
      if (plan && !request?.submissionDigest) return await task("failed");
      return await task(await this.subject(manager, score, request, user, problem));
    });
  }

  async prepare(taskId: string, taskPriority: number) {
    if (!enabled()) return null;
    return await this.withTask(taskId, async (manager, score, { manifest, problem, subject }) => {
      if (typeof subject === "string") {
        await this.stop(manager, score, subject);
        return null;
      }
      const { submission, detail } = subject;
      const snapshot = await this.publisher.snapshot(problem, manager);
      const prior = await manager.findBy(ProblemFileEntity, { problemId: problem.id });
      if (!matchesPublicationBase(manifest, snapshot, prior, problem)) {
        await this.stop(manager, score, "failed");
        return null;
      }
      const entries = await manager.findBy(AiManifestFileEntity, { manifestId: manifest.id });
      if (!compatibleLegacyJudging(manifest, snapshot, entries)) {
        await this.stop(manager, score, "failed");
        return null;
      }
      const { proposed } = await manifestLayout(manager, problem, prior, entries, manifest.judgeInfo);
      const testData = proposed.filter(f => f.type === ProblemFileType.TestData);
      const preprocessed = this.types
        .type(problem.type)
        .preprocessJudgeInfo(manifest.judgeInfo, testData) as ProblemJudgeInfoTraditional;
      const judgeInfo = submissionJudgeInfo(preprocessed, submission);
      const samples = judgeInfo.runSamples
        ? [
            ...snapshot.samples.slice(0, this.config.config.resourceLimit.problemSamplesToRun),
            ...(judgeInfo.hiddenSamples || []).map(s => ({
              inputFileUuid: testData.find(f => f.filename === s.inputFile)?.uuid,
              outputFileUuid: testData.find(f => f.filename === s.outputFile)?.uuid,
              hidden: true as const
            }))
          ]
        : null;
      return await this.judging.buildSubmissionTask(taskId, taskPriority, detail, {
        problemType: problem.type,
        judgeInfo,
        testData,
        samples
      });
    });
  }

  async progress(taskId: string, progress: SubmissionProgress, completion?: JudgeTaskCompletion) {
    if (!enabled()) return false;
    if (progress.progressType !== SubmissionProgressType.Finished)
      return await this.db.manager.existsBy(AiCandidateScoreEntity, { taskId, active: true });
    if (!completion) return false;
    return !!(await this.withTask(taskId, async (manager, score, { subject }, afterCommit) => {
      if (!(await completion.confirm(manager, afterCommit))) return false;
      await manager.update(AiCandidateScoreEntity, score.taskId, {
        active: false,
        after:
          typeof subject === "string"
            ? { outcome: subject }
            : usableGrade(progress)
              ? { outcome: "completed", status: progress.status, score: progress.score }
              : { outcome: "failed" }
      });
      return true;
    }));
  }
}
