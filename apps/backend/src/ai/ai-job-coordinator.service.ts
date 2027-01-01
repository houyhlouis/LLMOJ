import { randomUUID, randomInt } from "crypto";

import {
  Inject as AuditInject,
  Optional as AuditOptional,
  Injectable,
  Inject,
  OnModuleInit,
  OnModuleDestroy
} from "@nestjs/common";
import { InjectDataSource, InjectRepository } from "@nestjs/typeorm";

import { DataSource, EntityManager, In, LessThanOrEqual, MoreThan, Raw, Repository } from "typeorm";

import type { AiAction } from "./ai.entity";

import { traceWriter } from "./observability/writer";
import { withJobEvents, sweepEvents } from "./observability/events";
import { measure, milestone, currentSpan, wallWait, logicalId } from "./observability/trace";
import { importRoute, registerImportMetrics } from "./observability/imports";
import { registerAuthoringMetrics } from "./observability/authoring";
import { recordQueueWait } from "./ai-job-metrics";
import { currentModelDispatch } from "./ai-model-dispatch";
import { EMPTY_HEAD, lockJob, lockRun } from "./operation/job-lock";
import { workflowSettingsDigest } from "./graph/admission";
import { renewAttempt, attemptSeconds } from "./configuration/budget";
import { confirmRoute } from "./rollout/policy";
import { aiSite } from "./configuration/site";
import { newJobSettings, checkElapsed, recheckControls, runWithJob } from "./configuration/job";
import { compactState, shortProgress } from "./graph/state";
import { currentNode } from "./graph/context";
import { retireArchive } from "./ai-import-material";
import { AiJobLifecycle, lockReservationOwner } from "./events/lifecycle";
import { progressChange, progressDue, type Counter } from "./events/phase";
import type { AiStopWorker } from "./events/stopping";
import type { RetryRequest } from "./v2/views";
import { lockLease } from "./operation/lease";
import { AiOperationEntity } from "./operation/operation.entity";
import type { Task } from "./v2/contracts";
import { scopeDigest } from "./ai-import-goals";
import { importOrigin, requireEnabledJudge } from "./ai-url-material";
import type { StructuredImport } from "./ai-import-extraction";
import { aiJobFeatures } from "./ai-job-options";
import { checkLiveBinding } from "./ai-source-safety";
import { searchSessions } from "./ai-search-session";
import { compileAiTask } from "./ai-task-definition";
import { retainedCorrections } from "./ai-authoring-validation";
import { retainedFieldRepair } from "./ai-plan-schema";
import { tallyWorkflowRequest } from "./ai-workflow-state";
import { advanceStage, projectJob, stageKind, queueStage, syncWorkflowTimeline } from "./ai-job-view";

import { AiJobActionEntity, AI_JOB_ACTION_TTL } from "./ai-job-action.entity";
import { AiJobEntity, AiJobStatus } from "./ai.entity";
import { AiError } from "./ai.types";
import { isAllowedPrivateHost } from "./ai-provider";
import { StartAiJobDto } from "./ai.dto";
import { importSourceCandidates } from "./ai-source-search";
import { needsReview, sameSelection } from "./ai-candidate-comparisons";

import { AiResponseCheckpointEntity } from "./ai-usage.entity";

import { AiUsageService } from "./ai-usage.service";
import { AiAdmissionService } from "./ai-admission.service";
import { AiConfigurationService } from "./ai-configuration.service";

import { withAiRuntime, aiWorkerLockName, AiUsageRecord, databaseConflictCode } from "./ai-runtime";
import { purposeOfStep, tallyUsage } from "./ai-session";

import { afterPrimary } from "../database/primary-key";

import { refreshRequestAccess } from "../access/access-transaction";
import { beginCreate, CREATE_RECEIPT_AGE } from "../common/create-operation";
import { UserEntity } from "../user/user.entity";
import { UserPrivilegeService, UserPrivilegeType } from "../user/user-privilege.service";
import { AiPolicy, AiPolicyService, DEFAULT_AI_POLICY } from "../settings/ai-policy.service";
import { AiEndpointPolicyService, aiEndpointRefusal } from "../settings/ai-endpoint-policy.service";
import { ProblemService } from "../problem/problem.service";
import { ProblemAccessService, ProblemPermissionType } from "../problem/problem-access.service";
import { lockProblemRow } from "../problem/problem-row-lock";
import { ProblemEntity } from "../problem/problem.entity";
import { isTransactionConflict, retryTransaction, transactionWithRetry } from "../database/transaction-retry";
import { logger } from "../logger";
import { MetricsService, sharedReading } from "../metrics/metrics.service";

import { AuditService, AuditLogObjectType } from "../audit/audit.service";

/** Runs a job's steps; the workflow service registers itself. */
export interface AiWorkflowRunner {
  problemSnapshot(
    problem: ProblemEntity,
    manager?: EntityManager
  ): Promise<{ statementRevision: string; judgeInfo?: unknown }>;
  canDiscuss(owner: UserEntity, manager?: EntityManager): Promise<boolean>;
  execute(job: AiJobEntity): Promise<void>;
  beforeGeneration(job: AiJobEntity): Promise<void>;
  prepareSources(job: AiJobEntity): Promise<(manager: EntityManager, current: AiJobEntity) => Promise<void>>;
  admission(
    manager: EntityManager,
    problem: ProblemEntity,
    ownerId: number,
    jobId: string,
    input: AiJobEntity["input"],
    action: AiAction,
    config: import("./ai.types").AiConfiguration,
    limits: AiPolicy
  ): Promise<{ task: Task; roots: import("./artifact/artifact-store").AiArtifactStore; digest: string }>;
  discardAdmission(uuids: string[]): Promise<unknown>;
}

/**
 * Runs AI jobs: claims queued jobs under the database lock, within each owner's and the site's limits, and gives
 * each run a token. Every step of a run rechecks that the run still holds its job and that the owner still has the
 * permissions the job needs (`assertJob`), and saves its progress under the same token (`checkpoint`). Cancelled jobs
 * stop at once; paused jobs return to the queue; failures are recorded without replacing what a step committed.
 */
@Injectable()
export class AiJobCoordinator implements OnModuleInit, OnModuleDestroy {
  @AuditOptional() @AuditInject(AuditService) private readonly aiAudit?: AuditService;

  @Inject(AiUsageService) private readonly usage: AiUsageService;

  @Inject(AiAdmissionService) private readonly admission: AiAdmissionService;

  @Inject(AiPolicyService) private readonly policies: AiPolicyService;

  @AuditOptional() @Inject(AiEndpointPolicyService) private readonly endpointPolicies?: AiEndpointPolicyService;

  @AuditOptional() @Inject(MetricsService) private readonly metricsService: MetricsService;

  @Inject(AiJobLifecycle) private readonly lifecycle: AiJobLifecycle;

  private stops: AiStopWorker;

  private reports = new WeakMap<AiJobEntity, { at: number; change: Counter; step: string }>();

  async reviewDecision(manager: EntityManager, job: AiJobEntity, installed: boolean) {
    await this.lifecycle?.decision(manager, job, installed);
  }

  registerStops(worker: AiStopWorker) {
    this.stops = worker;
  }

  observeImportPreview?: ReturnType<typeof registerImportMetrics>;
  private metricWorkerErrors: { inc(labels: { stage: string }): void };

  private workerErrorLoggedAt = -Infinity;

  private timer: ReturnType<typeof setInterval>;

  private traceTimer: ReturnType<typeof setInterval>;

  private busy = false;

  private stopped = false;

  private activeRuns = new Map<string, AbortController>();

  private workflow: AiWorkflowRunner;

  constructor(
    @InjectDataSource() private readonly db: DataSource,
    @InjectRepository(AiJobEntity) private readonly jobs: Repository<AiJobEntity>,
    private readonly privileges: UserPrivilegeService,
    private readonly problems: ProblemService,
    private readonly problemAccess: ProblemAccessService,
    private readonly configuration: AiConfigurationService
  ) {}

  registerWorkflow(workflow: AiWorkflowRunner) {
    this.workflow = workflow;
  }

  async onModuleInit() {
    await this.configuration.loadKey();
    this.registerMetrics();
    // Deployment has one backend process; a DB advisory lock also protects future clustered workers.
    this.timer = setInterval(() => {
      this.work().catch(e => this.workerFailed("worker", e));
    }, 2000);
    this.timer.unref();
    this.traceTimer = setInterval(() => {
      searchSessions.expire().catch(() => logger.warn("Search session cleanup deferred"));
      sweepEvents(this.db).catch(() => logger.warn("Job event expiry deferred"));
    }, 60000);
    this.traceTimer.unref();
  }

  async onModuleDestroy() {
    this.stopped = true;
    clearInterval(this.timer);
    clearInterval(this.traceTimer);
    await searchSessions.close();
    await traceWriter.shutdown();
  }

  /** Looks for queued jobs now, without waiting for the next poll. */
  wake() {
    this.work().catch(e => this.workerFailed("worker", e));
  }

  // Finishing the creation receipt and reading progress do not edit the new problem.
  // Attachments, packages and all follow-up actions still require Modify.
  private async checkImportProgress(
    owner: UserEntity,
    job: Pick<AiJobEntity, "id" | "ownerId" | "problemId"> & Partial<Pick<AiJobEntity, "input" | "state">>,
    manager?: EntityManager
  ) {
    const draft = manager
      ? await manager.findOneBy(ProblemEntity, { id: job.problemId })
      : await this.problems.findProblemById(job.problemId);
    if (!draft) throw new AiError("NO_SUCH_PROBLEM");
    if (await this.problemAccess.userHasPermission(owner, draft, ProblemPermissionType.Modify, undefined, manager))
      return "authorized" as const;
    if (owner.id !== job.ownerId || draft.ownerId !== owner.id) throw new AiError("PERMISSION_DENIED");
    const { input } = job;
    // Conditional reads have only the job head. Do not hydrate the private input for them.
    const ordinary = input
      ? input.authoring === 1 &&
        input.workflow === "draft_only" &&
        !input.packageImport &&
        !input.nativeStatement &&
        !input.attachmentToken &&
        !input.attachmentArchive &&
        !job.state?.attachmentInstalled
      : await this.db.manager
          .createQueryBuilder(AiJobEntity, "j")
          .where({ id: job.id, ownerId: owner.id, problemId: draft.id, action: "import" })
          .andWhere("JSON_VALUE(j.input,'$.authoring') = 1 AND JSON_VALUE(j.input,'$.workflow') = 'draft_only'")
          .andWhere("COALESCE(CAST(JSON_VALUE(j.input,'$.packageImport') AS CHAR),'false') IN ('false','0')")
          .andWhere("JSON_VALUE(j.input,'$.nativeStatement.problemType') IS NULL")
          .andWhere(
            "JSON_VALUE(j.input,'$.attachmentToken') IS NULL AND JSON_VALUE(j.input,'$.attachmentArchive') IS NULL"
          )
          .andWhere("JSON_VALUE(j.state,'$.attachmentInstalled') IS NULL")
          .getExists();
    if (!ordinary) throw new AiError("PERMISSION_DENIED");
    await this.scope(owner, "import", { workflow: "draft_only" }, manager);
    return "progressOnly" as const;
  }

  private async originalJob(manager: EntityManager, owner: UserEntity, id: string, input: StartAiJobDto) {
    const job = await manager.getRepository(AiJobEntity).findOneBy({ id, ownerId: owner.id });
    if (!job) throw new AiError("NO_SUCH_JOB");
    if (input.action === "import" && !input.problemId && job.action === "import") {
      // The workflow can have attached the draft since the original response was lost.
      if (job.problemId) await this.checkImportProgress(owner, job, manager);
    } else if (job.problemId !== (input.problemId || null)) throw new AiError("NO_SUCH_JOB");
    return job;
  }

  /** Check a committed import before reopening temporary attachments which may already have expired. */
  async existingImport(user: UserEntity, input: StartAiJobDto) {
    if (input.action !== "import" || input.problemId || !input.operationId) return null;
    return await transactionWithRetry(this.db, "READ COMMITTED", async manager => {
      const operation = await beginCreate(manager, user, "ai", input);
      return operation?.recordId ? await this.originalJob(manager, operation.actor, operation.recordId, input) : null;
    });
  }

  async checkNewJobCapacity(ownerId: number, testdata: boolean, manifest = aiSite().manifest, repository = this.jobs) {
    if ((await repository.countBy({ ownerId, status: In(["queued", "running"]) })) >= 100)
      throw new AiError("TOO_MANY_ACTIVE_JOBS");
    if (!manifest && testdata) throw new AiError("AI_MANIFEST_DISABLED");
  }

  /**
   * Queues a job for the user. A problem has at most one active job: the user's own job with the same action is
   * returned instead of a new one. A user has at most 100 active jobs.
   */
  async enqueue(
    user: UserEntity,
    input: StartAiJobDto & StructuredImport,
    selection = input.attachmentSelection,
    request: StartAiJobDto = input,
    archive?: Awaited<ReturnType<typeof import("./ai-attachment-review").sealAttachment>>,
    hold?: Awaited<ReturnType<import("../file/file.service").FileService["holdAiUpload"]>>
  ): Promise<AiJobEntity> {
    if (input.action === "solve" || input.action === "verify") throw new AiError("UNSUPPORTED_AI_TASK_CONTRACT");
    const review = needsReview(input, aiSite().preview);
    const task = compileAiTask(input.action, input);

    const cleanup: string[] = [];
    const id = randomUUID();
    let settings: AiJobEntity["input"]["settings"];
    let pending: Awaited<ReturnType<AiWorkflowRunner["admission"]>>;
    const create = () =>
      this.db.transaction("READ COMMITTED", async manager => {
        const problem = input.problemId ? await lockProblemRow(manager, input.problemId, "pessimistic_write") : null;
        if (input.problemId && !problem) throw new AiError("NO_SUCH_PROBLEM");
        // The create receipt is authoritative, including aliases coalesced onto an active job.
        // Lock an old projection before the owner in case the receipt expired and its key is reusable.
        const projected =
          input.operationId &&
          (await manager.getRepository(AiJobEntity).findOne({
            select: ["id", "createdAt"],
            where: { ownerId: user.id, clientOperationId: input.operationId.toLowerCase() },
            lock: { mode: "pessimistic_write" }
          }));
        const operation = await beginCreate(manager, user, "ai", request);
        const owner =
          operation?.actor ??
          (await manager.findOne(UserEntity, {
            where: { id: user.id },
            lock: { mode: "pessimistic_write" }
          }));
        if (
          !owner ||
          (problem &&
            !(await this.problemAccess.userHasPermission(
              owner,
              problem,
              ProblemPermissionType.Modify,
              undefined,
              manager
            )))
        )
          throw new AiError("PERMISSION_DENIED");
        if (operation?.recordId) return await this.originalJob(manager, owner, operation.recordId, input);
        // An earlier solution admission may have only the job projection, without a site receipt.
        if (projected && +projected.createdAt > Date.now() - CREATE_RECEIPT_AGE)
          throw new AiError("AI_OPERATION_CONFLICT");
        const config = await this.configuration.config(owner.id, manager, true);
        const confirmedSettings = workflowSettingsDigest(config);
        const limits = await this.policy(manager);
        if (input.urlMaterial) {
          requireEnabledJudge(input.urlMaterial.judge);
          if (limits.paused) throw new AiError("AI_PAUSED");
        }
        settings ??= await newJobSettings(
          manager,
          owner,
          input.action,
          problem?.type ?? input.problemType,
          limits,
          task.testdata,
          config.workflowLimits
        );
        const { engine } = settings;
        if (
          pending &&
          (settings.work === "protocol") !==
            !!(task.testdata && (problem?.type ?? input.problemType ?? "Traditional") !== "Traditional")
        )
          throw new AiError("AI_SCOPE_CHANGED");
        const reviewed =
          problem && request.expectedRevision ? await this.workflow.problemSnapshot(problem, manager) : undefined;
        if (reviewed && reviewed.statementRevision !== request.expectedRevision)
          throw new AiError("PROBLEM_CHANGED_DURING_AI");
        if (request.scopeDigest) {
          if (
            request.scopeDigest !==
            scopeDigest(owner.id, request, config, limits, settings, input.urlMaterial?.statement, reviewed?.judgeInfo)
          )
            throw new AiError("AI_SCOPE_CHANGED");
        }
        const repository = manager.getRepository(AiJobEntity);
        if (projected) await repository.update(projected.id, { clientOperationId: null, requestDigest: null });
        if (input.problemId) {
          const existing = await repository.findOneBy({
            problemId: input.problemId,
            status: In(["queued", "running"])
          });
          if (existing) {
            if (
              existing.ownerId === user.id &&
              (input.automatic ||
                (existing.action === input.action &&
                  (!request.scopeDigest || existing.input.confirmedSettings === confirmedSettings) &&
                  sameSelection(
                    existing.input,
                    input,
                    review || (task.testdata && !!existing.input.settings?.review)
                  ) &&
                  (existing.input.workflow || "default") === (input.workflow || "default") &&
                  !!existing.input.skipTutorial === !!input.skipTutorial &&
                  JSON.stringify(existing.input.judgeReview) === JSON.stringify(input.judgeReview) &&
                  JSON.stringify(existing.input.metadataSteps) === JSON.stringify(input.metadataSteps) &&
                  (input.action !== "translate" ||
                    (existing.input.translationTarget === input.translationTarget &&
                      (existing.input.translationMode ?? "fill_missing") ===
                        (input.translationMode ?? "fill_missing")))))
            ) {
              await operation?.save(existing.id);
              return existing;
            }
            throw new AiError("PROBLEM_AI_BUSY");
          }
        }
        await this.checkNewJobCapacity(owner.id, task.testdata, settings.manifest, repository);
        const features = aiJobFeatures();
        const { count } = task;
        const captured: AiJobEntity["input"] = {
          features,
          authoring: 1,
          ...(features.groupScoring && features.authoringRecovery && { scoringPlanVersion: 2 as const }),
          confirmedSettings,
          confirmedRevision: request.expectedRevision,
          settings,
          candidatePreview: review || (task.testdata && settings.review),
          candidateSubmissionIds: input.candidateSubmissionIds,
          ...(input.judgeReview && { judgeReview: input.judgeReview }),
          ...(input.action === "translate"
            ? { translationTarget: input.translationTarget, translationMode: input.translationMode }
            : {}),
          count,
          workflow: input.workflow || "default",
          corpusPolicy: input.corpusPolicy || "private",
          allocationMode: input.allocationMode || "coverage",
          nativeStatement: input.nativeStatement,
          packageImport: !!input.nativeStatement,
          ...(input.urlMaterial && { urlMaterial: input.urlMaterial }),
          metadataSteps: input.metadataSteps,
          skipTutorial: input.skipTutorial,
          markdown: input.markdown,
          image: input.image,
          attachmentToken: input.nativeStatement ? undefined : input.attachmentToken,
          attachmentSelection: selection,
          problemType: input.problemType,
          communicationMode: input.communicationMode
        };
        captured.engine = engine;
        await this.scope(owner, input.action, captured, manager);
        if (engine === "graph") {
          const current = await this.workflow.admission(
            manager,
            problem,
            user.id,
            id,
            captured,
            input.action,
            config,
            limits
          );
          if (!pending) {
            pending = current;
            return null;
          }
          if (current.digest !== pending.digest) throw new AiError("AI_SCOPE_CHANGED");
          await pending.roots.registerRoots(manager);
          captured.task = pending.task;
          delete captured.markdown;
          delete captured.image;
          delete captured.nativeStatement;
          delete captured.urlMaterial;
          if (input.action !== "import") {
            delete captured.attachmentToken;
            delete captured.attachmentSelection;
          }
          captured.policy = captured.task.policy;
        }
        if (archive) {
          await archive.register(manager);
          captured.attachmentArchive = archive.uuid;
        }
        await hold?.transfer(manager);
        await confirmRoute(manager, owner, settings);
        const admitted = await repository.save({
          ...(features.dispatch === 1
            ? { projection: projectJob({ state: {}, input: { count, features }, status: "queued" }) }
            : {}),
          id,
          ...(operation && { clientOperationId: operation.operationId, requestDigest: operation.digest }),
          ownerId: user.id,
          problemId: input.problemId || null,
          action: input.action,
          status: "queued",
          step: "queued",
          progress: 0,
          ...queueStage({ attempt: 0, timeline: { entries: [], omitted: 0, legacyHistoryUnavailable: false } }),
          input: captured,
          state: {
            completed: [],
            ...(input.action === "import" && { importRoute: importRoute(input) }),
            ...(engine === "graph"
              ? { graphBase: EMPTY_HEAD, sharedQualificationOffset: randomInt(4096, 1073741824) }
              : {}),
            ...(input.urlMaterial
              ? { importOrigin: importOrigin(input.urlMaterial), sourceHints: [input.urlMaterial.canonicalUrl] }
              : { sourceHints: importSourceCandidates(input.markdown || "") })
          },
          error: null
        });
        if (archive && captured.attachmentToken)
          this.configuration.validateAttachmentToken(owner, captured.attachmentToken, admitted.createdAt);
        await operation?.save(admitted.id);
        await this.lifecycle?.admit(manager, admitted);
        return admitted;
      });
    try {
      const initial = await create();
      if (initial) return initial;
      await pending.roots.uploadRoots(cleanup);
      const admitted = await create();
      if (admitted.id !== id) await this.workflow.discardAdmission(cleanup);
      return admitted;
    } catch (error) {
      if (cleanup.length) await this.workflow.discardAdmission(cleanup);
      throw error;
    } finally {
      await pending?.roots.releaseRootHold();
    }
  }

  /** Cancels the user's job if it's queued or running, and stops its run at once. */
  async cancel(user: UserEntity, id: string, expectedRevision?: number, attempt?: number) {
    const job = await this.jobs.findOneBy({ id, ownerId: user.id });
    if (!job) throw new AiError("NO_SUCH_JOB");
    if (this.lifecycle) {
      const changed = await this.lifecycle.cancel(
        job,
        expectedRevision,
        async manager => {
          if (expectedRevision == null && job.input?.engine !== "graph") return;
          const problem = job.problemId ? await lockProblemRow(manager, job.problemId, "pessimistic_read") : null;
          await lockJob(manager, { jobId: id, ownerId: user.id }, false);
          const owner =
            (await lockReservationOwner(manager, job)) ??
            (await manager.findOne(UserEntity, { where: { id: user.id }, lock: { mode: "pessimistic_read" } }));
          await this.requirePrivilege(owner, UserPrivilegeType.ViewSite, manager);
          await this.assertJobAccess(owner, job, manager, problem);
          if (expectedRevision != null) await this.assertEvidenceRead(owner, manager);
        },
        attempt
      );
      if (changed) {
        this.cancelRun(id);
        this.wake();
        await this.recordAiAudit(user, "job.cancel", job);
      } else {
        // The locked job was already completed or cancelled. Older generations can still be pending.
        await this.cancelProviderWork(job);
      }
      return;
    }
    if (job.status === "cancelled" || job.status === "completed") await this.cancelProviderWork(job);
    if (["queued", "running", "failed"].includes(job.status)) {
      const cancelled = await this.jobs.update(
        { id, ...afterPrimary(this.db, { ownerId: user.id, status: In(["queued", "running", "failed"]) }) },
        {
          status: "cancelled",
          step: "cancelled",
          stageEndedAt: new Date(),
          timeline: (() => {
            advanceStage(job, job.step, "cancelled");
            return job.timeline;
          })()
        }
      );
      if (cancelled.affected) {
        this.cancelRun(id);
        await this.recordAiAudit(user, "job.cancel", job);
        await withJobEvents(
          this.db,
          job,
          async () => {
            milestone("cancelRequested");
            await this.cancelProviderWork(job);
          },
          "external"
        );
      }
    }
  }

  private async cancelProviderWork(job: AiJobEntity) {
    if (!this.usage) return;
    try {
      const config = await this.configuration.config(job.ownerId);
      await this.usage.cancelResponses(job.ownerId, job.id, config.llm, {
        allowPrivateNetwork: async () => await this.isSiteAdministrator(job.ownerId)
      });
    } catch (error) {
      await this.usage
        .markCancellationFailure?.(
          job.ownerId,
          job.id,
          error instanceof AiError ? error.code : "PROVIDER_CANCELLATION_FAILED"
        )
        .catch(() => undefined);
      this.workerFailed("job", error, job.id);
    }
  }

  /** Serializes both actions on the owner and current job, including the per-owner replay limit. */
  async admitJobAction<T>(
    user: UserEntity,
    observed: AiJobEntity,
    kind: AiJobActionEntity["kind"] | "retryPreview",
    work: (
      manager: EntityManager,
      job: AiJobEntity,
      problem: ProblemEntity,
      token: string,
      owner: UserEntity
    ) => Promise<T>
  ): Promise<T> {
    let attach: Awaited<ReturnType<AiWorkflowRunner["prepareSources"]>>;
    if (
      observed.input?.engine === "graph" &&
      Object.keys(observed.state.graphLinks || {}).some(k => k.startsWith("src."))
    ) {
      await this.assertJobAccess(user, observed);
      attach = await this.workflow.prepareSources(observed);
    }
    return await this.db.transaction("READ COMMITTED", async manager => {
      const problem = observed.problemId
        ? await lockProblemRow(manager, observed.problemId, "pessimistic_write")
        : null;
      const job = await manager.findOne(AiJobEntity, {
        where: { id: observed.id, ...afterPrimary(manager, { ownerId: user.id }) },
        lock: { mode: "pessimistic_write" }
      });
      const owner = await manager.findOne(UserEntity, { where: { id: user.id }, lock: { mode: "pessimistic_write" } });
      if (!owner) throw new AiError("PERMISSION_DENIED");
      if (!job) throw new AiError("NO_SUCH_JOB");
      if (job.problemId !== observed.problemId) throw new AiError("AI_JOB_BUSY");
      await this.requirePrivilege(owner, UserPrivilegeType.ViewSite, manager);
      await this.requirePrivilege(owner, UserPrivilegeType.UseAi, manager);
      const testdata = compileAiTask(job.action, job.input).requiresGenerationRight;
      if (testdata) await this.requirePrivilege(owner, UserPrivilegeType.GenerateTestdata, manager);
      if (
        job.problemId &&
        (!problem ||
          !(await this.problemAccess.userHasPermission(
            owner,
            problem,
            ProblemPermissionType.Modify,
            undefined,
            manager
          )))
      )
        throw new AiError("PERMISSION_DENIED");
      if (kind === "replay") {
        if (job.problemId || testdata) await this.assertEvidenceRead(owner, manager);
        if (!job.problemId && job.action === "import")
          await this.requirePrivilege(owner, UserPrivilegeType.ImportProblem, manager);
        if (
          testdata &&
          !(await this.privileges.permissionDecision(owner, UserPrivilegeType.EditProblemData, true, manager))
        )
          throw new AiError("PERMISSION_DENIED");
        if ((await this.policy(manager)).paused) throw new AiError("AI_PAUSED");
      }
      const actions = manager.getRepository(AiJobActionEntity);
      const [{ seconds }] = await manager.query("SELECT UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3)) AS seconds");
      const now = new Date(Number(seconds) * 1000);
      if (kind !== "retryPreview") await actions.delete({ ownerId: owner.id, expiresAt: LessThanOrEqual(now) });
      const held = await actions.findOneBy({
        jobId: job.id,
        ...(kind === "retryPreview" ? { expiresAt: MoreThan(now) } : {})
      });
      if (held) throw new AiError(held.kind === "replay" && kind === "replay" ? "AI_REPLAY_BUSY" : "AI_JOB_BUSY");
      if (observed.status !== job.status || observed.revision !== job.revision) throw new AiError("AI_JOB_BUSY");
      if (kind === "replay") {
        if (job.status === "queued" || job.status === "running") throw new AiError("AI_JOB_ACTIVE");
        if (await actions.existsBy({ ownerId: owner.id, kind, expiresAt: MoreThan(now) }))
          throw new AiError("AI_REPLAY_BUSY");
      }
      await attach?.(manager, job);
      if (kind === "retryPreview") return await work(manager, job, problem, null, owner);
      const token = randomUUID();
      await actions.insert({
        jobId: job.id,
        ownerId: owner.id,
        kind,
        token,
        expiresAt: new Date(+now + AI_JOB_ACTION_TTL)
      });
      return await work(manager, job, problem, token, owner);
    });
  }

  /** Finish only this unexpired replay, under the same job lock as admission. A late worker has no effect. */
  async finishReplay(jobId: string, token: string, work: (manager: EntityManager, job: AiJobEntity) => Promise<void>) {
    await this.db.transaction("READ COMMITTED", async manager => {
      const job = await manager.findOne(AiJobEntity, { where: { id: jobId }, lock: { mode: "pessimistic_write" } });
      const released = await manager.delete(AiJobActionEntity, {
        jobId,
        token,
        expiresAt: Raw(alias => `${alias} > CURRENT_TIMESTAMP(3)`)
      });
      if (job && released.affected) await work(manager, job);
    });
  }

  private async checkRequeue(manager: EntityManager, current: AiJobEntity, statuses: AiJobStatus[]) {
    const repository = manager.getRepository(AiJobEntity);
    if (!statuses.includes(current.status))
      throw new AiError(statuses.includes("completed") ? "JOB_NOT_COMPLETED" : "JOB_NOT_FAILED");
    if ((await repository.countBy({ ownerId: current.ownerId, status: In(["queued", "running"]) })) >= 100)
      throw new AiError("TOO_MANY_ACTIVE_JOBS");
    if (current.problemId) {
      if (await repository.findOneBy({ problemId: current.problemId, status: In(["queued", "running"]) }))
        throw new AiError("PROBLEM_AI_BUSY");
    }
  }

  async previewRequeue<T>(
    user: UserEntity,
    job: AiJobEntity,
    preview: (current: AiJobEntity, problem: ProblemEntity, manager: EntityManager, owner: UserEntity) => T
  ) {
    return await this.admitJobAction(user, job, "retryPreview", async (manager, current, problem, _token, owner) => {
      await this.checkRequeue(manager, current, ["failed"]);
      return preview(current, problem, manager, owner);
    });
  }

  /**
   * Queues the user's failed job again (or one in `statuses`: a completed job reopened for one step), with the state
   * it resumes from.
   */
  async requeue(
    user: UserEntity,
    job: AiJobEntity,
    retryState: (
      current: AiJobEntity,
      problem: ProblemEntity,
      manager: EntityManager,
      owner: UserEntity
    ) => AiJobEntity["state"] | Promise<AiJobEntity["state"]>,
    statuses: AiJobStatus[] = ["failed"],
    receipt?: RetryRequest
  ) {
    const token = await this.admitJobAction(
      user,
      job,
      "retry",
      async (manager, current, problem, ownerToken, owner) => {
        const repository = manager.getRepository(AiJobEntity);
        await this.checkRequeue(manager, current, statuses);
        // Recovery retries keep the same paid response; a deliberate semantic/expired retry must
        // permit a fresh generation rather than replaying an already rejected model result forever.
        const state = await retryState(current, problem, manager, owner);
        const deadline = await renewAttempt(manager, current, state);
        const repairGenerations = [retainedFieldRepair(state), ...retainedCorrections(state)].filter(Boolean);
        if (current.input?.engine === "graph") {
          state.graphDeadline = deadline;
          const blocked = await manager.findBy(AiOperationEntity, {
            jobId: job.id,
            ownerId: user.id,
            status: "blocked",
            outcome: "uncertain"
          });
          state.graphAuthorized = blocked.map(op => op.id);
          await manager.update(
            AiOperationEntity,
            { jobId: job.id, ownerId: user.id, status: In(["ready", "claimed", "running", "blocked"]) },
            { deadline: new Date(state.graphDeadline) }
          );
          // A confirmed retry grants a new deadline, never the previous lease. Preserve the
          // logical key so that the journal still refuses an unacknowledged provider POST.
          await manager.update(
            AiOperationEntity,
            { jobId: job.id, ownerId: user.id, status: "expired", outcome: "deadline" },
            {
              status: "ready",
              outcome: null,
              deadline: new Date(state.graphDeadline),
              nextEligibleAt: () => "CURRENT_TIMESTAMP(3)",
              fence: () => "fence + 1"
            }
          );
          if (blocked.length)
            await manager.update(
              AiResponseCheckpointEntity,
              {
                jobId: job.id,
                ownerId: user.id,
                requestHash: In(blocked.map(op => op.logicalKey)),
                lifecycle: In(["dispatching", "terminal"]),
                responseId: Raw(alias => `(${alias} = '' OR terminalStatus = 'expired')`)
              },
              { requestHash: () => "SHA2(CONCAT(requestHash, ':', generationId), 256)" }
            );
        } else if (!job.error?.startsWith("RESPONSE_RECOVERY_INTERRUPTED"))
          await manager.update(
            AiResponseCheckpointEntity,
            {
              ownerId: user.id,
              jobId: job.id,
              ...(job.input?.features?.dispatch === 1 ? { lifecycle: In(["terminal", "prepared"]) } : {}),
              ...(repairGenerations.length
                ? {
                    generationId: Raw(alias => `(${alias} IS NULL OR ${alias} NOT IN (:...repairGenerations))`, {
                      repairGenerations
                    })
                  }
                : {})
            },
            {
              requestHash: () => "SHA2(CONCAT(requestHash, ':', COALESCE(generationId, responseId)), 256)"
            }
          );
        if (!state.generated) delete state.caseProgress;
        const updated = await repository.update(
          {
            id: job.id,
            ...afterPrimary(manager, { ownerId: user.id, status: In(statuses) }),
            ...(job.revision ? { revision: job.revision } : {})
          },
          {
            status: "queued",
            step: "queued",
            error: null,
            ...(current.input?.settings && { input: current.input }),
            state: compactState(current, state),
            projection:
              current.input?.features?.dispatch === 1 ? projectJob({ ...current, state, status: "queued" }) : null,
            ...queueStage(job)
          }
        );
        if (!updated.affected)
          throw new AiError(statuses.includes("completed") ? "JOB_NOT_COMPLETED" : "JOB_NOT_FAILED");
        await this.lifecycle?.admit(manager, current, receipt);
        return ownerToken;
      }
    );
    // The queued state now excludes replay. A lost response here leaves a bounded, token-owned reservation. One that
    // only lost a deadlock against a waiting request must not, since it would keep the job busy for its whole term.
    await transactionWithRetry(this.db, "READ COMMITTED", manager =>
      manager.getRepository(AiJobActionEntity).delete({ jobId: job.id, token })
    ).catch(() => logger.warn("AI retry reservation cleanup deferred until expiry"));
  }

  /**
   * Saves changes to the job in the caller's transaction, together with what the step publishes there, if this run
   * still holds the job.
   */
  async saveInTransaction(
    manager: EntityManager,
    job: AiJobEntity,
    changes: { state?: AiJobEntity["state"]; problemId?: number }
  ) {
    if (changes.state && job.input?.engine === "graph") {
      // Only a workspace CAS can move the head. A checkpoint may have been assembled before
      // a concurrent swap, or before a commit whose acknowledgement never reached this worker.
      const { head } = await lockRun(manager, { jobId: job.id, ownerId: job.ownerId, runToken: job.runToken });
      changes.state = { ...changes.state };
      if (head) changes.state.workspace = head;
      else delete changes.state.workspace;
    }
    const saved = await measure(changes.state ? "checkpoint" : "progress", {}, () =>
      manager.update(
        AiJobEntity,
        {
          id: job.id,
          ...afterPrimary(manager, { status: "running" }),
          ...(job.runToken ? { runToken: job.runToken } : {})
        },
        {
          ...changes,
          ...(changes.state ? { state: compactState(job, changes.state) } : {}),
          projection: projectJob({ ...job, ...changes })
        }
      )
    );
    if (saved.affected === 0) throw new AiError("JOB_LEASE_LOST");
  }

  async finishAttachment(job: AiJobEntity) {
    await transactionWithRetry(this.db, "READ COMMITTED", async manager => {
      await this.assertImportAuthorization(job, manager);
      await this.saveInTransaction(manager, job, { state: { ...job.state, attachmentInstalled: true } });
      await retireArchive(manager, job);
    });
    job.state.attachmentInstalled = true;
  }

  /** Stops a cancelled job's run at once: its provider requests and programs are aborted. */
  cancelRun(id: string) {
    this.activeRuns?.get(id)?.abort(new AiError("JOB_CANCELLED"));
  }

  async recordAiAudit(
    actor: UserEntity | number,
    action: string,
    job?: AiJobEntity,
    details: Record<string, unknown> = {},
    manager?: EntityManager
  ) {
    if (!this.aiAudit) {
      if (action === "candidate.approve" || action.startsWith("holdout."))
        throw new Error("This operation requires audit logging");
      return;
    }
    const userId = typeof actor === "number" ? actor : actor.id;
    const safe = { ...details, origin: "AI", ...(job ? { jobId: job.id, action: job.action } : {}) };
    if (manager) {
      await this.aiAudit.logInTransaction(
        manager,
        userId,
        `ai.${action}`,
        safe,
        job?.problemId ? { type: AuditLogObjectType.Problem, id: job.problemId } : undefined
      );
      return;
    }
    if (job?.problemId) await this.aiAudit.log(userId, `ai.${action}`, AuditLogObjectType.Problem, job.problemId, safe);
    else await this.aiAudit.log(userId, `ai.${action}`, safe);
  }

  async requirePrivilege(user: UserEntity, privilege: UserPrivilegeType, manager?: EntityManager) {
    if (!user || !(await this.privileges.userHasPrivilege(user, privilege, manager)))
      throw new AiError("PERMISSION_DENIED");
  }

  async assertCandidateAccess(user: UserEntity, job: AiJobEntity, problem: ProblemEntity, manager: EntityManager) {
    if (!user || !job || !problem || job.ownerId !== user.id || job.problemId !== problem.id)
      throw new AiError("PERMISSION_DENIED");
    await this.requirePrivilege(user, UserPrivilegeType.ViewSite, manager);
    await this.requirePrivilege(user, UserPrivilegeType.UseAi, manager);
    await this.requirePrivilege(user, UserPrivilegeType.GenerateTestdata, manager);
    await this.assertEvidenceRead(user, manager);
    if (
      !(await this.problemAccess.userHasPermission(user, problem, ProblemPermissionType.Modify, undefined, manager)) ||
      !(await this.privileges.permissionDecision(user, UserPrivilegeType.EditProblemData, true, manager))
    )
      throw new AiError("PERMISSION_DENIED");
  }

  /** Jobs and provider requests, read when the metrics are read. */
  private registerMetrics() {
    if (!this.metricsService) return;
    registerAuthoringMetrics(this.metricsService, sql => this.db.query(sql));
    this.observeImportPreview = registerImportMetrics(this.metricsService, sql => this.db.query(sql));
    this.metricWorkerErrors = this.metricsService.counter("libreoj_ai_worker_errors", ["stage"]);
    const jobs = sharedReading(async () => {
      const [row]: Record<string, string | number | null>[] = await this.db.query(
        `SELECT SUM(status = 'queued') AS queued, SUM(status = 'running') AS running,
           TIMESTAMPDIFF(MICROSECOND, MIN(IF(status = 'queued', createdAt, NULL)), NOW(6)) / 1000000 AS oldestQueuedSeconds
         FROM ai_job WHERE status IN ('queued', 'running')`
      );
      return Object.fromEntries(Object.entries(row ?? {}).map(([key, value]) => [key, Number(value ?? 0)]));
    });
    this.metricsService.gauge("libreoj_ai_jobs", ["state"], async gauge => {
      const reading = await jobs();
      gauge.set({ state: "queued" }, reading.queued);
      gauge.set({ state: "running" }, reading.running);
    });
    this.metricsService.gauge("libreoj_ai_oldest_queued_job_seconds", [], async gauge =>
      gauge.set((await jobs()).oldestQueuedSeconds)
    );
    this.metricsService.gauge("libreoj_ai_provider_requests", ["state"], gauge => {
      const load = this.admission.load();
      gauge.set({ state: "running" }, load.running);
      gauge.set({ state: "waiting" }, load.waiting);
    });
    this.metricsService.gauge("libreoj_ai_paused", [], async gauge => gauge.set((await this.policy()).paused ? 1 : 0));
    // Requests whose usage the provider never reported: they count at their reserved maximum (see AiAdmissionService)
    this.metricsService.gauge("libreoj_ai_unreported_usage_last_day", [], async gauge => {
      const [row]: { count: string | number }[] = await this.db.query(
        "SELECT COUNT(*) AS count FROM ai_reservation WHERE settledAt IS NOT NULL AND createdAt >= NOW() - INTERVAL 1 DAY"
      );
      gauge.set(Number(row?.count ?? 0));
    });
    if (this.endpointPolicies) {
      this.metricsService.gauge("libreoj_ai_approved_endpoints", [], async gauge =>
        gauge.set((await this.endpointPolicies.current()).endpoints.length)
      );
      this.metricsService.gauge("libreoj_ai_approved_endpoints_only", [], async gauge =>
        gauge.set((await this.endpointPolicies.current()).customEndpoints === "approved" ? 1 : 0)
      );
    }
  }

  /**
   * Errors of the job scheduler or an internal error of a job: counted, and logged at most once a minute by their type
   * only (an AI error's message may quote provider output).
   */
  private workerFailed(stage: "worker" | "job", error: unknown, jobId?: string) {
    this.metricWorkerErrors?.inc({ stage });
    if (Date.now() - this.workerErrorLoggedAt < 60 * 1000) return;
    this.workerErrorLoggedAt = Date.now();
    const code =
      (error as { code?: unknown })?.code ?? (error as { driverError?: { code?: unknown } })?.driverError?.code;
    const name = error instanceof TypeError ? "TypeError" : error instanceof RangeError ? "RangeError" : "Error";
    const known = ["ER_LOCK_WAIT_TIMEOUT", "ER_LOCK_DEADLOCK", "ECONNRESET", "ETIMEDOUT"];
    const type = `${name}${typeof code === "string" && known.includes(code) ? ` ${code}` : ""}`;
    logger.error(
      stage === "job"
        ? `AI job ${jobId} failed with an internal error (${type}); further errors aren't logged for a minute`
        : `The AI job scheduler failed (${type}); further errors aren't logged for a minute`
    );
  }

  /** Isolated harnesses construct the service without the site's AI policy. */
  async policy(manager?: EntityManager): Promise<AiPolicy> {
    return this.policies ? await this.policies.get(manager) : { ...DEFAULT_AI_POLICY };
  }

  withRuntime<T>(
    ownerId: number,
    job: AiJobEntity | undefined,
    work: () => Promise<T>,
    signal?: AbortSignal,
    onRequestSent?: () => void
  ): Promise<T> {
    // Legacy isolated unit harnesses construct the service without its injected metering or admission.
    if (!this.usage && !this.admission && !signal) return work();
    const context = this.usage
      ? this.usage.context(
          ownerId,
          job?.id,
          job
            ? async () => {
                await this.assertJob(job);
              }
            : undefined,
          job?.runToken
        )
      : { ownerId, jobId: job?.id, record: async () => undefined };
    return withAiRuntime(
      {
        ...context,
        onRequestSent,
        ...(job?.input?.engine === "graph"
          ? {
              startProviderRequest: (start: () => void) => {
                let started = false;
                return retryTransaction(
                  () =>
                    this.db.transaction("READ COMMITTED", async manager => {
                      const node = currentNode();
                      if (node) await lockLease(manager, node.lease);
                      else await lockRun(manager, { jobId: job.id, ownerId, runToken: job.runToken });
                      // Only retry lock acquisition. Never repeat a transport handoff, even on a failed COMMIT.
                      started = true;
                      start();
                    }),
                  error => !started && isTransactionConflict(error)
                );
              }
            }
          : {}),
        ...(!job && this.db
          ? {
              checkActive: async () => {
                refreshRequestAccess();
                const actor = await this.db.getRepository(UserEntity).findOneBy({ id: ownerId });
                await this.requirePrivilege(actor, UserPrivilegeType.ViewSite);
                await this.requirePrivilege(actor, UserPrivilegeType.ManageAiConfiguration);
              }
            }
          : {}),
        // A job's requests are also counted by what they were for, with the job (see ai-session.ts)
        ...(job
          ? {
              record: async (record: AiUsageRecord, reservationId?: string) => {
                await context.record(record, reservationId);
                tallyUsage(job.state, job.step, record);
                tallyWorkflowRequest(job.state, record);
              },
              // Fixed when each request is sent (review Part IV, W01)
              purpose: () => purposeOfStep(job.step),
              stageId: () =>
                (job.input?.features?.dispatch === 1 ? currentModelDispatch()?.stageId : undefined) ??
                job.timeline?.entries
                  .slice()
                  .reverse()
                  .find(entry => entry.scope !== "dispatch")?.id
            }
          : {}),
        signal,
        allowPrivateNetwork: async () => await this.isSiteAdministrator(ownerId),
        ...(this.endpointPolicies
          ? {
              checkEndpoint: async (url: URL, privateDestination: boolean) => {
                const refusal = aiEndpointRefusal(await this.endpointPolicies.get(), url, {
                  privateDestination,
                  administrator: false,
                  serverApproved: isAllowedPrivateHost(url)
                });
                if (refusal && !(await this.isSiteAdministrator(ownerId))) throw new AiError(refusal);
              }
            }
          : {}),
        // Every provider request of this owner, from a job or from the configuration page, is admitted here.
        ...(this.admission
          ? {
              reserveAuthors: async (run, requests) => {
                if (!job || run.jobId !== job.id || run.ownerId !== ownerId || run.runToken !== job.runToken)
                  throw new AiError("JOB_LEASE_LOST");
                return await this.admission.reserveAuthors(run, requests);
              },
              admit: async metadata => {
                if (job && metadata.operation === "generate") await this.workflow?.beforeGeneration?.(job);
                if (job?.input?.confirmedSettings) await checkLiveBinding();
                return await this.admission.admit(ownerId, job?.id, metadata, signal);
              }
            }
          : {})
      },
      work
    );
  }

  /** Site administrators control the server, so their own AI configuration may use any address. */
  private async isSiteAdministrator(userId: number): Promise<boolean> {
    return (await this.db.getRepository(UserEntity).findOneBy({ id: userId }))?.isAdmin === true;
  }

  async editable(user: UserEntity, id: number) {
    const problem = await this.problems.findProblemById(id);
    if (!problem) throw new AiError("NO_SUCH_PROBLEM");
    if (!(await this.problemAccess.userHasPermission(user, problem, ProblemPermissionType.Modify)))
      throw new AiError("PERMISSION_DENIED");
    return problem;
  }

  async scope(
    owner: UserEntity,
    action: AiAction,
    input: Partial<AiJobEntity["input"]> & { preparingAttachment?: true },
    manager?: EntityManager,
    preview = false
  ) {
    if (!manager) refreshRequestAccess();
    const task = compileAiTask(action, input);
    const attachment = input.preparingAttachment || !!input.attachmentToken;
    const requirements = [
      "ViewSite",
      "UseAi",
      ...(action === "import" ? ["ImportProblem", "CreateProblem"] : ["Modify"])
    ];
    const unavailable: string[] = [];
    await this.requirePrivilege(owner, UserPrivilegeType.ViewSite, manager);
    await this.requirePrivilege(owner, UserPrivilegeType.UseAi, manager);
    if (action === "import") {
      await this.requirePrivilege(owner, UserPrivilegeType.ImportProblem, manager);
      const native = !!input.nativeStatement || !!input.packageImport;
      if (!(await this.problemAccess.userHasCreateProblemPermission(owner, manager, native ? "package" : "ordinary")))
        throw new AiError("PERMISSION_DENIED");
      if (native || attachment || task.actions.some(step => step.name !== "import")) {
        requirements.push("ViewProblem", "EditOwnProblem");
        await this.requirePrivilege(owner, UserPrivilegeType.ViewProblem, manager);
        if (!(await this.privileges.permissionDecision(owner, UserPrivilegeType.EditOwnProblem, true, manager)))
          throw new AiError("PERMISSION_DENIED");
      }
    }
    if (task.testdata) {
      requirements.push("GenerateTestdata");
      if (!(await this.privileges.userHasPrivilege(owner, UserPrivilegeType.GenerateTestdata, manager)))
        unavailable.push("GenerateTestdata");
    }
    if (task.testdata || attachment || input.nativeStatement || input.packageImport) {
      requirements.push("EditProblemData");
      if (!(await this.privileges.permissionDecision(owner, UserPrivilegeType.EditProblemData, true, manager)))
        unavailable.push("EditProblemData");
    }
    if (task.actions.some(step => step.name === "tags")) {
      requirements.push("ManageProblemTags");
      if (!(await this.privileges.permissionDecision(owner, UserPrivilegeType.ManageProblemTags, true, manager)))
        unavailable.push("ManageProblemTags");
    }
    if (task.actions.some(step => step.name === "tutorial")) {
      requirements.push("CreateDiscussion", "ReadProblemData");
      if (!(await this.canReadEvidence(owner, manager))) unavailable.push("ReadProblemData");
      if (!(await this.workflow.canDiscuss(owner, manager))) unavailable.push("CreateDiscussion");
    }
    if (input.corpusPolicy && input.corpusPolicy !== "private" && task.testdata) {
      requirements.push("ReadProblemData");
      if (!(await this.canReadEvidence(owner, manager))) unavailable.push("ReadProblemData");
    }
    if (unavailable.length && !preview) throw new AiError("PERMISSION_DENIED");
    return { requirements: [...new Set(requirements)], unavailable: [...new Set(unavailable)] };
  }

  async previewScope(user: UserEntity, input: StartAiJobDto) {
    return await transactionWithRetry(this.db, "READ COMMITTED", async manager => {
      const owner = await manager.findOne(UserEntity, { where: { id: user.id }, lock: { mode: "pessimistic_read" } });
      return await this.scope(owner, input.action, input, manager, true);
    });
  }

  async assertJob(
    job: Pick<AiJobEntity, "id"> & Partial<Pick<AiJobEntity, "runToken" | "problemId" | "input">>,
    manager?: EntityManager,
    problem?: ProblemEntity
  ) {
    const options = {
      where: { id: job.id },
      select: {
        ...({ id: true, ownerId: true, problemId: true, action: true, status: true, runToken: true } as const),
        // A delivery knows the job by its ID only
        ...(job.input ? {} : { input: true })
      }
    };
    if (manager && !problem && job.problemId) problem = await lockProblemRow(manager, job.problemId);
    const current = manager
      ? await manager.findOne(AiJobEntity, { ...options, lock: { mode: "pessimistic_write" } })
      : await this.jobs.findOne(options);
    if (job.runToken && current?.runToken !== job.runToken) throw new AiError("JOB_LEASE_LOST");
    if (!current || current.status === "cancelled") throw new AiError("JOB_CANCELLED");
    if (manager && current.status !== "running") throw new AiError("JOB_LEASE_LOST");
    const input = job.input ?? current.input;
    current.input = input;
    checkElapsed(current);
    const node = currentNode();
    if (node && manager) await lockLease(manager, node.lease);
    const user = manager
      ? await manager.findOne(UserEntity, { where: { id: current.ownerId }, lock: { mode: "pessimistic_read" } })
      : await this.db.getRepository(UserEntity).findOneBy({ id: current.ownerId });
    if (input?.authoring === 1) await this.scope(user, current.action, input, manager);
    else {
      if (!manager) refreshRequestAccess();
      await this.requirePrivilege(user, UserPrivilegeType.ViewSite, manager);
      await this.requirePrivilege(user, UserPrivilegeType.UseAi, manager);
      if (compileAiTask(current.action, input).testdata) {
        await this.requirePrivilege(user, UserPrivilegeType.GenerateTestdata, manager);
        if (!(await this.privileges.permissionDecision(user, UserPrivilegeType.EditProblemData, true, manager)))
          throw new AiError("PERMISSION_DENIED");
      }
    }
    if (
      current.input?.verification ||
      current.input?.protocol ||
      current.action === "solve" ||
      current.action === "verify"
    )
      await this.assertEvidenceRead(user, manager);
    if (current.problemId) {
      if (manager) {
        if (
          problem?.id !== current.problemId ||
          !(await this.problemAccess.userHasPermission(user, problem, ProblemPermissionType.Modify, undefined, manager))
        )
          throw new AiError("PERMISSION_DENIED");
      } else if (current.action === "import" && input?.workflow === "draft_only")
        await this.checkImportProgress(user, current);
      else await this.editable(user, current.problemId);
    }
    await this.assertControls(current, user, manager);
    return user;
  }

  async assertControls(job: AiJobEntity, user: UserEntity, manager?: EntityManager) {
    await recheckControls(job, user, await this.policy(manager), this.endpointPolicies, this.configuration, manager);
  }

  /** Queued replays may outlive the permissions that admitted them. */
  async assertReplayAccess(jobId: string) {
    refreshRequestAccess();
    const job = await this.jobs.findOne({
      where: { id: jobId },
      select: ["id", "ownerId", "problemId", "action"]
    });
    if (!job?.problemId) throw new AiError("PERMISSION_DENIED");
    const owner = await this.db.getRepository(UserEntity).findOneBy({ id: job.ownerId });
    await this.requirePrivilege(owner, UserPrivilegeType.ViewSite);
    await this.assertEvidenceAccess(owner, job);
  }

  /** Callers already require Modify. An explicit data-read denial still wins, even after an
   * earlier capability check in the same request. A replay takes a locking read at admission. */
  async canReadEvidence(user: UserEntity, manager?: EntityManager) {
    return await this.privileges.permissionDecision(
      user,
      UserPrivilegeType.ReadProblemData,
      true,
      manager ?? { snapshot: this.db.manager }
    );
  }

  async assertEvidenceRead(user: UserEntity, manager?: EntityManager) {
    if (!(await this.canReadEvidence(user, manager))) throw new AiError("PERMISSION_DENIED");
  }

  /** The owner may review ordinary progress and statement suggestions without test data. */
  async assertJobAccess(
    user: UserEntity,
    job: Pick<AiJobEntity, "id" | "ownerId" | "action" | "problemId">,
    manager?: EntityManager,
    problem?: ProblemEntity,
    purpose?: "progress"
  ) {
    if (!user || !job || job.ownerId !== user.id) throw new AiError("NO_SUCH_JOB");
    await this.requirePrivilege(user, UserPrivilegeType.UseAi, manager);
    const { input } = job as AiJobEntity;
    const testdata = input
      ? compileAiTask(job.action, input).testdata
      : ["import", "all"].includes(job.action)
        ? !(await (manager || this.db.manager)
            .createQueryBuilder(AiJobEntity, "j")
            .where({ id: job.id, ownerId: user.id })
            .andWhere("JSON_VALUE(j.input,'$.workflow') IN ('metadata_only','draft_only')")
            .getExists())
        : job.action === "testdata";
    if (testdata) await this.requirePrivilege(user, UserPrivilegeType.GenerateTestdata, manager);
    if (job.problemId) {
      if (!manager && purpose === "progress" && job.action === "import" && !testdata)
        return await this.checkImportProgress(user, job);
      else if (!manager) await this.editable(user, job.problemId);
      else if (
        !problem ||
        problem.id !== job.problemId ||
        !(await this.problemAccess.userHasPermission(user, problem, ProblemPermissionType.Modify, undefined, manager))
      )
        throw new AiError("PERMISSION_DENIED");
    } else if (job.action === "import") await this.requirePrivilege(user, UserPrivilegeType.ImportProblem, manager);
    if (testdata && !(await this.privileges.permissionDecision(user, UserPrivilegeType.EditProblemData, true, manager)))
      throw new AiError("PERMISSION_DENIED");
    return "authorized" as const;
  }

  async assertEvidenceAccess(user: UserEntity, job: AiJobEntity) {
    await this.assertJobAccess(user, job);
    await this.assertEvidenceRead(user);
  }

  async assertImportAuthorization(job: AiJobEntity, manager?: EntityManager) {
    const user = await this.assertJob(job, manager);
    await this.requirePrivilege(user, UserPrivilegeType.ImportProblem, manager);
    if (!(await this.problemAccess.userHasCreateProblemPermission(user, manager)))
      throw new AiError("PERMISSION_DENIED");
    return user;
  }

  private async writeStage(
    job: AiJobEntity,
    data: Parameters<Repository<AiJobEntity>["update"]>[1],
    counter?: Counter
  ) {
    if (this.lifecycle) return await this.lifecycle.write(job, data, counter);
    return await this.jobs.update(
      {
        id: job.id,
        ...afterPrimary(this.db, { status: "running" }),
        ...(job.runToken ? { runToken: job.runToken } : {})
      },
      data
    );
  }

  async progress(job: AiJobEntity, step: string, progress: number, reported?: { completed: number; total: number }) {
    const counter = progressChange(job, step, reported);
    if (reported && counter && this.lifecycle) {
      const now = performance.now();
      const previous = this.reports.get(job);
      if (previous?.step === step && !progressDue(previous, counter, now)) return;
      this.reports.set(job, { at: now, change: counter, step });
    }
    await measure("progress", { logicalId: logicalId(`${job.id}/${step}/${progress}`) }, () =>
      this.writeProgress(job, step, progress, counter)
    );
  }

  private async graphProgress(job: AiJobEntity, step: string, progress: number, counter?: Counter) {
    await this.assertJob(job);
    const data = shortProgress(job, step, progress);
    const saved = await this.writeStage(job, data, counter);
    if (!saved.affected) throw new AiError("JOB_LEASE_LOST");
  }

  async reloadPublication(job: AiJobEntity) {
    const current = await this.jobs.findOne({
      where: { id: job.id, ownerId: job.ownerId },
      select: ["runToken", "status", "state", "problemId"]
    });
    if (!current || current.runToken !== job.runToken || current.status !== "running")
      throw new AiError("JOB_LEASE_LOST");
    job.state = current.state;
    job.problemId = current.problemId;
  }

  async saveGraph(job: AiJobEntity) {
    await this.assertJob(job);
    await transactionWithRetry(this.db, "READ COMMITTED", manager =>
      this.saveInTransaction(manager, job, { state: compactState(job) })
    );
  }

  private async writeProgress(job: AiJobEntity, step: string, progress: number, counter: Counter) {
    if (job.input?.engine === "graph") {
      await this.graphProgress(job, step, progress, counter);
      return;
    }
    await this.assertJob(job);
    const last = job.timeline?.entries
      .slice()
      .reverse()
      .find(entry => entry.scope !== "dispatch");
    const sameStage = last && !last.endedAt && last.attempt === job.attempt && stageKind(job.step) === stageKind(step);
    if (!sameStage) advanceStage(job, step);
    job.step = step;
    job.progress = Math.min(99, progress);
    const saved = await this.writeStage(
      job,
      {
        step,
        progress: job.progress,
        ...(!sameStage
          ? { stageStartedAt: job.stageStartedAt, stageEndedAt: job.stageEndedAt, timeline: job.timeline }
          : {}),
        projection: projectJob(job)
      },
      counter
    );
    if (!saved.affected) throw new AiError("JOB_LEASE_LOST");
  }

  async checkpoint(job: AiJobEntity, step: string, progress: number) {
    return await measure("checkpoint", { logicalId: logicalId(`${job.id}/${step}/${progress}`) }, () =>
      this.writeCheckpoint(job, step, progress)
    );
  }

  private async writeCheckpoint(job: AiJobEntity, step: string, progress: number) {
    if (job.input?.engine === "graph") {
      await this.graphProgress(job, step, progress, progressChange(job, step));
      return;
    }
    await this.assertJob(job);
    syncWorkflowTimeline(job);
    advanceStage(job, step);
    job.step = step;
    job.progress = Math.min(99, progress);
    const saved = await this.writeStage(job, {
      state: job.state,
      step: job.step,
      progress: job.progress,
      problemId: job.problemId,
      stageStartedAt: job.stageStartedAt,
      stageEndedAt: job.stageEndedAt,
      timeline: job.timeline,
      projection: projectJob(job)
    });
    if (saved.affected === 0) throw new AiError("JOB_LEASE_LOST");
  }

  private queuedCandidates() {
    return this.jobs.find({
      select: { id: true, ownerId: true, problemId: true },
      where: { status: "queued" },
      order: { createdAt: "ASC" },
      take: 1000
    });
  }

  private runLease(id: string) {
    return this.jobs.findOne({ where: { id }, select: { status: true, runToken: true } });
  }

  private async runJob(job: AiJobEntity) {
    return await runWithJob(job, () => withJobEvents(this.db, job, () => this.runClaimed(job)));
  }

  private async runClaimed(job: AiJobEntity) {
    const controller = new AbortController();
    let sent = false;
    // Isolated harnesses may construct a service without invoking its constructor.
    this.activeRuns ||= new Map();
    this.activeRuns.set(job.id, controller);
    let checking = false;
    // Cancellation may be handled by another backend sharing the worker's database lock.
    const cancellationTimer = setInterval(() => {
      try {
        checkElapsed(job);
      } catch (error) {
        controller.abort(error);
      }
      if (checking || controller.signal.aborted) return;
      checking = true;
      this.runLease(job.id)
        .then(current => {
          if (!current || current.status === "cancelled") controller.abort(new AiError("JOB_CANCELLED"));
          else if (current.runToken !== job.runToken) controller.abort(new AiError("JOB_LEASE_LOST"));
        })
        .catch(() => undefined)
        .finally(() => {
          checking = false;
        });
    }, 500);
    cancellationTimer.unref();
    try {
      const enqueued = job.timeline?.entries
        .slice()
        .reverse()
        .find(entry => entry.scope !== "dispatch");
      if (enqueued?.step === "queued" && !enqueued.endedAt) wallWait("jobQueue", new Date(enqueued.startedAt));
      if (job.attempt > 1) milestone("recovered");
      const graph = job.input?.engine === "graph";
      checkElapsed(job);
      if (graph)
        job.state.graphDeadline ||= new Date(
          (job.input.settings?.attemptAt ?? job.input.settings?.admittedAt ?? Date.now()) + attemptSeconds(job) * 1000
        ).toISOString();
      recordQueueWait(job);
      advanceStage(job, job.step);
      const started = await this.writeStage(job, {
        stageStartedAt: job.stageStartedAt,
        stageEndedAt: null,
        ...(!graph
          ? { timeline: job.timeline, ...(job.input?.features?.dispatch === 1 ? { state: job.state } : {}) }
          : {})
      });
      if (started.affected === 0) throw new AiError("JOB_LEASE_LOST");
      await this.recordAiAudit(job.ownerId, "job.start", job);
      await this.withRuntime(
        job.ownerId,
        job,
        () => this.workflow.execute(job),
        controller.signal,
        () => {
          sent = true;
        }
      );
      await this.assertJob(job);
      advanceStage(job, job.step, "completed");
      const completed = await this.writeStage(job, {
        status: "completed",
        progress: 100,
        step: "completed",
        stageEndedAt: job.stageEndedAt,
        ...(!graph
          ? {
              state: job.state,
              timeline: job.timeline,
              projection: projectJob(job),
              input: {
                ...(job.input.settings && { settings: job.input.settings }),
                ...(job.input.engine
                  ? { engine: job.input.engine, policy: job.input.policy, task: job.input.task }
                  : {}),
                ...(job.input.features ? { features: job.input.features } : {}),
                count: job.input.count,
                candidatePreview: job.input.candidatePreview,
                candidateSubmissionIds: job.input.candidateSubmissionIds,
                translationTarget: job.input.translationTarget,
                translationMode: job.input.translationMode,
                allocationMode: job.input.allocationMode,
                authoring: job.input.authoring,
                confirmedSettings: job.input.confirmedSettings,
                confirmedRevision: job.input.confirmedRevision,
                packageImport: job.input.packageImport,
                workflow: job.input.workflow,
                metadataSteps: job.input.metadataSteps,
                skipTutorial: job.input.skipTutorial,
                corpusPolicy: job.input.corpusPolicy
              }
            }
          : {}),
        error: null
      });
      if (!completed.affected) throw new AiError("JOB_LEASE_LOST");
      if (job.attempt > 1) milestone("retryCompleted");
      await this.recordAiAudit(job.ownerId, "job.complete", job);
    } catch (error) {
      if (currentSpan()) currentSpan().outcome = "error";
      const conflict = databaseConflictCode(error, sent, job.id);
      const code =
        conflict ??
        (error instanceof AiError
          ? error.failure || error.code.startsWith("SANDBOX_")
            ? error.code
            : error.message
          : "INTERNAL_ERROR");
      const current = await this.jobs.findOneBy({ id: job.id });
      const cancelled =
        current?.status === "cancelled" ||
        (job.input?.engine !== "graph" && error instanceof AiError && error.code === "JOB_CANCELLED");
      if (cancelled) {
        await this.cancelProviderWork(job);
        milestone("cancelled");
      }
      // A cancelled job's aborted requests aren't errors
      if (!cancelled && code.startsWith("DATABASE_CONFLICT")) this.metricWorkerErrors?.inc({ stage: "job" });
      else if (!(error instanceof AiError) && !cancelled) this.workerFailed("job", error, job.id);
      if (!cancelled && error instanceof AiError && error.code === "AI_PAUSED") {
        // The site paused AI: return the job to the queue. Its checkpoints let it resume where it stopped.
        const requeued = await this.writeStage(job, { status: "queued", runToken: null });
        if (requeued.affected) await this.recordAiAudit(job.ownerId, "job.pause", job);
        return;
      }
      advanceStage(job, job.step, cancelled ? "cancelled" : "failed");
      const failed = await this.writeStage(
        job, // Artifact transactions/checkpoints are authoritative. A post-commit exception must not
        // replace their newly committed state with this worker's older in-memory object.
        {
          status: cancelled ? "cancelled" : "failed",
          error: cancelled ? null : code,
          projection: projectJob({
            ...(current || job),
            status: cancelled ? "cancelled" : "failed",
            error: cancelled ? null : code
          }),
          timeline: job.timeline,
          stageEndedAt: job.stageEndedAt
        }
      );
      if (failed.affected && !cancelled)
        await this.recordAiAudit(job.ownerId, "job.fail", job, {
          errorCode: conflict ?? (error instanceof AiError ? error.code : code)
        });
    } finally {
      clearInterval(cancellationTimer);
      if (this.activeRuns.get(job.id) === controller) this.activeRuns.delete(job.id);
    }
  }

  private async work() {
    if (this.busy || this.stopped) return;
    this.busy = true;
    const lock = this.db.createQueryRunner();
    const lockName = aiWorkerLockName(this.db.options?.database);
    const ownedStatus = (status: AiJobStatus) =>
      Raw(alias => `${alias} = :workerStatus AND IS_USED_LOCK(:lockName) = CONNECTION_ID()`, {
        workerStatus: status,
        lockName
      });
    const running = new Map<string, { ownerId: number; job: AiJobEntity; promise: Promise<void> }>();
    try {
      await lock.connect();
      const result = await lock.query("SELECT GET_LOCK(?, 0) AS acquired", [lockName]);
      if (Number(result[0]?.acquired) !== 1) return;
      // The advisory lock spans all concurrent tasks; only its next holder reclaims abandoned jobs.
      await retryTransaction(() =>
        lock.manager.update(AiJobEntity, { status: ownedStatus("running") }, { status: "queued", runToken: null })
      );
      while (!this.stopped || running.size) {
        if (!this.stopped) this.stops?.drain(running, job => this.cancelProviderWork(job));
        // eslint-disable-next-line no-await-in-loop -- Each step depends on prior results, cancellation checks, or retry state.
        const { paused } = await this.policy();
        if (paused && !running.size) break;
        if (!this.stopped && !paused && running.size < 8) {
          // eslint-disable-next-line no-await-in-loop -- Each step depends on prior results, cancellation checks, or retry state.
          const lease = await lock.query("SELECT (IS_USED_LOCK(?) = CONNECTION_ID()) AS owned", [lockName]);
          if (Number(lease[0]?.owned) !== 1) throw new AiError("JOB_LEASE_LOST");
          // eslint-disable-next-line no-await-in-loop -- Each step depends on prior results, cancellation checks, or retry state.
          const queued = await this.queuedCandidates();
          const ownerLimits = new Map<number, number>();
          for (const candidate of queued) {
            if (running.size >= 8 || this.stopped) break;
            if (!ownerLimits.has(candidate.ownerId)) {
              try {
                // eslint-disable-next-line no-await-in-loop -- Each step depends on prior results, cancellation checks, or retry state.
                const config = await this.configuration.config(candidate.ownerId);
                ownerLimits.set(candidate.ownerId, config.maxConcurrentJobs);
              } catch {
                ownerLimits.set(candidate.ownerId, 1);
              } // A corrupt owner's config must fail its job, not block other users.
            }
            const active = [...running.values()];
            if (active.filter(item => item.ownerId === candidate.ownerId).length >= ownerLimits.get(candidate.ownerId))
              continue;
            if (candidate.problemId && active.some(item => item.job.problemId === candidate.problemId)) continue;
            const runToken = randomUUID();
            // eslint-disable-next-line no-await-in-loop -- Each step depends on prior results, cancellation checks, or retry state.
            const claimed = await retryTransaction(() =>
              lock.manager.update(
                AiJobEntity,
                {
                  id: candidate.id,
                  status: Raw(
                    alias =>
                      `CASE WHEN ${alias} = :workerStatus THEN 1 ELSE 0 END = 1 AND IS_USED_LOCK(:lockName) = CONNECTION_ID()`,
                    { workerStatus: "queued", lockName }
                  )
                },
                { status: "running", runToken, error: null, attempt: () => "attempt + 1" }
              )
            );
            if (!claimed.affected) continue;
            // A cancellation or another lease holder can win after the UPDATE and before hydration.
            // eslint-disable-next-line no-await-in-loop -- Only hydrate a job that this scheduler just claimed.
            const job = await this.jobs.findOneBy({ id: candidate.id, status: "running", runToken });
            if (!job) continue;
            // Defer execution one microtask so its slot exists before any completion callback.
            const promise = Promise.resolve()
              .then(() => this.runJob(job))
              .finally(() => running.delete(job.id));
            running.set(job.id, { ownerId: job.ownerId, job, promise });
          }
          if (!queued.length && !running.size) break;
        }
        if (!running.size) break;
        // A newly queued task/configuration is considered without waiting for a long model call.
        // eslint-disable-next-line no-await-in-loop -- Each step depends on prior results, cancellation checks, or retry state.
        await Promise.race(
          [...running.values()]
            .map(item => item.promise)
            .concat([new Promise<void>(resolve => setTimeout(resolve, 500))])
        );
      }
    } finally {
      // Never relinquish the cluster lock while a sibling task still has side effects in flight.
      await Promise.allSettled([...running.values()].map(item => item.promise));
      try {
        await lock.query("SELECT RELEASE_LOCK(?)", [lockName]);
      } catch {
        /* connection already closed */
      }
      await lock.release();
      this.busy = false;
    }
  }
}
