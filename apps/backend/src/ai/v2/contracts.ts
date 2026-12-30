import {
  AI_RUNNER_CAPABILITIES,
  taskCapabilityGaps,
  type AiRuntimeIdentity,
  type AiTaskContract
} from "@libreoj/judge-protocol";

import {
  check,
  choice,
  digest,
  dto,
  flag,
  instant,
  integer,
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
  type Parsed,
  type Schema
} from "./schema";

import { parseTaskContract } from "../ai-task-contract";
import { AiError } from "../ai.types";

export const scope = object({ jobId: uuid, ownerId: positive });
export type JobScope = Parsed<typeof scope>;
export const ref = object({ id: uuid, revision: positive, digest });
export type Ref = Parsed<typeof ref>;
export const refs = refine(list(ref, 256), values => new Set(values.map(v => v.id)).size === values.length);

export const goal = choice(
  "import",
  "metadata",
  "solve",
  "verify",
  "data",
  "strengthen",
  "validator",
  "checker",
  "helper",
  "tutorial",
  "complete",
  "repair"
);
export const obligation = choice(
  "snapshot",
  "plan",
  "solution",
  "oracle",
  "generator",
  "validator",
  "checker",
  "challenge",
  "compile",
  "samples",
  "legality",
  "differential",
  "agreement",
  "controls",
  "coverage",
  "performance",
  "qualification",
  "final",
  "seal",
  "review",
  "publication",
  "tutorial",
  "metadata",
  "translate",
  "import",
  "source",
  "tags",
  "difficulty",
  "repair"
);
export const limits = object({
  version,
  wallMs: positive,
  modelTurns: integer(),
  tools: integer(),
  sessions: integer(),
  repairs: integer(),
  cpuMs: integer(),
  networkBytes: integer(),
  storedBytes: integer(),
  artifacts: integer(),
  cases: integer(),
  outputTokens: integer(),
  totalTokens: integer(),
  repeatedFailures: integer(),
  costMicros: nullable(integer())
});
export type Limits = Parsed<typeof limits>;
export const policy = object({
  version,
  engine: choice("legacy", "graph", "hybrid"),
  features: digest,
  modelBinding: digest,
  capabilities: digest,
  capabilityExpiry: nullable(instant),
  execution: choice("local", "judges"),
  profiles: digest,
  verifier: digest,
  candidateReview: flag,
  comparisons: digest,
  corpus: digest,
  provenance: digest,
  promotion: flag,
  retentionDays: positive
});
const roleName = string(80);
export const contractFields = {
  version,
  mode: choice("batch", "interactive_stdio", "sequential_communication", "persistent_duplex"),
  lifetime: choice("single_process", "single_session", "two_fresh_processes", "two_live_isolated_roles"),
  interface: object({
    headers: list(object({ name: string(256), identity: string(4096) }), 16),
    functions: list(
      object({ name: string(256), signature: string(4096), owner: choice("contestant", "grader"), role: roleName }),
      64
    )
  }),
  roles: list(object({ name: roleName, permittedInformation: list(string(4096), 32, 1) }), 8, 1),
  framing: string(16000),
  scoring: object({
    scope: choice("case", "subtask"),
    reduction: choice("binary", "sum", "min", "max"),
    metric: string(4096)
  })
};
const contractShape = object(contractFields);
const contract: Schema<AiTaskContract> = {
  spec: contractShape.spec,
  parse(value) {
    const parsed = parseTaskContract(contractShape.parse(value));
    if (taskCapabilityGaps(parsed, AI_RUNNER_CAPABILITIES).length) throw new AiError("UNSUPPORTED_AI_TASK_CONTRACT");
    return parsed;
  }
};
// Editor snapshots append a digest to the counter. Historical task records can have a bare counter.
export const statementRevision = refine(
  string(84, /^(0|[1-9][0-9]{0,18})(\.[a-f0-9]{64})?$/),
  value => BigInt(value.split(".")[0]) <= BigInt("9223372036854775807")
);
export const task = refine(
  object({
    version,
    id: uuid,
    ownerId: positive,
    goal,
    problemId: optional(positive),
    expectedRevision: optional(statementRevision),
    source: ref,
    contract,
    snapshot: digest,
    settings: ref,
    obligations: list(obligation, 32, 1),
    policy,
    budget: limits
  }),
  value =>
    new Set(value.obligations).size === value.obligations.length &&
    (value.expectedRevision === undefined || !!value.problemId) &&
    (value.policy.engine !== "graph" ||
      (value.contract.mode === "batch" &&
        ["data", "import", "complete", "tutorial", "metadata"].includes(value.goal) &&
        (!!value.problemId ||
          (["import", "complete", "metadata"].includes(value.goal) && value.obligations.includes("import"))))) &&
    (value.policy.engine !== "hybrid" ||
      ((["solve", "verify"].includes(value.goal)
        ? value.obligations.includes("solution")
        : ["data", "strengthen", "validator", "checker", "repair", "helper"].includes(value.goal) &&
          value.obligations.includes("controls") &&
          (!value.obligations.includes("generator") ||
            (value.policy.candidateReview && value.obligations.includes("review")))) &&
        !!value.problemId &&
        value.expectedRevision !== undefined &&
        (value.contract.mode === "batch"
          ? value.goal !== "helper"
          : ["solve", "verify", "data", "helper"].includes(value.goal) &&
            value.obligations.includes("controls") &&
            value.obligations.includes("agreement") &&
            value.obligations.includes("samples") &&
            (value.goal !== "data" || (value.policy.candidateReview && value.obligations.includes("review")))) &&
        value.obligations.includes("compile") &&
        value.obligations.includes("seal") &&
        !value.obligations.includes("publication")))
);
export type Task = Parsed<typeof task>;

export const visibility = choice("public", "development", "author", "independent", "holdout", "shadow");
export const artifactRole = choice(
  "statement",
  "specification",
  "settings",
  "sample",
  "header",
  "plan",
  "solution",
  "oracle",
  "generator",
  "small-generator",
  "validator",
  "checker",
  "challenge",
  "alternative",
  "grader",
  "manager",
  "interactor",
  "input",
  "answer",
  "build",
  "comparison",
  "evidence",
  "report",
  "manifest",
  "workspace",
  "proposal",
  "patch",
  "context",
  "tutorial"
);
export const origin = choice("author", "upload", "snapshot", "model", "judge", "verifier", "system", "publication");
export const artifact = object({
  version,
  ref,
  ownerId: positive,
  jobId: uuid,
  role: artifactRole,
  size: integer(),
  origin,
  parents: refs,
  visibility,
  expiresAt: nullable(instant)
});
export type Artifact = Parsed<typeof artifact>;

export const operationKind = choice("model", "search", "tool", "judge", "verify", "seal", "publish");
export const operationStatus = choice(
  "ready",
  "claimed",
  "running",
  "blocked",
  "completed",
  "failed",
  "expired",
  "cancelled"
);
export const operationOutcome = choice(
  "success",
  "invalid",
  "inconclusive",
  "uncertain",
  "conflict",
  "budget",
  "permission",
  "unavailable",
  "deadline",
  "cancelled"
);
export const dependency = refine(
  object({
    upstreamId: optional(uuid),
    artifact: optional(ref),
    requiredDigest: digest,
    purpose: choice(
      "input",
      "source",
      "settings",
      "plan",
      "build",
      "header",
      "generator",
      "validator",
      "checker",
      "sample",
      "cohort",
      "answer",
      "comparison",
      "performance",
      "evidence",
      "publication",
      "policy",
      "prerequisite"
    ),
    compatibilityHash: digest
  }),
  d => (!!d.upstreamId || !!d.artifact) && (!d.artifact || d.artifact.digest === d.requiredDigest)
);
export type Dependency = Parsed<typeof dependency>;
const definition = {
  version,
  jobId: uuid,
  sessionId: optional(uuid),
  node: string(80, /^[a-z][a-z0-9_.-]{0,79}$/),
  kind: operationKind,
  inputs: refs,
  requires: list(dependency, 256),
  workspaceHead: digest,
  policy: digest,
  deadline: instant,
  limits
};
export const plan = object(definition);
export type OperationPlan = Parsed<typeof plan>;
export const operation = object({ ...definition, id: uuid, logicalKey: digest, attempt: integer(), fence: serial });
export type Operation = Parsed<typeof operation>;

const runtime: Schema<AiRuntimeIdentity> = object({
  judgeProgram: digest,
  sandboxImage: string(128, /^[0-9a-zA-Z._-]+$/),
  arch: string(16, /^[0-9a-z_]+$/),
  environment: optional(digest)
});
export const counters = object({
  builds: optional(integer()),
  launches: optional(integer()),
  comparisons: optional(integer()),
  cases: optional(integer()),
  passed: optional(integer()),
  cpuMs: optional(integer()),
  bytes: optional(integer()),
  confirmations: optional(integer())
});
export const receipt = refine(
  object({
    version,
    operationId: uuid,
    attemptId: uuid,
    kind: choice(
      "build",
      "run",
      "comparison",
      "storage",
      "operation",
      "samples",
      "legality",
      "agreement",
      "coverage",
      "performance",
      "qualification",
      "final"
    ),
    subject: ref,
    basis: digest,
    profile: digest,
    runtime,
    policy: digest,
    fresh: flag,
    outcome: choice("pass", "fail", "inconclusive"),
    counters,
    evidence: optional(ref),
    createdAt: instant
  }),
  r =>
    (r.kind !== "performance" || r.outcome !== "pass" || r.fresh) &&
    (r.counters.passed === undefined || (r.counters.cases !== undefined && r.counters.passed <= r.counters.cases))
);
export type Receipt = Parsed<typeof receipt>;

export const phase = choice(
  "created",
  "admitted",
  "snapshot",
  "prepare",
  "develop",
  "wait-model",
  "wait-tool",
  "repair",
  "verify",
  "qualify",
  "sealed",
  "review",
  "activate",
  "completed",
  "failed",
  "cancelled"
);
export const blocker = choice(
  "configuration",
  "ambiguity",
  "permission",
  "budget",
  "stale-input",
  "provider",
  "judge",
  "review",
  "uncertain"
);
export const cancellation = choice(
  "requested",
  "stopping",
  "local-stopped",
  "remote-acknowledged",
  "provider-confirmed",
  "provider-unknown",
  "cleanup-complete",
  "accounting-complete"
);
const common = { version, revision: positive, attempt: integer() };
const variants = {
  phase: object({
    ...common,
    kind: choice("phase"),
    phase,
    obligation: optional(obligation),
    blocker: optional(blocker),
    resumable: optional(flag)
  }),
  operation: object({
    ...common,
    kind: choice("operation"),
    operationId: uuid,
    operationKind,
    status: operationStatus,
    outcome: optional(operationOutcome)
  }),
  progress: refine(
    object({ ...common, kind: choice("progress"), obligation, count: integer(), total: nullable(integer()) }),
    p => p.total === null || p.count <= p.total
  ),
  cancellation: object({ ...common, kind: choice("cancellation"), fact: cancellation }),
  workspace: object({ ...common, kind: choice("workspace"), revisionNumber: positive })
};
export type EventPayload = Parsed<(typeof variants)[keyof typeof variants]>;
export const eventPayload: Schema<EventPayload> = {
  spec: { oneOf: Object.values(variants).map(v => v.spec) },
  parse(value) {
    const kind = (value as EventPayload)?.kind;
    check(typeof kind === "string" && Object.prototype.hasOwnProperty.call(variants, kind));
    return variants[kind].parse(value);
  }
};
export const jobEvent = object({ id: serial, jobId: uuid, createdAt: instant, payload: eventPayload });
export type JobEvent = Parsed<typeof jobEvent>;

export const AiRefDto = dto("AiRefDto", ref);
export const AiTaskDto = dto("AiTaskDto", task);
export const AiArtifactDto = dto("AiArtifactDto", artifact);
export const AiOperationDto = dto("AiOperationDto", operation);
export const AiReceiptDto = dto("AiReceiptDto", receipt);
export const AiJobEventDto = dto("AiJobEventDto", jobEvent);
