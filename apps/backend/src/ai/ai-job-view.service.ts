import { createHash } from "crypto";

import { Injectable } from "@nestjs/common";
import { InjectDataSource } from "@nestjs/typeorm";

import { DataSource, In } from "typeorm";

import { boundedDiagnosticExport, diagnosticJobIdentity, diagnosticPlanCandidate } from "./ai-diagnostic-export";
import { AiUsageEntity } from "./ai-usage.entity";

import { jobMeasurements } from "./observability/measurements";
import { visibleValidation } from "./ai-authoring-validation";
import { diagnosticMetrics } from "./ai-job-metrics";
import { mergeStageUsage, type AiStageAttempt } from "./ai-workflow-state";
import { hasJobActions, unchangedLegacy } from "./v2/access";
import { AiJobEntity } from "./ai.entity";
import { originView } from "./ai-url-material";
import { tutorialBindingsOf } from "./ai-tutorial-binding";
import { serializeAiJobs, withholdJobData } from "./ai-job-serialization";
import { unverifiedPublication } from "./ai-publication";
import { AiEvidenceService } from "./ai-evidence.service";
import { AiError } from "./ai.types";
import { evidenceOrigin, protectedOrigin, protectedStatus, safeRepairResult, safeRole } from "./ai-evidence-policy";
import { developmentProposal } from "./ai-plan-schema";
import { jobErrorCode, jobFailureReason } from "./ai-error-code";
import { AiJobCoordinator } from "./ai-job-coordinator.service";
import { AiWorkflowService } from "./ai-workflow.service";
import { AiUsageService } from "./ai-usage.service";
import { AiObservationEntity } from "./ai-observation.entity";
import { attention, jobSummary, projectJob, syncWorkflowTimeline, workflowAttention } from "./ai-job-view";
import type { AiSearchDiagnostic } from "./ai-search-diagnostics";
import { AiJobSummaryQueryDto, AiJobDetailDto } from "./ai.dto";

import { JudgeClientService } from "../judge/judge-client.service";
import { SettingsEntity } from "../settings/settings.entity";
import { historicalProvenance, readBackendBindings } from "../health/deployment-history";
import { isDigest } from "../health/release-provenance";
import { deploymentBuildIdentity, workerProvenance } from "../health/deployment-identity";

import { UserEntity } from "../user/user.entity";
import { ProblemAccessService, ProblemPermissionType } from "../problem/problem-access.service";
import { ProblemEntity } from "../problem/problem.entity";
import { ProblemService } from "../problem/problem.service";

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

@Injectable()
export class AiJobViewService {
  constructor(
    @InjectDataSource() private readonly db: DataSource,
    private readonly coordinator: AiJobCoordinator,
    private readonly workflow: AiWorkflowService,
    private readonly usage: AiUsageService,
    private readonly problems: ProblemService,
    private readonly judges: JudgeClientService,
    private readonly access: ProblemAccessService,
    private readonly evidence: AiEvidenceService
  ) {}

  private async problemRows(jobs: AiJobEntity[], user: UserEntity, checkActions?: Set<number>) {
    const ids = [...new Set(jobs.map(job => job.problemId).filter(Boolean))];
    if (!ids.length) return new Map<number, { id: number; displayId: number; title: string }>();
    const problems = await this.db.getRepository(ProblemEntity).find({ where: { id: In(ids) } });
    const permissions = await Promise.all(
      problems.map(problem => this.access.userHasPermission(user, problem, ProblemPermissionType.View))
    );
    const readable = problems.filter((_, index) => permissions[index]);
    if (checkActions?.size)
      await Promise.all(
        readable.map(async problem => {
          if (
            checkActions.has(problem.id) &&
            (await this.access.userHasPermission(user, problem, ProblemPermissionType.Modify))
          )
            checkActions.delete(problem.id);
        })
      );
    const titles = readable.length
      ? await this.problems.getProblemLocalizedTitles(
          readable,
          readable.map(p => p.locales[0])
        )
      : [];
    const visible = new Map(readable.map((problem, index) => [problem.id, titles[index]?.slice(0, 240) || null]));
    return new Map(
      problems.map(problem => [
        problem.id,
        {
          id: problem.id,
          displayId: visible.has(problem.id) ? problem.displayId : null,
          title: visible.get(problem.id) || null
        }
      ])
    );
  }

  /** Active/attention queues and history have independent cursors. Source-bearing state is never selected. */
  async summaries(user: UserEntity, query: AiJobSummaryQueryDto) {
    if (!user) throw new AiError("PERMISSION_DENIED");
    const section = query.section || "active";
    const statuses =
      section === "active" ? ["queued", "running"] : section === "attention" ? ["failed"] : ["completed", "cancelled"];
    const base = this.db
      .getRepository(AiJobEntity)
      .createQueryBuilder("job")
      .where("job.ownerId = :ownerId", { ownerId: user.id });
    if (section === "attention")
      base.andWhere(
        "(job.status NOT IN (:...excluded) OR JSON_EXTRACT(job.projection, '$.attention.code') IS NOT NULL)",
        { excluded: ["queued", "running", "completed", "cancelled"] }
      );
    else {
      base.andWhere("job.status IN (:...statuses)", { statuses });
      if (section === "history") base.andWhere("JSON_EXTRACT(job.projection, '$.attention.code') IS NULL");
    }
    if (query.problemId) base.andWhere("job.problemId = :problemId", { problemId: query.problemId });
    const marker = await base
      .clone()
      .select("COUNT(*)", "count")
      .addSelect("COALESCE(SUM(job.revision), 0)", "revisions")
      .addSelect("MAX(job.updatedAt)", "updatedAt")
      .getRawOne();
    const scope = { ownerId: user.id, section, problemId: query.problemId || null };
    if (query.cursor) {
      let cursor: typeof scope & { at: string; id: string };
      try {
        cursor = JSON.parse(Buffer.from(query.cursor, "base64url").toString());
      } catch {
        throw new AiError("INVALID_JOB_CURSOR");
      }
      if (
        !cursor ||
        cursor.ownerId !== scope.ownerId ||
        cursor.section !== scope.section ||
        cursor.problemId !== scope.problemId ||
        typeof cursor.at !== "string" ||
        !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{6}$/.test(cursor.at) ||
        !Number.isFinite(Date.parse(`${cursor.at.replace(" ", "T")}Z`)) ||
        typeof cursor.id !== "string" ||
        !/^[a-f0-9-]{36}$/i.test(cursor.id)
      )
        throw new AiError("INVALID_JOB_CURSOR");
      base.andWhere("(job.createdAt < :at OR (job.createdAt = :at AND job.id < :id))", {
        at: cursor.at,
        id: cursor.id
      });
    }
    const limit = query.limit || 50;
    const { entities: jobs, raw } = await base
      .select([
        "job.id",
        "job.problemId",
        "job.action",
        "job.status",
        "job.step",
        "job.error",
        "job.stageStartedAt",
        "job.stageEndedAt",
        "job.updatedAt",
        "job.createdAt",
        "job.revision",
        "job.projection"
      ])
      .addSelect("DATE_FORMAT(job.createdAt, '%Y-%m-%d %H:%i:%s.%f')", "cursorCreatedAt")
      .addSelect("JSON_EXTRACT(job.state, '$.testdataManifestId')", "manifestId")
      .addSelect("JSON_EXTRACT(job.state, '$.generated.count')", "generatedCount")
      .orderBy("job.createdAt", "DESC")
      .addOrderBy("job.id", "DESC")
      .take(limit + 1)
      .getRawAndEntities();
    const hasMore = jobs.length > limit;
    const page = jobs.slice(0, limit);
    const progressOnly = new Set(
      page.filter(job => job.action === "import" && job.problemId && hasJobActions(job)).map(job => job.problemId)
    );
    const problems = await this.problemRows(page, user, progressOnly);
    const attempts = page.map(({ id, problemId, status }, index) => {
      const { manifestId, generatedCount } = raw[index];
      const testdataManifestId =
        typeof manifestId === "string" && manifestId.startsWith('"') ? JSON.parse(manifestId) : manifestId;
      return { id, problemId, status, state: { testdataManifestId, generated: generatedCount != null } };
    });
    const publications = attempts.some(job => job.state.testdataManifestId)
      ? await this.workflow.publications(attempts)
      : null;
    const publication = attempts.map(
      job => (publications?.get(job.id) ?? unverifiedPublication(job.state)).publication
    );
    const { paused } = await this.coordinator.policy();
    const version = digest({
      ...scope,
      page: page.map(job => [job.id, job.revision, progressOnly.has(job.problemId)]),
      publication,
      cursor: query.cursor || null,
      limit: query.limit || 50,
      paused,
      marker,
      problems: [...problems]
    });
    if (query.ifVersion === version) return { unchanged: true, version, section };
    const last = page[page.length - 1];
    return {
      unchanged: false,
      version,
      section,
      total: Number(marker.count),
      jobs: page.map((job, index) => ({
        ...jobSummary(job, problems.get(job.problemId) || null, progressOnly.has(job.problemId)),
        publication: publication[index],
        // The driver returns Date at millisecond precision; retain the last three database digits.
        createdAt: `${job.createdAt.toISOString().slice(0, -1)}${raw[index].cursorCreatedAt.slice(-3)}Z`
      })),
      nextCursor:
        hasMore && last
          ? Buffer.from(JSON.stringify({ ...scope, at: raw[page.length - 1].cursorCreatedAt, id: last.id })).toString(
              "base64url"
            )
          : null,
      paused
    };
  }

  async authorizedJob(user: UserEntity, id: string, purpose?: "progress") {
    if (!user) throw new AiError("PERMISSION_DENIED");
    const job = await this.db.getRepository(AiJobEntity).findOneBy({ id, ownerId: user.id });
    if (!job) throw new AiError("NO_SUCH_JOB");
    await this.coordinator.assertJobAccess(user, job, undefined, undefined, purpose);
    return job;
  }

  private async administrator(user: UserEntity) {
    if (!user || !(await this.db.getRepository(UserEntity).findOneBy({ id: user.id }))?.isAdmin)
      throw new AiError("PERMISSION_DENIED");
  }

  async deployment(user: UserEntity) {
    await this.administrator(user);
    const clients = (await this.judges.listJudgeClients()).slice(0, 100);
    const workers = await Promise.all(
      clients.map(async client => {
        const { online, capabilities } = await this.judges.displayState(client);
        return {
          id: client.id,
          online,
          build: isDigest(capabilities?.runtime?.judgeProgram) ? capabilities.runtime.judgeProgram : null,
          provenance: workerProvenance(capabilities?.runtime?.judgeProgram),
          sandboxImage: capabilities?.runtime?.sandboxImage || null,
          protocolVersion: capabilities?.protocolVersion || null,
          qualityPolicies: capabilities?.aiQualityPolicyVersions || [],
          receiptVersions: capabilities?.aiReceiptVersions || [],
          taskCapabilities: capabilities?.aiCapabilities || null
        };
      })
    );
    const schema = await this.db.getRepository(SettingsEntity).findOneBy({ key: "deployment.schema" });
    const columns: Array<{ name: string }> = await this.db.query(
      "SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='ai_usage' AND COLUMN_NAME IN ('purpose','generationId')"
    );
    return {
      ...deploymentBuildIdentity,
      schema: schema?.value || { version: null, status: "unrecorded" },
      usageIdentityColumns: {
        purpose: columns.some(c => c.name === "purpose"),
        generationId: columns.some(c => c.name === "generationId")
      },
      workers,
      workersTruncated: clients.length >= 100
    };
  }

  async exportDiagnostic(user: UserEntity, id: string, includeRejectedProposal = false) {
    await this.administrator(user);
    const job = await this.authorizedJob(user, id);
    const detail = await this.detail(user, { id, includeSpans: true }, true);
    if (!("summary" in detail) || detail.testDataWithheld) throw new AiError("PERMISSION_DENIED");
    const requests = await this.db
      .getRepository(AiUsageEntity)
      .find({ where: { ownerId: user.id, jobId: id }, order: { createdAt: "DESC" }, take: 1001 });
    const state = job.state || {};
    const proposal = developmentProposal(state);
    const deployment = await this.deployment(user);
    await this.coordinator.assertEvidenceAccess(user, job);
    return boundedDiagnosticExport({
      deployment,
      job: diagnosticJobIdentity(job, id),
      detail: {
        id: detail.id,
        revision: detail.revision,
        unchanged: detail.unchanged,
        job: diagnosticJobIdentity(job, id),
        errorCode: detail.errorCode,
        timeline: detail.timeline,
        usage: { reported: detail.usage?.reported, complete: detail.usage?.complete },
        runs: detail.runs,
        ioProfile: detail.ioProfile,
        providerCancellation: detail.providerCancellation,
        failures: detail.failures?.map(({ id: failureId, role, kind }) => ({
          id: failureId,
          role,
          kind
        })),
        counters: detail.counters,
        ...(detail.authoringValidation && { authoringValidation: detail.authoringValidation }),
        publication: detail.publication,
        blockingReason: detail.blockingReason ? { code: detail.blockingReason.code } : null,
        metrics: diagnosticMetrics(detail.metrics),
        measurements: detail.measurements,
        retention: detail.retention
      },
      requests: requests.slice(0, 1000).map(r => ({
        id: r.id,
        generationId: r.generationId,
        stageId: r.stageId || null,
        purpose: r.purpose,
        requestAttempt: r.requestAttempt,
        operation: r.operation,
        target: r.target,
        provider: r.provider,
        host: null,
        model: null,
        diagnostics: r.diagnostics ? { httpStatus: r.diagnostics.httpStatus } : null,
        accounting: r.accounting || null,
        success: r.success,
        errorCode: r.errorCode,
        httpStatus: r.diagnostics?.httpStatus,
        elapsedMs: r.elapsedMs,
        inputTokens: r.inputTokens,
        outputTokens: r.outputTokens,
        usageReported: r.usageReported,
        createdAt: r.createdAt
      })),
      requestHistory: { truncated: requests.length > 1000, limit: 1000, retentionMayHaveRemovedRows: true },
      planProposal: {
        hash: proposal?.hash ?? null,
        issueCount: proposal?.issues?.length ?? 0,
        candidate: includeRejectedProposal
          ? proposal?.candidate === undefined
            ? { missing: true }
            : diagnosticPlanCandidate(proposal.candidate)
          : { unexported: "explicit_opt_in_required" }
      },
      repairs: (state.repair?.revisions || []).map(r => ({
        round: r.round,
        role: safeRole(r.role),
        parentRevision: r.round - 1,
        accepted: !r.rejected,
        qualification: r.test || null,
        result: safeRepairResult(r.result) || null
      })),
      ioProfile: state.ioProfile
    });
  }

  async approveAllocation(user: UserEntity, id: string, reviewDigest: string) {
    const job = await this.authorizedJob(user, id);
    await this.coordinator.assertEvidenceAccess(user, job);
    if (job.error !== "AI_ALLOCATION_REVIEW_REQUIRED" || job.state.allocationReview?.digest !== reviewDigest)
      throw new AiError("ALLOCATION_REVIEW_CHANGED");
    await this.coordinator.requeue(user, job, async (current, _problem, manager, owner) => {
      await this.coordinator.assertEvidenceRead(owner, manager);
      if (current.error !== "AI_ALLOCATION_REVIEW_REQUIRED" || current.state.allocationReview?.digest !== reviewDigest)
        throw new AiError("ALLOCATION_REVIEW_CHANGED");
      return { ...current.state, allocationApproval: reviewDigest };
    });
    await this.coordinator.recordAiAudit(user, "allocation.approve", job, { digest: reviewDigest });
    this.coordinator.wake();
    return { queued: true, id };
  }

  private async observationSummary(jobId: string, mayRead: boolean) {
    const repository = this.db.getRepository(AiObservationEntity);
    const observations = mayRead
      ? await repository.find({ where: { jobId }, order: { createdAt: "DESC" }, take: 65 })
      : [];
    // Count all retained failures without fetching withheld or truncated observation payloads.
    const counts =
      mayRead && observations.length <= 64
        ? observations.map(({ kind }) => ({ kind, count: 1 }))
        : await repository
            .createQueryBuilder("failure")
            .select("failure.kind", "kind")
            .addSelect("COUNT(*)", "count")
            .where("failure.jobId = :jobId", { jobId })
            .groupBy("failure.kind")
            .getRawMany<{ kind: AiObservationEntity["kind"]; count: string | number }>();
    let invalidCandidates = 0;
    let failedQualifications = 0;
    for (const { kind, count } of counts) {
      if (kind === "invalid_challenge") invalidCandidates += Number(count);
      else if (!["infrastructure_error", "canceled", "unclassified"].includes(kind))
        failedQualifications += Number(count);
    }
    return { observations, invalidCandidates, failedQualifications };
  }

  async detail(user: UserEntity, query: AiJobDetailDto, exportProvenance = false) {
    let job: AiJobEntity;
    try {
      if (
        query.ifRevision != null &&
        this.db.createQueryBuilder &&
        (await unchangedLegacy(this.db, this.coordinator, user, query.id, query.ifRevision))
      )
        return { unchanged: true, id: query.id, revision: query.ifRevision };
      job = await this.authorizedJob(user, query.id, exportProvenance ? undefined : "progress");
    } catch (error) {
      if (!user?.isAdmin || !(error instanceof AiError) || error.code !== "NO_SUCH_JOB") throw error;
      await this.administrator(user);
      const summary = await this.db.getRepository(AiJobEntity).findOne({
        where: { id: query.id },
        select: ["id", "revision", "projection"]
      });
      if (!summary) throw error;
      if (query.ifRevision === summary.revision) return { unchanged: true, id: summary.id, revision: summary.revision };
      return {
        unchanged: false,
        id: summary.id,
        revision: summary.revision,
        metrics: diagnosticMetrics(summary.projection?.metrics)
      };
    }
    // A revocation does not change the job revision. Replace any cached private panels.
    const mayRead = await this.coordinator.canReadEvidence(user);
    if (
      mayRead &&
      !(job.action === "import" && job.problemId && hasJobActions(job)) &&
      !job.state?.testdataManifestId &&
      !tutorialBindingsOf(job.state).length &&
      query.ifRevision === job.revision
    )
      return { unchanged: true, id: job.id, revision: job.revision };
    const [totals, generations, failures, problems, generationCounts, requestFailures, stageTotals] = await Promise.all(
      [
        this.usage.jobTotals(user.id, [job.id]),
        this.usage.generations(user.id, job.id),
        this.observationSummary(job.id, mayRead),
        this.problemRows([job], user),
        this.usage.generationCounts(user.id, job.id),
        this.usage.recentFailures(user.id, job.id),
        this.usage.stageTotals(user.id, job.id)
      ]
    );
    const [legacyJob] = await serializeAiJobs(
      user,
      [job],
      { workflow: this.workflow, usage: this.usage, evidence: mayRead ? this.evidence : undefined },
      totals
    );
    const state = job.state || {};
    const proposal = developmentProposal(state);
    for (const stage of (state.workflow?.stages || []) as AiStageAttempt[])
      mergeStageUsage(stage, stageTotals.get(stage.id));
    const { publication } = legacyJob.result;
    const workflowProjection = projectJob(job, publication);
    const projection = { ...workflowProjection, ...job.projection, activated: publication.activated };
    // Small progress projections may predate the last full workflow checkpoint.
    if (workflowProjection.attention) projection.attention = workflowProjection.attention;
    if (state.workflow?.provenance) projection.provenance = workflowProjection.provenance;
    syncWorkflowTimeline(job);
    for (const entry of job.timeline?.entries || []) {
      const retained = stageTotals.get(entry.id);
      // Checkpoints can precede the last durable request, while retention can remove older rows.
      if (retained)
        for (const key of ["requests", "responsePolls", "failedRequests"] as const)
          entry[key] = Math.max(entry[key] || 0, retained[key]);
    }
    const usage = totals.get(job.id);
    const { observations, invalidCandidates, failedQualifications } = failures;
    const latest = observations.find(o => o.fatal && o.runToken === job.runToken);
    let blockingReason: ReturnType<typeof attention> & { kind?: string; data?: unknown } = attention({
      ...job,
      projection
    });
    const flow = legacyJob.result.workflow;
    const blocking = flow?.blocking;
    if (blocking)
      blockingReason = {
        ...workflowAttention(blocking),
        kind: blocking.kind,
        data: blocking
      };
    if (
      !projection.attention &&
      job.status === "failed" &&
      latest?.kind === "time_limit" &&
      latest.observation.role?.startsWith("quality-alt")
    )
      blockingReason = {
        code: "alternative_timeout",
        message: "The alternative solver exceeded the execution time limit.",
        retryable: true
      };
    if (!projection.attention && job.status === "failed" && latest?.kind === "invalid_challenge")
      blockingReason = {
        code: "baseline_challenge",
        message: "The challenge candidate failed the validation corpus.",
        retryable: true
      };
    const rows = observations.slice(0, 64);
    const searches: Array<{ attempts?: number; diagnostic?: AiSearchDiagnostic }> = [
      ...(state.sourceSearchTrace?.searches || []),
      ...Object.values(state.optionalSearchFailures || {})
    ];
    const diagnostics = searches.filter(search => search.diagnostic);
    const entries = job.timeline?.entries || [];
    const measurements = mayRead
      ? await jobMeasurements(this.db, user.id, job.id, {
          includeSpans: query.includeSpans === true,
          attempts: job.attempt
        })
      : null;
    if (workflowProjection.metrics && measurements) {
      workflowProjection.metrics.priceTableVersion = measurements.accounting.priceTableVersion;
      if (measurements.counters.remoteQueue) {
        const counts = measurements.counters;
        if (counts.missingTelemetry) {
          workflowProjection.metrics.phases.compilations = { fresh: null, reused: null };
          workflowProjection.metrics.phases.seedRuns = { fresh: null, reused: null };
        } else if (measurements.complete && state.measuredWork?.partialJudgeWork) {
          workflowProjection.metrics.phases.compilations = {
            fresh: counts.freshBuild ?? 0,
            reused: counts.reusedBuild ?? 0
          };
        }
      }
    }
    const history =
      exportProvenance && entries.some(entry => isDigest(entry.deployment?.backendBinding))
        ? await readBackendBindings(this.db)
        : [];
    const access = await this.coordinator.assertJobAccess(
      user,
      job,
      undefined,
      undefined,
      exportProvenance ? undefined : "progress"
    );
    const progressOnly = access === "progressOnly";
    const withheld = !mayRead || !(await this.coordinator.canReadEvidence(user));
    if (exportProvenance && withheld) throw new AiError("PERMISSION_DENIED");
    if (withheld) blockingReason = attention({ ...job, projection });
    // Current judge readiness and this attempt's activation are distinct. An editor may have installed data later.
    const showRecovery = !withheld && !progressOnly && job.status === "failed" && !exportProvenance;
    const settings =
      showRecovery &&
      job.action === "import" &&
      job.problemId &&
      problems.get(job.problemId)?.title &&
      publication.state === "none"
        ? await this.problems.getProblemJudgeSettings(job.problemId, true)
        : null;
    const groups = settings && (settings.judgeInfo as { subtasks?: { testcases?: unknown[] }[] })?.subtasks;
    if (progressOnly && blockingReason) blockingReason.retryable = false;
    if (progressOnly) {
      legacyJob.retryOptions = [];
      legacyJob.repairRoles = [];
    }
    return {
      unchanged: false,
      id: job.id,
      revision: job.revision || 1,
      ...(withheld && { testDataWithheld: true }),
      ...(!withheld && !progressOnly && state.authoringValidation && { authoringValidation: visibleValidation(state) }),
      job: withheld ? withholdJobData(legacyJob) : legacyJob,
      publication,
      ...(!exportProvenance &&
        job.action === "import" &&
        job.ownerId === user.id &&
        job.state?.importOrigin && {
          importOrigin: originView(job.state.importOrigin)
        }),
      translationReview: !exportProvenance && job.ownerId === user.id ? job.state?.translationReview : undefined,
      blockingReason,
      metrics: withheld ? null : (workflowProjection.metrics ?? null),
      measurements: withheld ? null : measurements,
      errorCode: jobErrorCode(job.error),
      ...(showRecovery && {
        failureDetail: jobFailureReason(job.error, latest?.kind ?? state.repair?.review?.kind, state.tutorialIssue),
        ...(state.challengeCoverage?.length && {
          challengeCoverage: state.challengeCoverage.map(({ ordinal, group, passed, wrong, resource, runtime }) => ({
            ordinal,
            group,
            passed,
            wrong,
            resource,
            runtime
          })),
          repeatedZeroPass: !!state.repeatedZeroPass
        }),
        ...(settings && { activeCases: (groups || []).reduce((n, s) => n + (s.testcases?.length || 0), 0) }),
        ...(job.error?.startsWith("INVALID_AI_TUTORIAL") && {
          missingTutorials: ["zh_CN", "en_US"].filter(key => !state.discussionIds?.[key])
        })
      }),
      requestFailures: withheld ? [] : requestFailures,
      warnings: withheld ? [] : state.warnings || [],
      summary: {
        ...jobSummary({ ...job, projection }, problems.get(job.problemId) || null, progressOnly),
        publication
      },
      technical: withheld
        ? { compiled: flow?.compiled || null, provenance: { status: projection.provenance }, searchDiagnostics: [] }
        : {
            problemType: state.technical?.problemType,
            protocolMode: state.technical?.protocolMode,
            execution: legacyJob.result.execution || null,
            allocationMode: state.caseAllocation?.mode || null,
            allocationReviewDigest: state.generated?.scoring?.allocationReviewDigest || null,
            taskContract: state.workflow?.contract?.value || state.taskContract || null,
            contractAdmission: flow?.contract || null,
            workflowOption: state.workflow?.option || job.input?.workflow || null,
            corpusMembership: flow?.corpus || null,
            candidates: flow?.candidates || null,
            compiled: flow?.compiled || null,
            regressions: flow?.regressions || null,
            receipts: flow?.receipts || legacyJob.result.execution?.receipts || null,
            planRepair: legacyJob.result.planRepair || null,
            provenance: state.workflow?.provenance || { status: projection.provenance },
            searchDiagnostics: diagnostics.slice(-100).map(({ attempts, diagnostic: d }) => ({
              attempts: attempts || 0,
              provider: d.provider,
              category: d.category,
              httpStatus: d.httpStatus,
              code: d.code,
              message: d.message,
              requestId: d.requestId,
              requestShape: d.requestShape,
              queryHash: d.queryHash,
              retryable: d.retryable
            })),
            searchDiagnosticsOmitted: Math.max(0, diagnostics.length - 100),
            protocol: state.protocolPlan || null,
            publicAbi:
              state.workflow?.contract?.value?.interface ||
              state.technical?.publicAbi ||
              state.plan?.publicInterface ||
              null,
            executionMode:
              state.technical?.executionMode || state.generated?.execution?.origin || state.executionMode || null,
            sourceRevision: legacyJob.result.revision || null,
            profiles: state.technical?.profiles || state.executionProfiles || null,
            corpus: legacyJob.result.corpus || null,
            limits: state.plan
              ? { timeLimitMs: state.plan.timeLimitMs ?? null, memoryLimitMiB: state.plan.memoryLimitMiB ?? null }
              : null
          },
      timeline: {
        entries: entries.map(item => {
          if (withheld) {
            const { id, stage, step, startedAt, endedAt, attempt, outcome, durationMs } = item;
            return { id, stage, step, startedAt, endedAt, attempt, outcome, durationMs };
          }
          const entry = { ...item };
          delete entry.renderedDigest;
          if (/repair|compiler-fix/.test(entry.step)) {
            delete entry.promptBytes;
            delete entry.outputBytes;
          }
          const build = entry.deployment;
          if (!build) return entry;
          const backendBuild = isDigest(build.backendBuild) ? build.backendBuild : null;
          return {
            ...entry,
            deployment: {
              backendBuild,
              qualityPolicyVersion: build.qualityPolicyVersion,
              receiptVersion: build.receiptVersion,
              executionProtocolVersion: build.executionProtocolVersion,
              ...(exportProvenance && {
                backendProvenance: historicalProvenance(backendBuild, build.backendBinding, history)
              })
            }
          };
        }),
        omitted: job.timeline?.omitted || 0,
        legacyHistoryUnavailable: job.timeline?.legacyHistoryUnavailable ?? !job.timeline
      },
      runs: {
        entries: (withheld ? [] : state.runs || []).slice(-20).map(run => ({
          at: run.at,
          operation: run.operation,
          seconds: run.seconds,
          result: run.result,
          origin: run.origin,
          reuse: run.reuse,
          repair: run.repair
        })),
        limit: 20,
        complete: false
      },
      retry: {
        options: withheld || progressOnly ? [] : this.workflow.retryOptions(job),
        roles: withheld || progressOnly ? [] : this.workflow.repairRoles(job),
        reuses: [
          "accepted statement and completed metadata",
          "unchanged source/build/input caches under exact hashes",
          ...(job.error?.startsWith("RESPONSE_RECOVERY_INTERRUPTED")
            ? ["existing provider generation and response handle"]
            : [])
        ],
        invalidates: [
          "qualification affected by a changed source, checker, validator, profile or policy",
          "publication authorization and problem snapshot are rechecked"
        ],
        newProviderGeneration: !job.error?.startsWith("RESPONSE_RECOVERY_INTERRUPTED")
      },
      counters: {
        cases: {
          requested: projection.requested,
          planned: projection.planned,
          generated: projection.generated,
          qualified: projection.qualified,
          activated: projection.activated
        },
        logicalGenerations: generationCounts.logicalGenerations,
        legacyGenerationRequests: generationCounts.legacyGenerationRequests,
        responsePolls: usage?.polls ?? 0,
        failedProviderRequests: usage?.failed ?? 0,
        rejectedPlans: projection.rejectedPlans,
        ...(!withheld &&
          !progressOnly &&
          state.authoringValidation && { initialPlanRejections: visibleValidation(state)?.initialRejected || 0 }),
        invalidCandidates,
        failedQualifications
      },
      usage: {
        reported: usage
          ? {
              ...usage,
              inputTokens:
                usage.inputTokensReported || (usage.inputTokensReported === undefined && usage.inputTokens > 0)
                  ? usage.inputTokens
                  : null,
              outputTokens:
                usage.outputTokensReported || (usage.outputTokensReported === undefined && usage.outputTokens > 0)
                  ? usage.outputTokens
                  : null
            }
          : null,
        complete: false,
        legacyUnlinkedRequests: usage?.legacyUnlinkedRequests || 0,
        limitations: [
          "Provider usage can be absent or incomplete; unknown usage is not zero.",
          "Usage and failure counts cover retained records, not guaranteed lifetime billing.",
          "Reasoning and cached tokens are breakdowns, not additional totals."
        ]
      },
      provenance: projection.provenance,
      ioProfile: withheld ? null : state.ioProfile || null,
      providerCancellation: {
        localCancelled: job.status === "cancelled",
        generations: (withheld ? [] : generations).slice(0, 1000).map(g => ({
          id: g.generationId || null,
          stageId: g.stageId || null,
          purpose: g.purpose || null,
          requestAttempts: g.requestAttempts,
          lifecycle: g.lifecycle,
          terminalStatus: g.terminalStatus || null,
          status: g.cancellation,
          error: g.cancellationError || null,
          createdAt: g.createdAt,
          identityStatus: g.generationId ? "linked" : "legacy_unlinked"
        })),
        truncated: generations.length > 1000
      },
      planIssues: withheld ? [] : proposal?.issues || [],
      planRepair: withheld ? null : legacyJob.result.planRepair || null,
      allocationReview: withheld ? null : state.allocationReview || null,
      scoringReview: withheld ? null : state.scoringReview || null,
      failures: rows.map(row =>
        withheld || protectedOrigin(evidenceOrigin(row.observation))
          ? protectedStatus(row)
          : {
              id: row.id,
              attemptId: row.observation.attemptId,
              kind: row.kind,
              role: row.observation.role,
              phase: row.observation.phase,
              subject: row.observation.subject,
              execution: row.observation.execution,
              evidence: row.evidence,
              artifacts: row.observation.artifacts.map(a => ({
                role: a.role,
                size: a.size,
                sha256: a.sha256,
                stored: a.stored
              }))
            }
      ),
      retention: {
        observationsTruncated: observations.length > 64,
        runsRetained: state.runs?.length || 0,
        artifacts: "lazy; current permissions checked on every read"
      }
    };
  }
}
