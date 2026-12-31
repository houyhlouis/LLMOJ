import { AI_PROGRAM_ROLE } from "@libreoj/judge-protocol";

import { artifactRole, blocker, cancellation, goal, obligation, phase, ref } from "./contracts";
import {
  choice,
  digest,
  dto,
  flag,
  instant,
  integer,
  literal,
  list,
  nullable,
  object,
  optional,
  positive,
  refine,
  serial,
  string,
  uuid,
  version,
  type Parsed
} from "./schema";

import {
  validationActions,
  validationFields,
  validationReasons,
  validationRoles,
  validationStages,
  publicVerdicts
} from "../ai-authoring-validation";
import { AI_JOB_ACTIONS, AI_JOB_STATUSES } from "../ai.entity";
import { progressView, resourceView, resultView } from "../agent/views";

export const retryMode = choice("continue", "validate-samples", "std", "replace-scoring", "repair", "regenerate");
const role = string(48, AI_PROGRAM_ROLE);
const retryFields = { mode: retryMode, role: optional(role), review: optional(choice("required")) };
export const retryChoice = refine(object(retryFields), c => (c.mode === "repair") === !!c.role);
export const retryRequest = refine(
  object({ ...retryFields, expectedRevision: positive, previewDigest: digest }),
  c => (c.mode === "repair") === !!c.role
);
export const cancelRequest = object({ expectedRevision: positive, attempt: optional(integer()) });
export type RetryRequest = Parsed<typeof retryRequest>;
export type RetryChoice = Parsed<typeof retryChoice>;
const identity = { version, id: uuid, revision: positive };
const count = nullable(integer());
const publication = object({
  state: choice("none", "pending", "active", "stale", "superseded", "discarded", "expired", "unknown"),
  activated: count
});
const stop = object({
  state: choice("requested", "stopping", "stopped", "unknown"),
  fence: nullable(positive),
  facts: list(cancellation, 8),
  provider: choice("confirmed", "unknown", "pending", "none"),
  remote: choice("acknowledged", "expired", "pending", "none", "unknown"),
  cleanup: flag,
  settled: flag
});
export const authoringValidationView = object({
  version,
  initialRejected: integer(),
  programsRejected: integer(),
  baselines: integer(),
  history: list(
    object({
      stage: choice(...validationStages),
      role: choice(...validationRoles),
      attempt: integer(),
      reason: choice(...validationReasons),
      field: choice(...validationFields),
      next: choice(...validationActions),
      remaining: integer(0, 1),
      index: optional(integer()),
      ordinal: optional(integer(1, 4)),
      bytes: optional(integer()),
      limit: optional(integer()),
      sample: optional(positive),
      verdict: optional(choice(...publicVerdicts))
    }),
    16
  )
});
export const statusView = object({
  authoringValidation: optional(authoringValidationView),
  dataWork: optional(
    object({
      metadata: list(choice("source", "translate", "tags", "difficulty"), 4),
      tutorialWaiting: flag,
      approval: choice("review", "automatic")
    })
  ),
  ...identity,
  solution: optional(progressView),
  unchanged: literal(false),
  action: choice(...AI_JOB_ACTIONS),
  goal,
  engine: choice("legacy", "graph", "hybrid"),
  problemId: nullable(positive),
  attempt: integer(),
  status: choice(...AI_JOB_STATUSES),
  phase,
  obligation: nullable(obligation),
  blocker: nullable(blocker),
  milestones: list(object({ phase, at: instant }), 16),
  paused: flag,
  publication,
  counters: object({ planned: count, generated: count, qualified: count, models: integer(), judges: integer() }),
  budget: object({
    generations: count,
    polls: count,
    inputTokens: count,
    outputTokens: count,
    unreported: count,
    heldTokens: integer(),
    outstanding: integer(),
    maxTurns: count,
    maxWallMs: count
  }),
  cancellation: nullable(stop),
  canCancel: flag,
  resume: list(retryChoice, 64),
  cursor: serial,
  createdAt: instant,
  updatedAt: instant
});
export type JobView = Parsed<typeof statusView>;
export const unchangedView = object({ ...identity, unchanged: literal(true) });
export const artifactView = object({
  ...identity,
  expired: flag,
  artifacts: list(
    object({
      role: artifactRole,
      ref: nullable(ref),
      bytes: count,
      availability: choice("retained", "legacy", "expired", "missing"),
      expiresAt: nullable(instant)
    }),
    128
  ),
  truncated: flag
});
export const verificationView = object({
  ...identity,
  solution: optional(nullable(resultView)),
  resources: optional(resourceView),
  obligations: list(obligation, 32),
  publication,
  coverage: object({
    planned: count,
    generated: count,
    qualified: count,
    differential: count,
    targets: count,
    detected: count
  }),
  agreement: choice("passed", "failed", "unknown"),
  receipts: list(
    object({
      kind: choice("build", "run", "comparison", "operation", "storage", "qualification", "final"),
      passed: integer(),
      failed: integer(),
      inconclusive: integer(),
      fresh: integer()
    }),
    7
  ),
  evidence: object({ retained: integer(), expired: integer() }),
  expired: flag
});
export const retryPreview = object({
  ...identity,
  attemptSeconds: nullable(integer()),
  choice: retryChoice,
  previewDigest: digest,
  requestMatch: optional(choice("identical", "changed", "unknown", "correction")),
  approval: optional(choice("review", "automatic")),
  canAddReview: optional(flag),
  proposedDigest: optional(digest),
  keep: list(obligation, 32),
  repeat: list(obligation, 32),
  paid: object({
    minimum: integer(),
    ordinary: integer(),
    maximum: integer(),
    uncertain: integer(),
    resumable: integer(),
    heldTokens: integer()
  })
});
export const retryResult = object({ ...identity, queued: flag, previewDigest: digest });
export const cancelResult = object({
  ...identity,
  status: choice(...AI_JOB_STATUSES),
  cancellation: nullable(stop),
  publication
});
export const conflictCode = choice(
  "PROBLEM_CHANGED_DURING_AI",
  "AI_SCOPE_CHANGED",
  "AI_OPERATION_CONFLICT",
  "SOLUTION_UNAVAILABLE",
  "STALE_REVISION",
  "STALE_ATTEMPT",
  "JOB_FINISHED",
  "RETRY_PREVIEW_CHANGED",
  "AI_JOB_BUSY",
  "PROBLEM_AI_BUSY",
  "JOB_NOT_FAILED",
  "AI_PAUSED",
  "ARTIFACT_UNAVAILABLE",
  "WORKSPACE_QUOTA"
);
export const conflictView = object({ error: conflictCode, message: conflictCode, publication: optional(publication) });
export const AiConflictV2Dto = dto("AiConflictV2Dto", conflictView);
export const AiJobStatusV2Dto = dto("AiJobStatusV2Dto", statusView);
export const AiUnchangedV2Dto = dto("AiUnchangedV2Dto", unchangedView);
export const AiArtifactsV2Dto = dto("AiArtifactsV2Dto", artifactView);
export const AiVerificationV2Dto = dto("AiVerificationV2Dto", verificationView);
export const AiRetryPreviewV2Dto = dto("AiRetryPreviewV2Dto", retryPreview);
export const AiRetryV2Dto = dto("AiRetryV2Dto", retryRequest);
export const AiCancelV2Dto = dto("AiCancelV2Dto", cancelRequest);
export const AiRetriedV2Dto = dto("AiRetriedV2Dto", retryResult);
export const AiCancelledV2Dto = dto("AiCancelledV2Dto", cancelResult);
