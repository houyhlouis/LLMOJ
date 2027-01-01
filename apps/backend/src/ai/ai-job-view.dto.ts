import { ApiExtraModels, ApiProperty, ApiSchema, getSchemaPath } from "@nestjs/swagger";

import type { Entry, Review } from "./ai-attachment-review";
import type { TranslationReview } from "./ai-translation";
import { urlOriginView } from "./ai-url-material";
import { authoringValidationView } from "./v2/views";
import { dto } from "./v2/schema";

import { AiMeasurementsDto } from "./observability/measurement.dto";

import { BuildProvenanceDto, WorkerProvenanceDto } from "../health/build-provenance.dto";

/** Response envelopes also carry the existing expected-error shape. Conditional replies omit payload fields. */
export class AiViewResponseDto {
  error?: string;

  message?: string;

  unchanged?: boolean;
}
export class AiAttentionDto {
  /** Extensible code; clients display message for unknown codes. */
  code: string;

  message: string;

  retryable: boolean;

  /** Detail only: typed workflow decision and its data. */
  kind?: string;

  @ApiProperty({ type: Object, required: false }) data?: Record<string, unknown>;
}
export class AiJobProblemDto {
  id: number;

  @ApiProperty({ nullable: true }) displayId: number;

  @ApiProperty({ nullable: true }) title: string;
}
export class AiJobStageDto {
  @ApiProperty({
    enum: [
      "queued",
      "import",
      "source",
      "metadata",
      "planning",
      "programs",
      "qualification",
      "repair",
      "publication",
      "completed",
      "cancelled",
      "other"
    ]
  })
  kind: string;

  step: string;

  @ApiProperty({ nullable: true, format: "date-time" }) startedAt: string;

  @ApiProperty({ nullable: true }) elapsedMs: number;
}
export class AiRelevantActionDto {
  @ApiProperty({ enum: ["cancel", "retry", "details"] }) kind: string;

  jobId: string;
}
export class AiPublicationDto {
  @ApiProperty({ enum: ["none", "pending", "active", "stale", "superseded", "discarded", "expired", "unknown"] })
  state: string;

  @ApiProperty({ nullable: true }) activated: number;
}
export class AiJobSummaryDto {
  id: string;

  @ApiProperty({ type: AiPublicationDto, required: false }) publication?: AiPublicationDto;

  @ApiProperty({ nullable: true, type: AiJobProblemDto }) problem: AiJobProblemDto;

  action: string;

  state: string;

  stage: AiJobStageDto;

  @ApiProperty({ nullable: true, type: AiAttentionDto }) attention: AiAttentionDto;

  relevantAction: AiRelevantActionDto;

  @ApiProperty({ format: "date-time" }) createdAt: string;

  updatedAt: string;

  revision: number;
}
export class AiJobSummaryResponseDto extends AiViewResponseDto {
  version?: string;

  @ApiProperty({ enum: ["active", "attention", "history"], required: false }) section?: string;

  total?: number;

  paused?: boolean;

  @ApiProperty({ nullable: true, required: false }) nextCursor?: string;

  jobs?: AiJobSummaryDto[];
}
export class AiStageAttemptDto {
  id: string;

  attempt: number;

  stage: string;

  step: string;

  startedAt: string;

  endedAt?: string;

  outcome?: string;

  scope?: string;

  parentId?: string;

  workflowAttempt?: number;

  generationId?: string;

  status?: string;

  model?: string;

  requestedModel?: string;

  action?: string;

  purpose?: string;

  promptVersion?: number;

  renderedDigest?: string;

  policy?: string;

  promptBytes?: number;

  outputBytes?: number;

  durationMs?: number;

  requests?: number;

  responsePolls?: number;

  failedRequests?: number;

  reuses?: string[];

  invalidates?: string[];

  @ApiProperty({ type: [Object], required: false }) resumptions?: Record<string, unknown>[];

  @ApiProperty({ type: Object, required: false }) deployment?: Record<string, unknown>;
}
export class AiTimelineDto {
  entries: AiStageAttemptDto[];

  omitted: number;

  legacyHistoryUnavailable: boolean;
}
export class AiCaseCountersDto {
  requested: number;

  @ApiProperty({ nullable: true }) planned: number;

  @ApiProperty({ nullable: true }) generated: number;

  @ApiProperty({ nullable: true }) qualified: number;

  @ApiProperty({ nullable: true }) activated: number;
}
export class AiJobCountersDto {
  cases: AiCaseCountersDto;

  logicalGenerations: number;

  legacyGenerationRequests: number;

  responsePolls: number;

  failedProviderRequests: number;

  initialPlanRejections?: number;
  rejectedPlans: number;

  invalidCandidates: number;

  failedQualifications: number;
}
export class AiGenerationCancellationDto {
  @ApiProperty({ nullable: true }) id: string;

  @ApiProperty({ nullable: true }) stageId: string;

  @ApiProperty({ nullable: true }) purpose: string;

  requestAttempts: number;

  lifecycle: string;

  @ApiProperty({ nullable: true }) terminalStatus: string;

  @ApiProperty({ enum: ["not_requested", "requested", "confirmed", "failed", "unsupported", "not_needed"] })
  status: string;

  @ApiProperty({ nullable: true }) error: string;

  createdAt: string;

  identityStatus: string;
}
export class AiProviderCancellationDto {
  localCancelled: boolean;

  truncated: boolean;

  generations: AiGenerationCancellationDto[];
}
export class AiRetryExplanationDto {
  options: string[];

  roles: string[];

  reuses: string[];

  invalidates: string[];

  newProviderGeneration: boolean;
}
export class AiProviderRequestFailureDto {
  target: string;

  provider: string;

  host: string;

  @ApiProperty({ nullable: true }) model: string;

  id: string;

  @ApiProperty({ nullable: true }) purpose: string;

  @ApiProperty({ nullable: true }) stageId: string;

  @ApiProperty({ nullable: true }) generationId: string;

  operation: string;

  @ApiProperty({ nullable: true }) errorCode: string;

  @ApiProperty({ type: Object, nullable: true }) diagnostics: Record<string, unknown>;

  createdAt: string;
}
const metricsSchema = { description: "Measured AI import work.", additionalProperties: false };
const measured = { type: Number, nullable: true };
@ApiSchema(metricsSchema)
class AiWorkCountsDto {
  @ApiProperty(measured) fresh: number;
  @ApiProperty(measured) reused: number;
}
@ApiSchema(metricsSchema)
class AiMetricTokensDto {
  @ApiProperty(measured) input: number;
  @ApiProperty(measured) cachedInput: number;
  @ApiProperty(measured) output: number;
}
@ApiSchema(metricsSchema)
class AiRoleMetricsDto {
  @ApiProperty() role: string;
  @ApiProperty() purpose: string;
  @ApiProperty({ type: String, nullable: true }) model: string;
  @ApiProperty() generations: number;
  @ApiProperty() searches: number;
  @ApiProperty() polls: number;
  @ApiProperty() retries: number;
  @ApiProperty() resumptions: number;
  @ApiProperty({
    type: "object",
    nullable: true,
    additionalProperties: false,
    properties: { input: { type: "number" }, cachedInput: { type: "number" }, output: { type: "number" } },
    required: ["input", "cachedInput", "output"]
  })
  tokens: AiMetricTokensDto;
  @ApiProperty({ type: AiMetricTokensDto }) reportedTokens: AiMetricTokensDto;
}
@ApiSchema(metricsSchema)
class AiPhaseMetricsDto {
  @ApiProperty(measured) providerMs: number;
  @ApiProperty(measured) queueWaitMs: number;
  @ApiProperty({ type: AiWorkCountsDto }) compilations: AiWorkCountsDto;
  @ApiProperty({ type: AiWorkCountsDto }) seedRuns: AiWorkCountsDto;
  @ApiProperty(measured) objectBytes: number;
  @ApiProperty(measured) firstDraftMs: number;
  @ApiProperty(measured) activationMs: number;
  @ApiProperty() unmeasuredRuns: number;
}
@ApiSchema(metricsSchema)
export class AiJobMetricsDto {
  @ApiProperty({ type: [AiRoleMetricsDto] }) roles: AiRoleMetricsDto[];
  @ApiProperty({ type: AiPhaseMetricsDto }) phases: AiPhaseMetricsDto;
  @ApiProperty({ type: String, nullable: true }) priceTableVersion: string;
}
const administratorDetail = {
  description: "Changed metrics-only detail for an administrator without owner access.",
  additionalProperties: false
};
@ApiSchema(administratorDetail)
export class AiJobAdministratorDetailDto {
  @ApiProperty({ type: Boolean, enum: [false] }) unchanged: false;
  @ApiProperty() id: string;
  @ApiProperty() revision: number;
  @ApiProperty({ nullable: true, type: AiJobMetricsDto }) metrics: AiJobMetricsDto | null;
}

class AiTranslationChangeDto {
  @ApiProperty({ enum: ["title", "sectionTitle", "text"] }) field: "title" | "sectionTitle" | "text";
  @ApiProperty({ required: false }) sectionIndex?: number;
  @ApiProperty() current: string;
  @ApiProperty() proposed: string;
}

class AiTranslationReviewDto implements TranslationReview {
  @ApiProperty() revision: string;
  @ApiProperty({ enum: ["zh_CN", "en_US"] }) locale: TranslationReview["locale"];
  @ApiProperty({ enum: ["absent", "untouched", "partial", "complete"] }) state: TranslationReview["state"];
  @ApiProperty({ type: [AiTranslationChangeDto] }) changes: AiTranslationChangeDto[];
}

const AiAuthoringValidationDto = dto("AiAuthoringValidationDto", authoringValidationView);
const AiImportOriginDto = dto("AiImportOriginDto", urlOriginView);

// Retain the common envelope's fields for clients generated from the object schema.
const detailVariants = {
  description: "Job detail, administrator metrics, an unchanged revision or an expected error.",
  oneOf: [
    {
      required: ["unchanged", "id", "revision", "summary"],
      properties: { unchanged: { type: "boolean", enum: [false] } }
    },
    { $ref: getSchemaPath(AiJobAdministratorDetailDto) },
    {
      type: "object",
      additionalProperties: false,
      required: ["unchanged", "id", "revision"],
      properties: { unchanged: { type: "boolean", enum: [true] }, id: { type: "string" }, revision: { type: "number" } }
    },
    {
      type: "object",
      additionalProperties: false,
      required: ["error"],
      properties: { error: { type: "string" }, message: { type: "string" } }
    }
  ]
};
@ApiExtraModels(AiJobAdministratorDetailDto)
@ApiSchema(detailVariants)
export class AiJobDetailResponseDto extends AiViewResponseDto {
  @ApiProperty({ type: AiAuthoringValidationDto, required: false }) authoringValidation?: InstanceType<
    typeof AiAuthoringValidationDto
  >;
  @ApiProperty({ required: false }) testDataWithheld?: boolean;
  @ApiProperty({ type: AiPublicationDto, required: false }) publication?: AiPublicationDto;
  @ApiProperty({ type: AiTranslationReviewDto, required: false }) translationReview?: AiTranslationReviewDto;
  @ApiProperty({ type: AiImportOriginDto, required: false }) importOrigin?: InstanceType<typeof AiImportOriginDto>;

  @ApiProperty({ nullable: true, required: false, type: AiMeasurementsDto }) measurements?: AiMeasurementsDto;

  @ApiProperty({ nullable: true, required: false, type: AiJobMetricsDto }) metrics?: AiJobMetricsDto;

  @ApiProperty({ nullable: true, required: false }) errorCode?: string;
  @ApiProperty({ type: Object, required: false }) failureDetail?: { reason: string; locale?: string; group?: number };
  @ApiProperty({ type: [Object], required: false }) challengeCoverage?: Array<{
    ordinal: number;
    group: number;
    passed: number;
    wrong: number;
    resource: number;
    runtime: number;
  }>;
  repeatedZeroPass?: boolean;
  activeCases?: number;
  missingTutorials?: string[];

  requestFailures?: AiProviderRequestFailureDto[];

  warnings?: string[];

  id?: string;

  revision?: number;

  /** The same legacy job/panel serialization as /ai/jobs; only present on changed detail replies. */
  @ApiProperty({ type: Object, required: false }) job?: Record<string, unknown>;

  @ApiProperty({ nullable: true, required: false, type: AiAttentionDto }) blockingReason?: AiAttentionDto;

  summary?: AiJobSummaryDto;

  @ApiProperty({ type: Object, required: false }) technical?: Record<string, unknown>;

  timeline?: AiTimelineDto;

  @ApiProperty({ type: Object, required: false }) runs?: Record<string, unknown>;

  retry?: AiRetryExplanationDto;

  counters?: AiJobCountersDto;

  @ApiProperty({ type: Object, required: false }) usage?: Record<string, unknown>;

  provenance?: string;

  @ApiProperty({ type: Object, nullable: true, required: false }) ioProfile?: Record<string, unknown>;

  providerCancellation?: AiProviderCancellationDto;

  @ApiProperty({ type: [Object], required: false }) planIssues?: Record<string, unknown>[];

  @ApiProperty({ type: Object, nullable: true, required: false }) planRepair?: Record<string, unknown>;

  @ApiProperty({ type: Object, nullable: true, required: false }) allocationReview?: Record<string, unknown>;

  @ApiProperty({ type: Object, nullable: true, required: false }) scoringReview?: Record<string, unknown>;

  @ApiProperty({ type: [Object], required: false }) failures?: Record<string, unknown>[];

  @ApiProperty({ type: Object, required: false }) retention?: Record<string, unknown>;
}
export class AiAllocationApprovalResponseDto extends AiViewResponseDto {
  queued?: boolean;

  id?: string;
}
class AiArtifactIdentityDto {
  @ApiProperty({ type: String, nullable: true }) sha256: string | null;

  @ApiProperty({ enum: ["available", "missing", "truncated"] }) status: string;

  @ApiProperty() basis: string;

  @ApiProperty({ type: BuildProvenanceDto }) provenance: BuildProvenanceDto;
}
class AiBackendIdentityDto extends AiArtifactIdentityDto {
  @ApiProperty({ format: "date-time" }) capturedAt: string;
}
class AiWorkerIdentityDto {
  @ApiProperty() id: number;

  @ApiProperty() online: boolean;

  @ApiProperty({ type: String, nullable: true }) build: string | null;

  @ApiProperty({ type: WorkerProvenanceDto }) provenance: WorkerProvenanceDto;

  @ApiProperty({ type: String, nullable: true }) sandboxImage: string | null;

  @ApiProperty({ type: Number, nullable: true }) protocolVersion: number | null;

  @ApiProperty({ type: [Number] }) qualityPolicies: number[];

  @ApiProperty({ type: [Number] }) receiptVersions: number[];

  @ApiProperty({ type: Object, nullable: true }) taskCapabilities: Record<string, unknown> | null;
}
export class AiDeploymentIdentityResponseDto extends AiViewResponseDto {
  @ApiProperty({ type: AiBackendIdentityDto, required: false }) backend?: AiBackendIdentityDto;

  @ApiProperty({ type: AiArtifactIdentityDto, required: false }) frontend?: AiArtifactIdentityDto;

  qualityPolicyVersion?: number;

  receiptVersion?: number;

  executionProtocolVersion?: number;

  @ApiProperty({ type: Object, required: false }) schema?: Record<string, unknown>;

  @ApiProperty({ type: Object, required: false }) usageIdentityColumns?: Record<string, boolean>;

  @ApiProperty({ type: [AiWorkerIdentityDto], required: false }) workers?: AiWorkerIdentityDto[];

  workersTruncated?: boolean;
}
export class AiDiagnosticExportResponseDto extends AiViewResponseDto {
  @ApiProperty({ type: Object, required: false }) sections?: Record<string, unknown>;

  exportVersion?: number;

  exportedAt?: string;

  excluded?: string[];

  @ApiProperty({ type: Object, required: false }) deployment?: Record<string, unknown>;

  @ApiProperty({ type: Object, required: false }) job?: Record<string, unknown>;

  @ApiProperty({ type: Object, required: false }) detail?: Record<string, unknown>;

  @ApiProperty({ type: Object, required: false }) requests?: Record<string, unknown>;

  @ApiProperty({ type: Object, required: false }) requestHistory?: Record<string, unknown>;

  @ApiProperty({ type: Object, required: false }) planProposal?: Record<string, unknown>;

  @ApiProperty({ type: Object, required: false }) repairs?: Record<string, unknown>;

  @ApiProperty({ type: Object, required: false }) ioProfile?: Record<string, unknown>;
}

class AiGenerationRangeDto {
  min: number;
  max: number;
}

class AiGenerationContingencyDto {
  step: string;
  max: number;
}

class AiGenerationEstimateDto extends AiGenerationRangeDto {
  ordinary: AiGenerationRangeDto;
  contingent: AiGenerationRangeDto;
  maximum: number;
  contingencies: AiGenerationContingencyDto[];
}

class AiImportPhaseDto {
  action: string;
  purpose: string;
  model?: string;
  optional: boolean;
}

class AiImportSourcesDto {
  @ApiProperty({ enum: ["photo", "markdown", "text", "package", "url"] }) kind: string;
  attachment: boolean;
}

class AiAttachmentEntryDto implements Entry {
  @ApiProperty() id: string;
  @ApiProperty() archivePath: string;
  @ApiProperty() filename: string;
  @ApiProperty() size: number;
  @ApiProperty({ enum: ["public_attachment", "public_header", "private_helper", "validation_pair", "unknown"] })
  kind: Entry["kind"];
  @ApiProperty() selectable: boolean;
  @ApiProperty({ required: false }) pairId?: string;
  @ApiProperty({ enum: ["input", "output"], required: false }) role?: Entry["role"];
}

class AiAttachmentReviewDto implements Review {
  @ApiProperty() digest: string;
  @ApiProperty({ type: [AiAttachmentEntryDto] }) entries: AiAttachmentEntryDto[];
  @ApiProperty({ type: [String] }) skippedFiles: string[];
  @ApiProperty({ type: Boolean, enum: [true] }) originalPrivate: true;
}

class AiImportScopeDto {
  @ApiProperty({ type: [String] }) gaps: string[];
  @ApiProperty({ type: [String] }) actions: string[];
  @ApiProperty({ type: [String] }) requirements: string[];
  @ApiProperty({ type: [String] }) unavailable: string[];
  @ApiProperty({ type: [String] }) optionalUnavailable: string[];
}
class AiAuthoringLimitsDto {
  jobRequests: number;
  userDailyRequests: number;
  userDailyTokens: number;
  concurrentRequests: number;
  paused: boolean;
}

export class AiImportPreflightResponseDto extends AiViewResponseDto {
  scopeDigest?: string;
  expectedRevision?: string;
  @ApiProperty({ type: AiAuthoringLimitsDto, required: false }) limits?: AiAuthoringLimitsDto;
  @ApiProperty({ enum: ["legacy", "graph"], required: false }) engine?: string;
  @ApiProperty({ type: AiAttachmentReviewDto, required: false }) attachmentReview?: AiAttachmentReviewDto;
  @ApiProperty({ type: AiImportScopeDto, required: false }) scope?: AiImportScopeDto;
  materialHandle?: string;
  materialExpiresAt?: string;
  @ApiProperty({ enum: ["structured", "model"], required: false }) extraction?: string;
  phases?: AiImportPhaseDto[];
  sources?: AiImportSourcesDto;
  @ApiProperty({ enum: ["required", "optional", "off"], required: false }) searchPolicy?: string;
  expectedCases?: number;
  estimatedGenerations?: AiGenerationEstimateDto;
}

class AiRetryStepDto {
  step: string;
}

class AiRepeatedStepDto extends AiRetryStepDto {
  reason: string;
}

export class AiRetryPreviewResponseDto extends AiViewResponseDto {
  @ApiProperty({ required: false, enum: ["identical", "changed", "correction", "unknown"] })
  requestMatch?: string;
  @ApiProperty({ type: Number, nullable: true }) attemptSeconds?: number | null;
  repeats?: AiRepeatedStepDto[];
  reuses?: AiRetryStepDto[];
  newGenerations?: AiGenerationEstimateDto;
}
