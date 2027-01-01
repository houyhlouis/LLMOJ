import { aiContractDigest } from "@libreoj/judge-protocol";
import { isUUID } from "class-validator";

import type { StartAiJobDto } from "./ai.dto";
import { AiError, type AiConfiguration } from "./ai.types";
import { compileAiTask } from "./ai-task-definition";
import { aiJobFeatures } from "./ai-job-options";
import { needsReview } from "./ai-candidate-comparisons";
import { siteLimits, workflowTask } from "./configuration/budget";
import { aiSite, type AdmittedSettings } from "./configuration/site";
import { engineAtAdmission, workflowSettingsDigest } from "./graph/admission";
import {
  choice,
  digest,
  flag,
  integer,
  list,
  object,
  optional,
  positive,
  refine,
  string,
  uuid,
  type Schema
} from "./v2/schema";

import { Locale } from "../common/locale.type";
import type { AiPolicy } from "../settings/ai-policy.service";

function unique<T>(item: Schema<T>, max: number) {
  const values = refine(list(item, max), items => new Set(items).size === items.length);
  values.spec.uniqueItems = true;
  return optional(values);
}

const material = {
  judgeReview: optional(
    object({
      sourceDigest: optional(digest),
      confirmed: optional(flag),
      type: optional(choice("Traditional", "Interaction", "Communication")),
      mode: optional(choice("grader", "run-twice")),
      timeLimit: optional(integer(1, 60000)),
      memoryLimit: optional(integer(1, 4096)),
      input: optional(string(10000)),
      output: optional(string(10000)),
      checker: optional(choice("auto", "exact", "tolerance", "constructive", "points", "existing")),
      scoring: optional(choice("source", "Sum", "GroupMin")),
      samples: optional(choice("transcript", "fixture", "harness", "none")),
      fixture: optional(string(500000))
    })
  ),
  materialHandle: optional(string(1024)),
  attachmentSelection: optional(object({ digest, publicFileIds: list(digest, 4096) })),
  problemType: optional(choice("Traditional", "Interaction", "Communication")),
  communicationMode: optional(choice("run-twice", "grader"))
};
const upload = {
  ...material,
  problemUrl: optional(string(2048)),
  markdown: optional(string(500000)),
  image: optional(string(15000000)),
  attachmentToken: optional(string(4096))
};
const problem = { problemId: positive, expectedRevision: optional(string(128)) };
const target = { problemId: optional(positive), expectedRevision: problem.expectedRevision };
const metadata = { metadataSteps: unique(choice("source", "translate", "tags", "difficulty"), 4) };
const complete = {
  ...metadata,
  workflow: optional(choice("default", "qualify_first")),
  skipTutorial: optional(flag),
  count: optional(integer(5, 1000)),
  corpusPolicy: optional(choice("private", "summaries", "model_visible")),
  allocationMode: optional(choice("coverage", "score_ratio")),
  candidatePreview: optional(flag),
  candidateSubmissionIds: unique(positive, 10)
};
const translate = {
  translationTarget: optional(choice(Locale.zh_CN, Locale.en_US)),
  translationMode: optional(choice("fill_missing", "review"))
};
const preview = { expectedOwnerId: optional(positive) };
const confirm = {
  expectedOwnerId: positive,
  clientOperationId: refine(uuid, value => isUUID(value)),
  scopeDigest: digest
};
const saved = { problemId: positive, expectedRevision: string(128) };

export type AuthoringInput = StartAiJobDto & { problemUrl?: string };

const otherSources = [
  "problemId",
  "expectedRevision",
  "markdown",
  "image",
  "attachmentToken",
  "attachmentSelection",
  "problemType",
  "communicationMode"
] as const;
export function checkUrlSource(input: Partial<AuthoringInput>, reopening: boolean) {
  if (
    otherSources.some(key => input[key] !== undefined) ||
    (reopening ? input.problemUrl !== undefined : input.materialHandle !== undefined || input.judgeReview !== undefined)
  )
    throw new AiError("INVALID_IMPORT_MATERIAL");
}

function uploadEstimate<T extends Partial<AuthoringInput>>(schema: Schema<T>): Schema<T> {
  const conflicts = [...otherSources, "materialHandle", "judgeReview"].filter(key => schema.spec.properties[key]);
  return {
    spec: { ...schema.spec, not: { required: ["problemUrl"], anyOf: conflicts.map(key => ({ required: [key] })) } },
    parse(value) {
      const input = schema.parse(value);
      if (input.problemUrl !== undefined) checkUrlSource(input, false);
      return input;
    }
  };
}

export const authoringEstimates = {
  import: uploadEstimate(object({ goal: choice("import"), ...preview, ...upload })),
  metadata: uploadEstimate(object({ goal: choice("metadata"), ...preview, ...target, ...upload, ...metadata })),
  translate: object({ goal: choice("translate"), ...preview, ...problem, ...translate }),
  tutorial: object({ goal: choice("tutorial"), ...preview, ...problem }),
  complete: uploadEstimate(object({ goal: choice("complete"), ...preview, ...target, ...upload, ...complete }))
};
export const authoringStarts = {
  import: object({ goal: choice("import"), ...confirm, ...material, materialHandle: string(1024) }),
  metadata: object({ goal: choice("metadata"), ...confirm, ...target, ...material, ...metadata }),
  translate: object({ goal: choice("translate"), ...confirm, ...saved, ...translate }),
  tutorial: object({ goal: choice("tutorial"), ...confirm, ...saved }),
  complete: object({ goal: choice("complete"), ...confirm, ...target, ...material, ...complete })
};

type AuthoringBody = Omit<AuthoringInput, "action" | "automatic" | "stageMaterial"> & {
  goal: keyof typeof authoringEstimates;
  clientOperationId?: string;
};

export function authoringRequest(body: AuthoringBody, start: boolean): AuthoringInput {
  const { goal, clientOperationId, ...input } = body;
  if (input.problemUrl !== undefined) {
    if (start) throw new AiError("INVALID_IMPORT_MATERIAL");
    checkUrlSource(input, false);
  }
  const fromUpload = !input.problemId;
  if (fromUpload ? input.expectedRevision || ["translate", "tutorial"].includes(goal) : goal === "import")
    throw new AiError("INVALID_IMPORT_TARGET");
  if (
    !fromUpload &&
    (input.materialHandle ||
      input.markdown ||
      input.image ||
      input.attachmentToken ||
      input.attachmentSelection ||
      input.problemType ||
      input.communicationMode)
  )
    throw new AiError("INVALID_IMPORT_TARGET");
  if (goal === "metadata" && input.metadataSteps?.length === 0) throw new AiError("INVALID_AI_ACTION");
  if (
    start &&
    (!input.expectedOwnerId ||
      !(clientOperationId || input.operationId) ||
      !input.scopeDigest ||
      (fromUpload ? !input.materialHandle : !input.expectedRevision))
  )
    throw new AiError("AI_SCOPE_CONFIRMATION_REQUIRED");
  return {
    ...input,
    ...(clientOperationId && { operationId: clientOperationId }),
    action: fromUpload ? "import" : goal === "complete" ? "all" : goal,
    workflow:
      goal === "import"
        ? "draft_only"
        : goal === "metadata"
          ? "metadata_only"
          : goal === "complete"
            ? input.workflow || "default"
            : "default",
    stageMaterial: !start && fromUpload && !input.materialHandle
  };
}
/** Bind the expanded selection, account, statement, provider settings and live limits. Never include credentials. */
export function scopeDigest(
  ownerId: number,
  input: StartAiJobDto,
  config: AiConfiguration,
  policy: AiPolicy,
  route?: Pick<AdmittedSettings, "engine" | "revision" | "review">,
  detected?: Pick<StartAiJobDto, "problemType" | "communicationMode">,
  judging?: unknown
) {
  const engine = route?.engine ?? engineAtAdmission(input.action);
  const task = compileAiTask(input.action, { ...input, engine, authoring: 1 }, config);
  const kind = workflowTask(input.action, task.testdata);
  return aiContractDigest({
    version: 1,
    ownerId,
    engine,
    features: aiJobFeatures(),
    policy,
    taskLimits: siteLimits(kind, policy, config.workflowLimits?.[kind]),
    model: workflowSettingsDigest(config),
    action: input.action,
    steps: task.actions.map(s => s.name),
    search: task.searchPolicy,
    problem: input.problemId,
    revision: input.expectedRevision,
    material: input.materialHandle,
    judgeReview: input.judgeReview,
    ...(task.testdata && input.problemId && judging && { savedJudging: aiContractDigest(judging) }),
    release: input.attachmentSelection,
    workflow: input.workflow,
    problemType: detected?.problemType ?? input.problemType,
    mode: detected?.communicationMode ?? input.communicationMode,
    count: task.count,
    corpus: input.corpusPolicy,
    allocation: input.allocationMode,
    target: input.translationTarget,
    translation: input.translationMode,
    review: needsReview(input, aiSite().preview) || !!(task.testdata && route?.review),
    rollout: route?.revision,
    comparisons: input.candidateSubmissionIds
  });
}
