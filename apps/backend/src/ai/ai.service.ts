import { promises as dns } from "dns";
import { isIP } from "net";

import { Injectable, Inject, Optional } from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";

import { Repository } from "typeorm";

import { AiJobEntity } from "./ai.entity";
import { AiConfiguration, AiError, AiRetryFrom, providerPresets } from "./ai.types";
import {
  generateText,
  isAllowedPrivateHost,
  isPublicAddress,
  listModels,
  searchWeb,
  validateBaseUrl
} from "./ai-provider";
import { SaveAiConfigurationDto, StartAiJobDto } from "./ai.dto";
import { normalizeLlmConfiguration } from "./ai-validation";
import { needsReview } from "./ai-candidate-comparisons";
import { checkedSelection, withAttachment, sealAttachment } from "./ai-attachment-review";
import { compileAiTask } from "./ai-task-definition";
import { validateImage } from "./ai-import-fields";
import { checkUrlSource, scopeDigest, type AuthoringInput } from "./ai-import-goals";
import { authoringBudget, checkWorkflowBudget } from "./configuration/budget";
import { jobRoute } from "./configuration/job";
import { aiSite } from "./configuration/site";
import { planAttempt } from "./ai-task-plan";
import { aiJobFeatures } from "./ai-job-options";
import { stageMaterial, openMaterial } from "./ai-import-material";
import { packageStatement, deterministicStatement, type StructuredImport } from "./ai-import-extraction";
import { importMode, importRoute } from "./observability/imports";
import { judgePreview, reviewedUrl } from "./ai-judge-review";
import { checkedSnapshot, enabledUrlJudge, requireEnabledJudge, urlReview } from "./ai-url-material";
import { UrlImportService } from "./url-import/url-import.service";
import { UrlImportError } from "./url-import/types";

import { aiImportPreflight } from "./ai-import-preflight";
import { resolveAiImportType } from "./ai-import-type";

import { AiUsageService } from "./ai-usage.service";
import { AiAdmissionService } from "./ai-admission.service";
import { AiConfigurationService } from "./ai-configuration.service";
import { AiJobCoordinator } from "./ai-job-coordinator.service";
import { hydrateGraph } from "./graph/state";
import { AiWorkflowService } from "./ai-workflow.service";
import { AiEvidenceService } from "./ai-evidence.service";
import { AiReplayService } from "./ai-replay.service";
import { repairVisible } from "./ai-evidence-view";
import { AiRepairState } from "./ai-repair";
import { serializeAiJob, serializeAiJobs, withholdJobData } from "./ai-job-serialization";

import type { AiPolicy } from "../settings/ai-policy.service";
import { ProblemTypeFactoryService } from "../problem-type/problem-type-factory.service";

import { UserEntity } from "../user/user.entity";
import { UserPrivilegeType } from "../user/user-privilege.service";
import { ProblemAccessService } from "../problem/problem-access.service";
import { FileService } from "../file/file.service";
import {
  AiEndpointPolicy,
  AiEndpointPolicyService,
  DEFAULT_AI_ENDPOINT_POLICY,
  endpointMatches
} from "../settings/ai-endpoint-policy.service";

// Model listing and connection tests call providers directly rather than through the job scheduler.
// Bound how many run at the same time per user, and for the whole site (one backend process).
const MAX_DIAGNOSTIC_CALLS_PER_USER = 2;
const MAX_DIAGNOSTIC_CALLS = 8;
const diagnosticCalls = new Map<number, number>();

async function boundedDiagnosticCall<T>(userId: number, work: () => Promise<T>): Promise<T> {
  const own = diagnosticCalls.get(userId) || 0;
  let total = 0;
  diagnosticCalls.forEach(count => (total += count));
  if (own >= MAX_DIAGNOSTIC_CALLS_PER_USER || total >= MAX_DIAGNOSTIC_CALLS) throw new AiError("AI_DIAGNOSTICS_BUSY");
  diagnosticCalls.set(userId, own + 1);
  try {
    return await work();
  } finally {
    const remaining = (diagnosticCalls.get(userId) || 1) - 1;
    if (remaining > 0) diagnosticCalls.set(userId, remaining);
    else diagnosticCalls.delete(userId);
  }
}

/**
 * What the AI pages ask for: each user's provider configuration and its connection tests, usage, attachments, and
 * the user's jobs, which it queues, cancels and retries. AiJobCoordinator runs the jobs.
 */
@Injectable()
export class AiService {
  @Inject(UrlImportService) private readonly urlImports: UrlImportService;

  @Inject(ProblemTypeFactoryService) private readonly types: ProblemTypeFactoryService;

  @Inject(AiUsageService) private readonly usage: AiUsageService;

  @Inject(AiAdmissionService) private readonly admission: AiAdmissionService;

  @Optional() @Inject(AiEndpointPolicyService) private readonly endpointPolicies?: AiEndpointPolicyService;

  @Optional() @Inject(AiEvidenceService) private readonly evidence?: AiEvidenceService;

  @Optional() @Inject(AiReplayService) private readonly replays?: AiReplayService;

  constructor(
    @InjectRepository(AiJobEntity) private readonly jobs: Repository<AiJobEntity>,
    private readonly problemAccess: ProblemAccessService,
    private readonly files: FileService,
    private readonly configuration: AiConfigurationService,
    private readonly coordinator: AiJobCoordinator,
    private readonly workflow: AiWorkflowService
  ) {}

  async prepareAttachment(user: UserEntity, value: { filename: string; size: number }) {
    await this.coordinator.scope(user, "import", { workflow: "draft_only", preparingAttachment: true });
    const signed = await this.files.prepareUploadRequest(value.size, size =>
      !Number.isSafeInteger(size) || size < 22 || size > 67108864 ? "ATTACHMENT_SIZE_LIMIT" : null
    );
    if (typeof signed === "string") throw new AiError(signed);
    const attachmentToken = this.configuration.signAttachment({
      ownerId: user.id,
      uuid: signed.uuid,
      filename: value.filename,
      size: value.size,
      expires: Date.now() + 24 * 60 * 60 * 1000
    });
    return { signedUploadRequest: signed, attachmentToken };
  }

  private async endpointPolicy(): Promise<AiEndpointPolicy> {
    return (await this.endpointPolicies?.get()) ?? DEFAULT_AI_ENDPOINT_POLICY;
  }

  async getConfiguration(user: UserEntity) {
    await this.coordinator.requirePrivilege(user, UserPrivilegeType.ManageAiConfiguration);
    const config = await this.configuration.config(user.id);
    const endpoints = await this.endpointPolicy();
    const approved = (types: string[]) =>
      endpoints.endpoints
        .filter(endpoint => types.includes(endpoint.type))
        .map(({ name, type, baseUrl }) => ({ name, type, baseUrl }));
    return {
      llm: { ...config.llm, apiKey: undefined, hasKey: !!config.llm.apiKey },
      search: { ...config.search, apiKey: undefined, hasKey: !!config.search.apiKey },
      autoOnSave: false,
      modelPolicies: config.modelPolicies || {},
      sourcePolicy: config.sourcePolicy || "optional",
      maxConcurrentJobs: config.maxConcurrentJobs,
      parallelism: { min: 1, max: 8, globalMax: 8, maxQueuedJobs: 100 },
      // The site's approved endpoints first; other providers only where custom addresses are allowed
      presets: [
        ...approved(["chat", "responses", "anthropic"]),
        ...(endpoints.customEndpoints === "public" || user.isAdmin ? providerPresets : [])
      ],
      searchPresets: approved(["tavily", "mcp"]),
      sitePolicy: { ...(await this.userPolicy()), approvedEndpointsOnly: endpoints.customEndpoints === "approved" }
    };
  }

  /**
   * The addresses accounts saved in their AI configurations, for site administrators: how many accounts use each,
   * and whether requests to it are approved, allowed as a public address, or refused for accounts other than site
   * administrators' (private or local, or not approved where only approved addresses may be used).
   */
  async endpointUsage(user: UserEntity) {
    if (!user?.isAdmin) throw new AiError("PERMISSION_DENIED");
    const policy = await this.endpointPolicy();
    const saved = await this.configuration.savedEndpoints();
    const administrators = new Set(
      saved.length
        ? (
            await this.jobs.manager
              .getRepository(UserEntity)
              .createQueryBuilder("user")
              .select("user.id", "id")
              .where("user.id IN (:...ids)", { ids: [...new Set(saved.map(row => row.userId))] })
              .andWhere("user.isAdmin = 1")
              .getRawMany<{ id: number }>()
          ).map(row => Number(row.id))
        : []
    );
    const groups = new Map<string, { kind: "model" | "search"; type: string; baseUrl: string; users: Set<number> }>();
    for (const row of saved)
      for (const [kind, endpoint] of [
        ["model", row.llm],
        ["search", row.search]
      ] as const) {
        if (!endpoint) continue;
        let url: URL;
        try {
          url = new URL(endpoint.baseUrl);
        } catch {
          continue;
        }
        const baseUrl = `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
        const key = `${kind} ${endpoint.type} ${baseUrl}`;
        if (!groups.has(key)) groups.set(key, { kind, type: endpoint.type, baseUrl, users: new Set() });
        groups.get(key).users.add(row.userId);
      }
    // Each host is resolved once, as a request would (a few seconds at most)
    const hosts = new Map<string, Promise<"public" | "private" | "unresolved">>();
    const destination = (url: URL) => {
      const hostname = url.hostname.replace(/^\[|\]$/g, "");
      if (!hosts.has(hostname))
        hosts.set(
          hostname,
          (async () => {
            const lookup = isIP(hostname)
              ? Promise.resolve([{ address: hostname }])
              : dns.lookup(hostname, { all: true });
            const timeout = new Promise<null>(resolve => setTimeout(() => resolve(null), 3000).unref());
            const records = await Promise.race([lookup, timeout]).catch((): null => null);
            if (!records?.length) return "unresolved";
            return records.every(record => isPublicAddress(record.address)) ? "public" : "private";
          })()
        );
      return hosts.get(hostname);
    };
    const endpoints = await Promise.all(
      [...groups.values()].map(async group => {
        const url = new URL(group.baseUrl);
        const approved = isAllowedPrivateHost(url) || policy.endpoints.some(endpoint => endpointMatches(endpoint, url));
        const reached = await destination(url);
        return {
          kind: group.kind,
          type: group.type,
          baseUrl: group.baseUrl,
          accounts: group.users.size,
          administratorAccounts: [...group.users].filter(id => administrators.has(id)).length,
          destination: reached,
          status: approved
            ? "approved"
            : reached === "private"
              ? "private"
              : policy.customEndpoints === "approved"
                ? "not_approved"
                : "public"
        };
      })
    );
    return { endpoints: endpoints.sort((a, b) => b.accounts - a.accounts || a.baseUrl.localeCompare(b.baseUrl)) };
  }

  /** Where only approved addresses may be used, a configuration with another one isn't saved. */
  private async requireApprovedEndpoints(user: UserEntity, config: AiConfiguration) {
    const policy = await this.endpointPolicy();
    if (policy.customEndpoints !== "approved" || user.isAdmin) return;
    const approved = (baseUrl: string) =>
      policy.endpoints.some(endpoint => endpointMatches(endpoint, new URL(baseUrl)));
    // Search is checked once it's set up: a key, or an MCP server (which may need none)
    const searchUsed = !!config.search.apiKey || config.search.type === "mcp";
    if (!approved(config.llm.baseUrl) || (searchUsed && !approved(config.search.baseUrl)))
      throw new AiError("ENDPOINT_NOT_APPROVED");
  }

  async saveConfiguration(user: UserEntity, value: SaveAiConfigurationDto) {
    await this.coordinator.requirePrivilege(user, UserPrivilegeType.ManageAiConfiguration);
    validateBaseUrl(value.llm.baseUrl);
    validateBaseUrl(value.search.baseUrl);
    const llm = normalizeLlmConfiguration(value.llm);
    const previous = await this.configuration.config(user.id);
    const maxConcurrentJobs = value.maxConcurrentJobs ?? previous.maxConcurrentJobs ?? 3;
    if (!Number.isInteger(maxConcurrentJobs) || maxConcurrentJobs < 1 || maxConcurrentJobs > 8)
      throw new AiError("INVALID_AI_CONCURRENCY");
    const config: AiConfiguration = {
      maxConcurrentJobs,
      modelPolicies: value.modelPolicies ?? previous.modelPolicies,
      sourcePolicy: value.sourcePolicy ?? previous.sourcePolicy ?? "optional",
      llm: {
        ...llm,
        apiKey: value.clearLlmKey
          ? ""
          : value.llm.apiKey || (value.llm.baseUrl === previous.llm.baseUrl ? previous.llm.apiKey : "")
      },
      search: {
        ...value.search,
        apiKey: value.clearSearchKey
          ? ""
          : value.search.apiKey || (value.search.baseUrl === previous.search.baseUrl ? previous.search.apiKey : "")
      },
      autoOnSave: false
    };
    await this.requireApprovedEndpoints(user, config);
    const resetRoles = await this.configuration.save(user.id, config);
    await this.coordinator.recordAiAudit(user, "configuration.save", undefined, {
      llmType: config.llm.type,
      searchType: config.search.type,
      maxConcurrentJobs
    });
    return {
      ...(await this.getConfiguration(user)),
      resetRoles: resetRoles ?? [],
      ...(value.llm.maxTokens != null && value.llm.maxTokens !== llm.maxTokens
        ? { adjustments: { maxTokens: { requested: value.llm.maxTokens, applied: llm.maxTokens } } }
        : {})
    };
  }

  async models(user: UserEntity) {
    await this.coordinator.requirePrivilege(user, UserPrivilegeType.ManageAiConfiguration);
    try {
      const models = await boundedDiagnosticCall(
        user.id,
        async () =>
          await this.coordinator.withRuntime(
            user.id,
            undefined,
            async () => await listModels((await this.configuration.config(user.id)).llm)
          )
      );
      await this.coordinator.recordAiAudit(user, "models.list", undefined, { success: true, count: models.length });
      return { models };
    } catch (error) {
      await this.coordinator.recordAiAudit(user, "models.list", undefined, {
        success: false,
        errorCode: error instanceof AiError ? error.code : "INTERNAL_ERROR"
      });
      throw error;
    }
  }

  async test(user: UserEntity, target: "llm" | "search") {
    await this.coordinator.requirePrivilege(user, UserPrivilegeType.ManageAiConfiguration);
    const start = Date.now();
    try {
      const config = await this.configuration.config(user.id);
      await boundedDiagnosticCall(
        user.id,
        async () =>
          await this.coordinator.withRuntime(user.id, undefined, async () => {
            if (target === "llm") await generateText(config.llm, "You are a connectivity test.", "Reply OK.");
            else await searchWeb(config.search, "Codeforces official programming contest");
          })
      );
      const elapsedMs = Date.now() - start;
      await this.coordinator.recordAiAudit(user, "connection.test", undefined, { success: true, target, elapsedMs });
      return { success: true, elapsedMs };
    } catch (error) {
      await this.coordinator.recordAiAudit(user, "connection.test", undefined, {
        success: false,
        target,
        elapsedMs: Date.now() - start,
        errorCode: error instanceof AiError ? error.code : "INTERNAL_ERROR"
      });
      throw error;
    }
  }

  async usageReport(user: UserEntity, days?: number) {
    if (!user) throw new AiError("PERMISSION_DENIED");
    const report = await this.usage.report(user.id, days);
    const policy = await this.userPolicy();
    const used = this.admission ? await this.admission.usage(user.id) : { tokens: 0, requests: 0, heldTokens: 0 };
    return {
      ...report,
      budget: {
        ...policy,
        windowHours: 24,
        usedTokens: used.tokens,
        usedRequests: used.requests,
        heldTokens: used.heldTokens
      }
    };
  }

  /** The limits that apply to every account; the number of simultaneous requests is the site's own concern. */
  private async userPolicy() {
    const { paused, userDailyTokens, userDailyRequests, jobRequests } = await this.coordinator.policy();
    return { paused, userDailyTokens, userDailyRequests, jobRequests };
  }

  async listJobs(user: UserEntity, problemId?: number) {
    if (!user) throw new AiError("PERMISSION_DENIED");
    const jobs = await this.jobs.find({
      where: { ownerId: user.id, ...(problemId ? { problemId } : {}) },
      order: { createdAt: "DESC" },
      take: 50
    });
    const panels = await serializeAiJobs(user, jobs, {
      workflow: this.workflow,
      usage: this.usage,
      evidence: this.evidence
    });
    const { paused } = await this.coordinator.policy();
    // The history itself remains the owner's. Check current access once per distinct
    // problem and permission set before returning any of its detailed panels.
    const access = new Map<string, Promise<boolean | "progressOnly">>();
    const eligible = await Promise.all(
      jobs.map(job => {
        const generation = compileAiTask(job.action, job.input).requiresGenerationRight;
        const key =
          job.action === "import" && job.input?.workflow === "draft_only"
            ? job.id
            : `${job.problemId}/${generation}/${!job.problemId && job.action === "import"}`;
        if (!access.has(key))
          access.set(
            key,
            this.coordinator.assertJobAccess(user, job, undefined, undefined, "progress").then(
              permission => (permission === "progressOnly" ? permission : true),
              error => {
                if (error instanceof AiError && ["PERMISSION_DENIED", "NO_SUCH_PROBLEM"].includes(error.code))
                  return false;
                throw error;
              }
            )
          );
        return access.get(key);
      })
    );
    const canRead = jobs.length && (await this.coordinator.canReadEvidence(user));
    return {
      jobs: panels.map((panel, index) => {
        if (!eligible[index] || !canRead) return withholdJobData(panel);
        return eligible[index] === "progressOnly" ? { ...panel, retryOptions: [], repairRoles: [] } : panel;
      }),
      paused
    };
  }

  private async resolveMaterial(
    user: UserEntity,
    input: AuthoringInput,
    authoring: boolean,
    hold?: (uuid: string) => Promise<void>
  ) {
    const result: AuthoringInput & StructuredImport = { ...input };
    delete result.nativeStatement;
    delete result.urlMaterial;
    delete result.problemUrl;
    let digest: string;
    let expires = Infinity;
    if (input.materialHandle) {
      if (input.action !== "import" || input.markdown != null || input.image != null || input.attachmentToken != null)
        throw new AiError("INVALID_IMPORT_MATERIAL");
      await this.coordinator.requirePrivilege(user, UserPrivilegeType.UseAi);
      await this.coordinator.requirePrivilege(user, UserPrivilegeType.ImportProblem);
      const { review, ...material } = await openMaterial(
        this.files,
        await this.configuration.loadKey(),
        user.id,
        input.materialHandle
      );
      if (material.urlMaterial) {
        if (!authoring) throw new AiError("AI_SCOPE_CONFIRMATION_REQUIRED");
        checkUrlSource(input, true);
        requireEnabledJudge(material.urlMaterial.judge);
        material.urlMaterial = reviewedUrl(material.urlMaterial, input.judgeReview);
        result.problemType = material.urlMaterial.statement.problemType;
        result.communicationMode = material.urlMaterial.statement.communicationMode;
      }
      Object.assign(result, material);
      digest = review;
      // openMaterial authenticated the handle, including its original deadline.
      expires = JSON.parse(Buffer.from(input.materialHandle.split(".")[0], "base64url").toString()).expires;
    }
    if (input.action === "import" && result.attachmentToken) {
      await this.coordinator.requirePrivilege(user, UserPrivilegeType.UseAi);
      await this.coordinator.requirePrivilege(user, UserPrivilegeType.ImportProblem);
      if (!(await this.problemAccess.userHasCreateProblemPermission(user))) throw new AiError("PERMISSION_DENIED");
      const upload = this.configuration.validateAttachmentToken(user, result.attachmentToken);
      if (hold) await hold(upload.uuid);
      else {
        await this.files.previewAiUpload(upload.uuid, upload.expires);
        expires = Math.min(expires, upload.expires);
      }
      if (result.markdown?.trim() || result.image) return { result, digest, expires };
      result.nativeStatement = await withAttachment(this.files, upload, "package", async ({ original, review }) => {
        if (digest && review.digest !== digest) throw new AiError("ATTACHMENT_REVIEW_CHANGED");
        digest = review.digest;
        return await packageStatement(original.path, this.types);
      });
      if (result.problemType && result.problemType !== result.nativeStatement.problemType)
        throw new AiError("AI_PROBLEM_TYPE_MISMATCH");
      result.problemType = result.nativeStatement.problemType;
      if (result.communicationMode && result.communicationMode !== result.nativeStatement.communicationMode)
        throw new AiError("INVALID_AI_PROTOCOL");
      result.communicationMode = result.nativeStatement.communicationMode;
      if (input.attachmentSelection) throw new AiError("INVALID_ATTACHMENT_SELECTION");
    }
    return { result, digest, expires };
  }

  private async validateStart(
    user: UserEntity,
    input: StartAiJobDto & StructuredImport,
    preview = false,
    policy?: AiPolicy,
    pendingUrl = false
  ) {
    let problem: Awaited<ReturnType<AiJobCoordinator["editable"]>>;
    await this.coordinator.requirePrivilege(user, UserPrivilegeType.UseAi);
    if (
      !preview &&
      !input.stageMaterial &&
      !input.materialHandle &&
      compileAiTask(input.action, input).requiresGenerationRight
    )
      await this.coordinator.requirePrivilege(user, UserPrivilegeType.GenerateTestdata);
    if (input.attachmentSelection !== undefined && (!input.attachmentToken || input.action !== "import"))
      throw new AiError("INVALID_ATTACHMENT_SELECTION");
    if (input.action === "import") {
      if (input.problemId != null) throw new AiError("INVALID_IMPORT_TARGET");
      await this.coordinator.requirePrivilege(user, UserPrivilegeType.ImportProblem);
      if (!(await this.problemAccess.userHasCreateProblemPermission(user))) throw new AiError("PERMISSION_DENIED");
      if (!input.markdown?.trim() && !input.image && !input.nativeStatement && !input.urlMaterial && !pendingUrl)
        throw new AiError("IMPORT_CONTENT_REQUIRED");
      resolveAiImportType(input.markdown || "", undefined, input.problemType);
      if (input.communicationMode && input.problemType && input.problemType !== "Communication")
        throw new AiError("INVALID_AI_PROTOCOL");
      if (input.image && (input.stageMaterial || input.materialHandle)) validateImage(input.image);
      if (input.image && !/^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(input.image))
        throw new AiError("INVALID_IMAGE");
    } else {
      if (input.problemType || input.communicationMode) throw new AiError("INVALID_AI_PROTOCOL");
      if (!input.problemId) throw new AiError("NO_SUCH_PROBLEM");
      problem = await this.coordinator.editable(user, input.problemId);
    }
    if (input.action === "import" && !pendingUrl && !input.problemType && input.markdown) {
      const detected = resolveAiImportType(input.markdown);
      if (detected !== "Traditional") input.problemType = detected;
    }
    const config = await this.configuration.config(user.id, undefined, true);
    const task = compileAiTask(input.action, input, config);
    if (!preview)
      task.checkConfiguration(
        input.action !== "import"
          ? input.action !== "difficulty"
          : task.actions.length > 1 || (!pendingUrl && !deterministicStatement(input))
      );
    const route = await jobRoute(
      this.jobs?.manager,
      user,
      input.action,
      problem?.type ?? input.problemType,
      task.testdata
    );
    const snapshot = problem && (await this.workflow.problemSnapshot(problem));
    const judging = snapshot && task.testdata ? judgePreview(input, undefined, snapshot) : undefined;
    if (judging) {
      if (!preview && judging.gaps.length) throw new AiError(judging.gaps[0]);
      const info = snapshot.judgeInfo;
      if (
        info &&
        (info.checker?.type === "custom" || info.interactor || info.manager || info.grader || info.extraSourceFiles)
      ) {
        const allowed = await this.coordinator.previewScope(user, input);
        if (!allowed.unavailable.length) {
          try {
            await this.workflow.preflightHelpers(problem, snapshot);
          } catch (error) {
            if (!preview || !(error instanceof AiError)) throw error;
            judging.gaps.push(error.code);
          }
        }
      }
    }
    const plan = planAttempt({
      action: input.action,
      pendingUrl,
      config,
      snapshot,
      input: { ...input, engine: route.engine, authoring: 1, features: aiJobFeatures() }
    });
    // The reader resolves the protocol. Until then only the lower bound is unavoidable.
    const run = authoringBudget(input.action, plan.task, plan.estimate, pendingUrl);
    const limits = policy ?? (await this.coordinator.policy());
    run(() => checkWorkflowBudget(input.action, task.testdata, limits, config.workflowLimits));
    return { config, route, snapshot, plan, run, judging };
  }

  async estimateAuthoring(user: UserEntity, input: AuthoringInput, signal?: AbortSignal) {
    if (!user || (input.expectedOwnerId !== undefined && input.expectedOwnerId !== user.id))
      throw new AiError("PERMISSION_DENIED");
    if (input.problemUrl !== undefined && input.action !== "import") throw new AiError("INVALID_IMPORT_TARGET");
    const limits = await this.coordinator.policy();
    if (input.action === "import") {
      const { view: result, config, route, run } = await this.importPlan(user, input, limits, signal);
      const { engine } = route;
      const materialHandle = result.materialHandle || input.materialHandle;
      if (input.attachmentSelection) {
        if (!result.attachmentReview) throw new AiError("INVALID_ATTACHMENT_SELECTION");
        checkedSelection(result.attachmentReview, input.attachmentSelection);
      }
      return {
        ...result,
        engine,
        limits,
        materialHandle,
        scopeDigest: run(() =>
          scopeDigest(user.id, { ...input, materialHandle }, config, limits, route, result.urlReview?.statement)
        )
      };
    }
    const { config, route, snapshot, plan, judging } = await this.validateStart(user, input, true, limits);
    const { engine } = route;
    const expectedRevision = snapshot.statementRevision;
    if (input.expectedRevision && input.expectedRevision !== expectedRevision)
      throw new AiError("PROBLEM_CHANGED_DURING_AI");
    const { task, estimate, phases } = plan;
    const summary = await this.coordinator.previewScope(user, input);
    const gaps: string[] = [...(judging?.gaps || [])];
    if (engine === "graph" && task.testdata && snapshot.type !== "Traditional")
      gaps.push("UNSUPPORTED_AI_TASK_CONTRACT");
    const optionalUnavailable = task.searchPolicy === "off" ? ["source"] : [];
    if (task.actions.some(a => a.name === "tutorial") && !summary.unavailable.length) {
      if (!task.testdata && !(await this.workflow.availableReference(input.problemId, snapshot)))
        gaps.push("TUTORIAL_CORRECTION_UNAVAILABLE");
      if (task.testdata && snapshot.isPublic && (needsReview(input, aiSite().preview) || route.review))
        optionalUnavailable.push("tutorial");
    }
    const scope = {
      ...summary,
      actions: task.actions.map(a => a.name),
      optionalUnavailable,
      gaps
    };
    return {
      scope,
      engine,
      limits,
      expectedRevision,
      ...(judging && { judging }),
      phases,
      estimatedGenerations: estimate,
      searchPolicy: task.searchPolicy,
      expectedCases: task.testdata ? task.count : 0,
      scopeDigest: scopeDigest(
        user.id,
        { ...input, expectedRevision },
        config,
        limits,
        route,
        undefined,
        snapshot.judgeInfo
      )
    };
  }

  async importPreflight(user: UserEntity, input: StartAiJobDto) {
    return (await this.importPlan(user, input)).view;
  }

  private async importPlan(user: UserEntity, input: AuthoringInput, limits?: AiPolicy, signal?: AbortSignal) {
    if (input.action !== "import") throw new AiError("INVALID_IMPORT_TARGET");
    const { problemUrl } = input;
    if (problemUrl !== undefined) {
      if (!limits || !input.stageMaterial) throw new AiError("INVALID_IMPORT_MATERIAL");
      checkUrlSource(input, false);
    }
    const { result, digest, expires } = await this.resolveMaterial(user, input, !!limits);
    if (problemUrl !== undefined) {
      // previewScope reads the owner and grants in a transaction that ends before any network activity.
      const permissions = await this.coordinator.previewScope(user, result);
      if (permissions.unavailable.length) throw new AiError("PERMISSION_DENIED");
      if (limits.paused) throw new AiError("AI_PAUSED");
      const pending = await this.validateStart(user, result, false, limits, true);
      await this.coordinator.checkNewJobCapacity(user.id, pending.plan.task.testdata);
      const judge = enabledUrlJudge(problemUrl);
      if (signal?.aborted) throw new UrlImportError("URL_TIMEOUT", "timeout");
      const page = await this.urlImports.read(user.id, problemUrl, signal);
      if (signal?.aborted) throw new UrlImportError("URL_TIMEOUT", "timeout");
      // Validate the exact JSON representation the handle and the job will retain.
      result.urlMaterial = checkedSnapshot(JSON.parse(JSON.stringify(page ?? null)));
      if (result.urlMaterial.judge !== judge) throw new UrlImportError("URL_ID_MISMATCH", "identity");
      result.problemType = result.urlMaterial.statement.problemType;
      result.communicationMode = result.urlMaterial.statement.communicationMode;
    }
    const { config, route, plan, run } = await this.validateStart(user, result, false, limits);
    const preview = aiImportPreflight(result, config, route.engine);
    const scope =
      input.stageMaterial || input.materialHandle ? await this.coordinator.previewScope(user, result) : undefined;
    const { task } = plan;
    const proposed = deterministicStatement(result);
    const judging = judgePreview(result, proposed);
    const gaps: string[] = [...judging.gaps];
    if (
      task.testdata &&
      route.engine === "graph" &&
      (result.problemType || proposed?.problemType || "Traditional") !== "Traditional"
    )
      gaps.push("UNSUPPORTED_AI_TASK_CONTRACT");
    if (task.actions.some(a => a.name === "tutorial") && proposed?.judgeInfo.fileIo) gaps.push("UNVERIFIED_AI_FILE_IO");
    const attachmentReview =
      result.attachmentToken && !result.nativeStatement ? await this.reviewAttachment(user, result) : undefined;
    if (attachmentReview && digest && attachmentReview.digest !== digest)
      throw new AiError("ATTACHMENT_REVIEW_CHANGED");
    const stage: Partial<Awaited<ReturnType<typeof stageMaterial>>> =
      input.stageMaterial && !input.materialHandle
        ? await stageMaterial(
            this.files,
            await this.configuration.loadKey(),
            user.id,
            result,
            attachmentReview?.digest ?? digest
          )
        : {};
    const deadline = Math.min(expires, stage.materialExpiresAt ? Date.parse(stage.materialExpiresAt) : Infinity);
    const view = {
      ...preview,
      ...stage,
      ...(result.urlMaterial && { urlReview: urlReview(result.urlMaterial) }),
      judging,
      ...(Number.isFinite(deadline) && { materialExpiresAt: new Date(deadline).toISOString() }),
      attachmentReview,
      scope: scope && {
        ...scope,
        actions: task.actions.map(a => a.name),
        gaps,
        ...(preview.searchPolicy === "off" ? { optionalUnavailable: ["source"] } : { optionalUnavailable: [] })
      }
    };
    this.coordinator.observeImportPreview?.(
      importRoute(result),
      importMode(
        judging.type,
        judging.adapter,
        ["constructive", "tolerance", "points", "special"].includes(
          result.judgeReview?.checker === "auto" || !result.judgeReview?.checker
            ? judging.comparison
            : result.judgeReview.checker
        )
      ),
      !!input.materialHandle,
      gaps[0] || (scope?.unavailable?.length ? "PERMISSION_DENIED" : undefined)
    );
    return { view, config, route, run };
  }

  private async reviewAttachment(user: UserEntity, input: StartAiJobDto) {
    const attachment = this.configuration.validateAttachmentToken(user, input.attachmentToken);
    const type = resolveAiImportType(input.markdown || "", undefined, input.problemType);
    return await withAttachment(this.files, attachment, type, async ({ review }) => review);
  }

  async start(user: UserEntity, input: StartAiJobDto, confirmation?: "v2") {
    if ("problemUrl" in input) throw new AiError("INVALID_IMPORT_MATERIAL");
    if (input.judgeReview && confirmation !== "v2") throw new AiError("AI_SCOPE_CONFIRMATION_REQUIRED");
    // Old browser tabs must not re-enable the removed automatic-on-save workflow.
    if (input.automatic) return { skipped: true };
    const retry = input.action === "import" && input.operationId;
    if (retry) {
      await this.coordinator.requirePrivilege(user, UserPrivilegeType.UseAi);
      await this.coordinator.requirePrivilege(user, UserPrivilegeType.ImportProblem);
    }
    let job = retry && (await this.coordinator.existingImport(user, input));
    if (job?.state?.importOrigin && !confirmation) throw new AiError("AI_SCOPE_CONFIRMATION_REQUIRED");
    if (!job) {
      let hold: Awaited<ReturnType<FileService["holdAiUpload"]>>;
      try {
        const { result, digest } = await this.resolveMaterial(user, input, confirmation === "v2", async uuid => {
          hold = await this.files.holdAiUpload(uuid);
        });
        if (result.urlMaterial && (!input.scopeDigest || !input.operationId || input.expectedOwnerId !== user.id))
          throw new AiError("AI_SCOPE_CONFIRMATION_REQUIRED");
        if (result.action === "import") {
          const gap = judgePreview(result, deterministicStatement(result)).gaps[0];
          if (gap) throw new AiError(gap);
        }
        const { run } = await this.validateStart(user, result);
        const attachment = result.action === "import" && result.attachmentToken && !result.nativeStatement;
        if (attachment) {
          const upload = this.configuration.validateAttachmentToken(user, result.attachmentToken);
          const type = resolveAiImportType(result.markdown || "", undefined, result.problemType);
          job = await withAttachment(this.files, upload, type, async ({ review, original }) => {
            if (digest && review.digest !== digest) throw new AiError("ATTACHMENT_REVIEW_CHANGED");
            const selection = checkedSelection(review, input.attachmentSelection);
            const archive = await sealAttachment(this.files, original, hold.archive);
            try {
              return await run(() => this.coordinator.enqueue(user, result, selection, input, archive, hold));
            } finally {
              // An alias, a rollback or an uncertain commit may all leave a prepared copy.
              // Registered objects survive this check.
              await this.files.discardSealedUpload(archive);
            }
          });
        } else
          job = await run(() =>
            this.coordinator.enqueue(user, result, input.attachmentSelection, input, undefined, hold)
          );
      } finally {
        await hold?.release();
      }
      await this.coordinator.recordAiAudit(user, "job.queue", job);
      this.coordinator.wake();
    }
    // An idempotent start may have found an already running job with completed data panels.
    const panel = serializeAiJob(job, this.workflow);
    return { job: job.problemId && !(await this.coordinator.canReadEvidence(user)) ? withholdJobData(panel) : panel };
  }

  async cancel(user: UserEntity, id: string) {
    if (!user) throw new AiError("PERMISSION_DENIED");
    await this.coordinator.cancel(user, id);
    return {};
  }

  // The job, if `user` may see the evidence of its failed runs
  private async evidenceJob(user: UserEntity, jobId: string) {
    if (!user) throw new AiError("PERMISSION_DENIED");
    const job = await this.jobs.findOneBy({ id: jobId, ownerId: user.id });
    if (!job) throw new AiError("NO_SUCH_JOB");
    await this.coordinator.assertEvidenceAccess(user, job);
    if (!this.evidence) throw new AiError("EVIDENCE_UNAVAILABLE");
    if (job.input?.engine === "graph") await hydrateGraph(job, this.jobs.manager.connection, this.files, true);
    return job;
  }

  /**
   * A job's failed runs, latest first: what failed, how, and previews of the evidence kept; and their replays, and
   * whether each can be replayed now.
   */
  async failures(user: UserEntity, jobId: string) {
    const job = await this.evidenceJob(user, jobId);
    const failures = await this.evidence.list(job);
    await this.coordinator.assertEvidenceAccess(user, job);
    if (!this.replays) return { failures };
    const problem = job.problemId ? await this.coordinator.editable(user, job.problemId) : null;
    return { failures: this.replays.annotate(job, problem?.type || null, failures) };
  }

  /** Replays a failure: its kept input, run again with the same check and the job's programs (see AiReplayService). */
  async replayFailure(user: UserEntity, value: { jobId: string; id: string }) {
    const job = await this.evidenceJob(user, value.jobId);
    if (!this.replays) throw new AiError("EVIDENCE_UNAVAILABLE");
    const problem = job.problemId ? await this.coordinator.editable(user, job.problemId) : null;
    return { replay: await this.replays.start(user, job, problem, value.id) };
  }

  /** What a repair changed in its program (review Part III, §8.1): a unified diff, its start if it's long. */
  async repairChange(user: UserEntity, value: { jobId: string; round: number }) {
    const job = await this.evidenceJob(user, value.jobId);
    const revision = ((job.state.repair as AiRepairState)?.revisions || []).find(item => item.round === value.round);
    if (revision && !repairVisible(revision, job.state)) throw new AiError("EVIDENCE_UNAVAILABLE");
    if (!revision?.diff) throw new AiError("NO_SUCH_REPAIR");
    const { text, added, removed, truncated } = revision.diff;
    return {
      round: revision.round,
      role: revision.role,
      from: revision.from,
      to: revision.to,
      text,
      added,
      removed,
      truncated
    };
  }

  /** A part of an artifact of a failed run, from `offset`. */
  async failureArtifact(
    user: UserEntity,
    value: { jobId: string; id: string; role: "input" | "actual" | "expected" | "diagnostics"; offset?: number }
  ) {
    const job = await this.evidenceJob(user, value.jobId);
    const result = await this.evidence.readArtifact(job, value.id, value.role, value.offset ?? 0);
    await this.coordinator.assertEvidenceAccess(user, job);
    return result;
  }

  /** A short-lived link to download an artifact of a failed run. */
  async downloadFailureArtifact(
    user: UserEntity,
    value: { jobId: string; id: string; role: "input" | "actual" | "expected" | "diagnostics" }
  ) {
    const job = await this.evidenceJob(user, value.jobId);
    const url = await this.evidence.downloadLink(job, value.id, value.role, () =>
      this.coordinator.assertEvidenceAccess(user, job)
    );
    await this.coordinator.recordAiAudit(user, "evidence.download", job, { observationId: value.id, role: value.role });
    return { url };
  }

  /**
   * Reopens a completed job's tutorial step to replace its tutorials' code with the reference solution its test data
   * was made and checked with (review Part III, H08); nothing else of the job runs again. (A failed job hasn't
   * finished its test data step: its tutorials are corrected after a retry.)
   */
  async correctTutorial(user: UserEntity, id: string) {
    await this.coordinator.requirePrivilege(user, UserPrivilegeType.UseAi);
    const job = await this.jobs.findOneBy({ id, ownerId: user.id });
    if (!job) throw new AiError("NO_SUCH_JOB");
    if (job.status !== "completed" || !job.problemId) throw new AiError("JOB_NOT_COMPLETED");
    await this.coordinator.requeue(
      user,
      job,
      async (current, problem, manager, owner) => {
        await this.coordinator.assertEvidenceRead(owner, manager);
        return await this.workflow.tutorialCorrectionState(current, problem, manager);
      },
      ["completed"]
    );
    await this.coordinator.recordAiAudit(user, "job.correct-tutorial", job);
    this.coordinator.wake();
    return {};
  }

  /** What an AI tutorial's code passed, for anyone who may read the tutorial (null when no AI job published it). */
  async tutorialStatus(user: UserEntity, discussionId: number) {
    return { tutorial: await this.workflow.tutorialStatus(user, discussionId) };
  }

  private async retryableJob(user: UserEntity, id: string) {
    await this.coordinator.requirePrivilege(user, UserPrivilegeType.UseAi);
    const job = await this.jobs.findOneBy({ id, ownerId: user.id });
    if (!job) throw new AiError("NO_SUCH_JOB");
    if (job.status !== "failed") throw new AiError("JOB_NOT_FAILED");
    if (job.problemId) await this.coordinator.editable(user, job.problemId);
    if (compileAiTask(job.action, job.input).requiresGenerationRight)
      await this.coordinator.requirePrivilege(user, UserPrivilegeType.GenerateTestdata);
    return job;
  }

  async retryPreview(user: UserEntity, id: string, retryFrom?: AiRetryFrom, role?: string) {
    const job = await this.retryableJob(user, id);
    return await this.coordinator.previewRequeue(user, job, async (current, problem, manager, owner) => {
      if (retryFrom || current.state.tutorialCorrection) await this.coordinator.assertEvidenceRead(owner, manager);
      return (await this.workflow.planRetry(current, problem, manager, retryFrom, role)).preview;
    });
  }

  async retry(user: UserEntity, id: string, retryFrom?: AiRetryFrom, role?: string) {
    const job = await this.retryableJob(user, id);
    // An approved scoring change is recorded with what was approved
    const review = retryFrom === "replace-scoring" ? job.state.scoringReview : undefined;
    await this.coordinator.requeue(user, job, async (current, problem, manager, owner) => {
      if (retryFrom || current.state.tutorialCorrection) await this.coordinator.assertEvidenceRead(owner, manager);
      return (await this.workflow.planRetry(current, problem, manager, retryFrom, role)).state;
    });
    await this.coordinator.recordAiAudit(user, "job.retry", job, {
      retryFrom: retryFrom || "default",
      ...(retryFrom === "repair" ? { role } : {}),
      ...(review ? { scoringFrom: review.currentDigest, scoringTo: review.proposedDigest } : {})
    });
    this.coordinator.wake();
    return {};
  }
}
