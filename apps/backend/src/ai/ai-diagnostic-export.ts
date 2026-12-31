import { visibleValidation, type AuthoringValidation } from "./ai-authoring-validation";
import { operationRole } from "./observability/role";
import { validDate } from "./observability/accounting";
import { retentionDays } from "./observability/events";
import { KINDS, numericFields, CAUSES, REUSE } from "./observability/trace";
import { AI_JOB_ACTIONS, AI_JOB_STATUSES, type AiJobEntity } from "./ai.entity";

/** The shared job identity in both AI diagnostics and site administrator bundles. */
export function diagnosticJobIdentity(job: Pick<AiJobEntity, "id" | "revision" | "action" | "status">, id = job.id) {
  return {
    id,
    revision: job.revision,
    action: AI_JOB_ACTIONS.includes(job.action) ? job.action : null,
    status: AI_JOB_STATUSES.includes(job.status) ? job.status : null
  };
}

/** Export is an allowlisted metadata projection; never serialize a job/configuration entity. */
export const AI_EXPORT_VERSION = 2;
/** Site diagnostics call this only after projecting their closed DTO. */
export function redactDiagnostic(value: string) {
  return value
    .replace(/(?:Bearer\s+|sk[-_])[A-Za-z0-9_.-]+/gi, "[redacted]")
    .replace(/((?:api[_-]?key|password|secret|session|authorization)\s*[=:]\s*)[^\s,;]+/gi, "$1[redacted]")
    .replace(/https?:\/\/[^\s"<>]+/g, "[url omitted]");
}

const FIELDS = new Set([
  "publication",
  "authoringValidation",
  "initialPlanRejections",
  ...KINDS,
  ...KINDS.flatMap(kind => [`${kind}Bytes`, `${kind}Failed`]),
  ...numericFields,
  "leaseId",
  "leaseTask",
  ..."id jobId revision action status errorCode success createdAt updatedAt startedAt endedAt attempt attemptId parent after logicalId runtime worker kind outcome cause reuse startMs endMs durationMs".split(
    " "
  ),
  ..."unchanged usage runs ioProfile providerCancellation localCancelled requestAttempts lifecycle terminalStatus failures host model diagnostics seconds entries omitted omittedFields failedRequests responsePolls requests scope stageId generationId purpose requestAttempt operation target provider elapsedMs inputTokens outputTokens usageReported httpStatus".split(
    " "
  ),
  ..."backend frontend workers workersTruncated build sha256 provenance commit treeSha256 schema usageIdentityColumns backendBuild backendProvenance deployment protocolVersion qualityPolicies receiptVersions qualityPolicyVersion receiptVersion executionProtocolVersion online".split(
    " "
  ),
  ..."timeline counters legacyHistoryUnavailable blockingReason code metrics roles role phases compilations seedRuns fresh reused tokens reportedTokens generations searches polls retries resumptions cachedInput queueWaitMs providerMs objectBytes firstDraftMs activationMs unmeasuredRuns".split(
    " "
  ),
  ..."measurements milestones retention retentionDays observationsTruncated runsRetained complete interrupted sequenceGaps pendingInvalidations criticalPath criticalPathMs wallMs unattributedMs pathOmitted slowest broken serviceMs durationsMs operations operationsOmitted spans spansOmitted reviewWaitMs firstTokenMs firstToolCallMs decodeMs".split(
    " "
  ),
  ..."reported normalized terminal total_tokens input_tokens prompt_tokens output_tokens completion_tokens input_tokens_details prompt_tokens_details cached_tokens cache_read_input_tokens cache_creation_input_tokens prompt_cache_hit_tokens prompt_cache_miss_tokens output_tokens_details completion_tokens_details reasoning_tokens credits".split(
    " "
  ),
  ..."accounting version input output uncached read write reasoning searchCredits cost currency priceTableVersion covered truncated limit retentionMayHaveRemovedRows issueCount hash candidate missing unexported targets subtasks round accepted parentRevision from to qualification result verificationMs publicationMs files".split(
    " "
  ),
  ..."cases requested planned generated qualified activated logicalGenerations pollRetries legacyGenerationRequests failedProviderRequests rejectedPlans invalidCandidates failedQualifications peakMemoryBytes checkpointStatements missingTelemetry".split(
    " "
  )
]);
const labels = new Set<string>([
  ...KINDS,
  ...CAUSES,
  ...REUSE,
  ...AI_JOB_ACTIONS,
  ...AI_JOB_STATUSES,
  "llm",
  "chat",
  "responses",
  "anthropic",
  "mcp",
  "tavily",
  "generate",
  "responses.poll",
  "responses.cancel",
  "initialize",
  "notifications/initialized",
  "tools/list",
  "tools/call",
  "backend",
  "local",
  "ok",
  "error",
  "programs",
  "plan",
  "repairs",
  "plan_repair",
  "provider_request_failed",
  "alternative_timeout",
  "baseline_challenge",
  "wrong",
  "slow",
  "explicit_opt_in_required",
  "invalid_proposal_shape",
  "verified",
  "unknown",
  "mismatch",
  "unrecorded"
]);
const sections = new Set([
  "deployment",
  "job",
  "detail",
  "requests",
  "requestHistory",
  "planProposal",
  "repairs",
  "ioProfile",
  "candidate",
  "corpus",
  "diagnostics"
]);
interface SectionStatus {
  retentionDays: number | null;
  omitted: number;
  truncated: boolean;
  missing: boolean;
  retentionMayHaveRemovedRows: boolean;
}
function project(value: unknown, status: SectionStatus, field: string, depth = 0): unknown {
  if (depth > 12) {
    status.omitted++;
    status.truncated = true;
    return null;
  }
  if (value instanceof Date) return value.toISOString();
  if (
    value &&
    typeof value === "object" &&
    (("protected" in value && value.protected === true) ||
      ("caseOrigin" in value &&
        !["program_source", "public_example", "development"].includes(String(value.caseOrigin))))
  ) {
    status.omitted++;
    return { protected: true };
  }
  if (
    ["input", "output", "reasoning", "uncached", "read", "write", "inputTokens", "outputTokens"].includes(field) &&
    value != null &&
    typeof value !== "number"
  ) {
    status.omitted++;
    return null;
  }
  if (typeof value === "string") {
    if (
      labels.has(value) ||
      (field === "role" && operationRole(value)) ||
      (["id", "generationId", "stageId", "parent", "after", "attemptId", "logicalId", "jobId"].includes(field) &&
        /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value)) ||
      ([
        "sha256",
        "treeSha256",
        "runtime",
        "logicalId",
        "leaseId",
        "leaseTask",
        "build",
        "backendBuild",
        "hash",
        "from",
        "to"
      ].includes(field) &&
        /^[0-9a-f]{64}$/.test(value)) ||
      (field === "commit" && /^[0-9a-f]{40}$/.test(value)) ||
      (field === "currency" && /^[A-Z]{3}$/.test(value)) ||
      (field === "priceTableVersion" && validDate(value)) ||
      (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) && Number.isFinite(Date.parse(value)))
    )
      return value;
    status.omitted++;
    if (value.length > 4096) status.truncated = true;
    return null;
  }
  if (value == null || typeof value === "boolean" || typeof value === "number") return value;
  if (Array.isArray(value)) {
    const omitted = Math.max(0, value.length - 1000);
    status.omitted += omitted;
    if (omitted) status.truncated = true;
    return { items: value.slice(0, 1000).map(v => project(v, status, field, depth + 1)), omitted };
  }
  if (typeof value !== "object") return null;
  if (field === "authoringValidation") {
    const validation = visibleValidation({ authoringValidation: value as AuthoringValidation });
    if (validation) return validation;
    status.omitted++;
    return null;
  }
  if (field === "publication") {
    const { state, activated } = value as Record<string, unknown>;
    if (
      typeof state === "string" &&
      ["none", "pending", "active", "stale", "superseded", "discarded", "expired", "unknown"].includes(state) &&
      (activated === null || (typeof activated === "number" && Number.isSafeInteger(activated) && activated >= 0))
    )
      return { state, activated };
    status.omitted++;
    return null;
  }
  const result: Record<string, unknown> = Object.create(null);
  for (const [key, child] of Object.entries(value)) {
    if (!FIELDS.has(key)) {
      status.omitted++;
      continue;
    }
    result[key] = project(child, status, key, depth + 1);
  }
  return result;
}

export function boundedDiagnosticExport(input: Record<string, unknown>, maximumBytes = 2 * 1024 * 1024) {
  const markers: Record<string, SectionStatus> = Object.create(null);
  const result: Record<string, unknown> = {
    exportVersion: AI_EXPORT_VERSION,
    exportedAt: new Date().toISOString(),
    excluded: [
      "credentials",
      "session secrets",
      "hidden input/output bytes",
      "raw model reasoning",
      "source bodies",
      "prompts",
      "free-form text",
      "protocol streams",
      "unrelated users"
    ],
    sections: markers
  };
  const entries = Object.entries(input).filter(([name]) => sections.has(name));
  const unknown = Object.keys(input).length - entries.length;
  if (unknown)
    markers.other = {
      retentionDays: null,
      omitted: unknown,
      truncated: true,
      missing: true,
      retentionMayHaveRemovedRows: true
    };
  for (const [name, section] of entries) {
    markers[name] = {
      retentionDays: name === "detail" ? retentionDays() : null,
      omitted: 0,
      truncated: false,
      missing: section == null,
      retentionMayHaveRemovedRows: name !== "deployment"
    };
    result[name] = section == null ? { missing: true } : project(section, markers[name], name);
  }
  const size = () => Buffer.byteLength(JSON.stringify(result));
  for (const [name] of entries.reverse()) {
    if (size() <= maximumBytes) break;
    if (markers[name].missing) continue;
    markers[name].truncated = true;
    markers[name].omitted++;
    result[name] = { truncated: true, reason: "export_byte_limit" };
  }
  if (size() > maximumBytes) return { exportVersion: AI_EXPORT_VERSION, truncated: true, reason: "export_byte_limit" };
  return result;
}

/** Only plan-schema fields are eligible for explicit proposal export; arbitrary rejected JSON is not a data export. */
export function diagnosticPlanCandidate(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { unexported: "invalid_proposal_shape" };
  const candidate = value as Record<string, unknown>;
  const scalar = (item: unknown) =>
    item == null || ["string", "number", "boolean"].includes(typeof item)
      ? item
      : { unexported: "invalid_field_shape" };
  const fields = ["version", "correctAlgorithms", "oracleMethod", "smallInputStrategy", "targets"];
  const result: Record<string, unknown> = {
    omittedFields: Object.keys(candidate).filter(key => !fields.includes(key)).length
  };
  for (const key of fields) {
    if (!(key in candidate)) continue;
    const item = candidate[key];
    if (key === "correctAlgorithms" && Array.isArray(item)) result[key] = item.slice(0, 100).map(scalar);
    else if (key === "targets" && Array.isArray(item))
      result[key] = item.slice(0, 100).map(target => {
        if (!target || typeof target !== "object" || Array.isArray(target))
          return { unexported: "invalid_target_shape" };
        const names = ["id", "kind", "algorithm", "reason", "subtasks", "construction"];
        return {
          ...Object.fromEntries(
            names
              .filter(name => name in target)
              .map(name => [
                name,
                name === "subtasks" && Array.isArray(target[name])
                  ? target[name].slice(0, 1000).map(scalar)
                  : scalar(target[name])
              ])
          ),
          omittedFields: Object.keys(target).filter(name => !names.includes(name)).length
        };
      });
    else result[key] = scalar(item);
    if (Array.isArray(item) && item.length > 100 && ["targets", "correctAlgorithms"].includes(key))
      result[`${key}Omitted`] = item.length - 100;
  }
  return result;
}
