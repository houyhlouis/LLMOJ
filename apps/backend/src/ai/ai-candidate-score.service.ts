import { Injectable, OnModuleInit } from "@nestjs/common";
import { InjectDataSource } from "@nestjs/typeorm";

import { DataSource, EntityManager, In, IsNull, Not } from "typeorm";

import { JudgeTaskType, SubmissionProgressType, SubmissionStatus } from "@libreoj/judge-protocol";

import { AiCandidateScoreEntity, AiManifestFileEntity, AiTestdataManifestEntity } from "./ai-testdata-manifest.entity";
import { AiJobEntity } from "./ai.entity";
import { AiArtifactPublisher } from "./ai-artifact-publisher.service";
import { AiJobCoordinator } from "./ai-job-coordinator.service";
import { manifestLayout, publicationBase } from "./ai-testdata-plan";
import { AiError } from "./ai.types";

import { ConfigService } from "../config/config.service";
import { ProblemEntity } from "../problem/problem.entity";
import { ProblemFileEntity, ProblemFileType } from "../problem/problem-file.entity";
import { ProblemTypeFactoryService } from "../problem-type/problem-type-factory.service";
import type { ProblemJudgeInfoTraditional } from "../problem-type/types/traditional/problem-judge-info.interface";
import { UserEntity } from "../user/user.entity";
import { JudgeQueueService, JudgeTaskPriorityType } from "../judge/judge-queue.service";
import { JudgeTaskCompletion } from "../judge/judge-task-service.interface";
import { ShadowSubmissionHandler, shadowTaskId } from "../submission/shadow-submission";
import { SubmissionJudgingService, submissionJudgeInfo } from "../submission/submission-judging.service";
import { SubmissionAccessService, SubmissionPermissionType } from "../submission/submission-access.service";
import { SubmissionEntity } from "../submission/submission.entity";
import { SubmissionDetailEntity } from "../submission/submission-detail.entity";
import { SubmissionProgress } from "../submission/submission-progress.interface";

const PREFIX = "a1ca5e01";
const priority = JudgeTaskPriorityType.Lowest;
const excluded = [SubmissionStatus.Pending, SubmissionStatus.Fake, SubmissionStatus.Hacked, SubmissionStatus.Canceled];
const enabled = () => process.env.LLMOJ_AI_TESTDATA_MANIFEST !== "0";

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

  async enqueue(
    manager: EntityManager,
    job: AiJobEntity,
    user: UserEntity,
    problem: ProblemEntity,
    manifestId: string
  ) {
    const selected = job.input.candidateSubmissionIds;
    if (selected && !selected.length) return;
    const submissions = await manager.find(SubmissionEntity, {
      where: {
        problemId: problem.id,
        taskId: IsNull(),
        status: Not(In(excluded)),
        score: Not(IsNull()),
        ...(selected ? { id: In(selected) } : { contestId: IsNull() })
      },
      order: { id: "DESC" },
      take: selected?.length ?? 5
    });
    for (const s of submissions) {
      // eslint-disable-next-line no-await-in-loop -- Authorize every selection for full raw submission access, including contest feedback rules.
      if (!(await this.access.userHasPermission(user, s, SubmissionPermissionType.View, problem))) continue;
      const taskId = shadowTaskId(PREFIX);
      // eslint-disable-next-line no-await-in-loop -- The private receipt and its durable queue entry commit together.
      await manager.insert(AiCandidateScoreEntity, {
        manifestId,
        submissionId: s.id,
        taskId,
        before: { status: s.status, score: s.score },
        after: null,
        active: true
      });
      // eslint-disable-next-line no-await-in-loop -- One queue entry per receipt.
      await this.queue.enqueue(taskId, JudgeTaskType.Submission, priority, manager);
    }
  }

  async visible(manager: EntityManager, manifestId: string, user: UserEntity, problem: ProblemEntity) {
    const scores = await manager.find(AiCandidateScoreEntity, {
      where: { manifestId, after: Not(IsNull()) },
      order: { submissionId: "ASC" }
    });
    const rows: Pick<AiCandidateScoreEntity, "submissionId" | "before" | "after">[] = [];
    let inspected = 0;
    for (const score of scores) {
      // eslint-disable-next-line no-await-in-loop -- Recheck current submission access, including team membership.
      const submission = await manager.findOneBy(SubmissionEntity, {
        id: score.submissionId,
        problemId: problem.id
      });
      if (
        !submission ||
        submission.status !== score.before.status ||
        submission.score !== score.before.score ||
        // eslint-disable-next-line no-await-in-loop -- A revoked grant suppresses even the aggregate counts.
        !(await this.access.userHasPermission(user, submission, SubmissionPermissionType.View, problem))
      )
        continue;
      inspected++;
      if (score.before.status !== score.after.status || score.before.score !== score.after.score)
        rows.push({ submissionId: submission.id, before: score.before, after: score.after });
    }
    return { inspected, changed: rows.length, rows };
  }

  async active() {
    if (!enabled()) return [];
    return (await this.db.manager.find(AiCandidateScoreEntity, { where: { active: true }, select: ["taskId"] })).map(
      ({ taskId }) => ({ taskId, priority })
    );
  }
  async failed(taskId: string) {
    if (enabled()) await this.db.manager.update(AiCandidateScoreEntity, { taskId, active: true }, { active: false });
  }
  async cancel(manager: EntityManager, taskId: string) {
    // Completion also takes the comparison row before the job.
    const { affected } = await manager.update(AiCandidateScoreEntity, { taskId, active: true }, { active: false });
    if (affected) await this.queue.cancel(taskId, manager, JudgeTaskType.Submission);
  }
  async prepare(taskId: string, taskPriority: number) {
    if (!enabled()) return null;
    return await this.db.transaction("REPEATABLE READ", async manager => {
      const score = await manager.findOneBy(AiCandidateScoreEntity, { taskId, active: true });
      if (!score) return null;
      const manifest = await manager.findOneBy(AiTestdataManifestEntity, {
        id: score.manifestId,
        state: "pending"
      });
      if (!manifest || +manifest.expiresAt <= Date.now()) {
        await this.cancel(manager, taskId);
        return null;
      }
      const job = await manager.findOneBy(AiJobEntity, { id: manifest.jobId });
      const user = job && (await manager.findOneBy(UserEntity, { id: job.ownerId }));
      const problem = await manager.findOneBy(ProblemEntity, { id: manifest.problemId });
      const submission = await manager.findOneBy(SubmissionEntity, {
        id: score.submissionId,
        problemId: manifest.problemId
      });
      if (
        !job ||
        !user ||
        !problem ||
        !submission ||
        submission.status !== score.before.status ||
        submission.score !== score.before.score ||
        !(await this.access.userHasPermission(user, submission, SubmissionPermissionType.View, problem))
      ) {
        await this.cancel(manager, taskId);
        return null;
      }
      try {
        await this.coordinator.assertEvidenceAccess(user, job);
      } catch (e) {
        if (!(e instanceof AiError)) throw e;
        await this.cancel(manager, taskId);
        return null;
      }
      const snapshot = await this.publisher.snapshot(problem, manager);
      const prior = await manager.findBy(ProblemFileEntity, { problemId: problem.id });
      if (publicationBase(snapshot, prior, problem) !== manifest.base) {
        await this.cancel(manager, taskId);
        return null;
      }
      const entries = await manager.findBy(AiManifestFileEntity, { manifestId: manifest.id });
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
      const detail = await manager.findOneBy(SubmissionDetailEntity, { submissionId: submission.id });
      if (!detail) {
        await this.cancel(manager, taskId);
        return null;
      }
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
    return await this.db.transaction("READ COMMITTED", async manager => {
      const row = await manager.findOne(AiCandidateScoreEntity, {
        where: { taskId, active: true },
        lock: { mode: "pessimistic_write" }
      });
      if (!row || !(await completion.confirm(manager))) return false;
      await manager.update(AiCandidateScoreEntity, taskId, {
        active: false,
        after: { status: progress.status, score: progress.score }
      });
      return true;
    });
  }
}
