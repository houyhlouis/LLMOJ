// This file is generated automatically, do NOT modify it.

declare namespace ApiTypes {
  export interface AddJudgeClientRequestDto {
    name: string;
    allowedHosts: string[];
  }
  export interface AddJudgeClientResponseDto {
    error?: "PERMISSION_DENIED" | "REAUTHENTICATION_REQUIRED";
    judgeClient?: ApiTypes.JudgeClientInfoDto;
  }
  export interface AddProblemFileRequestDto {
    problemId: number;
    type: "TestData" | "AdditionalFile";
    filename: string;
    uploadInfo: ApiTypes.FileUploadInfoDto;
  }
  export interface AddProblemFileResponseDto {
    error?:
      | "NO_SUCH_PROBLEM"
      | "PERMISSION_DENIED"
      | "TOO_MANY_FILES"
      | "TOTAL_SIZE_TOO_LARGE"
      | "FILE_UUID_EXISTS"
      | "FILE_NOT_UPLOADED";
    signedUploadRequest?: ApiTypes.SignedFileUploadRequestDto;
  }
  export interface AddUserToGroupRequestDto {
    userId: number;
    groupId: number;
  }
  export interface AddUserToGroupResponseDto {
    error?: "PERMISSION_DENIED" | "NO_SUCH_USER" | "NO_SUCH_GROUP" | "USER_ALREADY_IN_GROUP";
  }
  export interface AiAccountingDto {
    requests: number;
    covered: number;
    complete: boolean;
    truncated: boolean;
    input: number | null;
    uncached: number | null;
    read: number | null;
    write: number | null;
    output: number | null;
    reasoning: number | null;
    searchCredits: number | null;
    cost: number | null;
    currency: string | null;
    priceTableVersion: string | null;
  }
  export interface AiAdmittedV2Dto {
    version: 1;
    id: string; // uuid ^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$
    revision: number;
  }
  export interface AiAllocationApprovalDto {
    digest: string; // ^[a-f0-9]{64}$
    id: string;
  }
  export interface AiAllocationApprovalResponseDto {
    queued?: boolean;
    id?: string;
    error?: string;
    message?: string;
    unchanged?: boolean;
  }
  export interface AiApprovedEndpointDto {
    /**
     * Shown to users who choose it.
     */
    name: string;
    /**
     * The API it speaks.
     */
    type: "chat" | "responses" | "anthropic" | "tavily" | "mcp";
    /**
     * Requests with this origin, at or below this path, are approved.
     */
    baseUrl: string;
  }
  export interface AiArtifactIdentityDto {
    sha256: string | null;
    status: "available" | "missing" | "truncated";
    basis: string;
    provenance: ApiTypes.BuildProvenanceDto;
  }
  export interface AiArtifactsV2Dto {
    version: 1;
    id: string; // uuid ^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$
    revision: number;
    expired: boolean;
    artifacts: {
      role:
        | "statement"
        | "specification"
        | "settings"
        | "sample"
        | "header"
        | "plan"
        | "solution"
        | "oracle"
        | "generator"
        | "small-generator"
        | "validator"
        | "checker"
        | "challenge"
        | "alternative"
        | "grader"
        | "manager"
        | "interactor"
        | "input"
        | "answer"
        | "build"
        | "comparison"
        | "evidence"
        | "report"
        | "manifest"
        | "workspace"
        | "proposal"
        | "patch"
        | "context"
        | "tutorial";
      ref: {
        id: string; // uuid ^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$
        revision: number;
        digest: string; // ^[a-f0-9]{64}$
      } | null;
      bytes: null | number;
      availability: "retained" | "legacy" | "expired" | "missing";
      expiresAt: string | null; // date-time
    }[];
    truncated: boolean;
  }
  export interface AiAttachmentEntryDto {
    id: string;
    archivePath: string;
    filename: string;
    size: number;
    kind: "public_attachment" | "public_header" | "private_helper" | "validation_pair" | "unknown";
    selectable: boolean;
    pairId?: string;
    role?: "input" | "output";
  }
  export interface AiAttachmentReviewDto {
    digest: string;
    entries: ApiTypes.AiAttachmentEntryDto[];
    skippedFiles: string[];
    originalPrivate: "true";
  }
  export interface AiAttachmentSelectionDto {
    digest: string;
    publicFileIds: string[];
  }
  export interface AiAttentionDto {
    data?: {
      [name: string]: any;
    };
    code: string;
    message: string;
    retryable: boolean;
    kind?: string;
  }
  export interface AiAuthoringEstimateV2Dto {
    limits?: ApiTypes.AiAuthoringLimitsDto;
    engine?: "legacy" | "graph";
    attachmentReview?: ApiTypes.AiAttachmentReviewDto;
    scope?: ApiTypes.AiImportScopeDto;
    extraction?: "structured" | "model";
    searchPolicy?: "required" | "optional" | "off";
    judging?: {};
    goal: "import" | "metadata" | "translate" | "tutorial" | "complete";
    urlReview?: ApiTypes.AiUrlReviewDto;
    scopeDigest?: string;
    expectedRevision?: string;
    materialHandle?: string;
    materialExpiresAt?: string;
    phases?: ApiTypes.AiImportPhaseDto[];
    sources?: ApiTypes.AiImportSourcesDto;
    expectedCases?: number;
    estimatedGenerations?: ApiTypes.AiGenerationEstimateDto;
    error?: string;
    message?: string;
    unchanged?: boolean;
  }
  export interface AiAuthoringLimitsDto {
    jobRequests: number;
    userDailyRequests: number;
    userDailyTokens: number;
    concurrentRequests: number;
    paused: boolean;
  }
  export interface AiAuthoringValidationDto {
    version: 1;
    initialRejected: number;
    programsRejected: number;
    baselines: number;
    history: {
      stage: "initial_plan" | "program" | "preflight" | "target_selection";
      role:
        | "plan"
        | "plan-repair"
        | "make"
        | "checker"
        | "validator"
        | "interactor"
        | "manager"
        | "grader"
        | "std"
        | "small-make"
        | "oracle"
        | "alternative"
        | "challenge"
        | "challenge-repair"
        | "target-replacement";
      attempt: number;
      reason:
        | "unknown_key"
        | "missing_field"
        | "type_mismatch"
        | "invalid_json"
        | "out_of_range"
        | "id_duplicate"
        | "score_total"
        | "coverage_too_many"
        | "text_too_long"
        | "empty_text"
        | "resource_limits"
        | "protocol_conflict"
        | "invalid_envelope"
        | "empty_program"
        | "program_too_large"
        | "missing_entry"
        | "target_infeasible"
        | "public_baseline"
        | "private_baseline"
        | "replacement_invalid";
      field:
        | "plan"
        | "subtasks"
        | "subtask"
        | "scoringType"
        | "dependencies"
        | "id"
        | "points"
        | "constraints"
        | "coverage"
        | "needsSpj"
        | "spjReason"
        | "checkerExample"
        | "caseSensitive"
        | "outputComparison"
        | "timeLimitMs"
        | "memoryLimitMiB"
        | "fileIo"
        | "inputFilename"
        | "outputFilename"
        | "protocolInputFormat"
        | "protocolDescription"
        | "publicInterface"
        | "communicationMode"
        | "program"
        | "target";
      next: "correct" | "replace" | "review";
      remaining: number;
      index?: number;
      ordinal?: number;
      bytes?: number;
      limit?: number;
      sample?: number;
      verdict?: "WA" | "TLE" | "MLE" | "RE";
    }[];
  }
  export interface AiBackendIdentityDto {
    sha256: string | null;
    status: "available" | "missing" | "truncated";
    basis: string;
    provenance: ApiTypes.BuildProvenanceDto;
    capturedAt: string; // date-time
  }
  export interface AiCancelV2Dto {
    expectedRevision: number;
    attempt?: number;
  }
  export interface AiCancelledV2Dto {
    version: 1;
    id: string; // uuid ^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$
    revision: number;
    status: "queued" | "running" | "completed" | "failed" | "cancelled";
    cancellation: {
      state: "requested" | "stopping" | "stopped" | "unknown";
      fence: null | number;
      facts: (
        | "requested"
        | "stopping"
        | "local-stopped"
        | "remote-acknowledged"
        | "provider-confirmed"
        | "provider-unknown"
        | "cleanup-complete"
        | "accounting-complete"
      )[];
      provider: "confirmed" | "unknown" | "pending" | "none";
      remote: "acknowledged" | "expired" | "pending" | "none" | "unknown";
      cleanup: boolean;
      settled: boolean;
    } | null;
    publication: {
      state: "none" | "pending" | "active" | "stale" | "superseded" | "discarded" | "expired" | "unknown";
      activated: null | number;
    };
  }
  export interface AiCandidateApprovalDto {
    jobId: string;
    digest: string; // ^[a-f0-9]{64}$
    waiver?: ApiTypes.AiComparisonWaiverDto;
  }
  export interface AiCaseCountersDto {
    planned: number | null;
    generated: number | null;
    qualified: number | null;
    activated: number | null;
    requested: number;
  }
  export interface AiComparisonWaiverDto {
    digest: string;
    reason: string;
  }
  export interface AiCompleteEstimateV2Dto {
    goal: "complete";
    expectedOwnerId?: number;
    problemId?: number;
    expectedRevision?: string;
    judgeReview?: {
      sourceDigest?: string; // ^[a-f0-9]{64}$
      confirmed?: boolean;
      type?: "Traditional" | "Interaction" | "Communication";
      mode?: "grader" | "run-twice";
      timeLimit?: number;
      memoryLimit?: number;
      input?: string;
      output?: string;
      checker?: "auto" | "exact" | "tolerance" | "constructive" | "points" | "existing";
      scoring?: "source" | "Sum" | "GroupMin";
      samples?: "transcript" | "fixture" | "harness" | "none";
      fixture?: string;
    };
    materialHandle?: string;
    attachmentSelection?: {
      digest: string; // ^[a-f0-9]{64}$
      publicFileIds: string /* ^[a-f0-9]{64}$ */[];
    };
    problemType?: "Traditional" | "Interaction" | "Communication";
    communicationMode?: "run-twice" | "grader";
    problemUrl?: string;
    markdown?: string;
    image?: string;
    attachmentToken?: string;
    metadataSteps?: ("source" | "translate" | "tags" | "difficulty")[];
    workflow?: "default" | "qualify_first";
    skipTutorial?: boolean;
    count?: number;
    corpusPolicy?: "private" | "summaries" | "model_visible";
    allocationMode?: "coverage" | "score_ratio";
    candidatePreview?: boolean;
    candidateSubmissionIds?: number[];
  }
  export interface AiCompleteStartV2Dto {
    goal: "complete";
    expectedOwnerId: number;
    clientOperationId: string; // uuid ^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$
    scopeDigest: string; // ^[a-f0-9]{64}$
    problemId?: number;
    expectedRevision?: string;
    judgeReview?: {
      sourceDigest?: string; // ^[a-f0-9]{64}$
      confirmed?: boolean;
      type?: "Traditional" | "Interaction" | "Communication";
      mode?: "grader" | "run-twice";
      timeLimit?: number;
      memoryLimit?: number;
      input?: string;
      output?: string;
      checker?: "auto" | "exact" | "tolerance" | "constructive" | "points" | "existing";
      scoring?: "source" | "Sum" | "GroupMin";
      samples?: "transcript" | "fixture" | "harness" | "none";
      fixture?: string;
    };
    materialHandle?: string;
    attachmentSelection?: {
      digest: string; // ^[a-f0-9]{64}$
      publicFileIds: string /* ^[a-f0-9]{64}$ */[];
    };
    problemType?: "Traditional" | "Interaction" | "Communication";
    communicationMode?: "run-twice" | "grader";
    metadataSteps?: ("source" | "translate" | "tags" | "difficulty")[];
    workflow?: "default" | "qualify_first";
    skipTutorial?: boolean;
    count?: number;
    corpusPolicy?: "private" | "summaries" | "model_visible";
    allocationMode?: "coverage" | "score_ratio";
    candidatePreview?: boolean;
    candidateSubmissionIds?: number[];
  }
  export interface AiConflictV2Dto {
    error:
      | "PROBLEM_CHANGED_DURING_AI"
      | "AI_SCOPE_CHANGED"
      | "AI_OPERATION_CONFLICT"
      | "SOLUTION_UNAVAILABLE"
      | "STALE_REVISION"
      | "STALE_ATTEMPT"
      | "JOB_FINISHED"
      | "RETRY_PREVIEW_CHANGED"
      | "AI_JOB_BUSY"
      | "PROBLEM_AI_BUSY"
      | "JOB_NOT_FAILED"
      | "AI_PAUSED"
      | "ARTIFACT_UNAVAILABLE"
      | "WORKSPACE_QUOTA";
    message:
      | "PROBLEM_CHANGED_DURING_AI"
      | "AI_SCOPE_CHANGED"
      | "AI_OPERATION_CONFLICT"
      | "SOLUTION_UNAVAILABLE"
      | "STALE_REVISION"
      | "STALE_ATTEMPT"
      | "JOB_FINISHED"
      | "RETRY_PREVIEW_CHANGED"
      | "AI_JOB_BUSY"
      | "PROBLEM_AI_BUSY"
      | "JOB_NOT_FAILED"
      | "AI_PAUSED"
      | "ARTIFACT_UNAVAILABLE"
      | "WORKSPACE_QUOTA";
    publication?: {
      state: "none" | "pending" | "active" | "stale" | "superseded" | "discarded" | "expired" | "unknown";
      activated: null | number;
    };
  }
  export type AiDataEstimateChoiceV2Dto =
    ApiTypes.AiDataEstimateV2Dto | ApiTypes.AiVerificationDataEstimateV2Dto | ApiTypes.AiProtocolDataEstimateV2Dto;
  export interface AiDataEstimateV2Dto {
    problemId: number;
    expectedOwnerId: number;
    expectedRevision: string; // ^(0|[1-9][0-9]{0,18})(\.[a-f0-9]{64})?$
    goal: "data";
    fromSolution: {
      id: string; // uuid ^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$
      revision: number;
      digest: string; // ^[a-f0-9]{64}$
    };
    count: number;
  }
  export type AiDataStartChoiceV2Dto =
    ApiTypes.AiDataStartV2Dto | ApiTypes.AiVerificationDataStartV2Dto | ApiTypes.AiProtocolDataStartV2Dto;
  export interface AiDataStartV2Dto {
    problemId: number;
    expectedOwnerId: number;
    expectedRevision: string; // ^(0|[1-9][0-9]{0,18})(\.[a-f0-9]{64})?$
    goal: "data";
    fromSolution: {
      id: string; // uuid ^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$
      revision: number;
      digest: string; // ^[a-f0-9]{64}$
    };
    count: number;
    /**
     * Must be true.
     */
    optIn: boolean;
    clientOperationId: string; // uuid ^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$
    scopeDigest: string; // ^[a-f0-9]{64}$
  }
  export interface AiDeploymentIdentityResponseDto {
    backend?: ApiTypes.AiBackendIdentityDto;
    frontend?: ApiTypes.AiArtifactIdentityDto;
    schema?: {
      [name: string]: any;
    };
    usageIdentityColumns?: {
      [name: string]: boolean;
    };
    workers?: ApiTypes.AiWorkerIdentityDto[];
    qualityPolicyVersion?: number;
    receiptVersion?: number;
    executionProtocolVersion?: number;
    workersTruncated?: boolean;
    error?: string;
    message?: string;
    unchanged?: boolean;
  }
  export interface AiDiagnosticExportDto {
    includeRejectedProposal?: boolean;
    id: string;
  }
  export interface AiDiagnosticExportResponseDto {
    sections?: {
      [name: string]: any;
    };
    deployment?: {
      [name: string]: any;
    };
    job?: {
      [name: string]: any;
    };
    detail?: {
      [name: string]: any;
    };
    requests?: {
      [name: string]: any;
    };
    requestHistory?: {
      [name: string]: any;
    };
    planProposal?: {
      [name: string]: any;
    };
    repairs?: {
      [name: string]: any;
    };
    ioProfile?: {
      [name: string]: any;
    };
    exportVersion?: number;
    exportedAt?: string;
    excluded?: string[];
    error?: string;
    message?: string;
    unchanged?: boolean;
  }
  export interface AiEndpointPolicyDto {
    /**
     * Whether accounts may use public addresses that aren't approved. Private ones always need approval.
     */
    customEndpoints: "public" | "approved";
    endpoints: ApiTypes.AiApprovedEndpointDto[];
  }
  export type AiEstimateResultV2Dto = ApiTypes.AiEstimateViewV2Dto | ApiTypes.AiAuthoringEstimateV2Dto;
  export type AiEstimateV2Dto =
    | ApiTypes.AiSolveEstimateChoiceV2Dto
    | ApiTypes.AiVerifyEstimateChoiceV2Dto
    | ApiTypes.AiDataEstimateChoiceV2Dto
    | ApiTypes.AiImportEstimateV2Dto
    | ApiTypes.AiMetadataEstimateV2Dto
    | ApiTypes.AiTranslateEstimateV2Dto
    | ApiTypes.AiTutorialEstimateV2Dto
    | ApiTypes.AiCompleteEstimateV2Dto
    | ApiTypes.AiVerificationStrengthenEstimateV2Dto
    | ApiTypes.AiVerificationValidatorEstimateV2Dto
    | ApiTypes.AiVerificationCheckerEstimateV2Dto
    | ApiTypes.AiVerificationRepairEstimateV2Dto
    | ApiTypes.AiProtocolHelperEstimateV2Dto;
  export interface AiEstimateViewV2Dto {
    version: 1;
    goal: "solve" | "verify" | "data" | "strengthen" | "validator" | "checker" | "repair" | "helper";
    baseline?: string | null; // ^[a-f0-9]{64}$
    existingHelper?: boolean;
    unchecked?: string /* ^(?:information_flow|illegal_query|excess_queries|non_numeric|out_of_range|simulation|independence|framing|malformed\.(?:[1-9]\d?|100)\.[12])$ */[];
    reviewedSubtasks?: number[];
    scopeDigest: string; // ^[a-f0-9]{64}$
    problemId: number;
    expectedOwnerId: number;
    expectedRevision: string; // ^(0|[1-9][0-9]{0,18})(\.[a-f0-9]{64})?$
    engine: "hybrid" | "graph";
    review: "private" | "candidate";
    permissions: ("site" | "ai" | "modify" | "readEvidence" | "generate" | "editData")[];
    obligations: (
      | "snapshot"
      | "plan"
      | "solution"
      | "oracle"
      | "generator"
      | "validator"
      | "checker"
      | "challenge"
      | "compile"
      | "samples"
      | "legality"
      | "differential"
      | "agreement"
      | "controls"
      | "coverage"
      | "performance"
      | "qualification"
      | "final"
      | "seal"
      | "review"
      | "publication"
      | "tutorial"
      | "metadata"
      | "translate"
      | "import"
      | "source"
      | "tags"
      | "difficulty"
      | "repair"
    )[];
    samples: number;
    cases: number;
    assurance: "samples" | "independent-small" | "official-candidate" | "controls" | "protocol";
    models: {
      role:
        | "source"
        | "contract"
        | "solver"
        | "verifier"
        | "data"
        | "solution"
        | "oracle"
        | "alternative"
        | "validator"
        | "checker";
      model: string;
      mode: "action" | "native" | "graph";
      reasoning: string | null;
      retention: "none" | "continuation" | "background";
      outputTokens: number;
    }[];
    context: null | number;
    retentionDays: number;
    execution: "local" | "judges";
    requires: (
      | "compoundExecution"
      | "wholeProgram"
      | "buildReceipts"
      | "semanticControls"
      | "datasetSeeds"
      | "smallGeneratorSearch"
      | "searchBatches"
      | "verificationReceipts"
      | "protectedSamples"
      | "sharedQualification"
      | "filteredQualification"
      | "selfEvalProbe"
      | "holdoutExclusion"
      | "protocolExecution"
      | "protocolDefaults"
      | "verifiedTargets"
      | "targetMeanings"
    )[];
    generations: {
      minimum: number;
      ordinary: number;
      maximum: number;
    };
    budget: {
      version: 1;
      wallMs: number;
      modelTurns: number;
      tools: number;
      sessions: number;
      repairs: number;
      cpuMs: number;
      networkBytes: number;
      storedBytes: number;
      artifacts: number;
      cases: number;
      outputTokens: number;
      totalTokens: number;
      repeatedFailures: number;
      costMicros: null | number;
    };
    price: {
      currency: string; // ^[A-Z]{3}$
      date: string;
      maximumMicros: number;
    } | null;
  }
  export interface AiFailureArtifactDto {
    jobId: string;
    id: string;
    role: "input" | "actual" | "expected" | "diagnostics";
    offset?: number;
  }
  export interface AiFailuresDto {
    jobId: string;
  }
  export interface AiGenerationCancellationDto {
    id: string | null;
    stageId: string | null;
    purpose: string | null;
    terminalStatus: string | null;
    status: "not_requested" | "requested" | "confirmed" | "failed" | "unsupported" | "not_needed";
    error: string | null;
    requestAttempts: number;
    lifecycle: string;
    createdAt: string;
    identityStatus: string;
  }
  export interface AiGenerationContingencyDto {
    step: string;
    max: number;
  }
  export interface AiGenerationEstimateDto {
    ordinary: ApiTypes.AiGenerationRangeDto;
    contingent: ApiTypes.AiGenerationRangeDto;
    maximum: number;
    contingencies: ApiTypes.AiGenerationContingencyDto[];
    min: number;
    max: number;
  }
  export interface AiGenerationRangeDto {
    min: number;
    max: number;
  }
  export interface AiImportEstimateV2Dto {
    goal: "import";
    expectedOwnerId?: number;
    judgeReview?: {
      sourceDigest?: string; // ^[a-f0-9]{64}$
      confirmed?: boolean;
      type?: "Traditional" | "Interaction" | "Communication";
      mode?: "grader" | "run-twice";
      timeLimit?: number;
      memoryLimit?: number;
      input?: string;
      output?: string;
      checker?: "auto" | "exact" | "tolerance" | "constructive" | "points" | "existing";
      scoring?: "source" | "Sum" | "GroupMin";
      samples?: "transcript" | "fixture" | "harness" | "none";
      fixture?: string;
    };
    materialHandle?: string;
    attachmentSelection?: {
      digest: string; // ^[a-f0-9]{64}$
      publicFileIds: string /* ^[a-f0-9]{64}$ */[];
    };
    problemType?: "Traditional" | "Interaction" | "Communication";
    communicationMode?: "run-twice" | "grader";
    problemUrl?: string;
    markdown?: string;
    image?: string;
    attachmentToken?: string;
  }
  export interface AiImportOriginDto {
    judge: "atcoder" | "codeforces" | "luogu" | "qoj" | "uoj";
    problemKey: string;
    canonicalUrl: string;
    retrievedAt: string; // date-time
  }
  export interface AiImportPhaseDto {
    action: string;
    purpose: string;
    model?: string;
    optional: boolean;
  }
  export interface AiImportPreflightResponseDto {
    limits?: ApiTypes.AiAuthoringLimitsDto;
    engine?: "legacy" | "graph";
    attachmentReview?: ApiTypes.AiAttachmentReviewDto;
    scope?: ApiTypes.AiImportScopeDto;
    extraction?: "structured" | "model";
    searchPolicy?: "required" | "optional" | "off";
    scopeDigest?: string;
    expectedRevision?: string;
    materialHandle?: string;
    materialExpiresAt?: string;
    phases?: ApiTypes.AiImportPhaseDto[];
    sources?: ApiTypes.AiImportSourcesDto;
    expectedCases?: number;
    estimatedGenerations?: ApiTypes.AiGenerationEstimateDto;
    error?: string;
    message?: string;
    unchanged?: boolean;
  }
  export interface AiImportScopeDto {
    gaps: string[];
    actions: string[];
    requirements: string[];
    unavailable: string[];
    optionalUnavailable: string[];
  }
  export interface AiImportSourcesDto {
    kind: "photo" | "markdown" | "text" | "package" | "url";
    attachment: boolean;
  }
  export interface AiImportStartV2Dto {
    goal: "import";
    expectedOwnerId: number;
    clientOperationId: string; // uuid ^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$
    scopeDigest: string; // ^[a-f0-9]{64}$
    judgeReview?: {
      sourceDigest?: string; // ^[a-f0-9]{64}$
      confirmed?: boolean;
      type?: "Traditional" | "Interaction" | "Communication";
      mode?: "grader" | "run-twice";
      timeLimit?: number;
      memoryLimit?: number;
      input?: string;
      output?: string;
      checker?: "auto" | "exact" | "tolerance" | "constructive" | "points" | "existing";
      scoring?: "source" | "Sum" | "GroupMin";
      samples?: "transcript" | "fixture" | "harness" | "none";
      fixture?: string;
    };
    materialHandle: string;
    attachmentSelection?: {
      digest: string; // ^[a-f0-9]{64}$
      publicFileIds: string /* ^[a-f0-9]{64}$ */[];
    };
    problemType?: "Traditional" | "Interaction" | "Communication";
    communicationMode?: "run-twice" | "grader";
  }
  /**
   * Changed metrics-only detail for an administrator without owner access.
   */
  export interface AiJobAdministratorDetailDto {
    unchanged: "false";
    id: string;
    revision: number;
    /**
     * Measured AI import work.
     */
    metrics: {
      roles: ApiTypes.AiRoleMetricsDto[];
      phases: ApiTypes.AiPhaseMetricsDto;
      priceTableVersion: string | null;
    } | null;
  }
  export interface AiJobCountersDto {
    cases: ApiTypes.AiCaseCountersDto;
    logicalGenerations: number;
    legacyGenerationRequests: number;
    responsePolls: number;
    failedProviderRequests: number;
    initialPlanRejections?: number;
    rejectedPlans: number;
    invalidCandidates: number;
    failedQualifications: number;
  }
  export interface AiJobDetailDto {
    includeSpans?: boolean;
    ifRevision?: number;
    id: string;
  }
  /**
   * Job detail, administrator metrics, an unchanged revision or an expected error.
   */
  export type AiJobDetailResponseDto =
    | {
        unchanged: "false";
      }
    | ApiTypes.AiJobAdministratorDetailDto
    | {
        unchanged: "true";
        id: string;
        revision: number;
      }
    | {
        error: string;
        message?: string;
      };
  export interface AiJobEventDto {
    id: string; // ^(0|[1-9][0-9]*)$
    jobId: string; // uuid ^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$
    createdAt: string; // date-time
    payload:
      | {
          version: 1;
          revision: number;
          attempt: number;
          kind: "phase";
          phase:
            | "created"
            | "admitted"
            | "snapshot"
            | "prepare"
            | "develop"
            | "wait-model"
            | "wait-tool"
            | "repair"
            | "verify"
            | "qualify"
            | "sealed"
            | "review"
            | "activate"
            | "completed"
            | "failed"
            | "cancelled";
          obligation?:
            | "snapshot"
            | "plan"
            | "solution"
            | "oracle"
            | "generator"
            | "validator"
            | "checker"
            | "challenge"
            | "compile"
            | "samples"
            | "legality"
            | "differential"
            | "agreement"
            | "controls"
            | "coverage"
            | "performance"
            | "qualification"
            | "final"
            | "seal"
            | "review"
            | "publication"
            | "tutorial"
            | "metadata"
            | "translate"
            | "import"
            | "source"
            | "tags"
            | "difficulty"
            | "repair";
          blocker?:
            | "configuration"
            | "ambiguity"
            | "permission"
            | "budget"
            | "stale-input"
            | "provider"
            | "judge"
            | "review"
            | "uncertain";
          resumable?: boolean;
        }
      | {
          version: 1;
          revision: number;
          attempt: number;
          kind: "operation";
          operationId: string; // uuid ^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$
          operationKind: "model" | "search" | "tool" | "judge" | "verify" | "seal" | "publish";
          status: "ready" | "claimed" | "running" | "blocked" | "completed" | "failed" | "expired" | "cancelled";
          outcome?:
            | "success"
            | "invalid"
            | "inconclusive"
            | "uncertain"
            | "conflict"
            | "budget"
            | "permission"
            | "unavailable"
            | "deadline"
            | "cancelled";
        }
      | {
          version: 1;
          revision: number;
          attempt: number;
          kind: "progress";
          obligation:
            | "snapshot"
            | "plan"
            | "solution"
            | "oracle"
            | "generator"
            | "validator"
            | "checker"
            | "challenge"
            | "compile"
            | "samples"
            | "legality"
            | "differential"
            | "agreement"
            | "controls"
            | "coverage"
            | "performance"
            | "qualification"
            | "final"
            | "seal"
            | "review"
            | "publication"
            | "tutorial"
            | "metadata"
            | "translate"
            | "import"
            | "source"
            | "tags"
            | "difficulty"
            | "repair";
          count: number;
          total: null | number;
        }
      | {
          version: 1;
          revision: number;
          attempt: number;
          kind: "cancellation";
          fact:
            | "requested"
            | "stopping"
            | "local-stopped"
            | "remote-acknowledged"
            | "provider-confirmed"
            | "provider-unknown"
            | "cleanup-complete"
            | "accounting-complete";
        }
      | {
          version: 1;
          revision: number;
          attempt: number;
          kind: "workspace";
          revisionNumber: number;
        };
  }
  export interface AiJobIdDto {
    id: string;
  }
  /**
   * Measured AI import work.
   */
  export interface AiJobMetricsDto {
    roles: ApiTypes.AiRoleMetricsDto[];
    phases: ApiTypes.AiPhaseMetricsDto;
    priceTableVersion: string | null;
  }
  export interface AiJobProblemDto {
    displayId: number | null;
    title: string | null;
    id: number;
  }
  export interface AiJobQueryDto {
    problemId?: number;
  }
  export interface AiJobStageDto {
    kind:
      | "queued"
      | "import"
      | "source"
      | "metadata"
      | "planning"
      | "programs"
      | "qualification"
      | "repair"
      | "publication"
      | "completed"
      | "cancelled"
      | "other";
    startedAt: string | null; // date-time
    elapsedMs: number | null;
    step: string;
  }
  export interface AiJobStatusV2Dto {
    authoringValidation?: {
      version: 1;
      initialRejected: number;
      programsRejected: number;
      baselines: number;
      history: {
        stage: "initial_plan" | "program" | "preflight" | "target_selection";
        role:
          | "plan"
          | "plan-repair"
          | "make"
          | "checker"
          | "validator"
          | "interactor"
          | "manager"
          | "grader"
          | "std"
          | "small-make"
          | "oracle"
          | "alternative"
          | "challenge"
          | "challenge-repair"
          | "target-replacement";
        attempt: number;
        reason:
          | "unknown_key"
          | "missing_field"
          | "type_mismatch"
          | "invalid_json"
          | "out_of_range"
          | "id_duplicate"
          | "score_total"
          | "coverage_too_many"
          | "text_too_long"
          | "empty_text"
          | "resource_limits"
          | "protocol_conflict"
          | "invalid_envelope"
          | "empty_program"
          | "program_too_large"
          | "missing_entry"
          | "target_infeasible"
          | "public_baseline"
          | "private_baseline"
          | "replacement_invalid";
        field:
          | "plan"
          | "subtasks"
          | "subtask"
          | "scoringType"
          | "dependencies"
          | "id"
          | "points"
          | "constraints"
          | "coverage"
          | "needsSpj"
          | "spjReason"
          | "checkerExample"
          | "caseSensitive"
          | "outputComparison"
          | "timeLimitMs"
          | "memoryLimitMiB"
          | "fileIo"
          | "inputFilename"
          | "outputFilename"
          | "protocolInputFormat"
          | "protocolDescription"
          | "publicInterface"
          | "communicationMode"
          | "program"
          | "target";
        next: "correct" | "replace" | "review";
        remaining: number;
        index?: number;
        ordinal?: number;
        bytes?: number;
        limit?: number;
        sample?: number;
        verdict?: "WA" | "TLE" | "MLE" | "RE";
      }[];
    };
    dataWork?: {
      metadata: ("source" | "translate" | "tags" | "difficulty")[];
      tutorialWaiting: boolean;
      approval: "review" | "automatic";
    };
    version: 1;
    id: string; // uuid ^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$
    revision: number;
    solution?: {
      sessions: number;
      turns: number;
      tools: number;
      operations: number;
      maxOperations: number;
      checks: number;
      repairs: number;
      plannedCases: number;
      compiled: boolean;
      samples: number;
      differential: number;
      error: string | null;
      result: {
        verdict: "passed" | "counterexample" | "rejected" | "review";
        assurance: "samples" | "independent-small" | "none" | "protocol";
      } | null;
    };
    unchanged: "false";
    action:
      | "metadata"
      | "tags"
      | "source"
      | "difficulty"
      | "translate"
      | "tutorial"
      | "testdata"
      | "all"
      | "import"
      | "solve"
      | "verify";
    goal:
      | "import"
      | "metadata"
      | "solve"
      | "verify"
      | "data"
      | "strengthen"
      | "validator"
      | "checker"
      | "helper"
      | "tutorial"
      | "complete"
      | "repair";
    engine: "legacy" | "graph" | "hybrid";
    problemId: null | number;
    attempt: number;
    status: "queued" | "running" | "completed" | "failed" | "cancelled";
    phase:
      | "created"
      | "admitted"
      | "snapshot"
      | "prepare"
      | "develop"
      | "wait-model"
      | "wait-tool"
      | "repair"
      | "verify"
      | "qualify"
      | "sealed"
      | "review"
      | "activate"
      | "completed"
      | "failed"
      | "cancelled";
    obligation:
      | "snapshot"
      | "plan"
      | "solution"
      | "oracle"
      | "generator"
      | "validator"
      | "checker"
      | "challenge"
      | "compile"
      | "samples"
      | "legality"
      | "differential"
      | "agreement"
      | "controls"
      | "coverage"
      | "performance"
      | "qualification"
      | "final"
      | "seal"
      | "review"
      | "publication"
      | "tutorial"
      | "metadata"
      | "translate"
      | "import"
      | "source"
      | "tags"
      | "difficulty"
      | "repair";
    blocker:
      | "configuration"
      | "ambiguity"
      | "permission"
      | "budget"
      | "stale-input"
      | "provider"
      | "judge"
      | "review"
      | "uncertain";
    milestones: {
      phase:
        | "created"
        | "admitted"
        | "snapshot"
        | "prepare"
        | "develop"
        | "wait-model"
        | "wait-tool"
        | "repair"
        | "verify"
        | "qualify"
        | "sealed"
        | "review"
        | "activate"
        | "completed"
        | "failed"
        | "cancelled";
      at: string; // date-time
    }[];
    paused: boolean;
    publication: {
      state: "none" | "pending" | "active" | "stale" | "superseded" | "discarded" | "expired" | "unknown";
      activated: null | number;
    };
    counters: {
      planned: null | number;
      generated: null | number;
      qualified: null | number;
      models: number;
      judges: number;
    };
    budget: {
      generations: null | number;
      polls: null | number;
      inputTokens: null | number;
      outputTokens: null | number;
      unreported: null | number;
      heldTokens: number;
      outstanding: number;
      maxTurns: null | number;
      maxWallMs: null | number;
    };
    cancellation: {
      state: "requested" | "stopping" | "stopped" | "unknown";
      fence: null | number;
      facts: (
        | "requested"
        | "stopping"
        | "local-stopped"
        | "remote-acknowledged"
        | "provider-confirmed"
        | "provider-unknown"
        | "cleanup-complete"
        | "accounting-complete"
      )[];
      provider: "confirmed" | "unknown" | "pending" | "none";
      remote: "acknowledged" | "expired" | "pending" | "none" | "unknown";
      cleanup: boolean;
      settled: boolean;
    } | null;
    canCancel: boolean;
    resume: {
      mode: "continue" | "validate-samples" | "std" | "replace-scoring" | "repair" | "regenerate";
      role?: string; // ^(?:make|std|checker|validator|interactor|manager|quality-small-make|quality-oracle|quality-alt-[0-9]{1,2}|quality-challenge-[0-9]{1,2})$
      review?: "required";
    }[];
    cursor: string; // ^(0|[1-9][0-9]*)$
    createdAt: string; // date-time
    updatedAt: string; // date-time
  }
  export interface AiJobSummaryDto {
    publication?: ApiTypes.AiPublicationDto;
    problem: {
      displayId: number | null;
      title: string | null;
      id: number;
    } | null;
    attention: {
      data?: {
        [name: string]: any;
      };
      code: string;
      message: string;
      retryable: boolean;
      kind?: string;
    } | null;
    createdAt: string; // date-time
    id: string;
    action: string;
    state: string;
    stage: ApiTypes.AiJobStageDto;
    relevantAction: ApiTypes.AiRelevantActionDto;
    updatedAt: string;
    revision: number;
  }
  export interface AiJobSummaryQueryDto {
    problemId?: number;
    section?: "active" | "attention" | "history";
    limit?: number;
    cursor?: string;
    ifVersion?: string; // ^[a-f0-9]{64}$
  }
  export interface AiJobSummaryResponseDto {
    section?: "active" | "attention" | "history";
    nextCursor?: string | null;
    version?: string;
    total?: number;
    paused?: boolean;
    jobs?: ApiTypes.AiJobSummaryDto[];
    error?: string;
    message?: string;
    unchanged?: boolean;
  }
  export interface AiJudgeReviewDto {
    sourceDigest?: string; // ^[a-f0-9]{64}$
    confirmed?: boolean;
    type?: "Traditional" | "Interaction" | "Communication";
    mode?: "grader" | "run-twice";
    timeLimit?: number;
    memoryLimit?: number;
    input?: string;
    output?: string;
    checker?: "auto" | "exact" | "tolerance" | "constructive" | "points" | "existing";
    scoring?: "source" | "Sum" | "GroupMin";
    samples?: "transcript" | "fixture" | "harness" | "none";
    fixture?: string;
  }
  export interface AiMeasurementsDto {
    version: number;
    complete: boolean;
    retentionDays: number;
    omitted: number;
    sequenceGaps: number;
    interrupted: boolean;
    broken: boolean;
    wallMs: number | null;
    unattributedMs: number | null;
    criticalPathMs: number | null;
    serviceMs: number | null;
    criticalPath?: ApiTypes.AiPathItemDto[];
    pathOmitted: number;
    slowest: {
      id: string;
      kind:
        | "job"
        | "delivery"
        | "jobQueue"
        | "generation"
        | "post"
        | "poll"
        | "cancel"
        | "search"
        | "searchSetup"
        | "searchCall"
        | "providerAdmission"
        | "backoff"
        | "judge"
        | "judgeReport"
        | "remoteQueue"
        | "collect"
        | "checkpoint"
        | "progress"
        | "transaction"
        | "listing"
        | "copy"
        | "readback"
        | "tool"
        | "publication"
        | "reviewWait"
        | "privateDraft"
        | "compiledSolution"
        | "sampleTested"
        | "independentlyVerified"
        | "sealed"
        | "review"
        | "active"
        | "cancelRequested"
        | "cancelled"
        | "recovered"
        | "retryCompleted"
        | "judgeQueue"
        | "judgeSlot"
        | "preparation"
        | "materialize"
        | "compile"
        | "freshBuild"
        | "reusedBuild"
        | "sandboxStart"
        | "sandbox"
        | "checker"
        | "validation"
        | "differential"
        | "distinctInput"
        | "receiptHit"
        | "confirmation"
        | "upload"
        | "download";
      role?: string;
      logicalId: string;
      durationMs: number;
    } | null;
    counters: {
      [name: string]: number | null;
    };
    durationsMs: {
      [name: string]: number | null;
    };
    milestones: {
      [name: string]: string | null; // date-time
    };
    accounting: ApiTypes.AiAccountingDto;
    reviewWaitMs: number | null;
    pendingInvalidations: number | null;
    firstTokenMs: number | null;
    firstToolCallMs: number | null;
    decodeMs: number | null;
    operations?: ApiTypes.AiSpanDto[];
    operationsOmitted: number;
    spans?: ApiTypes.AiSpanDto[];
    spansOmitted: number;
  }
  export interface AiMetadataEstimateV2Dto {
    goal: "metadata";
    expectedOwnerId?: number;
    problemId?: number;
    expectedRevision?: string;
    judgeReview?: {
      sourceDigest?: string; // ^[a-f0-9]{64}$
      confirmed?: boolean;
      type?: "Traditional" | "Interaction" | "Communication";
      mode?: "grader" | "run-twice";
      timeLimit?: number;
      memoryLimit?: number;
      input?: string;
      output?: string;
      checker?: "auto" | "exact" | "tolerance" | "constructive" | "points" | "existing";
      scoring?: "source" | "Sum" | "GroupMin";
      samples?: "transcript" | "fixture" | "harness" | "none";
      fixture?: string;
    };
    materialHandle?: string;
    attachmentSelection?: {
      digest: string; // ^[a-f0-9]{64}$
      publicFileIds: string /* ^[a-f0-9]{64}$ */[];
    };
    problemType?: "Traditional" | "Interaction" | "Communication";
    communicationMode?: "run-twice" | "grader";
    problemUrl?: string;
    markdown?: string;
    image?: string;
    attachmentToken?: string;
    metadataSteps?: ("source" | "translate" | "tags" | "difficulty")[];
  }
  export interface AiMetadataStartV2Dto {
    goal: "metadata";
    expectedOwnerId: number;
    clientOperationId: string; // uuid ^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$
    scopeDigest: string; // ^[a-f0-9]{64}$
    problemId?: number;
    expectedRevision?: string;
    judgeReview?: {
      sourceDigest?: string; // ^[a-f0-9]{64}$
      confirmed?: boolean;
      type?: "Traditional" | "Interaction" | "Communication";
      mode?: "grader" | "run-twice";
      timeLimit?: number;
      memoryLimit?: number;
      input?: string;
      output?: string;
      checker?: "auto" | "exact" | "tolerance" | "constructive" | "points" | "existing";
      scoring?: "source" | "Sum" | "GroupMin";
      samples?: "transcript" | "fixture" | "harness" | "none";
      fixture?: string;
    };
    materialHandle?: string;
    attachmentSelection?: {
      digest: string; // ^[a-f0-9]{64}$
      publicFileIds: string /* ^[a-f0-9]{64}$ */[];
    };
    problemType?: "Traditional" | "Interaction" | "Communication";
    communicationMode?: "run-twice" | "grader";
    metadataSteps?: ("source" | "translate" | "tags" | "difficulty")[];
  }
  /**
   * Measured AI import work.
   */
  export interface AiMetricTokensDto {
    input: number | null;
    cachedInput: number | null;
    output: number | null;
  }
  export interface AiModelPoliciesDto {
    reasoning?: ApiTypes.AiPurposePolicyDto;
    schema_repair?: ApiTypes.AiPurposePolicyDto;
    metadata?: ApiTypes.AiPurposePolicyDto;
    compiler_fix?: ApiTypes.AiPurposePolicyDto;
  }
  export interface AiPathItemDto {
    id: string;
    kind:
      | "job"
      | "delivery"
      | "jobQueue"
      | "generation"
      | "post"
      | "poll"
      | "cancel"
      | "search"
      | "searchSetup"
      | "searchCall"
      | "providerAdmission"
      | "backoff"
      | "judge"
      | "judgeReport"
      | "remoteQueue"
      | "collect"
      | "checkpoint"
      | "progress"
      | "transaction"
      | "listing"
      | "copy"
      | "readback"
      | "tool"
      | "publication"
      | "reviewWait"
      | "privateDraft"
      | "compiledSolution"
      | "sampleTested"
      | "independentlyVerified"
      | "sealed"
      | "review"
      | "active"
      | "cancelRequested"
      | "cancelled"
      | "recovered"
      | "retryCompleted"
      | "judgeQueue"
      | "judgeSlot"
      | "preparation"
      | "materialize"
      | "compile"
      | "freshBuild"
      | "reusedBuild"
      | "sandboxStart"
      | "sandbox"
      | "checker"
      | "validation"
      | "differential"
      | "distinctInput"
      | "receiptHit"
      | "confirmation"
      | "upload"
      | "download";
    role?: string;
    logicalId: string;
    durationMs: number;
  }
  /**
   * Measured AI import work.
   */
  export interface AiPhaseMetricsDto {
    providerMs: number | null;
    queueWaitMs: number | null;
    compilations: ApiTypes.AiWorkCountsDto;
    seedRuns: ApiTypes.AiWorkCountsDto;
    objectBytes: number | null;
    firstDraftMs: number | null;
    activationMs: number | null;
    unmeasuredRuns: number;
  }
  export interface AiPolicyDto {
    /**
     * No AI provider request starts while paused.
     */
    paused: boolean;
    /**
     * Tokens per account in any 24 hours; 0 for no limit.
     */
    userDailyTokens: number;
    /**
     * Model and search requests per account in any 24 hours; 0 for no limit.
     */
    userDailyRequests: number;
    /**
     * Model and search requests per AI job; 0 for no limit.
     */
    jobRequests: number;
    /**
     * AI provider requests running at the same time in one backend process.
     */
    concurrentRequests: number;
    revision?: string;
  }
  export interface AiPrepareAttachmentDto {
    filename: string;
    size: number;
  }
  export interface AiProtocolDataEstimateV2Dto {
    goal: "data";
    problemId: number;
    expectedOwnerId: number;
    expectedRevision: string; // ^(0|[1-9][0-9]{0,18})(\.[a-f0-9]{64})?$
    source?: string;
    count?: number;
    protocol?: {
      contract?: {
        version?: 1;
        mode?: "batch" | "interactive_stdio" | "sequential_communication" | "persistent_duplex";
        lifetime?: "single_process" | "single_session" | "two_fresh_processes" | "two_live_isolated_roles";
        roles?: {
          name: string;
          permittedInformation: string[];
        }[];
        framing?: string;
        scoring?: {
          scope: "case" | "subtask";
          reduction: "binary" | "sum" | "min" | "max";
          metric: string;
        };
        interface?: {
          headers: {
            name: string;
            identity: string;
          }[];
          functions: {
            name: string;
            signature: string;
            owner: "contestant" | "grader";
            role: string;
          }[];
        };
      };
      stages?: {
        incoming?: {
          oneOf?: string[];
          /**
           * Must be true.
           */
          forward?: boolean;
          prefix?: string;
          suffix?: string;
        }[];
        framing?: "line" | "length";
        payloadBytes?: number;
        integer?: {
          min?: number;
          max?: number;
        };
        queries?: {
          max?: number;
          command?: string;
          answer?: string;
          opening?: number;
        };
      }[];
      examples?: {
        sample?: number;
        input?: string;
        stages?: {
          incoming?: {
            oneOf?: string[];
            /**
             * Must be true.
             */
            forward?: boolean;
            prefix?: string;
            suffix?: string;
          }[];
          framing?: "line" | "length";
          payloadBytes?: number;
          integer?: {
            min?: number;
            max?: number;
          };
          queries?: {
            max?: number;
            command?: string;
            answer?: string;
            opening?: number;
          };
        }[];
      }[];
    };
  }
  export interface AiProtocolDataStartV2Dto {
    goal: "data";
    problemId: number;
    expectedOwnerId: number;
    expectedRevision: string; // ^(0|[1-9][0-9]{0,18})(\.[a-f0-9]{64})?$
    source?: string;
    count?: number;
    protocol?: {
      contract?: {
        version?: 1;
        mode?: "batch" | "interactive_stdio" | "sequential_communication" | "persistent_duplex";
        lifetime?: "single_process" | "single_session" | "two_fresh_processes" | "two_live_isolated_roles";
        roles?: {
          name: string;
          permittedInformation: string[];
        }[];
        framing?: string;
        scoring?: {
          scope: "case" | "subtask";
          reduction: "binary" | "sum" | "min" | "max";
          metric: string;
        };
        interface?: {
          headers: {
            name: string;
            identity: string;
          }[];
          functions: {
            name: string;
            signature: string;
            owner: "contestant" | "grader";
            role: string;
          }[];
        };
      };
      stages?: {
        incoming?: {
          oneOf?: string[];
          /**
           * Must be true.
           */
          forward?: boolean;
          prefix?: string;
          suffix?: string;
        }[];
        framing?: "line" | "length";
        payloadBytes?: number;
        integer?: {
          min?: number;
          max?: number;
        };
        queries?: {
          max?: number;
          command?: string;
          answer?: string;
          opening?: number;
        };
      }[];
      examples?: {
        sample?: number;
        input?: string;
        stages?: {
          incoming?: {
            oneOf?: string[];
            /**
             * Must be true.
             */
            forward?: boolean;
            prefix?: string;
            suffix?: string;
          }[];
          framing?: "line" | "length";
          payloadBytes?: number;
          integer?: {
            min?: number;
            max?: number;
          };
          queries?: {
            max?: number;
            command?: string;
            answer?: string;
            opening?: number;
          };
        }[];
      }[];
    };
    scopeDigest: string; // ^[a-f0-9]{64}$
    /**
     * Must be true.
     */
    optIn: boolean;
    clientOperationId: string; // uuid ^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$
  }
  export interface AiProtocolHelperEstimateV2Dto {
    goal: "helper";
    problemId: number;
    expectedOwnerId: number;
    expectedRevision: string; // ^(0|[1-9][0-9]{0,18})(\.[a-f0-9]{64})?$
    source?: string;
    count?: number;
    protocol?: {
      contract?: {
        version?: 1;
        mode?: "batch" | "interactive_stdio" | "sequential_communication" | "persistent_duplex";
        lifetime?: "single_process" | "single_session" | "two_fresh_processes" | "two_live_isolated_roles";
        roles?: {
          name: string;
          permittedInformation: string[];
        }[];
        framing?: string;
        scoring?: {
          scope: "case" | "subtask";
          reduction: "binary" | "sum" | "min" | "max";
          metric: string;
        };
        interface?: {
          headers: {
            name: string;
            identity: string;
          }[];
          functions: {
            name: string;
            signature: string;
            owner: "contestant" | "grader";
            role: string;
          }[];
        };
      };
      stages?: {
        incoming?: {
          oneOf?: string[];
          /**
           * Must be true.
           */
          forward?: boolean;
          prefix?: string;
          suffix?: string;
        }[];
        framing?: "line" | "length";
        payloadBytes?: number;
        integer?: {
          min?: number;
          max?: number;
        };
        queries?: {
          max?: number;
          command?: string;
          answer?: string;
          opening?: number;
        };
      }[];
      examples?: {
        sample?: number;
        input?: string;
        stages?: {
          incoming?: {
            oneOf?: string[];
            /**
             * Must be true.
             */
            forward?: boolean;
            prefix?: string;
            suffix?: string;
          }[];
          framing?: "line" | "length";
          payloadBytes?: number;
          integer?: {
            min?: number;
            max?: number;
          };
          queries?: {
            max?: number;
            command?: string;
            answer?: string;
            opening?: number;
          };
        }[];
      }[];
    };
  }
  export interface AiProtocolHelperStartV2Dto {
    goal: "helper";
    problemId: number;
    expectedOwnerId: number;
    expectedRevision: string; // ^(0|[1-9][0-9]{0,18})(\.[a-f0-9]{64})?$
    source?: string;
    count?: number;
    protocol?: {
      contract?: {
        version?: 1;
        mode?: "batch" | "interactive_stdio" | "sequential_communication" | "persistent_duplex";
        lifetime?: "single_process" | "single_session" | "two_fresh_processes" | "two_live_isolated_roles";
        roles?: {
          name: string;
          permittedInformation: string[];
        }[];
        framing?: string;
        scoring?: {
          scope: "case" | "subtask";
          reduction: "binary" | "sum" | "min" | "max";
          metric: string;
        };
        interface?: {
          headers: {
            name: string;
            identity: string;
          }[];
          functions: {
            name: string;
            signature: string;
            owner: "contestant" | "grader";
            role: string;
          }[];
        };
      };
      stages?: {
        incoming?: {
          oneOf?: string[];
          /**
           * Must be true.
           */
          forward?: boolean;
          prefix?: string;
          suffix?: string;
        }[];
        framing?: "line" | "length";
        payloadBytes?: number;
        integer?: {
          min?: number;
          max?: number;
        };
        queries?: {
          max?: number;
          command?: string;
          answer?: string;
          opening?: number;
        };
      }[];
      examples?: {
        sample?: number;
        input?: string;
        stages?: {
          incoming?: {
            oneOf?: string[];
            /**
             * Must be true.
             */
            forward?: boolean;
            prefix?: string;
            suffix?: string;
          }[];
          framing?: "line" | "length";
          payloadBytes?: number;
          integer?: {
            min?: number;
            max?: number;
          };
          queries?: {
            max?: number;
            command?: string;
            answer?: string;
            opening?: number;
          };
        }[];
      }[];
    };
    scopeDigest: string; // ^[a-f0-9]{64}$
    /**
     * Must be true.
     */
    optIn: boolean;
    clientOperationId: string; // uuid ^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$
  }
  export interface AiProtocolSolveEstimateV2Dto {
    goal: "solve";
    problemId: number;
    expectedOwnerId: number;
    expectedRevision: string; // ^(0|[1-9][0-9]{0,18})(\.[a-f0-9]{64})?$
    source?: string;
    count?: number;
    protocol?: {
      contract?: {
        version?: 1;
        mode?: "batch" | "interactive_stdio" | "sequential_communication" | "persistent_duplex";
        lifetime?: "single_process" | "single_session" | "two_fresh_processes" | "two_live_isolated_roles";
        roles?: {
          name: string;
          permittedInformation: string[];
        }[];
        framing?: string;
        scoring?: {
          scope: "case" | "subtask";
          reduction: "binary" | "sum" | "min" | "max";
          metric: string;
        };
        interface?: {
          headers: {
            name: string;
            identity: string;
          }[];
          functions: {
            name: string;
            signature: string;
            owner: "contestant" | "grader";
            role: string;
          }[];
        };
      };
      stages?: {
        incoming?: {
          oneOf?: string[];
          /**
           * Must be true.
           */
          forward?: boolean;
          prefix?: string;
          suffix?: string;
        }[];
        framing?: "line" | "length";
        payloadBytes?: number;
        integer?: {
          min?: number;
          max?: number;
        };
        queries?: {
          max?: number;
          command?: string;
          answer?: string;
          opening?: number;
        };
      }[];
      examples?: {
        sample?: number;
        input?: string;
        stages?: {
          incoming?: {
            oneOf?: string[];
            /**
             * Must be true.
             */
            forward?: boolean;
            prefix?: string;
            suffix?: string;
          }[];
          framing?: "line" | "length";
          payloadBytes?: number;
          integer?: {
            min?: number;
            max?: number;
          };
          queries?: {
            max?: number;
            command?: string;
            answer?: string;
            opening?: number;
          };
        }[];
      }[];
    };
  }
  export interface AiProtocolSolveStartV2Dto {
    goal: "solve";
    problemId: number;
    expectedOwnerId: number;
    expectedRevision: string; // ^(0|[1-9][0-9]{0,18})(\.[a-f0-9]{64})?$
    source?: string;
    count?: number;
    protocol?: {
      contract?: {
        version?: 1;
        mode?: "batch" | "interactive_stdio" | "sequential_communication" | "persistent_duplex";
        lifetime?: "single_process" | "single_session" | "two_fresh_processes" | "two_live_isolated_roles";
        roles?: {
          name: string;
          permittedInformation: string[];
        }[];
        framing?: string;
        scoring?: {
          scope: "case" | "subtask";
          reduction: "binary" | "sum" | "min" | "max";
          metric: string;
        };
        interface?: {
          headers: {
            name: string;
            identity: string;
          }[];
          functions: {
            name: string;
            signature: string;
            owner: "contestant" | "grader";
            role: string;
          }[];
        };
      };
      stages?: {
        incoming?: {
          oneOf?: string[];
          /**
           * Must be true.
           */
          forward?: boolean;
          prefix?: string;
          suffix?: string;
        }[];
        framing?: "line" | "length";
        payloadBytes?: number;
        integer?: {
          min?: number;
          max?: number;
        };
        queries?: {
          max?: number;
          command?: string;
          answer?: string;
          opening?: number;
        };
      }[];
      examples?: {
        sample?: number;
        input?: string;
        stages?: {
          incoming?: {
            oneOf?: string[];
            /**
             * Must be true.
             */
            forward?: boolean;
            prefix?: string;
            suffix?: string;
          }[];
          framing?: "line" | "length";
          payloadBytes?: number;
          integer?: {
            min?: number;
            max?: number;
          };
          queries?: {
            max?: number;
            command?: string;
            answer?: string;
            opening?: number;
          };
        }[];
      }[];
    };
    scopeDigest: string; // ^[a-f0-9]{64}$
    /**
     * Must be true.
     */
    optIn: boolean;
    clientOperationId: string; // uuid ^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$
  }
  export interface AiProtocolVerifyEstimateV2Dto {
    goal: "verify";
    problemId: number;
    expectedOwnerId: number;
    expectedRevision: string; // ^(0|[1-9][0-9]{0,18})(\.[a-f0-9]{64})?$
    source?: string;
    count?: number;
    protocol?: {
      contract?: {
        version?: 1;
        mode?: "batch" | "interactive_stdio" | "sequential_communication" | "persistent_duplex";
        lifetime?: "single_process" | "single_session" | "two_fresh_processes" | "two_live_isolated_roles";
        roles?: {
          name: string;
          permittedInformation: string[];
        }[];
        framing?: string;
        scoring?: {
          scope: "case" | "subtask";
          reduction: "binary" | "sum" | "min" | "max";
          metric: string;
        };
        interface?: {
          headers: {
            name: string;
            identity: string;
          }[];
          functions: {
            name: string;
            signature: string;
            owner: "contestant" | "grader";
            role: string;
          }[];
        };
      };
      stages?: {
        incoming?: {
          oneOf?: string[];
          /**
           * Must be true.
           */
          forward?: boolean;
          prefix?: string;
          suffix?: string;
        }[];
        framing?: "line" | "length";
        payloadBytes?: number;
        integer?: {
          min?: number;
          max?: number;
        };
        queries?: {
          max?: number;
          command?: string;
          answer?: string;
          opening?: number;
        };
      }[];
      examples?: {
        sample?: number;
        input?: string;
        stages?: {
          incoming?: {
            oneOf?: string[];
            /**
             * Must be true.
             */
            forward?: boolean;
            prefix?: string;
            suffix?: string;
          }[];
          framing?: "line" | "length";
          payloadBytes?: number;
          integer?: {
            min?: number;
            max?: number;
          };
          queries?: {
            max?: number;
            command?: string;
            answer?: string;
            opening?: number;
          };
        }[];
      }[];
    };
  }
  export interface AiProtocolVerifyStartV2Dto {
    goal: "verify";
    problemId: number;
    expectedOwnerId: number;
    expectedRevision: string; // ^(0|[1-9][0-9]{0,18})(\.[a-f0-9]{64})?$
    source?: string;
    count?: number;
    protocol?: {
      contract?: {
        version?: 1;
        mode?: "batch" | "interactive_stdio" | "sequential_communication" | "persistent_duplex";
        lifetime?: "single_process" | "single_session" | "two_fresh_processes" | "two_live_isolated_roles";
        roles?: {
          name: string;
          permittedInformation: string[];
        }[];
        framing?: string;
        scoring?: {
          scope: "case" | "subtask";
          reduction: "binary" | "sum" | "min" | "max";
          metric: string;
        };
        interface?: {
          headers: {
            name: string;
            identity: string;
          }[];
          functions: {
            name: string;
            signature: string;
            owner: "contestant" | "grader";
            role: string;
          }[];
        };
      };
      stages?: {
        incoming?: {
          oneOf?: string[];
          /**
           * Must be true.
           */
          forward?: boolean;
          prefix?: string;
          suffix?: string;
        }[];
        framing?: "line" | "length";
        payloadBytes?: number;
        integer?: {
          min?: number;
          max?: number;
        };
        queries?: {
          max?: number;
          command?: string;
          answer?: string;
          opening?: number;
        };
      }[];
      examples?: {
        sample?: number;
        input?: string;
        stages?: {
          incoming?: {
            oneOf?: string[];
            /**
             * Must be true.
             */
            forward?: boolean;
            prefix?: string;
            suffix?: string;
          }[];
          framing?: "line" | "length";
          payloadBytes?: number;
          integer?: {
            min?: number;
            max?: number;
          };
          queries?: {
            max?: number;
            command?: string;
            answer?: string;
            opening?: number;
          };
        }[];
      }[];
    };
    scopeDigest: string; // ^[a-f0-9]{64}$
    /**
     * Must be true.
     */
    optIn: boolean;
    clientOperationId: string; // uuid ^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$
  }
  export interface AiProviderCancellationDto {
    localCancelled: boolean;
    truncated: boolean;
    generations: ApiTypes.AiGenerationCancellationDto[];
  }
  export interface AiProviderRequestFailureDto {
    model: string | null;
    purpose: string | null;
    stageId: string | null;
    generationId: string | null;
    errorCode: string | null;
    diagnostics: {
      [name: string]: any;
    } | null;
    target: string;
    provider: string;
    host: string;
    id: string;
    operation: string;
    createdAt: string;
  }
  export interface AiPublicationDto {
    state: "none" | "pending" | "active" | "stale" | "superseded" | "discarded" | "expired" | "unknown";
    activated: number | null;
  }
  export interface AiPurposePolicyDto {
    model: string;
    reasoning?: string;
    maxTokens?: number;
  }
  export interface AiRelevantActionDto {
    kind: "cancel" | "retry" | "details";
    jobId: string;
  }
  export interface AiRepairChangeDto {
    jobId: string;
    round: number;
  }
  export interface AiRepeatedStepDto {
    reason: string;
    step: string;
  }
  export interface AiReplayFailureDto {
    jobId: string;
    id: string;
  }
  export interface AiRetriedV2Dto {
    version: 1;
    id: string; // uuid ^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$
    revision: number;
    queued: boolean;
    previewDigest: string; // ^[a-f0-9]{64}$
  }
  export interface AiRetryExplanationDto {
    options: string[];
    roles: string[];
    reuses: string[];
    invalidates: string[];
    newProviderGeneration: boolean;
  }
  export interface AiRetryJobDto {
    id: string;
    retryFrom?: "validate-samples" | "std" | "replace-scoring" | "repair" | "regenerate";
    role?: string;
  }
  export interface AiRetryPreviewResponseDto {
    requestMatch?: "identical" | "changed" | "correction" | "unknown";
    attemptSeconds?: number | null;
    repeats?: ApiTypes.AiRepeatedStepDto[];
    reuses?: ApiTypes.AiRetryStepDto[];
    newGenerations?: ApiTypes.AiGenerationEstimateDto;
    error?: string;
    message?: string;
    unchanged?: boolean;
  }
  export interface AiRetryPreviewV2Dto {
    version: 1;
    id: string; // uuid ^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$
    revision: number;
    attemptSeconds: null | number;
    choice: {
      mode: "continue" | "validate-samples" | "std" | "replace-scoring" | "repair" | "regenerate";
      role?: string; // ^(?:make|std|checker|validator|interactor|manager|quality-small-make|quality-oracle|quality-alt-[0-9]{1,2}|quality-challenge-[0-9]{1,2})$
      review?: "required";
    };
    previewDigest: string; // ^[a-f0-9]{64}$
    requestMatch?: "identical" | "changed" | "unknown" | "correction";
    approval?: "review" | "automatic";
    canAddReview?: boolean;
    proposedDigest?: string; // ^[a-f0-9]{64}$
    keep: (
      | "snapshot"
      | "plan"
      | "solution"
      | "oracle"
      | "generator"
      | "validator"
      | "checker"
      | "challenge"
      | "compile"
      | "samples"
      | "legality"
      | "differential"
      | "agreement"
      | "controls"
      | "coverage"
      | "performance"
      | "qualification"
      | "final"
      | "seal"
      | "review"
      | "publication"
      | "tutorial"
      | "metadata"
      | "translate"
      | "import"
      | "source"
      | "tags"
      | "difficulty"
      | "repair"
    )[];
    repeat: (
      | "snapshot"
      | "plan"
      | "solution"
      | "oracle"
      | "generator"
      | "validator"
      | "checker"
      | "challenge"
      | "compile"
      | "samples"
      | "legality"
      | "differential"
      | "agreement"
      | "controls"
      | "coverage"
      | "performance"
      | "qualification"
      | "final"
      | "seal"
      | "review"
      | "publication"
      | "tutorial"
      | "metadata"
      | "translate"
      | "import"
      | "source"
      | "tags"
      | "difficulty"
      | "repair"
    )[];
    paid: {
      minimum: number;
      ordinary: number;
      maximum: number;
      uncertain: number;
      resumable: number;
      heldTokens: number;
    };
  }
  export interface AiRetryStepDto {
    step: string;
  }
  export interface AiRetryV2Dto {
    mode: "continue" | "validate-samples" | "std" | "replace-scoring" | "repair" | "regenerate";
    role?: string; // ^(?:make|std|checker|validator|interactor|manager|quality-small-make|quality-oracle|quality-alt-[0-9]{1,2}|quality-challenge-[0-9]{1,2})$
    review?: "required";
    expectedRevision: number;
    previewDigest: string; // ^[a-f0-9]{64}$
  }
  /**
   * Measured AI import work.
   */
  export interface AiRoleMetricsDto {
    role: string;
    purpose: string;
    model: string | null;
    generations: number;
    searches: number;
    polls: number;
    retries: number;
    resumptions: number;
    tokens?: {
      input: number;
      cachedInput: number;
      output: number;
    } | null;
    reportedTokens: ApiTypes.AiMetricTokensDto;
  }
  export interface AiRolloutChoiceDto {
    engine: "legacy" | "graph";
    agent: boolean;
  }
  export interface AiRolloutDto {
    stops: ApiTypes.AiRolloutStopDto[];
    signals: ApiTypes.AiRolloutSignalDto[];
    limits: ApiTypes.AiRolloutLimitsDto;
    revision: string;
    paused: boolean;
    stopAgent: boolean;
    stopGraph: boolean;
    rules: ApiTypes.AiRolloutRuleDto[];
  }
  export interface AiRolloutLimitsDto {
    engine: "legacy" | "graph";
    turns: number | null;
    toolCalls: number | null;
    context: number | null;
    verification: "default" | "independent";
    jobSeconds: number | null;
    execution: "local" | "judges";
    providerRetention: "none" | "continuation" | "background";
    agent: boolean;
    workspaceBytes: number;
    artifactDays: number;
    traceDays: number;
    jobRequests: number;
    tasks: ApiTypes.AiTaskLimitDto[];
  }
  export interface AiRolloutRuleDto {
    work: "import" | "tutorial" | "data" | "solve" | "protocol";
    administrators: {
      engine: "legacy" | "graph";
      agent: boolean;
    } | null;
    listed: {
      engine: "legacy" | "graph";
      agent: boolean;
    } | null;
    share: 0 | 5 | 25 | 50 | 100;
    enabled: boolean;
    accountIds: number[];
    sample: ApiTypes.AiRolloutChoiceDto;
    review: boolean;
  }
  export interface AiRolloutSignalDto {
    target: "agent" | "graph";
    reason: "errors" | "cost" | "time" | "submissions";
    count: number;
    total: number;
    excluded: number;
    accounts: number;
    minimumAccounts: number;
    minimum: number;
    percent: number;
    windowSeconds: number;
  }
  export interface AiRolloutStopDto {
    target: "agent" | "graph";
    reason: "manual" | "incorrectActivation" | "publicationCheck" | "errors" | "cost" | "time" | "submissions";
    at: string;
  }
  export type AiSolveEstimateChoiceV2Dto = ApiTypes.AiSolveEstimateV2Dto | ApiTypes.AiProtocolSolveEstimateV2Dto;
  export interface AiSolveEstimateV2Dto {
    problemId: number;
    expectedOwnerId: number;
    expectedRevision: string; // ^(0|[1-9][0-9]{0,18})(\.[a-f0-9]{64})?$
    goal: "solve";
    independent?: boolean;
    reading?: string;
    limits?: {
      turns?: number;
      toolCalls?: number;
      sessions?: number;
      wallSeconds?: number;
      tokens?: number;
      outputTokens?: number;
      reasoningTokens?: number;
      costMicros?: number;
    };
  }
  export type AiSolveStartChoiceV2Dto = ApiTypes.AiSolveStartV2Dto | ApiTypes.AiProtocolSolveStartV2Dto;
  export interface AiSolveStartV2Dto {
    problemId: number;
    expectedOwnerId: number;
    expectedRevision: string; // ^(0|[1-9][0-9]{0,18})(\.[a-f0-9]{64})?$
    goal: "solve";
    independent?: boolean;
    reading?: string;
    limits?: {
      turns?: number;
      toolCalls?: number;
      sessions?: number;
      wallSeconds?: number;
      tokens?: number;
      outputTokens?: number;
      reasoningTokens?: number;
      costMicros?: number;
    };
    /**
     * Must be true.
     */
    optIn: boolean;
    clientOperationId: string; // uuid ^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$
    scopeDigest: string; // ^[a-f0-9]{64}$
  }
  export interface AiSpanDto {
    id: string;
    kind:
      | "job"
      | "delivery"
      | "jobQueue"
      | "generation"
      | "post"
      | "poll"
      | "cancel"
      | "search"
      | "searchSetup"
      | "searchCall"
      | "providerAdmission"
      | "backoff"
      | "judge"
      | "judgeReport"
      | "remoteQueue"
      | "collect"
      | "checkpoint"
      | "progress"
      | "transaction"
      | "listing"
      | "copy"
      | "readback"
      | "tool"
      | "publication"
      | "reviewWait"
      | "privateDraft"
      | "compiledSolution"
      | "sampleTested"
      | "independentlyVerified"
      | "sealed"
      | "review"
      | "active"
      | "cancelRequested"
      | "cancelled"
      | "recovered"
      | "retryCompleted"
      | "judgeQueue"
      | "judgeSlot"
      | "preparation"
      | "materialize"
      | "compile"
      | "freshBuild"
      | "reusedBuild"
      | "sandboxStart"
      | "sandbox"
      | "checker"
      | "validation"
      | "differential"
      | "distinctInput"
      | "receiptHit"
      | "confirmation"
      | "upload"
      | "download";
    role?: string;
    logicalId: string;
    durationMs: number;
    jobId: string;
    parent: string | null;
    after: string | null;
    attempt: number;
    attemptId: string;
    leaseId?: string;
    leaseTask?: string;
    leaseCount?: number;
    leaseFence?: number;
    worker: "local" | "judge" | "backend";
    runtime: string | null;
    startedAt: number;
    endedAt: number;
    startMs: number | null;
    endMs: number | null;
    outcome: "ok" | "error";
    cause?: "provider" | "scheduler" | "capacity" | "poll" | "retry" | "owner" | "database" | "storage";
    reuse?: "build" | "receipt" | "resumed" | "collected-again" | "recovered";
    bytes?: number;
    stateBytes?: number;
    statements?: number;
    sqlBytes?: number;
    sqlMs?: number;
    lockingStatementMs?: number;
    rows?: number;
    cpuMs?: number;
    memoryBytes?: number;
    failed?: number;
    count?: number;
    retry?: number;
    missingTelemetry?: number;
    promptBytes?: number;
    responseBytes?: number;
  }
  export interface AiStageAttemptDto {
    resumptions?: {}[];
    deployment?: {
      [name: string]: any;
    };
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
  }
  export interface AiStartErrorV2Dto {
    statusCode: number;
    error: string;
    requestId: string; // uuid ^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$
    message?:
      | "URL_UNSUPPORTED"
      | "URL_ACCESS_DENIED"
      | "URL_NOT_FOUND"
      | "URL_ID_MISMATCH"
      | "URL_INCOMPLETE"
      | "URL_FORMAT_UNSUPPORTED"
      | "URL_TIMEOUT"
      | "URL_RATE_LIMITED";
    reason?:
      | "link"
      | "host"
      | "path"
      | "judge_disabled"
      | "blocked"
      | "sign_in"
      | "robots"
      | "policy_unavailable"
      | "restricted"
      | "missing"
      | "identity"
      | "redirect"
      | "title"
      | "description"
      | "input_format"
      | "output_format"
      | "samples"
      | "sample_input"
      | "sample_output"
      | "sample_pairing"
      | "time_limit"
      | "memory_limit"
      | "truncated"
      | "unknown_content"
      | "layout"
      | "language"
      | "translated"
      | "pdf"
      | "image"
      | "attachment"
      | "type"
      | "answer_only"
      | "limits"
      | "file_io"
      | "formula"
      | "table"
      | "size"
      | "timeout"
      | "unreachable"
      | "account"
      | "judge"
      | "upstream";
    sample?: number;
    retryAfter?: number;
  }
  export type AiStartV2Dto =
    | ApiTypes.AiSolveStartChoiceV2Dto
    | ApiTypes.AiVerifyStartChoiceV2Dto
    | ApiTypes.AiDataStartChoiceV2Dto
    | ApiTypes.AiImportStartV2Dto
    | ApiTypes.AiMetadataStartV2Dto
    | ApiTypes.AiTranslateStartV2Dto
    | ApiTypes.AiTutorialStartV2Dto
    | ApiTypes.AiCompleteStartV2Dto
    | ApiTypes.AiVerificationStrengthenStartV2Dto
    | ApiTypes.AiVerificationValidatorStartV2Dto
    | ApiTypes.AiVerificationCheckerStartV2Dto
    | ApiTypes.AiVerificationRepairStartV2Dto
    | ApiTypes.AiProtocolHelperStartV2Dto;
  export interface AiTaskLimitDto {
    cost: number | null;
    task: string;
    turns: number;
    toolCalls: number;
    wallSeconds: number;
    tokens: number;
    outputTokens: number;
  }
  export interface AiTestDto {
    target: "llm" | "search";
  }
  export interface AiTimelineDto {
    entries: ApiTypes.AiStageAttemptDto[];
    omitted: number;
    legacyHistoryUnavailable: boolean;
  }
  export interface AiTranslateEstimateV2Dto {
    goal: "translate";
    expectedOwnerId?: number;
    problemId: number;
    expectedRevision?: string;
    translationTarget?: "zh_CN" | "en_US";
    translationMode?: "fill_missing" | "review";
  }
  export interface AiTranslateStartV2Dto {
    goal: "translate";
    expectedOwnerId: number;
    clientOperationId: string; // uuid ^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$
    scopeDigest: string; // ^[a-f0-9]{64}$
    problemId: number;
    expectedRevision: string;
    translationTarget?: "zh_CN" | "en_US";
    translationMode?: "fill_missing" | "review";
  }
  export interface AiTranslationChangeDto {
    field: "title" | "sectionTitle" | "text";
    sectionIndex?: number;
    current: string;
    proposed: string;
  }
  export interface AiTranslationReviewDto {
    revision: string;
    locale: "zh_CN" | "en_US";
    state: "absent" | "untouched" | "partial" | "complete";
    changes: ApiTypes.AiTranslationChangeDto[];
  }
  export interface AiTutorialEstimateV2Dto {
    goal: "tutorial";
    expectedOwnerId?: number;
    problemId: number;
    expectedRevision?: string;
  }
  export interface AiTutorialStartV2Dto {
    goal: "tutorial";
    expectedOwnerId: number;
    clientOperationId: string; // uuid ^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$
    scopeDigest: string; // ^[a-f0-9]{64}$
    problemId: number;
    expectedRevision: string;
  }
  export interface AiTutorialStatusDto {
    discussionId: number;
  }
  export interface AiUnchangedV2Dto {
    version: 1;
    id: string; // uuid ^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$
    revision: number;
    unchanged: "true";
  }
  export interface AiUrlReviewDto {
    judge: "atcoder" | "codeforces" | "luogu" | "qoj" | "uoj";
    problemKey: string;
    canonicalUrl: string;
    retrievedAt: string; // date-time
    resourceLabels: {
      time: string;
      memory: string;
    };
    statementDigest: string; // ^[a-f0-9]{64}$
    review?: {
      attachments?: string[];
      limits?: {
        timeMs: number;
        memoryMiB: number;
        count: number;
      }[];
      missing?: ("input" | "output" | "samples" | "type")[];
      samples?: "dialogue" | "unclassified" | "absent" | "harness";
      linked?: boolean;
      sourceDigest?: string; // ^[a-f0-9]{64}$
    };
    sourceTags?: string[];
    statement: {
      localizedContents: {
        locale: "en_US" | "zh_CN";
        title: string;
        contentSections: {
          type: "Text" | "Sample";
          sectionTitle: string;
          text: string;
          sampleId?: number;
        }[];
      }[];
      samples: {
        inputData: string;
        outputData: string;
      }[];
      problemType: "Traditional" | "Interaction" | "Communication";
      communicationMode?: "run-twice" | "grader";
      judgeInfo: {
        timeLimit: number;
        memoryLimit: number;
        fileIo?: {
          inputFilename: string;
          outputFilename: string;
        } | null;
      };
    };
  }
  export interface AiUsageQueryDto {
    days?: number;
  }
  export interface AiVerificationApprovalDto {
    digest: string; // ^[a-f0-9]{64}$
    waiver?: {
      digest: string; // ^[a-f0-9]{64}$
      reason: string;
    };
  }
  export interface AiVerificationCheckerEstimateV2Dto {
    goal: "checker";
    problemId: number;
    expectedOwnerId: number;
    expectedRevision: string; // ^(0|[1-9][0-9]{0,18})(\.[a-f0-9]{64})?$
    count?: number;
    candidateSubmissionIds?: number[];
    repair?: {
      id: string; // uuid ^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$
      revision: number;
      artifact: "validator" | "checker" | "generator" | "solution";
    };
    controls?: {
      subtask: number;
      input: string;
      boundary?: string;
      whitespace?: "tokens" | "strict";
      invalidInput?: string;
      answer?: string;
      alternative?: string;
      invalidOutput?: string;
      bounds?: {
        index: number;
        min: string;
        max: string;
      }[];
      edges?: {
        label: "absolute" | "relative";
        inside: string;
        outside: string;
      }[];
      partial?: {
        actual: string;
        score: number;
      };
    }[];
  }
  export interface AiVerificationCheckerStartV2Dto {
    goal: "checker";
    problemId: number;
    expectedOwnerId: number;
    expectedRevision: string; // ^(0|[1-9][0-9]{0,18})(\.[a-f0-9]{64})?$
    count?: number;
    candidateSubmissionIds?: number[];
    repair?: {
      id: string; // uuid ^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$
      revision: number;
      artifact: "validator" | "checker" | "generator" | "solution";
    };
    controls?: {
      subtask: number;
      input: string;
      boundary?: string;
      whitespace?: "tokens" | "strict";
      invalidInput?: string;
      answer?: string;
      alternative?: string;
      invalidOutput?: string;
      bounds?: {
        index: number;
        min: string;
        max: string;
      }[];
      edges?: {
        label: "absolute" | "relative";
        inside: string;
        outside: string;
      }[];
      partial?: {
        actual: string;
        score: number;
      };
    }[];
    /**
     * Must be true.
     */
    optIn: boolean;
    clientOperationId: string; // uuid ^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$
    scopeDigest: string; // ^[a-f0-9]{64}$
  }
  export interface AiVerificationDataEstimateV2Dto {
    goal: "data";
    problemId: number;
    expectedOwnerId: number;
    expectedRevision: string; // ^(0|[1-9][0-9]{0,18})(\.[a-f0-9]{64})?$
    count?: number;
    candidateSubmissionIds?: number[];
    repair?: {
      id: string; // uuid ^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$
      revision: number;
      artifact: "validator" | "checker" | "generator" | "solution";
    };
    controls?: {
      subtask: number;
      input: string;
      boundary?: string;
      whitespace?: "tokens" | "strict";
      invalidInput?: string;
      answer?: string;
      alternative?: string;
      invalidOutput?: string;
      bounds?: {
        index: number;
        min: string;
        max: string;
      }[];
      edges?: {
        label: "absolute" | "relative";
        inside: string;
        outside: string;
      }[];
      partial?: {
        actual: string;
        score: number;
      };
    }[];
  }
  export interface AiVerificationDataStartV2Dto {
    goal: "data";
    problemId: number;
    expectedOwnerId: number;
    expectedRevision: string; // ^(0|[1-9][0-9]{0,18})(\.[a-f0-9]{64})?$
    count?: number;
    candidateSubmissionIds?: number[];
    repair?: {
      id: string; // uuid ^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$
      revision: number;
      artifact: "validator" | "checker" | "generator" | "solution";
    };
    controls?: {
      subtask: number;
      input: string;
      boundary?: string;
      whitespace?: "tokens" | "strict";
      invalidInput?: string;
      answer?: string;
      alternative?: string;
      invalidOutput?: string;
      bounds?: {
        index: number;
        min: string;
        max: string;
      }[];
      edges?: {
        label: "absolute" | "relative";
        inside: string;
        outside: string;
      }[];
      partial?: {
        actual: string;
        score: number;
      };
    }[];
    /**
     * Must be true.
     */
    optIn: boolean;
    clientOperationId: string; // uuid ^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$
    scopeDigest: string; // ^[a-f0-9]{64}$
  }
  export interface AiVerificationRepairEstimateV2Dto {
    goal: "repair";
    problemId: number;
    expectedOwnerId: number;
    expectedRevision: string; // ^(0|[1-9][0-9]{0,18})(\.[a-f0-9]{64})?$
    count?: number;
    candidateSubmissionIds?: number[];
    repair?: {
      id: string; // uuid ^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$
      revision: number;
      artifact: "validator" | "checker" | "generator" | "solution";
    };
    controls?: {
      subtask: number;
      input: string;
      boundary?: string;
      whitespace?: "tokens" | "strict";
      invalidInput?: string;
      answer?: string;
      alternative?: string;
      invalidOutput?: string;
      bounds?: {
        index: number;
        min: string;
        max: string;
      }[];
      edges?: {
        label: "absolute" | "relative";
        inside: string;
        outside: string;
      }[];
      partial?: {
        actual: string;
        score: number;
      };
    }[];
  }
  export interface AiVerificationRepairStartV2Dto {
    goal: "repair";
    problemId: number;
    expectedOwnerId: number;
    expectedRevision: string; // ^(0|[1-9][0-9]{0,18})(\.[a-f0-9]{64})?$
    count?: number;
    candidateSubmissionIds?: number[];
    repair?: {
      id: string; // uuid ^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$
      revision: number;
      artifact: "validator" | "checker" | "generator" | "solution";
    };
    controls?: {
      subtask: number;
      input: string;
      boundary?: string;
      whitespace?: "tokens" | "strict";
      invalidInput?: string;
      answer?: string;
      alternative?: string;
      invalidOutput?: string;
      bounds?: {
        index: number;
        min: string;
        max: string;
      }[];
      edges?: {
        label: "absolute" | "relative";
        inside: string;
        outside: string;
      }[];
      partial?: {
        actual: string;
        score: number;
      };
    }[];
    /**
     * Must be true.
     */
    optIn: boolean;
    clientOperationId: string; // uuid ^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$
    scopeDigest: string; // ^[a-f0-9]{64}$
  }
  export interface AiVerificationReportDto {
    version: 1;
    id: string; // uuid ^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$
    revision: number;
    goal: "data" | "strengthen" | "validator" | "checker" | "repair" | "helper";
    repairs: ("validator" | "checker" | "generator" | "solution")[];
    report: {
      protocol?: {
        version: 1;
        pin: string; // ^[a-f0-9]{64}$
        unchecked: string /* ^(?:information_flow|illegal_query|excess_queries|non_numeric|out_of_range|simulation|independence|framing|malformed\.(?:[1-9]\d?|100)\.[12])$ */[];
        declared: ("contract" | "examples" | "framing" | "payloadBytes" | "integer" | "queries" | "incoming")[];
        roles: string[];
        assurance: "independent" | "author-only" | "none";
        agreement: "agree" | "disagree" | "unknown";
        checks: {
          kind: "inspect" | "link" | "simulate" | "malformed";
          simulator: "author" | "draft" | "independent" | "none";
          example: null | number;
          fault: "truncated" | "oversized" | "empty" | "non_numeric" | "out_of_range" | "silence" | "broken_pipe";
          stage: null | number;
          status: "passed" | "failed";
          diagnosis: {
            role: "std" | "interface" | "grader" | "interactor" | "manager" | "both";
            cause:
              | "compile_error"
              | "missing_symbol"
              | "extra_symbol"
              | "wrong_signature"
              | "own_main"
              | "missing_callback"
              | "wrong_owner"
              | "bad_framing"
              | "wrong_length"
              | "no_flush"
              | "deadlock"
              | "livelock"
              | "excess_queries"
              | "illegal_query"
              | "information_flow"
              | "early_exit"
              | "helper_failure"
              | "accepted_malformed"
              | "rejected"
              | "resource_limit";
            declaration?: number;
          } | null;
          truncated: boolean;
          transcript: {
            stage: number;
            direction: "to_solution" | "to_helper";
            atMs: number;
            bytes: number;
            frame: "message" | "query" | "answer" | "invalid";
          }[];
        }[];
        omitted: number;
      };
      state: "pass" | "fail" | "inconclusive";
      similar: boolean;
      obligations: {
        id:
          | "snapshot"
          | "plan"
          | "solution"
          | "oracle"
          | "alternative"
          | "generator"
          | "validator"
          | "checker"
          | "challenge"
          | "compile"
          | "samples"
          | "legality"
          | "differential"
          | "agreement"
          | "validatorControls"
          | "checkerControls"
          | "coverage"
          | "witnesses"
          | "performance"
          | "existing"
          | "regression"
          | "abi"
          | "simulation"
          | "framing"
          | "isolation"
          | "final"
          | "seal"
          | "review"
          | "publication";
        outcome: "pass" | "fail" | "inconclusive";
        evidence: ("samples" | "derived" | "independent" | "reviewed")[];
        missing?: string; // ^[a-zA-Z0-9-]+$
      }[];
      coverage: {
        id: number;
        cases: number;
        distinct: number;
      }[];
      uncoveredFamilies?: (
        | "endpoint"
        | "range"
        | "duplicates"
        | "greedy"
        | "state"
        | "graph"
        | "complexity"
        | "stability"
        | "certificate"
        | "protocol"
      )[];
      mutations?: {
        family:
          | "endpoint"
          | "range"
          | "duplicates"
          | "greedy"
          | "state"
          | "graph"
          | "complexity"
          | "stability"
          | "certificate"
          | "protocol";
        tested: number;
        rejected: number;
        unknown: number;
      }[];
      targets: {
        family:
          | "endpoint"
          | "range"
          | "duplicates"
          | "greedy"
          | "state"
          | "graph"
          | "complexity"
          | "stability"
          | "certificate"
          | "protocol";
        familyVerified?: boolean;
        kind: "wrong" | "slow";
        applicable: number;
        tested: number;
        unknown: number;
        kills: number;
      }[];
      changes: {
        added: number[];
        removed: number[];
        replaced: number[];
        newlyDetected: number[];
        surviving: number[];
        lost: number[];
        unknown: number;
      } | null;
      helper: {
        role: "validator" | "checker" | "interactor" | "manager";
        source: string;
      } | null;
    } | null;
  }
  export interface AiVerificationStrengthenEstimateV2Dto {
    goal: "strengthen";
    problemId: number;
    expectedOwnerId: number;
    expectedRevision: string; // ^(0|[1-9][0-9]{0,18})(\.[a-f0-9]{64})?$
    count?: number;
    candidateSubmissionIds?: number[];
    repair?: {
      id: string; // uuid ^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$
      revision: number;
      artifact: "validator" | "checker" | "generator" | "solution";
    };
    controls?: {
      subtask: number;
      input: string;
      boundary?: string;
      whitespace?: "tokens" | "strict";
      invalidInput?: string;
      answer?: string;
      alternative?: string;
      invalidOutput?: string;
      bounds?: {
        index: number;
        min: string;
        max: string;
      }[];
      edges?: {
        label: "absolute" | "relative";
        inside: string;
        outside: string;
      }[];
      partial?: {
        actual: string;
        score: number;
      };
    }[];
  }
  export interface AiVerificationStrengthenStartV2Dto {
    goal: "strengthen";
    problemId: number;
    expectedOwnerId: number;
    expectedRevision: string; // ^(0|[1-9][0-9]{0,18})(\.[a-f0-9]{64})?$
    count?: number;
    candidateSubmissionIds?: number[];
    repair?: {
      id: string; // uuid ^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$
      revision: number;
      artifact: "validator" | "checker" | "generator" | "solution";
    };
    controls?: {
      subtask: number;
      input: string;
      boundary?: string;
      whitespace?: "tokens" | "strict";
      invalidInput?: string;
      answer?: string;
      alternative?: string;
      invalidOutput?: string;
      bounds?: {
        index: number;
        min: string;
        max: string;
      }[];
      edges?: {
        label: "absolute" | "relative";
        inside: string;
        outside: string;
      }[];
      partial?: {
        actual: string;
        score: number;
      };
    }[];
    /**
     * Must be true.
     */
    optIn: boolean;
    clientOperationId: string; // uuid ^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$
    scopeDigest: string; // ^[a-f0-9]{64}$
  }
  export interface AiVerificationV2Dto {
    version: 1;
    id: string; // uuid ^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$
    revision: number;
    solution?: {
      protocol?: {
        version: 1;
        pin: string; // ^[a-f0-9]{64}$
        unchecked: string /* ^(?:information_flow|illegal_query|excess_queries|non_numeric|out_of_range|simulation|independence|framing|malformed\.(?:[1-9]\d?|100)\.[12])$ */[];
        declared: ("contract" | "examples" | "framing" | "payloadBytes" | "integer" | "queries" | "incoming")[];
        roles: string[];
        assurance: "independent" | "author-only" | "none";
        agreement: "agree" | "disagree" | "unknown";
        checks: {
          kind: "inspect" | "link" | "simulate" | "malformed";
          simulator: "author" | "draft" | "independent" | "none";
          example: null | number;
          fault: "truncated" | "oversized" | "empty" | "non_numeric" | "out_of_range" | "silence" | "broken_pipe";
          stage: null | number;
          status: "passed" | "failed";
          diagnosis: {
            role: "std" | "interface" | "grader" | "interactor" | "manager" | "both";
            cause:
              | "compile_error"
              | "missing_symbol"
              | "extra_symbol"
              | "wrong_signature"
              | "own_main"
              | "missing_callback"
              | "wrong_owner"
              | "bad_framing"
              | "wrong_length"
              | "no_flush"
              | "deadlock"
              | "livelock"
              | "excess_queries"
              | "illegal_query"
              | "information_flow"
              | "early_exit"
              | "helper_failure"
              | "accepted_malformed"
              | "rejected"
              | "resource_limit";
            declaration?: number;
          } | null;
          truncated: boolean;
          transcript: {
            stage: number;
            direction: "to_solution" | "to_helper";
            atMs: number;
            bytes: number;
            frame: "message" | "query" | "answer" | "invalid";
          }[];
        }[];
        omitted: number;
      };
      verdict: "passed" | "counterexample" | "rejected" | "review";
      assurance: "samples" | "independent-small" | "none" | "protocol";
      decision: {
        question: string;
        alternatives: string[];
      } | null;
      reading: string | null;
      reason: "request" | "repeat" | "limit" | "attribution" | "unstable" | "inconclusive" | "similar" | "coverage";
      digest: string | null; // ^[a-f0-9]{64}$
      explanation: string | null;
      complexity: string | null;
      explanationCurrent: boolean;
      samples: number;
      confirmations: number;
      differential: {
        checked: number;
        distinct: number;
        compared: number;
      } | null;
      checks: {
        phase: "admission" | "preflight" | "final" | "replay";
        kind:
          "compile" | "run_samples" | "validate_cases" | "differential_test" | "minimize_failure" | "replay_failure";
        subject: "solution" | "oracle" | "validator" | "generator" | "small-generator";
        current: boolean;
        requested: number;
        passed: number;
        cases: number;
        comparisons: number;
        outcome: "pass" | "fail" | "inconclusive";
        failure: {
          verdict: "compile" | "invalid" | "generator" | "oracle" | "mismatch" | "runtime" | "time" | "memory";
          input: string | null;
          expected: string | null;
          actual: string | null;
          diagnostic: string | null;
          truncated: boolean;
          withheld: boolean;
        } | null;
      }[];
      repairs: {
        before: string; // ^[a-f0-9]{64}$
        after: string; // ^[a-f0-9]{64}$
        check: number;
        diff: string | null;
        added: number;
        removed: number;
        truncated: boolean;
      }[];
    } | null;
    resources?: {
      costMicros: null | number;
      currency: string | null; // ^[A-Z]{3}$
      wallMs: null | number;
      assignments: number;
      cpuMs: null | number;
      cases: null | number;
      bytes: null | number;
      comparisons: null | number;
      launches: null | number;
      storedBytes: null | number;
      artifacts: null | number;
    };
    obligations: (
      | "snapshot"
      | "plan"
      | "solution"
      | "oracle"
      | "generator"
      | "validator"
      | "checker"
      | "challenge"
      | "compile"
      | "samples"
      | "legality"
      | "differential"
      | "agreement"
      | "controls"
      | "coverage"
      | "performance"
      | "qualification"
      | "final"
      | "seal"
      | "review"
      | "publication"
      | "tutorial"
      | "metadata"
      | "translate"
      | "import"
      | "source"
      | "tags"
      | "difficulty"
      | "repair"
    )[];
    publication: {
      state: "none" | "pending" | "active" | "stale" | "superseded" | "discarded" | "expired" | "unknown";
      activated: null | number;
    };
    coverage: {
      planned: null | number;
      generated: null | number;
      qualified: null | number;
      differential: null | number;
      targets: null | number;
      detected: null | number;
    };
    agreement: "passed" | "failed" | "unknown";
    receipts: {
      kind: "build" | "run" | "comparison" | "operation" | "storage" | "qualification" | "final";
      passed: number;
      failed: number;
      inconclusive: number;
      fresh: number;
    }[];
    evidence: {
      retained: number;
      expired: number;
    };
    expired: boolean;
  }
  export interface AiVerificationValidatorEstimateV2Dto {
    goal: "validator";
    problemId: number;
    expectedOwnerId: number;
    expectedRevision: string; // ^(0|[1-9][0-9]{0,18})(\.[a-f0-9]{64})?$
    count?: number;
    candidateSubmissionIds?: number[];
    repair?: {
      id: string; // uuid ^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$
      revision: number;
      artifact: "validator" | "checker" | "generator" | "solution";
    };
    controls?: {
      subtask: number;
      input: string;
      boundary?: string;
      whitespace?: "tokens" | "strict";
      invalidInput?: string;
      answer?: string;
      alternative?: string;
      invalidOutput?: string;
      bounds?: {
        index: number;
        min: string;
        max: string;
      }[];
      edges?: {
        label: "absolute" | "relative";
        inside: string;
        outside: string;
      }[];
      partial?: {
        actual: string;
        score: number;
      };
    }[];
  }
  export interface AiVerificationValidatorStartV2Dto {
    goal: "validator";
    problemId: number;
    expectedOwnerId: number;
    expectedRevision: string; // ^(0|[1-9][0-9]{0,18})(\.[a-f0-9]{64})?$
    count?: number;
    candidateSubmissionIds?: number[];
    repair?: {
      id: string; // uuid ^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$
      revision: number;
      artifact: "validator" | "checker" | "generator" | "solution";
    };
    controls?: {
      subtask: number;
      input: string;
      boundary?: string;
      whitespace?: "tokens" | "strict";
      invalidInput?: string;
      answer?: string;
      alternative?: string;
      invalidOutput?: string;
      bounds?: {
        index: number;
        min: string;
        max: string;
      }[];
      edges?: {
        label: "absolute" | "relative";
        inside: string;
        outside: string;
      }[];
      partial?: {
        actual: string;
        score: number;
      };
    }[];
    /**
     * Must be true.
     */
    optIn: boolean;
    clientOperationId: string; // uuid ^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$
    scopeDigest: string; // ^[a-f0-9]{64}$
  }
  export type AiVerifyEstimateChoiceV2Dto = ApiTypes.AiVerifyEstimateV2Dto | ApiTypes.AiProtocolVerifyEstimateV2Dto;
  export interface AiVerifyEstimateV2Dto {
    problemId: number;
    expectedOwnerId: number;
    expectedRevision: string; // ^(0|[1-9][0-9]{0,18})(\.[a-f0-9]{64})?$
    goal: "verify";
    /**
     * Must be true.
     */
    independent?: boolean;
    source: string;
    limits?: {
      turns?: number;
      toolCalls?: number;
      sessions?: number;
      wallSeconds?: number;
      tokens?: number;
      outputTokens?: number;
      reasoningTokens?: number;
      costMicros?: number;
    };
  }
  export type AiVerifyStartChoiceV2Dto = ApiTypes.AiVerifyStartV2Dto | ApiTypes.AiProtocolVerifyStartV2Dto;
  export interface AiVerifyStartV2Dto {
    problemId: number;
    expectedOwnerId: number;
    expectedRevision: string; // ^(0|[1-9][0-9]{0,18})(\.[a-f0-9]{64})?$
    goal: "verify";
    /**
     * Must be true.
     */
    independent?: boolean;
    source: string;
    limits?: {
      turns?: number;
      toolCalls?: number;
      sessions?: number;
      wallSeconds?: number;
      tokens?: number;
      outputTokens?: number;
      reasoningTokens?: number;
      costMicros?: number;
    };
    /**
     * Must be true.
     */
    optIn: boolean;
    clientOperationId: string; // uuid ^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$
    scopeDigest: string; // ^[a-f0-9]{64}$
  }
  /**
   * Measured AI import work.
   */
  export interface AiWorkCountsDto {
    fresh: number | null;
    reused: number | null;
  }
  export interface AiWorkerIdentityDto {
    id: number;
    online: boolean;
    build: string | null;
    provenance: ApiTypes.WorkerProvenanceDto;
    sandboxImage: string | null;
    protocolVersion: number | null;
    qualityPolicies: number[];
    receiptVersions: number[];
    taskCapabilities: {
      [name: string]: any;
    } | null;
  }
  export interface AnnounceDto {
    id: number;
    contents: {};
  }
  export interface AnswerClarificationDto {
    id: number;
    clarificationId: number;
    content: string;
    visibility: "private" | "public";
    locale?: "en_US" | "zh_CN";
  }
  export interface ApplyRejudgeDto {
    id: number;
    batchId: number;
    digest: string; // ^[a-f0-9]{64}$
    confirm: boolean;
  }
  export interface ApplyTestDataZipDto {
    problemId: number;
    planId: string; // uuid
    digest: string; // ^[a-f0-9]{64}$
    choices?: ApiTypes.ArchivePairChoiceDto[];
  }
  export interface ArchiveNameMapDto {
    archivePath: string;
    filename: string;
  }
  export interface ArchivePairChoiceDto {
    input: string;
    output: string;
  }
  export interface ArchivePartDto {
    problemId?: number;
    uuid: string;
    part: number;
  }
  export interface ArchiveSessionDto {
    problemId?: number;
    uuid: string;
  }
  export interface ArchiveTestcaseDto {
    inputFile?: string;
    outputFile?: string;
  }
  export interface AskClarificationDto {
    id: number;
    problemId?: number;
    content: string;
  }
  export interface BeginPasskeyRegistrationResponseDto {
    error?:
      | "PERMISSION_DENIED"
      | "NO_SUCH_USER"
      | "ALREADY_LOGGEDIN"
      | "REAUTHENTICATION_REQUIRED"
      | "WRONG_PASSWORD"
      | "REGISTRATION_PENDING"
      | "REGISTRATION_REJECTED"
      | "ALREADY_ENABLED"
      | "NOT_ENABLED"
      | "SETUP_EXPIRED"
      | "INVALID_CODE"
      | "INVALID_PASSKEY"
      | "PASSKEY_UNAVAILABLE"
      | "TOO_MANY_PASSKEYS"
      | "NO_SUCH_PASSKEY"
      | "CHALLENGE_EXPIRED"
      | "TOO_MANY_ATTEMPTS";
    /**
     * PublicKeyCredentialCreationOptions with base64url binary fields.
     */
    options?: {
      [name: string]: any;
    };
  }
  export interface BeginTotpSetupResponseDto {
    error?:
      | "PERMISSION_DENIED"
      | "NO_SUCH_USER"
      | "ALREADY_LOGGEDIN"
      | "REAUTHENTICATION_REQUIRED"
      | "WRONG_PASSWORD"
      | "REGISTRATION_PENDING"
      | "REGISTRATION_REJECTED"
      | "ALREADY_ENABLED"
      | "NOT_ENABLED"
      | "SETUP_EXPIRED"
      | "INVALID_CODE"
      | "INVALID_PASSKEY"
      | "PASSKEY_UNAVAILABLE"
      | "TOO_MANY_PASSKEYS"
      | "NO_SUCH_PASSKEY"
      | "CHALLENGE_EXPIRED"
      | "TOO_MANY_ATTEMPTS";
    secret?: string;
    /**
     * otpauth:// URI for authenticator apps
     */
    uri?: string;
  }
  /**
   * Source identity of a runtime artifact.
   */
  export interface BuildProvenanceDto {
    status: "verified" | "mismatch" | "unknown";
    commit: string | null; // ^[0-9a-f]{40}$
    treeSha256: string | null; // ^[0-9a-f]{64}$
  }
  /**
   * Allowlisted site diagnostic metadata.
   */
  export interface BundleHeaderDto {
    bundleVersion: 2;
    generatedAt: string; // date-time
    requestId: string; // uuid
    administratorId: number;
  }
  export interface CancelSubmissionRequestDto {
    submissionId: number;
  }
  export interface CancelSubmissionResponseDto {
    error?: "NO_SUCH_SUBMISSION" | "PERMISSION_DENIED";
  }
  export interface CapacityHint {
    state: "unknown" | "unavailable" | "waiting" | "available";
    queued?: number;
    message?: string;
  }
  export interface CapacityHintRequest {
    role: "Submission" | "Hack" | "SelfEvalPrepare" | "SelfEval" | "AiExecution";
    architecture?: "32" | "64";
    locale?: "en_US" | "zh_CN";
  }
  export interface CapacityRow {
    role: "Submission" | "Hack" | "SelfEvalPrepare" | "SelfEval" | "AiExecution";
    architecture: "32" | "64";
    requiredProtocol: number;
    compatibleJudges: number;
    slots: number;
    protocols: number[];
    hosts: string[];
    queued: number;
    oldestEligibleAt: string | null; // date-time
    ageSeconds: number | null;
  }
  export interface CapacityStatus {
    status: "ok" | "unknown";
    checkedAt?: string; // date-time
    onlineJudges?: number;
    rows?: ApiTypes.CapacityRow[];
  }
  export interface ChangeProblemTypeRequestDto {
    problemId: number;
    type: "Traditional" | "Interaction" | "SubmitAnswer" | "Communication";
  }
  export interface ChangeProblemTypeResponseDto {
    error?: "NO_SUCH_PROBLEM" | "PERMISSION_DENIED" | "PROBLEM_HAS_SUBMISSION";
  }
  export interface CheckAvailabilityResponseDto {
    usernameAvailable?: boolean;
    emailAvailable?: boolean;
  }
  export interface CompleteTwoFactorLoginRequestDto {
    totpCode?: string;
    recoveryCode?: string;
    passkey?: ApiTypes.PasskeyAssertionDto;
    challenge: string;
  }
  export interface CompleteTwoFactorLoginResponseDto {
    error?:
      | "PERMISSION_DENIED"
      | "NO_SUCH_USER"
      | "ALREADY_LOGGEDIN"
      | "REAUTHENTICATION_REQUIRED"
      | "WRONG_PASSWORD"
      | "REGISTRATION_PENDING"
      | "REGISTRATION_REJECTED"
      | "ALREADY_ENABLED"
      | "NOT_ENABLED"
      | "SETUP_EXPIRED"
      | "INVALID_CODE"
      | "INVALID_PASSKEY"
      | "PASSKEY_UNAVAILABLE"
      | "TOO_MANY_PASSKEYS"
      | "NO_SUCH_PASSKEY"
      | "CHALLENGE_EXPIRED"
      | "TOO_MANY_ATTEMPTS";
    token?: string;
    username?: string;
  }
  export interface ConfirmTotpSetupRequestDto {
    code: string; // ^\d{6}$
  }
  export interface ContestRequestDto {
    id?: number;
    problemId?: number;
    submissionId?: number;
    /**
     * Ranklist uses this page only with pageSize. The first page is 1.
     */
    page?: number;
    cursor?: string;
    /**
     * Enables ranklist paging. Omit for the complete board.
     */
    pageSize?: number;
    data?: {};
  }
  export interface ContestSaveRequestDto {
    id?: number;
    problemId?: number;
    submissionId?: number;
    /**
     * Ranklist uses this page only with pageSize. The first page is 1.
     */
    page?: number;
    cursor?: string;
    /**
     * Enables ranklist paging. Omit for the complete board.
     */
    pageSize?: number;
    data?: {};
    operationId?: string; // uuid
    expectedOwnerId?: number;
  }
  export interface ContestVirtualRunDto {
    startTime: string; // date-time
    endTime: string; // date-time
  }
  export interface CreateDiscussionReplyRequestDto {
    operationId?: string; // uuid
    expectedOwnerId?: number;
    discussionId: number;
    content: string;
    isPublic?: boolean;
  }
  export interface CreateDiscussionReplyResponseDto {
    error?: "PERMISSION_DENIED" | "NO_SUCH_DISCUSSION";
    reply?: ApiTypes.DiscussionReplyDto;
  }
  export interface CreateDiscussionRequestDto {
    operationId?: string; // uuid
    expectedOwnerId?: number;
    type?: "Discussion" | "Solution";
    problemId?: number;
    title: string;
    content: string;
    isPublic?: boolean;
  }
  export interface CreateDiscussionResponseDto {
    error?: "SOLUTION_REQUIRES_PROBLEM" | "PERMISSION_DENIED" | "NO_SUCH_PROBLEM";
    discussionId?: number;
  }
  export interface CreateGroupRequestDto {
    groupName: string;
  }
  export interface CreateGroupResponseDto {
    error?: "PERMISSION_DENIED" | "DUPLICATE_GROUP_NAME";
    groupId?: number;
  }
  export interface CreateProblemRequestDto {
    operationId?: string; // uuid
    expectedOwnerId?: number;
    type: "Traditional" | "Interaction" | "SubmitAnswer" | "Communication";
    statement: ApiTypes.ProblemStatementDto;
  }
  export interface CreateProblemResponseDto {
    error?: "PERMISSION_DENIED" | "NO_SUCH_PROBLEM_TAG" | "OPERATION_CONFLICT" | "OPERATION_OWNER_CHANGED" | "FAILED";
    id?: number;
    operationId?: string;
    acceptedAt?: string; // date-time
    replayed?: boolean;
  }
  export interface CreateProblemTagRequestDto {
    localizedNames: ApiTypes.ProblemTagLocalizedNameDto[];
    color: string;
  }
  export interface CreateProblemTagResponseDto {
    error?: "PERMISSION_DENIED";
    id?: number;
  }
  export interface CreateTeamRequestDto {
    group?: number | "none";
    operationId?: string; // uuid
    expectedOwnerId?: number;
    groupPage?: number;
    groupPageSize?: number;
    page?: number;
    pageSize?: number;
    search?: string;
    resource?: "problems" | "contests" | "discussions" | "assignments" | "files";
    status?: "all" | "active" | "pending" | "blocked";
    ids?: boolean;
    teamId?: number;
    id?: number;
    name?: string;
    description?: string;
    announcement?: string;
    joinPolicy?: "open" | "approval" | "closed";
    groupChangeLocked?: boolean;
    archived?: boolean;
    message?: string;
    userId?: number;
    userIds?: number[];
    action?: "approve" | "reject" | "remove" | "block" | "unblock" | "setGroup" | "note" | "permissions";
    groupId?: number | null;
    note?: string;
    permissions?: ("settings" | "members" | "problems" | "contests" | "assignments" | "discussions" | "files")[];
    sourceProblemId?: number;
    title?: string;
    subtitle?: string;
    rule?: "noi" | "ioi" | "acm" | "strictioi";
    startTime?: string;
    endTime?: string;
    languages?: string[];
    visibility?: "private" | "public" | "invite";
    invitedUserIds?: number[];
    contestId?: number;
    problemId?: number;
    content?: string;
    kind?: "problem" | "contest" | "discussion" | "assignment";
    resourceId?: number;
    items?: ApiTypes.TeamAssignmentItemDto[];
    deadline?: string | null;
    assignedUserIds?: number[];
    assignedGroupIds?: number[];
    size?: number;
    uuid?: string; // uuid
    part?: number;
    uploadInfo?: ApiTypes.FileUploadInfoDto;
    token?: string; // uuid
    maxUses?: number;
    expiresAt?: string;
  }
  export interface DeleteDiscussionReplyRequestDto {
    discussionReplyId: number;
  }
  export interface DeleteDiscussionReplyResponseDto {
    error?: "PERMISSION_DENIED" | "NO_SUCH_DISCUSSION_REPLY";
  }
  export interface DeleteDiscussionRequestDto {
    discussionId: number;
  }
  export interface DeleteDiscussionResponseDto {
    error?: "PERMISSION_DENIED" | "NO_SUCH_DISCUSSION";
  }
  export interface DeleteGroupRequestDto {
    groupId: number;
  }
  export interface DeleteGroupResponseDto {
    error?: "PERMISSION_DENIED" | "NO_SUCH_GROUP";
  }
  export interface DeleteJudgeClientRequestDto {
    id: number;
  }
  export interface DeleteJudgeClientResponseDto {
    error?: "PERMISSION_DENIED" | "NO_SUCH_JUDGE_CLIENT" | "REAUTHENTICATION_REQUIRED";
  }
  export interface DeleteProblemRequestDto {
    problemId: number;
  }
  export interface DeleteProblemResponseDto {
    error?: "PERMISSION_DENIED" | "NO_SUCH_PROBLEM" | "PROBLEM_IN_USE";
    summary?: ApiTypes.ProblemDeletionSummaryDto;
  }
  export interface DeleteProblemTagRequestDto {
    id: number;
  }
  export interface DeleteProblemTagResponseDto {
    error?: "NO_SUCH_PROBLEM_TAG" | "PERMISSION_DENIED";
  }
  export interface DeleteSubmissionRequestDto {
    submissionId: number;
  }
  export interface DeleteSubmissionResponseDto {
    error?: "NO_SUCH_SUBMISSION" | "PERMISSION_DENIED";
  }
  /**
   * Allowlisted site diagnostic metadata.
   */
  export interface DiagnosticAiDto {
    paused: boolean;
    userDailyTokens: number;
    userDailyRequests: number;
    jobRequests: number;
    concurrentRequests: number;
    jobCounts: ApiTypes.DiagnosticJobCountsDto;
    recentFailed: ApiTypes.DiagnosticJobDto[];
  }
  export interface DiagnosticBundleRequestDto {
    submissionIds?: number[];
    aiJobIds?: string /* uuid ^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-4[0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$ */[]; // uuid
  }
  /**
   * Allowlisted site diagnostic metadata.
   */
  export interface DiagnosticBundleResponseDto {
    sections: ApiTypes.DiagnosticSectionDto[];
    bundle: ApiTypes.BundleHeaderDto;
    deployment: ApiTypes.DiagnosticDeploymentDto;
    health: ApiTypes.DiagnosticHealthDto;
    judging: ApiTypes.DiagnosticJudgingDto;
    errors: ApiTypes.DiagnosticErrorsDto;
    ai: ApiTypes.DiagnosticAiDto;
    selected?: ApiTypes.DiagnosticSelectionDto;
    excluded: string[];
  }
  /**
   * Allowlisted site diagnostic metadata.
   */
  export interface DiagnosticDeploymentDto {
    serverVersion: string;
    revision: string | null;
    backendProvenance: ApiTypes.BuildProvenanceDto;
    backendBuild: string | null;
    nodeVersion: string;
    platform: string;
    architecture: string;
    uptimeSeconds: number;
    workerCount: number;
    aiExecutionMode: "local" | "judges";
    settings: ApiTypes.DiagnosticSettingsDto;
  }
  /**
   * Allowlisted site diagnostic metadata.
   */
  export interface DiagnosticErrorCountDto {
    errorClass: string;
    count: number;
  }
  /**
   * Allowlisted site diagnostic metadata.
   */
  export interface DiagnosticErrorsDto {
    scope: "responding_process";
    recent: ApiTypes.DiagnosticHttpErrorDto[];
    totals: ApiTypes.DiagnosticErrorCountDto[];
  }
  /**
   * Allowlisted site diagnostic metadata.
   */
  export interface DiagnosticHealthCheckDto {
    status: "ok" | "failed";
    durationMs: number;
  }
  /**
   * Allowlisted site diagnostic metadata.
   */
  export interface DiagnosticHealthDto {
    status: "ready" | "unavailable";
    database: ApiTypes.DiagnosticHealthCheckDto;
    redis: ApiTypes.DiagnosticHealthCheckDto;
    storage: ApiTypes.DiagnosticHealthCheckDto;
  }
  /**
   * Allowlisted site diagnostic metadata.
   */
  export interface DiagnosticHttpErrorDto {
    requestId: string; // uuid
    time: string; // date-time
    method: string | null;
    route: string | null;
    status: 500;
    errorClass: string;
  }
  /**
   * Allowlisted site diagnostic metadata.
   */
  export interface DiagnosticJobCountsDto {
    queued: number;
    running: number;
    completed: number;
    failed: number;
    cancelled: number;
  }
  /**
   * Allowlisted site diagnostic metadata.
   */
  export interface DiagnosticJobDto {
    metricsOmitted?: boolean;
    metrics?: ApiTypes.AiJobMetricsDto;
    id: string; // uuid
    problemId: number | null;
    revision: number;
    action: string | null;
    status: string | null; // ^(?:queued|running|completed|failed|cancelled)$
    stage: string;
    attempt: number;
    errorCode: string | null;
    failureRole: string | null;
    createdAt: string; // date-time
    updatedAt: string; // date-time
    stageStartedAt: string | null; // date-time
    stageEndedAt: string | null; // date-time
  }
  /**
   * Allowlisted site diagnostic metadata.
   */
  export interface DiagnosticJudgeMachineDto {
    id: number;
    online: boolean | null;
    draining: boolean;
    revoked: boolean | null;
    protocolVersion: number | null;
    architecture: string | null;
    consumerThreads: number | null;
    executionSlots: number | null;
    aiExecutionSlots: number | null;
    memoryBudget: number | null;
    nodeVersion: string | null;
    provenance: ApiTypes.WorkerProvenanceDto;
    judgeProgram: string | null;
    sandboxImage: string | null;
    lastSeenAgeSeconds: number | null;
  }
  /**
   * Allowlisted site diagnostic metadata.
   */
  export interface DiagnosticJudgingDto {
    machines: ApiTypes.DiagnosticJudgeMachineDto[];
    machineCount: number;
    queue: ApiTypes.DiagnosticQueueCountDto[];
    oldestWaitingAgeSeconds: number | null;
  }
  /**
   * Allowlisted site diagnostic metadata.
   */
  export interface DiagnosticQueueCountDto {
    kind: "Submission" | "Hack" | "SelfEvalPrepare" | "SelfEval" | "AiExecution";
    queued: number;
    leased: number;
  }
  /**
   * Allowlisted site diagnostic metadata.
   */
  export interface DiagnosticSectionDto {
    section: string;
    retentionDays: number | null;
    limited: boolean;
    omitted: number;
  }
  /**
   * Allowlisted site diagnostic metadata.
   */
  export interface DiagnosticSelectionDto {
    submissions: ApiTypes.DiagnosticSubmissionDto[];
    aiJobs: ApiTypes.DiagnosticJobDto[];
    missingSubmissionIds: number[];
    missingAiJobIds: string[];
  }
  /**
   * Allowlisted site diagnostic metadata.
   */
  export interface DiagnosticSettingsDto {
    registrationMode: "open" | "approval" | "closed";
    requireEmailVerification: boolean;
    mailConfigured: boolean;
    captchaConfigured: boolean;
    crossOriginEnabled: boolean;
    metricsConfigured: boolean;
    rateLimitMaxRequests: number | null;
    rateLimitDurationSeconds: number | null;
    proofOfWorkDifficulty: number | null;
    expensiveActionDifficulty: number | null;
    problemTestcases: number | null;
    problemTimeLimit: number | null;
    problemMemoryLimit: number | null;
    submissionFileSize: number | null;
    submissionQueryLimit: number | null;
    problemSetQueryLimit: number | null;
  }
  /**
   * Allowlisted site diagnostic metadata.
   */
  export interface DiagnosticSubmissionDto {
    id: number;
    problemId: number;
    contestId: number | null;
    status: string | null; // ^(?:Pending|ConfigurationError|SystemError|Canceled|CompilationError|FileError|RuntimeError|TimeLimitExceeded|MemoryLimitExceeded|OutputLimitExceeded|PartiallyCorrect|WrongAnswer|Accepted|JudgementFailed|Fake|Hacked)$
    score: number | null;
    timeUsed: number | null;
    memoryUsed: number | null;
    submitTime: string; // date-time
    judgedAt: string | null; // date-time
    problemDataVersionId: number | null;
    judgeMachineId: number | null;
    testcaseCount: number;
    testcases: ApiTypes.DiagnosticTestcaseDto[];
  }
  /**
   * Allowlisted site diagnostic metadata.
   */
  export interface DiagnosticTestcaseDto {
    status: string | null; // ^(?:Pending|ConfigurationError|SystemError|Canceled|CompilationError|FileError|RuntimeError|TimeLimitExceeded|MemoryLimitExceeded|OutputLimitExceeded|PartiallyCorrect|WrongAnswer|Accepted|JudgementFailed|Fake|Hacked)$
    timeLimit: number | null;
    memoryLimit: number | null;
  }
  export interface DiscussionDto {
    meta: ApiTypes.DiscussionMetaDto;
    content: string;
    problem?: ApiTypes.GetDiscussionAndRepliesResponseProblemDto;
    publisher: ApiTypes.UserMetaDto;
    reactions: ApiTypes.DiscussionOrReplyReactionsDto;
    permissions: ("View" | "Modify" | "ManagePermission" | "ManagePublicness" | "Delete")[];
  }
  export interface DiscussionGroupPermissionDto {
    group: ApiTypes.GroupMetaDto;
    permissionLevel: 1 | 2;
  }
  export interface DiscussionMetaDto {
    type: "Discussion" | "Solution";
    id: number;
    title: string;
    publishTime: string; // date-time
    editTime: string; // date-time
    sortTime: string; // date-time
    replyCount: number;
    isPublic: boolean;
    publisherId: number;
    problemId?: number;
  }
  export interface DiscussionOrReplyReactionsDto {
    count: {
      [name: string]: number;
    };
    currentUserReactions: string[];
  }
  export interface DiscussionPermissionsDto {
    userPermissions: ApiTypes.DiscussionUserPermissionDto[];
    groupPermissions: ApiTypes.DiscussionGroupPermissionDto[];
  }
  export interface DiscussionReplyDto {
    id: number;
    content: string;
    publishTime: string; // date-time
    editTime: string; // date-time
    isPublic: boolean;
    publisher: ApiTypes.UserMetaDto;
    reactions: ApiTypes.DiscussionOrReplyReactionsDto;
    /**
     * ManagePublicness permits approving or hiding this reply.
     */
    permissions: ("Modify" | "ManagePublicness" | "Delete")[];
  }
  export interface DiscussionUserPermissionDto {
    user: ApiTypes.UserMetaDto;
    permissionLevel: 1 | 2;
  }
  export interface DownloadProblemFilesRequestDto {
    problemId: number;
    type: "TestData" | "AdditionalFile";
    filenameList: string[];
  }
  export interface DownloadProblemFilesResponseDto {
    error?: "NO_SUCH_PROBLEM" | "PERMISSION_DENIED";
    downloadInfo?: ApiTypes.ProblemFileDownloadInfoDto[];
  }
  export interface DownloadProblemStatementRequestDto {
    problemId: number;
    locale: "en_US" | "zh_CN";
  }
  export interface DownloadProblemStatementResponseDto {
    error?: "NO_SUCH_PROBLEM" | "PERMISSION_DENIED";
    filename?: string;
    markdown?: string;
  }
  export interface DownloadSubmissionFileRequestDto {
    submissionId: number;
    filename: string;
  }
  export interface DownloadSubmissionFileResponseDto {
    error?: "NO_SUCH_SUBMISSION" | "NO_SUCH_FILE" | "PERMISSION_DENIED";
    url?: string;
  }
  export interface ExportPackageDto {
    problemId: number;
  }
  export interface FakeSubmissionRequestDto {
    submissionId: number;
  }
  export interface FakeSubmissionResponseDto {
    error?: "NO_SUCH_SUBMISSION" | "PERMISSION_DENIED";
  }
  export interface FileUploadInfoDto {
    uuid?: string; // uuid
    size: number;
  }
  export interface FinishPasskeyRegistrationRequestDto {
    name: string;
    credential: ApiTypes.PasskeyRegistrationDto;
  }
  export interface GetAllProblemTagsOfAllLocalesResponseDto {
    error?: "PERMISSION_DENIED";
    tags?: ApiTypes.ProblemTagWithAllLocalesDto[];
  }
  export interface GetAllProblemTagsRequestDto {
    locale: "en_US" | "zh_CN";
  }
  export interface GetAllProblemTagsResponseDto {
    tags: ApiTypes.LocalizedProblemTagDto[];
  }
  export interface GetDiscussionAndRepliesRequestDto {
    locale: "en_US" | "zh_CN";
    discussionId: number;
    /**
     * `HeadTail` is for the first query of a discussion page while `IdRange` is for loading the ramaining.
     */
    queryRepliesType?: "HeadTail" | "IdRange";
    getDiscussion?: boolean;
    /**
     * Only valid for `queryRepliesType` = `HeadTail`. Omitted means no replies from this end.
     */
    headTakeCount?: number;
    /**
     * Only valid for `queryRepliesType` = `HeadTail`. Omitted means no replies from this end.
     */
    tailTakeCount?: number;
    /**
     * Only valid for `type` = `IdRange`.
     */
    beforeId?: number;
    /**
     * Only valid for `type` = `IdRange`.
     */
    afterId?: number;
    /**
     * Only valid for `queryRepliesType` = `IdRange`. Omitted means no replies.
     */
    idRangeTakeCount?: number;
  }
  export interface GetDiscussionAndRepliesResponseDto {
    error?: "NO_SUCH_DISCUSSION" | "PERMISSION_DENIED" | "TAKE_TOO_MANY";
    discussion?: ApiTypes.DiscussionDto;
    /**
     * Only valid for `type` = `HeadTail`.
     */
    repliesHead?: ApiTypes.DiscussionReplyDto[];
    /**
     * Only valid for `type` = `HeadTail`.
     */
    repliesTail?: ApiTypes.DiscussionReplyDto[];
    /**
     * Only valid for `type` = `HeadTail`.
     */
    repliesTotalCount?: number;
    /**
     * Only valid for `type` = `IdRange`.
     */
    repliesInRange?: ApiTypes.DiscussionReplyDto[];
    /**
     * Only valid for `type` = `IdRange`.
     */
    repliesCountInRange?: number;
    permissionCreateNewDiscussion?: boolean;
  }
  export interface GetDiscussionAndRepliesResponseProblemDto {
    meta: ApiTypes.ProblemMetaDto;
    title: string;
    titleLocale: "en_US" | "zh_CN";
  }
  export interface GetDiscussionPermissionsRequestDto {
    id: number;
  }
  export interface GetDiscussionPermissionsResponseDto {
    error?: "PERMISSION_DENIED" | "NO_SUCH_DISCUSSION";
    permissions?: ApiTypes.DiscussionPermissionsDto;
    haveManagePermissionsPermission?: boolean;
  }
  export interface GetGroupListResponseDto {
    groups: ApiTypes.GroupMetaDto[];
    groupsWithAdminPermission: number[];
  }
  export interface GetGroupMemberListRequestDto {
    groupId: number;
  }
  export interface GetGroupMemberListResponseDto {
    error?: "NO_SUCH_GROUP" | "PERMISSION_DENIED";
    memberList?: ApiTypes.GetGroupMemberListResponseItem[];
  }
  export interface GetGroupMemberListResponseItem {
    userMeta: ApiTypes.UserMetaDto;
    isGroupAdmin: boolean;
  }
  export interface GetGroupMetaResponseDto {
    error?: "NO_SUCH_GROUP";
    groupMeta?: ApiTypes.GroupMetaDto;
  }
  export interface GetHackRequestDto {
    id: number;
  }
  export interface GetHomepageResponseDto {
    notice: string;
    noticeLocale: "en_US" | "zh_CN";
    annnouncements: ApiTypes.DiscussionMetaDto[];
    annnouncementsLocale: "en_US" | "zh_CN";
    hitokoto?: ApiTypes.HomepageSettingsHitokoto;
    countdown?: ApiTypes.HomepageSettingsCountdown;
    friendLinks?: ApiTypes.HomepageSettingsFriendLinks;
    topUsers: ApiTypes.RankedUserMetaDto[];
    latestUpdatedProblems: ApiTypes.GetHomepageResponseProblemDto[];
  }
  export interface GetHomepageResponseProblemDto {
    meta: ApiTypes.ProblemMetaDto;
    title: string;
    submission: ApiTypes.SubmissionBasicMetaDto;
  }
  export interface GetHomepageSettingsResponseDto {
    error?: "PERMISSION_DENIED";
    settings?: ApiTypes.HomepageSettings;
    annnouncementDiscussions?: ApiTypes.DiscussionMetaDto[];
  }
  export interface GetJudgeClientKeyRequestDto {
    id: number;
  }
  export interface GetJudgeClientKeyResponseDto {
    error?: "PERMISSION_DENIED" | "NO_SUCH_JUDGE_CLIENT" | "REAUTHENTICATION_REQUIRED";
    key?: string;
  }
  export interface GetJudgeQueueStatusResponseDto {
    error?: "PERMISSION_DENIED";
    status?: ApiTypes.JudgeQueueStatusDto;
  }
  export interface GetPermissionsDto {}
  export interface GetProblemRequestDto {
    id?: number;
    displayId?: number;
    owner?: boolean;
    localizedContentsOfLocale?: "en_US" | "zh_CN";
    localizedContentsTitleOnly?: boolean;
    localizedContentsOfAllLocales?: boolean;
    tagsOfLocale?: "en_US" | "zh_CN";
    tagsOfAllLocales?: boolean;
    samples?: boolean;
    judgeInfo?: boolean;
    judgeInfoToBePreprocessed?: boolean;
    testData?: boolean;
    additionalFiles?: boolean;
    statistics?: boolean;
    discussionCount?: boolean;
    permissionOfCurrentUser?: boolean;
    permissions?: boolean;
    lastSubmissionAndLastAcceptedSubmission?: boolean;
  }
  export interface GetProblemResponseDto {
    statementRevision?: string;
    error?: "PERMISSION_DENIED" | "NO_SUCH_PROBLEM";
    meta?: ApiTypes.ProblemMetaDto;
    owner?: ApiTypes.UserMetaDto;
    localizedContentsOfLocale?: ApiTypes.ProblemLocalizedContentDto;
    localizedContentsOfAllLocales?: ApiTypes.ProblemLocalizedContentDto[];
    tagsOfLocale?: ApiTypes.LocalizedProblemTagDto[];
    tagsOfAllLocales?: ApiTypes.ProblemTagWithAllLocalesDto[];
    samples?: ApiTypes.ProblemSampleDataMemberDto[];
    judgeInfo?: {};
    submittable?: boolean;
    judgeInfoRevision?: string;
    testData?: ApiTypes.ProblemFileDto[];
    additionalFiles?: ApiTypes.ProblemFileDto[];
    discussionCount?: number;
    solutionCount?: number;
    permissionOfCurrentUser?: ("View" | "Modify" | "ManagePermission" | "ManagePublicness" | "Delete")[];
    permissions?: ApiTypes.ProblemPermissionsDto;
    lastSubmission?: ApiTypes.ProblemLastSubmissionDto;
  }
  export interface GetProblemTagDetailRequestDto {
    id: number;
  }
  export interface GetProblemTagDetailResponseDto {
    error?: "NO_SUCH_PROBLEM_TAG";
    id?: number;
    color?: string;
    localizedNames?: ApiTypes.ProblemTagLocalizedNameDto[];
  }
  export interface GetReauthenticationOptionsResponseDto {
    error?:
      | "PERMISSION_DENIED"
      | "NO_SUCH_USER"
      | "ALREADY_LOGGEDIN"
      | "REAUTHENTICATION_REQUIRED"
      | "WRONG_PASSWORD"
      | "REGISTRATION_PENDING"
      | "REGISTRATION_REJECTED"
      | "ALREADY_ENABLED"
      | "NOT_ENABLED"
      | "SETUP_EXPIRED"
      | "INVALID_CODE"
      | "INVALID_PASSKEY"
      | "PASSKEY_UNAVAILABLE"
      | "TOO_MANY_PASSKEYS"
      | "NO_SUCH_PASSKEY"
      | "CHALLENGE_EXPIRED"
      | "TOO_MANY_ATTEMPTS";
    /**
     * Present when the account uses two-factor sign-in.
     */
    twoFactor?: {
      /**
       * Single-use, expires after 5 minutes.
       */
      token: string;
      methods: ("totp" | "passkey" | "recoveryCode")[];
      /**
       * PublicKeyCredentialRequestOptions with base64url binary fields.
       */
      passkey?: {
        [name: string]: any;
      };
    };
  }
  export interface GetSessionInfoResponseDto {
    userMeta?: ApiTypes.UserMetaDto;
    joinedGroupsCount?: number;
    userPrivileges?: (
      | "EditHomepage"
      | "ManageUser"
      | "ManageUserGroup"
      | "ManageProblem"
      | "ManageContest"
      | "ManageDiscussion"
      | "ViewSite"
      | "ViewUsers"
      | "EditOwnProfile"
      | "ViewPrivateUserInfo"
      | "CreateGroup"
      | "ViewProblem"
      | "ViewHiddenProblem"
      | "CreateProblem"
      | "EditOwnProblem"
      | "EditAnyProblem"
      | "DeleteOwnProblem"
      | "DeleteAnyProblem"
      | "ManageProblemPermissions"
      | "ManageProblemVisibility"
      | "ManageProblemTags"
      | "ReadProblemData"
      | "EditProblemData"
      | "DownloadProblemAttachments"
      | "SubmitProblem"
      | "ViewSubmission"
      | "ReadAnySubmissionCode"
      | "ReadCodeAfterAccepted"
      | "RejudgeSubmission"
      | "DeleteSubmission"
      | "ViewDiscussion"
      | "CreateDiscussion"
      | "EditOwnDiscussion"
      | "EditAnyDiscussion"
      | "DeleteOwnDiscussion"
      | "DeleteAnyDiscussion"
      | "ReplyDiscussion"
      | "ReactDiscussion"
      | "EditOwnReply"
      | "ManageDiscussionReplies"
      | "ViewContest"
      | "ViewHiddenContest"
      | "CreateContest"
      | "EditContest"
      | "ParticipateContest"
      | "ViewContestScoreboard"
      | "ViewHiddenContestScoreboard"
      | "ExportContest"
      | "ManageSummaries"
      | "ManageStudyLists"
      | "ManageAiConfiguration"
      | "UseAi"
      | "GenerateTestdata"
      | "ImportProblem"
      | "ManagePermissions"
      | "SkipRecaptcha"
      | "ManageRegistrationReviews"
      | "ViewTeam"
      | "CreateTeam"
      | "ManageTeams"
      | "FakeSubmission"
      | "ViewHack"
      | "CreateHack"
      | "ManageHack"
      | "CreateSelfEval"
    )[];
    userPreference?: ApiTypes.UserPreferenceDto;
    serverPreference: ApiTypes.PreferenceConfig;
    serverVersion: ApiTypes.ServerVersionDto;
    judgeArchitectures: string[];
    sessionMarker?: string;
  }
  export interface GetSubmissionDetailRequestDto {
    submissionId: string;
    locale: "en_US" | "zh_CN";
  }
  export interface GetSubmissionDetailResponseDto {
    error?: "NO_SUCH_SUBMISSION" | "PERMISSION_DENIED";
    meta?: ApiTypes.SubmissionMetaDto;
    content?: {};
    progress?: {};
    progressSubscriptionKey?: string;
    permissionRejudge?: boolean;
    permissionCancel?: boolean;
    permissionSetPublic?: boolean;
    permissionDelete?: boolean;
    permissionFake?: boolean;
    /**
     * With rejudge permission; absent for submissions from before data versions
     */
    dataVersion?: {
      /**
       * The problem's data version number the submission is (being) judged with
       */
      version: number;
      /**
       * Whether the problem's test data and judge settings are still that version
       */
      current: boolean;
      /**
       * Whether its test data is all still there
       */
      testData: {
        /**
         * InUse: the problem uses all of it; Retained: some was removed from the problem but is kept; Deleted: some is gone, so results judged with it can't be judged again with the same data
         */
        state: "InUse" | "Retained" | "Deleted";
        /**
         * Retained: when the first of its removed files may be deleted; absent while kept as long as needed
         */
        retainedUntil?: string; // date-time
        /**
         * Retained: the next cleanup, within ten minutes, deletes some of it
         */
        deletionDue?: boolean;
        /**
         * Retained: why
         */
        reasons?: (
          | "Grace"
          | "WaitingSubmission"
          | "WaitingHack"
          | "WaitingSelfEval"
          | "Contest"
          | "Result"
          | "EarlierResult"
          | "Kept"
        )[];
        /**
         * Who chose to keep it until released; absent if nobody did
         */
        keptBy?: string;
        keptAt?: string; // date-time
      };
    };
    /**
     * With rejudge permission: what its result was judged with; absent if not recorded
     */
    judgeRuntime?: {
      /**
       * SHA-256 of the judge program's source files
       */
      judgeProgram: string;
      /**
       * The sandbox image (rootfs) ID, which identifies its compilers and interpreters
       */
      sandboxImage: string;
      /**
       * The Node.js version
       */
      node: string;
      os: string;
      kernel: string;
      arch: string;
      cpu: string;
      /**
       * The judge machine's name now; null if it was deleted
       */
      judgeMachine?: string;
    };
    /**
     * With rejudge permission: results rejudges replaced, the most recent first
     */
    earlierResults?: ApiTypes.SubmissionEarlierResultDto[];
  }
  export interface GetSubmissionReceiptRequestDto {
    expectedOwnerId?: number;
    operationId: string; // uuid
    problemId: number;
    contestId?: number;
  }
  export interface GetTencentCaptchaAppIdResponseDto {
    appId: string;
    encryptedAppId: string;
    encryptedAppIdType: "gcm";
  }
  export interface GetTwoFactorStatusRequestDto {
    userId: number;
  }
  export interface GetTwoFactorStatusResponseDto {
    error?:
      | "PERMISSION_DENIED"
      | "NO_SUCH_USER"
      | "ALREADY_LOGGEDIN"
      | "REAUTHENTICATION_REQUIRED"
      | "WRONG_PASSWORD"
      | "REGISTRATION_PENDING"
      | "REGISTRATION_REJECTED"
      | "ALREADY_ENABLED"
      | "NOT_ENABLED"
      | "SETUP_EXPIRED"
      | "INVALID_CODE"
      | "INVALID_PASSKEY"
      | "PASSKEY_UNAVAILABLE"
      | "TOO_MANY_PASSKEYS"
      | "NO_SUCH_PASSKEY"
      | "CHALLENGE_EXPIRED"
      | "TOO_MANY_ATTEMPTS";
    status?: ApiTypes.TwoFactorStatusDto;
  }
  export interface GetUserDetailRequestDto {
    userId?: number;
    username?: string;
    timezone: string;
    now: string;
  }
  export interface GetUserDetailResponseDto {
    error?: "NO_SUCH_USER";
    meta?: ApiTypes.UserMetaDto;
    information?: ApiTypes.UserInformationDto;
    submissionCountPerDay?: number[];
    activityAvailable?: boolean;
    rank?: number;
    hasPrivilege?: boolean;
  }
  export interface GetUserListRequestDto {
    sortBy: "acceptedProblemCount" | "rating";
    cursor?: string;
    skipCount?: number;
    takeCount: number;
  }
  export interface GetUserListResponseDto {
    error?: "TAKE_TOO_MANY";
    userMetas?: ApiTypes.RankedUserMetaDto[];
    count?: number;
    nextCursor?: string | null;
    previousCursor?: string | null;
  }
  export interface GetUserMetaRequestDto {
    userId?: number;
    username?: string;
    getPrivileges?: boolean;
  }
  export interface GetUserMetaResponseDto {
    error?: "NO_SUCH_USER";
    meta?: ApiTypes.UserMetaDto;
    privileges?: (
      | "EditHomepage"
      | "ManageUser"
      | "ManageUserGroup"
      | "ManageProblem"
      | "ManageContest"
      | "ManageDiscussion"
      | "ViewSite"
      | "ViewUsers"
      | "EditOwnProfile"
      | "ViewPrivateUserInfo"
      | "CreateGroup"
      | "ViewProblem"
      | "ViewHiddenProblem"
      | "CreateProblem"
      | "EditOwnProblem"
      | "EditAnyProblem"
      | "DeleteOwnProblem"
      | "DeleteAnyProblem"
      | "ManageProblemPermissions"
      | "ManageProblemVisibility"
      | "ManageProblemTags"
      | "ReadProblemData"
      | "EditProblemData"
      | "DownloadProblemAttachments"
      | "SubmitProblem"
      | "ViewSubmission"
      | "ReadAnySubmissionCode"
      | "ReadCodeAfterAccepted"
      | "RejudgeSubmission"
      | "DeleteSubmission"
      | "ViewDiscussion"
      | "CreateDiscussion"
      | "EditOwnDiscussion"
      | "EditAnyDiscussion"
      | "DeleteOwnDiscussion"
      | "DeleteAnyDiscussion"
      | "ReplyDiscussion"
      | "ReactDiscussion"
      | "EditOwnReply"
      | "ManageDiscussionReplies"
      | "ViewContest"
      | "ViewHiddenContest"
      | "CreateContest"
      | "EditContest"
      | "ParticipateContest"
      | "ViewContestScoreboard"
      | "ViewHiddenContestScoreboard"
      | "ExportContest"
      | "ManageSummaries"
      | "ManageStudyLists"
      | "ManageAiConfiguration"
      | "UseAi"
      | "GenerateTestdata"
      | "ImportProblem"
      | "ManagePermissions"
      | "SkipRecaptcha"
      | "ManageRegistrationReviews"
      | "ViewTeam"
      | "CreateTeam"
      | "ManageTeams"
      | "FakeSubmission"
      | "ViewHack"
      | "CreateHack"
      | "ManageHack"
      | "CreateSelfEval"
    )[];
  }
  export interface GetUserPreferenceRequestDto {
    userId?: number;
    username?: string;
  }
  export interface GetUserPreferenceResponseDto {
    error?: "NO_SUCH_USER" | "PERMISSION_DENIED";
    meta?: ApiTypes.UserMetaDto;
    preference?: ApiTypes.UserPreferenceDto;
  }
  export interface GetUserProfileRequestDto {
    userId?: number;
    username?: string;
  }
  export interface GetUserProfileResponseDto {
    error?: "NO_SUCH_USER" | "PERMISSION_DENIED";
    meta?: ApiTypes.UserMetaDto;
    publicEmail?: boolean;
    avatarInfo?: string;
    information?: ApiTypes.UserInformationDto;
  }
  export interface GetUserSecuritySettingsRequestDto {
    userId?: number;
    username?: string;
  }
  export interface GetUserSecuritySettingsResponseDto {
    error?: "NO_SUCH_USER" | "PERMISSION_DENIED";
    meta?: ApiTypes.UserMetaDto;
  }
  export interface GroupMetaDto {
    id: number;
    name: string;
    memberCount: number;
  }
  export interface HackRequestDto {
    operationId?: string; // uuid
    expectedOwnerId?: number;
    mine?: string;
    id?: number;
    problemId?: number;
    submissionId?: number;
    contestId?: number;
    hackerId?: number;
    page?: number;
    hacker?: string;
    status?: string;
    inputData?: string;
    referenceSubmissionId?: number;
    standardCode?: string;
    standardLanguage?: string;
    standardCompileAndRunOptions?: {
      [name: string]: string;
    };
    standardFileIo?: {
      inputFilename: string;
      outputFilename: string;
    };
    validatorCode?: string;
    validatorLanguage?: string;
  }
  export interface HeaderParameters {
    "last-event-id": ApiTypes.Parameters.LastEventId;
    "Last-Event-ID"?: ApiTypes.Parameters.LastEventID;
  }
  export interface HomepageSettings {
    notice: ApiTypes.HomepageSettingsNotice;
    annnouncements: ApiTypes.HomepageSettingsAnnouncements;
    hitokoto: ApiTypes.HomepageSettingsHitokoto;
    countdown: ApiTypes.HomepageSettingsCountdown;
    friendLinks: ApiTypes.HomepageSettingsFriendLinks;
  }
  export interface HomepageSettingsAnnouncements {
    items: {};
  }
  export interface HomepageSettingsCountdown {
    enabled: boolean;
    items: {};
  }
  export interface HomepageSettingsFriendLinks {
    enabled: boolean;
    links: {};
  }
  export interface HomepageSettingsHitokoto {
    enabled: boolean;
    apiUrl: string;
    customTitle: string;
  }
  export interface HomepageSettingsNotice {
    enabled: boolean;
    contents: {};
  }
  export interface ImportPackageDto {
    planId: string;
    digest: string;
  }
  export interface ImportTestDataZipRequestDto {
    problemId: number;
    filename: string;
    uploadInfo: ApiTypes.FileUploadInfoDto;
    replaceExisting?: boolean;
  }
  export interface ImportTestDataZipResponseDto {
    error?: string;
    judgeInfoError?: (string | number)[];
    signedUploadRequest?: ApiTypes.SignedFileUploadRequestDto;
    importedFiles?: ApiTypes.ProblemFileDto[];
    detectedTestcases?: ApiTypes.ArchiveTestcaseDto[];
    nameMap?: ApiTypes.ArchiveNameMapDto[];
    skippedFiles?: string[];
  }
  export interface InspectPackageDto {
    uploadSessionId: string;
  }
  export interface InspectTestDataZipDto {
    problemId: number;
    uploadSessionId: string; // uuid
    replaceExisting?: boolean;
  }
  export interface IssueProofOfWorkChallengeRequestDto {
    action:
      | "login"
      | "email_verification"
      | "register"
      | "reset_password"
      | "create_discussion"
      | "reply_discussion"
      | "create_problem"
      | "add_problem_file"
      | "prepare_submission_file_upload"
      | "submit_problem"
      | "acquire_tencent_captcha";
  }
  export interface IssueProofOfWorkChallengeResponseDto {
    id: string;
    randomData: string;
    difficulty: number;
    expiresAt: number;
  }
  export interface JudgeClientCapabilitiesDto {
    protocolVersion: number;
    /**
     * The task types it is sent
     */
    taskTypes: string[];
    consumerThreads: number;
    executionSlots: number;
    /**
     * MiB the sandboxes of concurrent work may reserve together
     */
    memoryBudget: number;
    aiExecutionSlots: number;
    /**
     * Version of the worker's memory reservations and scheduling metrics
     */
    executionScheduling?: number;
    /**
     * What it judges with; absent for judge clients older than protocol version 3
     */
    runtime?: {
      /**
       * SHA-256 of the judge program's source files
       */
      judgeProgram: string;
      /**
       * The sandbox image (rootfs) ID, which identifies its compilers and interpreters
       */
      sandboxImage: string;
      /**
       * The Node.js version
       */
      node: string;
      os: string;
      kernel: string;
      arch: string;
      cpu: string;
    };
    /**
     * The C and C++ architectures (option "m") it builds programs for; absent for judge clients older than protocol version 5, which run on x86-64 and build both
     */
    architectures?: string[];
  }
  export interface JudgeClientInfoDto {
    /**
     * Source identity of a runtime artifact.
     */
    provenance?: {
      status: "server_release" | "unknown";
      commit: string | null; // ^[0-9a-f]{40}$
      treeSha256: string | null; // ^[0-9a-f]{64}$
    };
    id: number;
    name: string;
    key: string;
    allowedHosts: string[];
    online: boolean;
    systemInfo?: {};
    /**
     * Sent no new tasks; finishes the ones it has
     */
    draining: boolean;
    /**
     * Tasks it is judging now
     */
    runningTasks: number;
    /**
     * What it announced when it last connected; absent for judge clients older than protocol version 2
     */
    capabilities?: {
      protocolVersion: number;
      /**
       * The task types it is sent
       */
      taskTypes: string[];
      consumerThreads: number;
      executionSlots: number;
      /**
       * MiB the sandboxes of concurrent work may reserve together
       */
      memoryBudget: number;
      aiExecutionSlots: number;
      /**
       * Version of the worker's memory reservations and scheduling metrics
       */
      executionScheduling?: number;
      /**
       * What it judges with; absent for judge clients older than protocol version 3
       */
      runtime?: {
        /**
         * SHA-256 of the judge program's source files
         */
        judgeProgram: string;
        /**
         * The sandbox image (rootfs) ID, which identifies its compilers and interpreters
         */
        sandboxImage: string;
        /**
         * The Node.js version
         */
        node: string;
        os: string;
        kernel: string;
        arch: string;
        cpu: string;
      };
      /**
       * The C and C++ architectures (option "m") it builds programs for; absent for judge clients older than protocol version 5, which run on x86-64 and build both
       */
      architectures?: string[];
    };
  }
  export interface JudgeJobInfoDto {
    taskId: string;
    /**
     * Submission, Hack, SelfEvalPrepare or SelfEval
     */
    type: string;
    state: "Queued" | "Leased" | "Failed";
    createdAt: string; // date-time
    /**
     * The judge client of the current or last lease
     */
    judgeClientId?: number;
    /**
     * How many times the task has been sent to a judge client
     */
    fence: number;
    /**
     * Leases that ended without a result
     */
    unfinishedLeases: number;
    preparationFailures: number;
    lastError?: string;
    finishedAt?: string; // date-time
  }
  export interface JudgePolicyDto {
    /**
     * Task threads each judge machine keeps for submissions to running contests while one runs; 0 keeps none.
     */
    contestReservedThreads: number;
    /**
     * Minutes after which a waiting job gets every fifth task; 0 turns this off.
     */
    agingMinutes: number;
  }
  export interface JudgeQueueStatusDto {
    queued: number;
    /**
     * Being judged
     */
    leased: number;
    /**
     * Given up on in the last 7 days
     */
    failedRecently: number;
    oldestQueuedAt?: string; // date-time
    /**
     * Up to 100: being judged, queued, then failed
     */
    jobs: ApiTypes.JudgeJobInfoDto[];
  }
  export interface JudgeRuntimeDto {
    /**
     * SHA-256 of the judge program's source files
     */
    judgeProgram: string;
    /**
     * The sandbox image (rootfs) ID, which identifies its compilers and interpreters
     */
    sandboxImage: string;
    /**
     * The Node.js version
     */
    node: string;
    os: string;
    kernel: string;
    arch: string;
    cpu: string;
  }
  export interface ListClarificationsDto {
    id: number;
    cursor?: string; // ^[1-9]\d{0,9}$
    locale?: "en_US" | "zh_CN";
  }
  export interface ListJudgeClientsResponseDto {
    judgeClients: ApiTypes.JudgeClientInfoDto[];
    hasManagePermission: boolean;
  }
  export interface ListRegistrationReviewsRequestDto {
    status?: "pending" | "approved" | "rejected";
    skipCount?: number;
    takeCount?: number;
  }
  export interface ListRegistrationReviewsResponseDto {
    error?: "PERMISSION_DENIED" | "NO_SUCH_APPLICATION" | "ALREADY_REVIEWED" | "DUPLICATE_USERNAME" | "DUPLICATE_EMAIL";
    reviews?: ApiTypes.RegistrationReviewDto[];
    count?: number;
  }
  export interface ListUserSessionsRequestDto {
    userId?: number;
    username?: string;
  }
  export interface ListUserSessionsResponseDto {
    error?: "PERMISSION_DENIED";
    sessions?: ApiTypes.UserSessionDto[];
    /**
     * Only available when querying the current user
     */
    currentSessionId?: number;
  }
  export interface LlmConfigurationDto {
    structuredOutput?: "off" | "json_schema";
    responsesRecovery?: "auto" | "off" | "background";
    type: "chat" | "responses" | "anthropic";
    baseUrl: string;
    apiKey?: string;
    model: string;
    reasoning?: string;
    maxTokens?: number;
  }
  export interface LocalizedProblemTagDto {
    id: number;
    name: string;
    color: string;
    nameLocale: "en_US" | "zh_CN";
  }
  export interface LoginRequestDto {
    /**
     * A SYZOJ 2 username is allowed to check if a user is not migrated.
     */
    username?: string;
    email?: string; // email
    password: string;
  }
  export interface LoginResponseDto {
    error?:
      | "REGISTRATION_PENDING"
      | "REGISTRATION_REJECTED"
      | "ALREADY_LOGGEDIN"
      | "NO_SUCH_USER"
      | "WRONG_PASSWORD"
      | "USER_NOT_MIGRATED";
    token?: string;
    username?: string;
    twoFactorChallenge?: ApiTypes.TwoFactorChallengeDto;
  }
  export interface LogoutResponseDto {
    outcome: "revoked" | "pending" | "not_signed_in";
    error?: "SESSION_REVOCATION_PENDING" | "SESSION_REVOCATION_UNAVAILABLE";
  }
  export interface MigrateUserRequestDto {
    email?: string; // email
    oldUsername?: string;
    oldPassword: string;
    newUsername?: string;
    newPassword: string;
  }
  export interface MigrateUserResponseDto {
    error?: "ALREADY_LOGGEDIN" | "NO_SUCH_USER" | "WRONG_PASSWORD" | "ALREADY_MIGRATED" | "DUPLICATE_USERNAME";
    token?: string;
  }
  export interface ModelCheckDto {}
  export interface ModelCheckPreviewDto {}
  export interface ModelPreferencesDto {}
  export interface MoveSessionToCookieResponseDto {
    token?: string;
  }
  export interface PackagePlanDto {
    planId: string;
  }
  namespace Parameters {
    export type ContestId = number;
    export type Cursor = string;
    export type Digest = string;
    export type Email = string; // email
    export type ExpectedOwnerId = number;
    export type GroupId = string;
    export type Hacker = string;
    export type HackerId = number;
    export type Id = number;
    export type IfRevision = number;
    export type InputData = string;
    export type Jsonp = string;
    export type LastEventID = string;
    export type LastEventId = string;
    export type Locale = "en_US" | "zh_CN";
    export type MaintainceKey = string;
    export type Mine = string;
    export type Mode = "continue" | "validate-samples" | "std" | "replace-scoring" | "repair" | "regenerate";
    export type OperationId = string; // uuid
    export type Page = number;
    export type ProblemId = number;
    export type Query = string;
    export type ReferenceSubmissionId = number;
    export type Review = "required";
    export type Role = string;
    export type StandardCode = string;
    export interface StandardCompileAndRunOptions {
      [name: string]: string;
    }
    export interface StandardFileIo {
      inputFilename: string;
      outputFilename: string;
    }
    export type StandardLanguage = string;
    export type Status = string;
    export type SubmissionId = number;
    export type Token = string;
    export type Username = string;
    export type ValidatorCode = string;
    export type ValidatorLanguage = string;
    export type Wildcard = "Start" | "End" | "Both";
    export type XCaptchaResult = string;
    export type XProofOfWork = string;
  }
  export interface PasskeyAssertionDto {
    id: string;
    clientDataJSON: string;
    authenticatorData: string;
    signature: string;
  }
  export interface PasskeyInfoDto {
    id: number;
    name: string;
    /**
     * The site domain the passkey works on.
     */
    rpId: string;
    createdAt: string; // date-time
    lastUsedAt?: string; // date-time
  }
  export interface PasskeyRegistrationDto {
    id: string;
    clientDataJSON: string;
    attestationObject: string;
    transports?: string[];
  }
  export interface PathParameters {
    id: ApiTypes.Parameters.Id;
  }
  export interface PreferenceConfig {
    siteName: string;
    copyrightNotice: string;
    security: ApiTypes.PreferenceConfigSecurity;
    pagination: ApiTypes.PreferenceConfigPagination;
    misc: ApiTypes.PreferenceConfigMisc;
  }
  export interface PreferenceConfigMisc {
    readonly aiSolutions: boolean;
    readonly aiUrlImportJudges: ("atcoder" | "codeforces" | "luogu" | "qoj" | "uoj")[];
    appLogo: string;
    appLogoForTheme: {};
    googleAnalyticsId: string;
    plausibleApiEndpoint: string;
    gravatarCdn: string;
    redirectLegacyUrls: boolean;
    legacyContestsEntryUrl: boolean;
    homepageUserListOnMainView: boolean;
    sortUserByRating: boolean;
    renderMarkdownInUserBio: boolean;
    discussionReactionEmojis: string[];
    discussionReactionAllowCustomEmojis: boolean;
  }
  export interface PreferenceConfigPagination {
    homepageUserList: number;
    homepageProblemList: number;
    problemSet: number;
    searchProblemsPreview: number;
    submissions: number;
    submissionStatistics: number;
    userList: number;
    userAuditLogs: number;
    discussions: number;
    searchDiscussionsPreview: number;
    discussionReplies: number;
    discussionRepliesHead: number;
    discussionRepliesMore: number;
  }
  export interface PreferenceConfigSecurity {
    registrationMode?: "open" | "approval" | "closed";
    captchaEnabled: boolean;
    turnstileSiteKey?: string;
    requireEmailVerification: boolean;
    allowUserChangeUsername: boolean;
    allowEveryoneCreateProblem: boolean;
    allowNonPrivilegedUserEditPublicProblem: boolean;
    allowOwnerManageProblemPermission: boolean;
    allowOwnerDeleteProblem: boolean;
    discussionDefaultPublic: boolean;
    discussionReplyDefaultPublic: boolean;
    allowEveryoneCreateDiscussion: boolean;
  }
  export interface PrepareArchiveDto {
    problemId?: number;
    purpose?: "package";
    size: number;
    sha256?: string;
  }
  export interface PrepareSubmissionFileUploadRequestDto {
    problemId: number;
    content: {};
    fileSize: number;
  }
  export interface ProblemContentSectionDto {
    sectionTitle: string;
    type: "Text" | "Sample";
    sampleId?: number;
    text?: string;
  }
  export interface ProblemDeletionSummaryDto {
    isArchived: boolean;
    canDelete: boolean;
    contests: number;
    retainedGrades: number;
    keptVersions: number;
    pendingWork: number;
    practiceSubmissions: number;
    hacks: number;
    selfEvals: number;
    selfEvalSets: number;
    aiJobs: number;
    teams: number;
    studyLists: number;
    discussions: number;
    files: number;
  }
  export interface ProblemFileDownloadInfoDto {
    filename: string;
    downloadUrl: string;
  }
  export interface ProblemFileDto {
    uuid: string;
    filename: string;
    size?: number;
    sha256?: string;
  }
  export interface ProblemGroupPermissionDto {
    group: ApiTypes.GroupMetaDto;
    permissionLevel: 1 | 2;
  }
  export interface ProblemLastSubmissionDto {
    lastSubmission?: ApiTypes.SubmissionBasicMetaDto;
    lastSubmissionContent?: {};
    lastAcceptedSubmission?: ApiTypes.SubmissionBasicMetaDto;
  }
  export interface ProblemLocalizedContentDto {
    locale: "en_US" | "zh_CN";
    title: string;
    contentSections: ApiTypes.ProblemContentSectionDto[];
  }
  export interface ProblemMetaDto {
    id: number;
    displayId?: number;
    type: "Traditional" | "Interaction" | "SubmitAnswer" | "Communication";
    isPublic: boolean;
    isArchived: boolean;
    publicTime: string; // date-time
    ownerId: number;
    locales: ("en_US" | "zh_CN")[];
    difficulty: number | null;
    originalProblem: string;
    originalProblemTitle?: string;
    originalProblemLabel?: string;
    submissionCount?: number;
    acceptedSubmissionCount?: number;
  }
  export interface ProblemPermissionsDto {
    userPermissions: ApiTypes.ProblemUserPermissionDto[];
    groupPermissions: ApiTypes.ProblemGroupPermissionDto[];
  }
  export interface ProblemSampleDataMemberDto {
    inputData: string;
    outputData: string;
  }
  export interface ProblemStatementDto {
    difficulty?: number | null;
    originalProblem?: string;
    localizedContents: ApiTypes.ProblemLocalizedContentDto[];
    samples: ApiTypes.ProblemSampleDataMemberDto[];
    problemTagIds: number[];
  }
  export interface ProblemStatementSnapshotDto {
    revision: string;
    localizedContents: ApiTypes.ProblemLocalizedContentDto[];
    samples: ApiTypes.ProblemSampleDataMemberDto[];
    problemTagIds: number[];
    difficulty: number | null;
    originalProblem: string;
  }
  export interface ProblemTagLocalizedNameDto {
    name: string;
    locale: "en_US" | "zh_CN";
  }
  export interface ProblemTagWithAllLocalesDto {
    id?: number;
    color?: string;
    localizedNames?: ApiTypes.ProblemTagLocalizedNameDto[];
  }
  export interface ProblemUserPermissionDto {
    user: ApiTypes.UserMetaDto;
    permissionLevel: 1 | 2;
  }
  export interface QueryAuditLogsRequestDto {
    userId?: number;
    username?: string;
    /**
     * The query string for action field, will be matching as prefix.
     */
    actionQuery?: string;
    ip?: string;
    firstObjectId?: number;
    secondObjectId?: number;
    from?: string; // T.*(?:Z|[+-]\d{2}:\d{2})$
    until?: string; // T.*(?:Z|[+-]\d{2}:\d{2})$
    detailId?: number;
    locale: "en_US" | "zh_CN";
    cursor?: string;
    skipCount?: number;
    takeCount: number;
  }
  export interface QueryAuditLogsResponseDto {
    error?: "NO_SUCH_USER" | "PERMISSION_DENIED" | "TAKE_TOO_MANY";
    results?: ApiTypes.QueryAuditLogsResponseItemDto[];
    count?: number;
    nextCursor?: string | null;
    previousCursor?: string | null;
  }
  export interface QueryAuditLogsResponseItemDto {
    id: number;
    canViewDetails: boolean;
    user: ApiTypes.UserMetaDto;
    ip: string;
    ipLocation: string;
    time: string; // date-time
    action: string;
    firstObjectType?: "User" | "Group" | "Problem" | "ProblemTag" | "Submission" | "Discussion" | "DiscussionReply";
    firstObjectId?: number;
    firstObject?: {};
    secondObjectType?: "User" | "Group" | "Problem" | "ProblemTag" | "Submission" | "Discussion" | "DiscussionReply";
    secondObjectId?: number;
    secondObject?: {};
    details?: {};
  }
  export interface QueryDiscussionsRequestDto {
    type?: "Discussion" | "Solution";
    locale: "en_US" | "zh_CN";
    keyword?: string;
    /**
     * `null` for global. `-1` for all problems. `-2` for global and problem discussions.
     */
    problemId?: number;
    publisherId?: number;
    nonpublic?: boolean;
    /**
     * Pass true to return discussion title only. For a preview in search bar.
     */
    titleOnly?: boolean;
    cursor?: string;
    skipCount?: number;
    takeCount: number;
  }
  export interface QueryDiscussionsResponseDiscussionDto {
    meta: ApiTypes.DiscussionMetaDto;
    problem?: ApiTypes.QueryDiscussionsResponseProblemDto;
    publisher: ApiTypes.UserMetaDto;
  }
  export interface QueryDiscussionsResponseDto {
    error?: "TAKE_TOO_MANY" | "NO_SUCH_PROBLEM" | "NO_SUCH_USER" | "PERMISSION_DENIED";
    discussions?: ApiTypes.QueryDiscussionsResponseDiscussionDto[];
    permissions?: ApiTypes.QueryDiscussionsResponsePermissionDto;
    count?: number;
    nextCursor?: string | null;
    previousCursor?: string | null;
    filterPublisher?: ApiTypes.UserMetaDto;
    filterProblem?: ApiTypes.QueryDiscussionsResponseProblemDto;
  }
  export interface QueryDiscussionsResponsePermissionDto {
    createDiscussion?: boolean;
    filterNonpublic?: boolean;
  }
  export interface QueryDiscussionsResponseProblemDto {
    meta: ApiTypes.ProblemMetaDto;
    title: string;
    titleLocale: "en_US" | "zh_CN";
  }
  export interface QueryParameters {
    operationId?: ApiTypes.Parameters.OperationId; // uuid
    expectedOwnerId?: ApiTypes.Parameters.ExpectedOwnerId;
    mine?: ApiTypes.Parameters.Mine;
    id?: ApiTypes.Parameters.Id;
    problemId?: ApiTypes.Parameters.ProblemId;
    submissionId?: ApiTypes.Parameters.SubmissionId;
    contestId?: ApiTypes.Parameters.ContestId;
    hackerId?: ApiTypes.Parameters.HackerId;
    page?: ApiTypes.Parameters.Page;
    hacker?: ApiTypes.Parameters.Hacker;
    status?: ApiTypes.Parameters.Status;
    inputData?: ApiTypes.Parameters.InputData;
    referenceSubmissionId?: ApiTypes.Parameters.ReferenceSubmissionId;
    standardCode?: ApiTypes.Parameters.StandardCode;
    standardLanguage?: ApiTypes.Parameters.StandardLanguage;
    standardCompileAndRunOptions?: ApiTypes.Parameters.StandardCompileAndRunOptions;
    standardFileIo?: ApiTypes.Parameters.StandardFileIo;
    validatorCode?: ApiTypes.Parameters.ValidatorCode;
    validatorLanguage?: ApiTypes.Parameters.ValidatorLanguage;
  }
  export interface QueryProblemSetRequestDto {
    difficultyMin?: number;
    difficultyMax?: number;
    locale: "en_US" | "zh_CN";
    keyword?: string;
    /**
     * The result item by ID may NOT be included in the count.
     */
    keywordMatchesId?: boolean;
    tagIds?: number[];
    ownerId?: number;
    nonpublic?: boolean;
    archived?: boolean;
    /**
     * Pass true to return problem title only. For a preview in search bar.
     */
    titleOnly?: boolean;
    skipCount: number;
    takeCount: number;
  }
  export interface QueryProblemSetResponseDto {
    error?: "PERMISSION_DENIED" | "TAKE_TOO_MANY";
    result?: ApiTypes.QueryProblemSetResponseItemDto[];
    count?: number;
    filterTags?: ApiTypes.LocalizedProblemTagDto[];
    filterOwner?: ApiTypes.UserMetaDto;
    permissions?: ApiTypes.QueryProblemSetResponsePermissionDto;
  }
  export interface QueryProblemSetResponseItemDto {
    meta: ApiTypes.ProblemMetaDto;
    title: string;
    tags?: ApiTypes.LocalizedProblemTagDto[];
    resultLocale?: "en_US" | "zh_CN";
    submission?: ApiTypes.SubmissionBasicMetaDto;
  }
  export interface QueryProblemSetResponsePermissionDto {
    createProblem?: boolean;
    manageTags?: boolean;
    filterByOwner?: boolean;
    filterNonpublic?: boolean;
    filterArchived?: boolean;
  }
  export interface QueryStudyListsRequestDto {}
  export interface QuerySubmissionRequestDto {
    locale: "en_US" | "zh_CN";
    problemId: number;
    problemDisplayId: number;
    submitter: string;
    codeLanguage: string;
    status:
      | "Pending"
      | "ConfigurationError"
      | "SystemError"
      | "Canceled"
      | "CompilationError"
      | "FileError"
      | "RuntimeError"
      | "TimeLimitExceeded"
      | "MemoryLimitExceeded"
      | "OutputLimitExceeded"
      | "PartiallyCorrect"
      | "WrongAnswer"
      | "Accepted"
      | "JudgementFailed"
      | "Fake"
      | "Hacked";
    minId: number;
    maxId: number;
    takeCount: number;
  }
  export interface QuerySubmissionResponseDto {
    error?: "NO_SUCH_PROBLEM" | "NO_SUCH_USER";
    submissions?: ApiTypes.SubmissionMetaDto[];
    hasSmallerId?: boolean;
    hasLargerId?: boolean;
    progressSubscriptionKey?: string;
  }
  export interface QuerySubmissionStatisticsRequestDto {
    locale: "en_US" | "zh_CN";
    problemId?: number;
    problemDisplayId?: number;
    statisticsType: "Fastest" | "MinMemory" | "MinAnswerSize" | "Earliest";
    skipCount: number;
    takeCount: number;
  }
  export interface QuerySubmissionStatisticsResponseDto {
    error?: "NO_SUCH_PROBLEM" | "PERMISSION_DENIED" | "TAKE_TOO_MANY";
    submissions?: ApiTypes.SubmissionMetaDto[];
    count?: number;
    scores?: number[];
  }
  export interface QueryUserMigrationInfoRequestDto {
    email?: string; // email
    oldUsername?: string;
  }
  export interface QueryUserMigrationInfoResponseDto {
    error?: "ALREADY_LOGGEDIN" | "NO_SUCH_USER";
    migrated?: boolean;
    usernameMustChange?: boolean;
  }
  export interface RankedUserMetaDto {
    id: number;
    username: string;
    email: string;
    nickname: string;
    bio: string;
    avatar: ApiTypes.UserAvatarDto;
    isAdmin: boolean;
    acceptedProblemCount: number;
    submissionCount: number;
    rating: number;
    registrationTime: string; // date-time
    rank: number;
  }
  export interface ReauthenticateRequestDto {
    totpCode?: string;
    recoveryCode?: string;
    passkey?: ApiTypes.PasskeyAssertionDto;
    password: string;
    /**
     * The challenge from getReauthenticationOptions, with 2FA.
     */
    challenge?: string;
  }
  export interface RecoveryCodesResponseDto {
    error?:
      | "PERMISSION_DENIED"
      | "NO_SUCH_USER"
      | "ALREADY_LOGGEDIN"
      | "REAUTHENTICATION_REQUIRED"
      | "WRONG_PASSWORD"
      | "REGISTRATION_PENDING"
      | "REGISTRATION_REJECTED"
      | "ALREADY_ENABLED"
      | "NOT_ENABLED"
      | "SETUP_EXPIRED"
      | "INVALID_CODE"
      | "INVALID_PASSKEY"
      | "PASSKEY_UNAVAILABLE"
      | "TOO_MANY_PASSKEYS"
      | "NO_SUCH_PASSKEY"
      | "CHALLENGE_EXPIRED"
      | "TOO_MANY_ATTEMPTS";
    /**
     * Shown once: only hashes are stored.
     */
    recoveryCodes?: string[];
  }
  export interface RegisterRequestDto {
    username: string;
    email: string; // email
    emailVerificationCode?: string;
    password: string;
  }
  export interface RegisterResponseDto {
    error?:
      | "REGISTRATION_CLOSED"
      | "ALREADY_LOGGEDIN"
      | "DUPLICATE_USERNAME"
      | "DUPLICATE_EMAIL"
      | "INVALID_EMAIL_VERIFICATION_CODE";
    registrationStatus?: "pending" | "approved";
    token?: string;
  }
  export interface RegistrationReviewDto {
    applicationId: number;
    userId: number | null;
    username: string;
    email: string;
    registrationTime: string; // date-time
    status: "pending" | "approved" | "rejected";
    reviewedAt: string | null; // date-time
    reviewedBy: number | null;
    reason: string | null;
  }
  export interface RejudgeBatchDto {
    id: number;
    batchId: number;
  }
  export interface RejudgeCandidatePageDto {
    id: number;
    batchId: number;
    cursor?: string; // ^[1-9]\d{0,9}$
  }
  export interface RejudgeContestDto {
    id: number;
  }
  export interface RejudgePageDto {
    id: number;
    batchId: number;
    status?: "queued" | "dispatched" | "done" | "skipped" | "failed";
    cursor?: string; // ^[1-9]\d{0,9}$
  }
  export interface RejudgeSubmissionRequestDto {
    submissionId: number;
  }
  export interface RejudgeSubmissionResponseDto {
    error?: "NO_SUCH_SUBMISSION" | "PERMISSION_DENIED";
  }
  export interface RemovePasskeyRequestDto {
    id: number;
  }
  export interface RemoveProblemFilesRequestDto {
    problemId: number;
    type: "TestData" | "AdditionalFile";
    filenames: string[];
  }
  export interface RemoveProblemFilesResponseDto {
    error?: "NO_SUCH_PROBLEM" | "PERMISSION_DENIED";
  }
  export interface RemoveUserFromGroupRequestDto {
    userId: number;
    groupId: number;
  }
  export interface RemoveUserFromGroupResponseDto {
    error?:
      "PERMISSION_DENIED" | "NO_SUCH_USER" | "NO_SUCH_GROUP" | "USER_NOT_IN_GROUP" | "GROUP_ADMIN_CAN_NOT_BE_REMOVED";
  }
  export interface RemovedTestDataFileDto {
    /**
     * From a data version that uses it; null if none does
     */
    problemId?: number;
    problemDisplayId?: number;
    filename?: string;
    /**
     * null once the file is gone
     */
    size?: number;
    removedAt: string; // date-time
    /**
     * The numbers of the data versions that use it
     */
    versions: number[];
    /**
     * What the next cleanup does: deletes it, keeps it, or releases it (a problem uses it again)
     */
    action: "Delete" | "Keep" | "Release";
    /**
     * While kept: when its last reason ends; absent while one has no end
     */
    keptUntil?: string; // date-time
    reasons: ApiTypes.TestDataRetentionReasonDto[];
  }
  export interface RenameGroupRequestDto {
    groupId: number;
    name: string;
  }
  export interface RenameGroupResponseDto {
    error?: "PERMISSION_DENIED" | "NO_SUCH_GROUP" | "DUPLICATE_GROUP_NAME";
  }
  export interface RenameProblemFileRequestDto {
    problemId: number;
    type: "TestData" | "AdditionalFile";
    filename: string;
    newFilename: string;
  }
  export interface RenameProblemFileResponseDto {
    error?: "NO_SUCH_PROBLEM" | "PERMISSION_DENIED" | "NO_SUCH_FILE" | "FILE_ALREADY_EXISTS";
  }
  export interface ReportAiIncidentDto {
    reason: "incorrectActivation" | "publicationCheck";
    revision: string;
  }
  export type RequestBody = ApiTypes.SelfEvalRequestDto;
  export interface ResetJudgeClientKeyRequestDto {
    id: number;
  }
  export interface ResetJudgeClientKeyResponseDto {
    error?: "PERMISSION_DENIED" | "NO_SUCH_JUDGE_CLIENT" | "REAUTHENTICATION_REQUIRED";
    key?: string;
  }
  export interface ResetPasswordRequestDto {
    email: string; // email
    emailVerificationCode?: string;
    newPassword: string;
  }
  export interface ResetPasswordResponseDto {
    error?:
      | "REGISTRATION_PENDING"
      | "REGISTRATION_REJECTED"
      | "ALREADY_LOGGEDIN"
      | "NO_SUCH_USER"
      | "INVALID_EMAIL_VERIFICATION_CODE";
    token?: string;
    twoFactorChallenge?: ApiTypes.TwoFactorChallengeDto;
  }
  export interface ResetUserTwoFactorRequestDto {
    userId: number;
  }
  namespace Responses {
    export interface $200 {}
    export interface $201 {}
    export type $400 = ApiTypes.AiStartErrorV2Dto;
    export type $403 = ApiTypes.AiStartErrorV2Dto;
    export type $404 = ApiTypes.AiStartErrorV2Dto;
    export type $409 = ApiTypes.AiStartErrorV2Dto;
    export type $429 = ApiTypes.AiStartErrorV2Dto;
    export type $504 = ApiTypes.AiStartErrorV2Dto;
  }
  export interface ReviewRegistrationRequestDto {
    applicationId: number;
    decision: "approved" | "rejected";
    reason?: string;
  }
  export interface ReviewRegistrationResponseDto {
    error?: "PERMISSION_DENIED" | "NO_SUCH_APPLICATION" | "ALREADY_REVIEWED" | "DUPLICATE_USERNAME" | "DUPLICATE_EMAIL";
    review?: ApiTypes.RegistrationReviewDto;
  }
  export interface RevokeUserSessionRequestDto {
    userId: number;
    /**
     * Falsy to revoke ALL sessions of the user (except the current session, if the user is current user)
     */
    sessionId?: number;
  }
  export interface RevokeUserSessionResponseDto {
    error?: "PERMISSION_DENIED" | "NO_SUCH_USER";
  }
  export interface SaveAiConfigurationDto {
    modelPolicies?: ApiTypes.AiModelPoliciesDto;
    sourcePolicy?: "optional" | "required" | "off";
    llm: ApiTypes.LlmConfigurationDto;
    search: ApiTypes.SearchConfigurationDto;
    autoOnSave: boolean;
    maxConcurrentJobs?: number;
    clearLlmKey?: boolean;
    clearSearchKey?: boolean;
  }
  export interface SaveDto {}
  export interface SearchConfigurationDto {
    type: "tavily" | "mcp";
    baseUrl: string;
    apiKey?: string;
    tool?: string;
  }
  export interface SearchGroupResponseDto {
    groupMetas: ApiTypes.GroupMetaDto[];
  }
  export interface SearchUserResponseDto {
    userMetas: ApiTypes.UserMetaDto[];
  }
  export interface SelfEvalRequestDto {
    operationId?: string; // uuid
    expectedOwnerId?: number;
    id?: number;
    problemId?: number;
    contestId?: number;
    submissionId?: number;
    page?: number;
    content?: {
      language: string;
      code: string;
      compileAndRunOptions: {};
    };
    generatorCode?: string;
    standardCode?: string;
    subtaskIds?: number[];
    attestSameGenerator?: boolean;
    standardFileIo?: {
      inputFilename: string;
      outputFilename: string;
    };
  }
  export interface SendEmailVerificationCodeRequestDto {
    email: string; // email
    type: "Register" | "ChangeEmail" | "ResetPassword";
    locale: "en_US" | "zh_CN";
  }
  export interface SendEmailVerificationCodeResponseDto {
    error?:
      | "REGISTRATION_PENDING"
      | "REGISTRATION_REJECTED"
      | "REGISTRATION_CLOSED"
      | "PERMISSION_DENIED"
      | "DUPLICATE_EMAIL"
      | "NO_SUCH_USER"
      | "ALREADY_LOGGEDIN"
      | "FAILED_TO_SEND"
      | "RATE_LIMITED";
    errorMessage?: string;
  }
  export interface ServerVersionDto {
    hash: string;
    date: string;
  }
  export interface SetClarificationHiddenDto {
    id: number;
    clarificationId: number;
    hidden: boolean;
  }
  export interface SetDiscussionPermissionsRequestDto {
    discussionId: number;
    userPermissions: ApiTypes.SetDiscussionPermissionsRequestUserPermissionDto[];
    groupPermissions: ApiTypes.SetDiscussionPermissionsRequestGroupPermissionDto[];
  }
  export interface SetDiscussionPermissionsRequestGroupPermissionDto {
    groupId: number;
    permissionLevel: 1 | 2;
  }
  export interface SetDiscussionPermissionsRequestUserPermissionDto {
    userId: number;
    permissionLevel: 1 | 2;
  }
  export interface SetDiscussionPermissionsResponseDto {
    error?: "PERMISSION_DENIED" | "NO_SUCH_DISCUSSION" | "NO_SUCH_USER" | "NO_SUCH_GROUP";
    errorObjectId?: number;
  }
  export interface SetDiscussionPublicRequestDto {
    discussionId: number;
    isPublic: boolean;
  }
  export interface SetDiscussionPublicResponseDto {
    error?: "PERMISSION_DENIED" | "NO_SUCH_DISCUSSION";
  }
  export interface SetDiscussionReplyPublicRequestDto {
    discussionReplyId: number;
    isPublic: boolean;
  }
  export interface SetDiscussionReplyPublicResponseDto {
    error?: "PERMISSION_DENIED" | "NO_SUCH_DISCUSSION_REPLY";
  }
  export interface SetGroupAdminRequestDto {
    userId: number;
    groupId: number;
    isGroupAdmin: boolean;
  }
  export interface SetGroupAdminResponseDto {
    error?: "PERMISSION_DENIED" | "NO_SUCH_USER" | "NO_SUCH_GROUP" | "USER_NOT_IN_GROUP";
  }
  export interface SetJudgeClientDrainingRequestDto {
    id: number;
    /**
     * true: send it no new tasks; false: resume
     */
    draining: boolean;
  }
  export interface SetJudgeClientDrainingResponseDto {
    error?: "PERMISSION_DENIED" | "NO_SUCH_JUDGE_CLIENT";
  }
  export interface SetPermissionsDto {}
  export interface SetProblemDisplayIdRequestDto {
    problemId: number;
    displayId: number;
  }
  export interface SetProblemDisplayIdResponseDto {
    error?: "PERMISSION_DENIED" | "NO_SUCH_PROBLEM" | "DUPLICATE_DISPLAY_ID" | "PUBLIC_PROBLEM_MUST_HAVE_DISPLAY_ID";
  }
  export interface SetProblemPermissionsRequestDto {
    problemId: number;
    userPermissions: ApiTypes.SetProblemPermissionsRequestUserPermissionDto[];
    groupPermissions: ApiTypes.SetProblemPermissionsRequestGroupPermissionDto[];
  }
  export interface SetProblemPermissionsRequestGroupPermissionDto {
    groupId: number;
    permissionLevel: 1 | 2;
  }
  export interface SetProblemPermissionsRequestUserPermissionDto {
    userId: number;
    permissionLevel: 1 | 2;
  }
  export interface SetProblemPermissionsResponseDto {
    error?: "PERMISSION_DENIED" | "NO_SUCH_PROBLEM" | "NO_SUCH_USER" | "NO_SUCH_GROUP";
    errorObjectId?: number;
  }
  export interface SetProblemPublicRequestDto {
    problemId: number;
    isPublic: boolean;
  }
  export interface SetProblemPublicResponseDto {
    error?: "PERMISSION_DENIED" | "NO_SUCH_PROBLEM" | "NO_DISPLAY_ID";
  }
  export interface SetSubmissionPublicRequestDto {
    submissionId: number;
    isPublic: boolean;
  }
  export interface SetSubmissionPublicResponseDto {
    error?: "NO_SUCH_SUBMISSION" | "PERMISSION_DENIED";
  }
  export interface SetTestDataKeptRequestDto {
    problemId: number;
    /**
     * The problem's data version number
     */
    version: number;
    /**
     * true keeps its test data until released; false lets the retention policy decide
     */
    keep: boolean;
  }
  export interface SetTestDataKeptResponseDto {
    error?: "NO_SUCH_PROBLEM" | "PERMISSION_DENIED" | "NO_SUCH_DATA_VERSION" | "TEST_DATA_DELETED";
    testData?: ApiTypes.TestDataAvailabilityDto;
  }
  export interface SetUserPrivilegesRequestDto {
    userId: number;
    privileges: (
      | "EditHomepage"
      | "ManageUser"
      | "ManageUserGroup"
      | "ManageProblem"
      | "ManageContest"
      | "ManageDiscussion"
      | "ViewSite"
      | "ViewUsers"
      | "EditOwnProfile"
      | "ViewPrivateUserInfo"
      | "CreateGroup"
      | "ViewProblem"
      | "ViewHiddenProblem"
      | "CreateProblem"
      | "EditOwnProblem"
      | "EditAnyProblem"
      | "DeleteOwnProblem"
      | "DeleteAnyProblem"
      | "ManageProblemPermissions"
      | "ManageProblemVisibility"
      | "ManageProblemTags"
      | "ReadProblemData"
      | "EditProblemData"
      | "DownloadProblemAttachments"
      | "SubmitProblem"
      | "ViewSubmission"
      | "ReadAnySubmissionCode"
      | "ReadCodeAfterAccepted"
      | "RejudgeSubmission"
      | "DeleteSubmission"
      | "ViewDiscussion"
      | "CreateDiscussion"
      | "EditOwnDiscussion"
      | "EditAnyDiscussion"
      | "DeleteOwnDiscussion"
      | "DeleteAnyDiscussion"
      | "ReplyDiscussion"
      | "ReactDiscussion"
      | "EditOwnReply"
      | "ManageDiscussionReplies"
      | "ViewContest"
      | "ViewHiddenContest"
      | "CreateContest"
      | "EditContest"
      | "ParticipateContest"
      | "ViewContestScoreboard"
      | "ViewHiddenContestScoreboard"
      | "ExportContest"
      | "ManageSummaries"
      | "ManageStudyLists"
      | "ManageAiConfiguration"
      | "UseAi"
      | "GenerateTestdata"
      | "ImportProblem"
      | "ManagePermissions"
      | "SkipRecaptcha"
      | "ManageRegistrationReviews"
      | "ViewTeam"
      | "CreateTeam"
      | "ManageTeams"
      | "FakeSubmission"
      | "ViewHack"
      | "CreateHack"
      | "ManageHack"
      | "CreateSelfEval"
    )[];
  }
  export interface SetUserPrivilegesResponseDto {
    error?: "PERMISSION_DENIED" | "NO_SUCH_USER" | "FAILED" | "REAUTHENTICATION_REQUIRED";
  }
  export interface SignedFileUploadRequestDto {
    uuid: string;
    method: "POST" | "PUT";
    url: string;
    extraFormData?: {};
    fileFieldName?: string;
  }
  export interface SiteManagementSettingsDto {
    registrationMode: "open" | "approval" | "closed";
    configuredRegistrationMode: "open" | "approval" | "closed";
    usesOverride: boolean;
  }
  export interface StartAiJobDto {
    operationId?: string; // uuid
    expectedOwnerId?: number;
    judgeReview?: ApiTypes.AiJudgeReviewDto;
    translationTarget?: "en_US" | "zh_CN";
    translationMode?: "fill_missing" | "review";
    candidatePreview?: boolean;
    candidateSubmissionIds?: number[];
    expectedRevision?: string;
    scopeDigest?: string; // ^[a-f0-9]{64}$
    stageMaterial?: boolean;
    materialHandle?: string;
    metadataSteps?: ("tags" | "difficulty" | "translate" | "source")[];
    skipTutorial?: boolean;
    workflow?: "default" | "qualify_first" | "metadata_only" | "draft_only";
    corpusPolicy?: "private" | "summaries" | "model_visible";
    problemId?: number;
    action: "metadata" | "tags" | "source" | "difficulty" | "translate" | "tutorial" | "testdata" | "all" | "import";
    attachmentToken?: string;
    attachmentSelection?: ApiTypes.AiAttachmentSelectionDto;
    count?: number;
    allocationMode?: "coverage" | "score_ratio";
    markdown?: string;
    image?: string;
    automatic?: boolean;
    problemType?: "Traditional" | "Interaction" | "Communication";
    communicationMode?: "run-twice" | "grader";
  }
  export interface StartRejudgeDto {
    id: number;
    operationId: string; // uuid
    mode?: "official" | "candidate";
    problemIds?: number[];
  }
  export interface StartVirtualRequestDto {
    id: number;
  }
  export interface StartVirtualResponseDto {
    run: ApiTypes.ContestVirtualRunDto;
  }
  export interface StudyListIdDto {}
  export interface SubmissionBasicMetaDto {
    id: number;
    isPublic: boolean;
    codeLanguage: string;
    answerSize: number;
    score: number;
    status:
      | "Pending"
      | "ConfigurationError"
      | "SystemError"
      | "Canceled"
      | "CompilationError"
      | "FileError"
      | "RuntimeError"
      | "TimeLimitExceeded"
      | "MemoryLimitExceeded"
      | "OutputLimitExceeded"
      | "PartiallyCorrect"
      | "WrongAnswer"
      | "Accepted"
      | "JudgementFailed"
      | "Fake"
      | "Hacked";
    submitTime: string; // date-time
    timeUsed: number;
    memoryUsed: number;
  }
  export interface SubmissionDataVersionDto {
    /**
     * The problem's data version number the submission is (being) judged with
     */
    version: number;
    /**
     * Whether the problem's test data and judge settings are still that version
     */
    current: boolean;
    /**
     * Whether its test data is all still there
     */
    testData: {
      /**
       * InUse: the problem uses all of it; Retained: some was removed from the problem but is kept; Deleted: some is gone, so results judged with it can't be judged again with the same data
       */
      state: "InUse" | "Retained" | "Deleted";
      /**
       * Retained: when the first of its removed files may be deleted; absent while kept as long as needed
       */
      retainedUntil?: string; // date-time
      /**
       * Retained: the next cleanup, within ten minutes, deletes some of it
       */
      deletionDue?: boolean;
      /**
       * Retained: why
       */
      reasons?: (
        | "Grace"
        | "WaitingSubmission"
        | "WaitingHack"
        | "WaitingSelfEval"
        | "Contest"
        | "Result"
        | "EarlierResult"
        | "Kept"
      )[];
      /**
       * Who chose to keep it until released; absent if nobody did
       */
      keptBy?: string;
      keptAt?: string; // date-time
    };
  }
  export interface SubmissionEarlierResultDto {
    status:
      | "Pending"
      | "ConfigurationError"
      | "SystemError"
      | "Canceled"
      | "CompilationError"
      | "FileError"
      | "RuntimeError"
      | "TimeLimitExceeded"
      | "MemoryLimitExceeded"
      | "OutputLimitExceeded"
      | "PartiallyCorrect"
      | "WrongAnswer"
      | "Accepted"
      | "JudgementFailed"
      | "Fake"
      | "Hacked";
    score?: number;
    timeUsed?: number;
    memoryUsed?: number;
    /**
     * The data version it was judged with; null if not recorded
     */
    dataVersion?: number;
    /**
     * Whether that data version's test data is all still there; absent if not recorded
     */
    testData?: {
      /**
       * InUse: the problem uses all of it; Retained: some was removed from the problem but is kept; Deleted: some is gone, so results judged with it can't be judged again with the same data
       */
      state: "InUse" | "Retained" | "Deleted";
      /**
       * Retained: when the first of its removed files may be deleted; absent while kept as long as needed
       */
      retainedUntil?: string; // date-time
      /**
       * Retained: the next cleanup, within ten minutes, deletes some of it
       */
      deletionDue?: boolean;
      /**
       * Retained: why
       */
      reasons?: (
        | "Grace"
        | "WaitingSubmission"
        | "WaitingHack"
        | "WaitingSelfEval"
        | "Contest"
        | "Result"
        | "EarlierResult"
        | "Kept"
      )[];
      /**
       * Who chose to keep it until released; absent if nobody did
       */
      keptBy?: string;
      keptAt?: string; // date-time
    };
    /**
     * What it was judged with; null if not recorded
     */
    judgeRuntime?: {
      /**
       * SHA-256 of the judge program's source files
       */
      judgeProgram: string;
      /**
       * The sandbox image (rootfs) ID, which identifies its compilers and interpreters
       */
      sandboxImage: string;
      /**
       * The Node.js version
       */
      node: string;
      os: string;
      kernel: string;
      arch: string;
      cpu: string;
      /**
       * The judge machine's name now; null if it was deleted
       */
      judgeMachine?: string;
    };
    /**
     * When a rejudge replaced it
     */
    replacedAt: string; // date-time
  }
  export interface SubmissionJudgeRuntimeDto {
    /**
     * SHA-256 of the judge program's source files
     */
    judgeProgram: string;
    /**
     * The sandbox image (rootfs) ID, which identifies its compilers and interpreters
     */
    sandboxImage: string;
    /**
     * The Node.js version
     */
    node: string;
    os: string;
    kernel: string;
    arch: string;
    cpu: string;
    /**
     * The judge machine's name now; null if it was deleted
     */
    judgeMachine?: string;
  }
  export interface SubmissionMetaDto {
    id: number;
    isPublic: boolean;
    codeLanguage: string;
    answerSize: number;
    score: number;
    status:
      | "Pending"
      | "ConfigurationError"
      | "SystemError"
      | "Canceled"
      | "CompilationError"
      | "FileError"
      | "RuntimeError"
      | "TimeLimitExceeded"
      | "MemoryLimitExceeded"
      | "OutputLimitExceeded"
      | "PartiallyCorrect"
      | "WrongAnswer"
      | "Accepted"
      | "JudgementFailed"
      | "Fake"
      | "Hacked";
    submitTime: string; // date-time
    timeUsed: number;
    memoryUsed: number;
    problem: ApiTypes.ProblemMetaDto;
    problemTitle: string;
    submitter: ApiTypes.UserMetaDto;
    progressType?: "Preparing" | "Compiling" | "Running" | "Finished";
  }
  export interface SubmitRequestDto {
    expectedOwnerId?: number;
    operationId?: string; // uuid
    problemId: number;
    content: {};
    uploadInfo?: ApiTypes.FileUploadInfoDto;
  }
  export interface SubmitResponseDto {
    error?:
      | "PERMISSION_DENIED"
      | "NO_SUCH_PROBLEM"
      | "PROBLEM_ARCHIVED"
      | "OPERATION_OWNER_CHANGED"
      | "OPERATION_CONFLICT"
      | "RECEIPT_NOT_FOUND"
      | "FILE_TOO_LARGE"
      | "FILE_UUID_EXISTS"
      | "FILE_NOT_UPLOADED";
    operationId?: string;
    acceptedAt?: string; // date-time
    replayed?: boolean;
    submissionId?: number;
    signedUploadRequest?: ApiTypes.SignedFileUploadRequestDto;
  }
  export interface TeamAssignmentItemDto {
    problemId: number;
    section: string;
    note: string;
  }
  export interface TeamRequestDto {
    group?: number | "none";
    groupPage?: number;
    groupPageSize?: number;
    page?: number;
    pageSize?: number;
    search?: string;
    resource?: "problems" | "contests" | "discussions" | "assignments" | "files";
    status?: "all" | "active" | "pending" | "blocked";
    ids?: boolean;
    teamId?: number;
    id?: number;
    name?: string;
    description?: string;
    announcement?: string;
    joinPolicy?: "open" | "approval" | "closed";
    groupChangeLocked?: boolean;
    archived?: boolean;
    message?: string;
    userId?: number;
    userIds?: number[];
    action?: "approve" | "reject" | "remove" | "block" | "unblock" | "setGroup" | "note" | "permissions";
    groupId?: number | null;
    note?: string;
    permissions?: ("settings" | "members" | "problems" | "contests" | "assignments" | "discussions" | "files")[];
    sourceProblemId?: number;
    title?: string;
    subtitle?: string;
    rule?: "noi" | "ioi" | "acm" | "strictioi";
    startTime?: string;
    endTime?: string;
    languages?: string[];
    visibility?: "private" | "public" | "invite";
    invitedUserIds?: number[];
    contestId?: number;
    problemId?: number;
    content?: string;
    kind?: "problem" | "contest" | "discussion" | "assignment";
    resourceId?: number;
    items?: ApiTypes.TeamAssignmentItemDto[];
    deadline?: string | null;
    assignedUserIds?: number[];
    assignedGroupIds?: number[];
    size?: number;
    uuid?: string; // uuid
    part?: number;
    uploadInfo?: ApiTypes.FileUploadInfoDto;
    token?: string; // uuid
    maxUses?: number;
    expiresAt?: string;
  }
  export interface TestDataAvailabilityDto {
    /**
     * InUse: the problem uses all of it; Retained: some was removed from the problem but is kept; Deleted: some is gone, so results judged with it can't be judged again with the same data
     */
    state: "InUse" | "Retained" | "Deleted";
    /**
     * Retained: when the first of its removed files may be deleted; absent while kept as long as needed
     */
    retainedUntil?: string; // date-time
    /**
     * Retained: the next cleanup, within ten minutes, deletes some of it
     */
    deletionDue?: boolean;
    /**
     * Retained: why
     */
    reasons?: (
      | "Grace"
      | "WaitingSubmission"
      | "WaitingHack"
      | "WaitingSelfEval"
      | "Contest"
      | "Result"
      | "EarlierResult"
      | "Kept"
    )[];
    /**
     * Who chose to keep it until released; absent if nobody did
     */
    keptBy?: string;
    keptAt?: string; // date-time
  }
  export interface TestDataRetentionPolicyDto {
    /**
     * Days after a contest ends that the test data its submissions were judged with stays.
     */
    contestDays: number;
    /**
     * Days that removed test data stays for the results judged with it, from its removal (or from the rejudge that replaced a result judged with it).
     */
    resultDays: number;
  }
  export interface TestDataRetentionReasonDto {
    kind:
      | "Grace"
      | "WaitingSubmission"
      | "WaitingHack"
      | "WaitingSelfEval"
      | "Contest"
      | "Result"
      | "EarlierResult"
      | "Kept";
    /**
     * When it ends; absent for as long as its cause lasts
     */
    until?: string; // date-time
    /**
     * The number of the data version it comes from
     */
    version?: number;
    contestId?: number;
    contestTitle?: string;
    /**
     * Who kept the data version
     */
    keptBy?: string;
  }
  export interface TestDataRetentionReasonTotalsDto {
    files: number;
    bytes: number;
    kind:
      | "Grace"
      | "WaitingSubmission"
      | "WaitingHack"
      | "WaitingSelfEval"
      | "Contest"
      | "Result"
      | "EarlierResult"
      | "Kept";
  }
  export interface TestDataRetentionReportDto {
    policy: ApiTypes.TestDataRetentionPolicyDto;
    /**
     * Test data removed from problems that still exists
     */
    removed: {
      files: number;
      bytes: number;
    };
    /**
     * Removed files the next cleanup keeps
     */
    kept: {
      files: number;
      bytes: number;
    };
    /**
     * Removed files the next cleanup deletes
     */
    deletedAtNextCleanup: {
      files: number;
      bytes: number;
    };
    /**
     * A file counts for each reason
     */
    byReason: ApiTypes.TestDataRetentionReasonTotalsDto[];
    /**
     * Those the next cleanup deletes first, then the largest it keeps
     */
    files: ApiTypes.RemovedTestDataFileDto[];
    /**
     * How many removed files there are, including any not looked at
     */
    total: number;
    /**
     * How often the cleanup runs
     */
    cleanupMinutes: number;
  }
  export interface TestDataRetentionTotalsDto {
    files: number;
    bytes: number;
  }
  export interface TestDataZipPlanDto {
    problemId: number;
    planId: string; // uuid
  }
  export interface ToggleReactionRequestDto {
    type: "Discussion" | "DiscussionReply";
    id: number;
    emoji: string;
    reaction: boolean;
  }
  export interface ToggleReactionResponseDto {
    error?: "PERMISSION_DENIED" | "NO_SUCH_DISCUSSION" | "NO_SUCH_DISCUSSION_REPLY" | "INVALID_EMOJI";
  }
  export interface TwoFactorActionResponseDto {
    error?:
      | "PERMISSION_DENIED"
      | "NO_SUCH_USER"
      | "ALREADY_LOGGEDIN"
      | "REAUTHENTICATION_REQUIRED"
      | "WRONG_PASSWORD"
      | "REGISTRATION_PENDING"
      | "REGISTRATION_REJECTED"
      | "ALREADY_ENABLED"
      | "NOT_ENABLED"
      | "SETUP_EXPIRED"
      | "INVALID_CODE"
      | "INVALID_PASSKEY"
      | "PASSKEY_UNAVAILABLE"
      | "TOO_MANY_PASSKEYS"
      | "NO_SUCH_PASSKEY"
      | "CHALLENGE_EXPIRED"
      | "TOO_MANY_ATTEMPTS";
  }
  export interface TwoFactorChallengeDto {
    /**
     * Single-use, expires after 5 minutes.
     */
    token: string;
    methods: ("totp" | "passkey" | "recoveryCode")[];
    /**
     * PublicKeyCredentialRequestOptions with base64url binary fields.
     */
    passkey?: {
      [name: string]: any;
    };
  }
  export interface TwoFactorStatusDto {
    enabled: boolean;
    totp: boolean;
    totpEnabledAt?: string; // date-time
    recoveryCodesRemaining: number;
    passkeys: ApiTypes.PasskeyInfoDto[];
  }
  export interface UpdateAiRolloutDto {
    revision: string;
    paused: boolean;
    stopAgent: boolean;
    stopGraph: boolean;
    rules: ApiTypes.AiRolloutRuleDto[];
  }
  export interface UpdateDiscussionReplyRequestDto {
    discussionReplyId: number;
    content: string;
  }
  export interface UpdateDiscussionReplyResponseDto {
    error?: "PERMISSION_DENIED" | "NO_SUCH_DISCUSSION_REPLY";
    editTime?: string; // date-time
  }
  export interface UpdateDiscussionRequestDto {
    type?: "Discussion" | "Solution";
    problemId?: number | null;
    discussionId: number;
    title: string;
    content: string;
  }
  export interface UpdateDiscussionResponseDto {
    error?: "SOLUTION_REQUIRES_PROBLEM" | "NO_SUCH_PROBLEM" | "PERMISSION_DENIED" | "NO_SUCH_DISCUSSION";
  }
  export interface UpdateHomepageSettingsRequestDto {
    settings: ApiTypes.HomepageSettings;
  }
  export interface UpdateHomepageSettingsResponseDto {
    error?: "PERMISSION_DENIED" | "NO_SUCH_DISCUSSION";
    errorDiscussionId?: number;
  }
  export interface UpdateProblemJudgeInfoRequestDto {
    problemId: number;
    judgeInfo: {};
    submittable: boolean;
    expectedRevision?: string;
  }
  export interface UpdateProblemJudgeInfoResponseDto {
    error?: "NO_SUCH_PROBLEM" | "PERMISSION_DENIED" | "JUDGE_INFO_CONFLICT" | "INVALID_JUDGE_INFO";
    judgeInfoError?: string[];
    currentType?: "Traditional" | "Interaction" | "SubmitAnswer" | "Communication";
    conflict?: {
      currentRevision: string;
      currentType: "Traditional" | "Interaction" | "SubmitAnswer" | "Communication";
      changed: ("type" | "judgeInfo" | "submittable" | "files")[];
    };
    judgeInfoRevision?: string;
  }
  export interface UpdateProblemRequestUpdatingLocalizedContentDto {
    locale: "en_US" | "zh_CN";
    title?: string;
    contentSections?: ApiTypes.ProblemContentSectionDto[];
  }
  export interface UpdateProblemStatementRequestDto {
    revision?: string;
    removedLocales?: ("en_US" | "zh_CN")[];
    difficulty?: number | null;
    originalProblem?: string;
    problemId: number;
    localizedContents: ApiTypes.UpdateProblemRequestUpdatingLocalizedContentDto[];
    samples?: ApiTypes.ProblemSampleDataMemberDto[];
    problemTagIds: number[];
  }
  export interface UpdateProblemStatementResponseDto {
    revision?: string;
    current?: ApiTypes.ProblemStatementSnapshotDto;
    error?: "STATEMENT_CHANGED" | "PERMISSION_DENIED" | "NO_SUCH_PROBLEM" | "NO_SUCH_PROBLEM_TAG" | "FAILED";
  }
  export interface UpdateProblemTagRequestDto {
    id: number;
    localizedNames: ApiTypes.ProblemTagLocalizedNameDto[];
    color: string;
  }
  export interface UpdateProblemTagResponseDto {
    error?: "NO_SUCH_PROBLEM_TAG" | "PERMISSION_DENIED";
  }
  export interface UpdateRegistrationModeRequestDto {
    /**
     * Null restores the server YAML mode.
     */
    registrationMode: "open" | "approval" | "closed";
  }
  export interface UpdateUserPasswordRequestDto {
    userId: number;
    oldPassword?: string;
    password: string;
  }
  export interface UpdateUserPasswordResponseDto {
    error?: "PERMISSION_DENIED" | "NO_SUCH_USER" | "WRONG_OLD_PASSWORD" | "REAUTHENTICATION_REQUIRED";
  }
  export interface UpdateUserPreferenceRequestDto {
    userId: number;
    preference: ApiTypes.UserPreferenceDto;
  }
  export interface UpdateUserPreferenceResponseDto {
    error?: "NO_SUCH_USER" | "PERMISSION_DENIED";
  }
  export interface UpdateUserProfileRequestDto {
    userId: number;
    username?: string;
    email?: string; // email
    publicEmail: boolean;
    avatarInfo: string;
    nickname: string;
    bio: string;
    information: ApiTypes.UserInformationDto;
  }
  export interface UpdateUserProfileResponseDto {
    error?:
      "PERMISSION_DENIED" | "NO_SUCH_USER" | "DUPLICATE_USERNAME" | "DUPLICATE_EMAIL" | "REAUTHENTICATION_REQUIRED";
  }
  export interface UpdateUserSelfEmailRequestDto {
    email: string; // email
    emailVerificationCode?: string;
  }
  export interface UpdateUserSelfEmailResponseDto {
    error?: "PERMISSION_DENIED" | "DUPLICATE_EMAIL" | "INVALID_EMAIL_VERIFICATION_CODE" | "REAUTHENTICATION_REQUIRED";
  }
  export interface UserAvatarDto {
    type: "gravatar" | "github" | "qq";
    key: string;
  }
  export interface UserInformationDto {
    organization: string;
    location: string;
    url: string; // uri
    telegram: string;
    qq: string;
    github: string;
  }
  export interface UserMetaDto {
    id: number;
    username: string;
    email: string;
    nickname: string;
    bio: string;
    avatar: ApiTypes.UserAvatarDto;
    isAdmin: boolean;
    acceptedProblemCount: number;
    submissionCount: number;
    rating: number;
    registrationTime: string; // date-time
  }
  export interface UserPreferenceCodeDto {
    defaultLanguage?: string;
    defaultCompileAndRunOptions?: {
      [name: string]: string;
    };
  }
  export interface UserPreferenceCodeFormatterDto {
    disableByDefault?: boolean;
    options?: string;
  }
  export interface UserPreferenceDto {
    locale?: ApiTypes.UserPreferenceLocaleDto;
    theme?: string;
    font?: ApiTypes.UserPreferenceFontDto;
    codeFormatter?: ApiTypes.UserPreferenceCodeFormatterDto;
    code?: ApiTypes.UserPreferenceCodeDto;
  }
  export interface UserPreferenceFontDto {
    contentFontFace?: string;
    codeFontFace?: string;
    codeFontSize?: number;
    codeLineHeight?: number;
    codeFontLigatures?: boolean;
    markdownEditorFont?: "content" | "code";
  }
  export interface UserPreferenceLocaleDto {
    system?: "en_US" | "zh_CN";
    content?: "en_US" | "zh_CN";
    hideUnavailableMessage?: boolean;
  }
  export interface UserSessionDto {
    sessionId: number;
    loginIp: string;
    loginIpLocation: string;
    userAgent: string;
    loginTime: number;
    lastAccessTime: number;
  }
  export interface ValidateJudgeDataDto {
    problemId: number;
    judgeInfo?: {};
    submittable?: boolean;
  }
  /**
   * Source identity of a runtime artifact.
   */
  export interface WorkerProvenanceDto {
    status: "server_release" | "unknown";
    commit: string | null; // ^[0-9a-f]{40}$
    treeSha256: string | null; // ^[0-9a-f]{64}$
  }
}
