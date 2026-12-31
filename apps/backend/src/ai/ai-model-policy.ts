import { AsyncLocalStorage } from "async_hooks";
import { createHash, randomUUID } from "crypto";

import { measure } from "./observability/trace";
import { generateText as providerText } from "./ai-provider";
import { currentAiRuntime, withAiPurpose } from "./ai-runtime";
import { purposeOfStep } from "./ai-session";
import { mergeStageUsage, startJobStage, workflowState, type AiStageAttempt } from "./ai-workflow-state";
import type { AiJobEntity } from "./ai.entity";
import { AiError, type AiConfiguration, type LlmConfiguration } from "./ai.types";
import {
  pendingCorrection,
  recoveryEnabled,
  diverseGenerator,
  diverseDifferential,
  disjointCoverage
} from "./ai-authoring-validation";
import { retainedFieldRepair } from "./ai-plan-schema";
import { dispatch, type AiModelOutput } from "./ai-model-dispatch";

export type AiModelPurpose = "reasoning" | "schema_repair" | "metadata" | "compiler_fix";
export type AiModelPolicies = Partial<
  Record<AiModelPurpose, { model: string; reasoning?: string; maxTokens?: number }>
>;
// Legacy workflows still use their checkpoint label, including the two explicitly parallel program stages.
const roles = new AsyncLocalStorage<string>();
export const withDispatchRole = <T>(role: string, work: () => Promise<T>) => roles.run(role, work);
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const modelStages = new AsyncLocalStorage<string>();
export const withModelStage = <T>(stage: string, work: () => Promise<T>) => modelStages.run(stage, work);
const jobs = new AsyncLocalStorage<{
  job: AiJobEntity;
  config: AiConfiguration;
  persist: () => Promise<void>;
  writes: Promise<unknown>;
}>();
export const withWorkflowModels = <T>(
  job: AiJobEntity,
  config: AiConfiguration,
  persist: () => Promise<void>,
  work: () => Promise<T>
) => jobs.run({ job, config, persist, writes: Promise.resolve() }, work);

export function modelPurpose(stage: string): AiModelPurpose {
  if (/field-repair|plan-repair/.test(stage)) return "schema_repair";
  if (stage.includes("compiler-fix")) return "compiler_fix";
  if (/^(?:tags|translate|source)(?:\.|$)/.test(stage)) return "metadata";
  return "reasoning";
}
export function promptVersionOf(job: AiJobEntity, dispatchedStage: string) {
  if (disjointCoverage(job)) {
    if (dispatchedStage === "testdata.make") return job.state.generatorRedesigned ? 5 : 4;
    if (dispatchedStage === "testdata.plan" || dispatchedStage === "testdata.plan-repair") return 3;
  }
  if (diverseDifferential(job)) {
    if (dispatchedStage === "testdata.quality-plan") return job.state.differentialPlan?.status === "pending" ? 4 : 3;
    if (/^testdata\.(small-make|oracle)$/.test(dispatchedStage)) return job.state.differentialPlan ? 3 : 2;
  }
  if (dispatchedStage === "testdata.make" && diverseGenerator(job)) return job.state.generatorRedesigned ? 3 : 2;
  return recoveryEnabled(job.input, job.state) &&
    /^testdata\.(plan|plan-repair|quality-plan|challenge|challenge-repair|target-replacement)$/.test(dispatchedStage)
    ? 2
    : job.input?.features?.prompts === 1
      ? 1
      : 0;
}

export function renderedIdentity(
  version: number,
  system: string,
  prompt: string,
  image?: string,
  output?: AiModelOutput
) {
  return digest([version, system, prompt, image ? digest(image) : null, output || null]);
}

/** A single writer serializes dispatch/completion checkpoints, including concurrent calls. */
export async function workflowText(
  config: LlmConfiguration,
  system: string,
  prompt: string,
  image?: string,
  output?: AiModelOutput
): Promise<string> {
  const context = jobs.getStore();
  if (!context) return await providerText(config, system, prompt, image);
  const { job } = context;
  const versioned = job.input?.features?.dispatch === 1;
  const dispatchedStage = versioned ? roles.getStore() : modelStages.getStore() || job.step;
  if (!dispatchedStage) throw new AiError("AI_DISPATCH_IDENTITY_REQUIRED");
  const usagePurpose =
    versioned && dispatchedStage === "testdata.contract"
      ? "plan"
      : versioned && /field-repair|plan-repair|challenge-repair|target-replacement|compiler-fix/.test(dispatchedStage)
        ? "repairs"
        : purposeOfStep(dispatchedStage);
  const correction =
    dispatchedStage === "testdata.quality-plan" && job.state.differentialPlan?.status === "pending"
      ? job.state.differentialPlan
      : pendingCorrection(job.state, dispatchedStage);
  const promptVersion = promptVersionOf(job, dispatchedStage);
  const renderedDigest = versioned ? renderedIdentity(promptVersion, system, prompt, image, output) : undefined;
  const operationKey = versioned ? digest(["llmoj-dispatch-v1", dispatchedStage, renderedDigest]) : undefined;
  const purpose = modelPurpose(dispatchedStage);
  const selected = { ...config, ...context.config.modelPolicies?.[purpose] };
  const state = workflowState(job.state, job.input?.workflow);
  // A role whose inputs changed cannot silently replace unresolved paid work (including a lost POST acknowledgement).
  // For unchanged inputs the journal below owns claiming and recovery. Terminal, deliberately rotated rows are gone.
  const previous =
    versioned &&
    state.stages
      .slice()
      .reverse()
      .find(item => item.stage === dispatchedStage && item.operationKey);
  if (previous && (previous.operationKey === operationKey || previous.status !== "completed")) {
    const checkpoint = await currentAiRuntime()?.loadResponse?.(previous.operationKey);
    if (checkpoint?.stageId === previous.id && previous.operationKey === operationKey) selected.model = previous.model;
    if (
      previous.operationKey !== operationKey &&
      checkpoint &&
      ["dispatching", "pending"].includes(checkpoint.lifecycle)
    )
      throw new AiError("PROVIDER_ACKNOWLEDGEMENT_UNKNOWN");
  }
  let stage: AiStageAttempt;
  let resumption: NonNullable<AiStageAttempt["resumptions"]>[number];
  const write = () => {
    context.writes = context.writes.then(context.persist);
    return context.writes;
  };
  const identity = {
    operationKey,
    model: selected.model,
    stageId: randomUUID(),
    generationId: randomUUID(),
    requiredGenerationId: dispatchedStage.includes("field-repair")
      ? retainedFieldRepair(job.state)
      : correction?.generationId,
    output,
    bindIdentity: async (saved: import("./ai-runtime").AiResponseCheckpoint) => {
      if (!saved.stageId) return; // Historical handles remain unlinked.
      stage = state.stages.find(entry => entry.id === saved.stageId);
      if (!stage) {
        stage = startJobStage(job, dispatchedStage, ["accepted-plan", "unaffected-artifacts"], []);
        stage.id = saved.stageId;
        stage.generationId = saved.generationId;
        if (versioned)
          Object.assign(stage, {
            requestedModel: config.model,
            action: dispatchedStage.split(".")[0],
            purpose: saved.purpose ?? usagePurpose,
            operationKey,
            renderedDigest,
            promptVersion,
            retried: !!previous && (previous.status !== "completed" || previous.jobAttempt < job.attempt)
          });
        stage.policy = purpose;
        stage.model = selected.model;
        stage.promptBytes = Buffer.byteLength(system) + Buffer.byteLength(prompt);
      } else {
        identity.model = stage.model || selected.model;
        if (versioned) mergeStageUsage(stage, await currentAiRuntime()?.recoverStageUsage?.(stage.id));
        resumption = { attempt: job.attempt || 0, startedAt: new Date().toISOString() };
        (stage.resumptions ||= []).push(resumption);
        stage.status = "running";
        delete stage.finishedAt;
      }
      if (correction) correction.generationId = saved.generationId;
      if (dispatchedStage.includes("field-repair") && job.state.planRepair) {
        job.state.planRepair.generationId = saved.generationId;
        job.state.planRepair.repairGenerationId = saved.generationId;
      }
      await write();
    }
  };
  const started = Date.now();
  try {
    const result = await dispatch.run(identity, () =>
      measure(
        "generation",
        {
          logicalId: operationKey || identity.generationId,
          role: dispatchedStage,
          promptBytes: Buffer.byteLength(system) + Buffer.byteLength(prompt)
        },
        async span => {
          const text = await withAiPurpose(usagePurpose, () => providerText(selected, system, prompt, image));
          if (span) {
            span.responseBytes = Buffer.byteLength(text);
            if (resumption) span.reuse = "resumed";
            if (stage?.retried) span.retry = 1;
          }
          return text;
        }
      )
    );
    if (stage) {
      stage.status = "completed";
      stage.outputBytes = Buffer.byteLength(result);
    }
    return result;
  } catch (error) {
    if (stage) stage.status = "failed";
    throw error;
  } finally {
    if (stage) {
      stage.finishedAt = new Date().toISOString();
      stage.durationMs = (stage.durationMs || 0) + Date.now() - started;
      if (resumption) Object.assign(resumption, { endedAt: stage.finishedAt, status: stage.status });
      await write();
    }
  }
}

export async function coordinateModelResult<T>(work: () => Promise<T>): Promise<T> {
  const context = jobs.getStore();
  if (!context) return await work();
  const result = context.writes.then(work);
  context.writes = result;
  return await result;
}

export async function workflowSearch<T>(query: string, work: () => Promise<T>, role = "source.search"): Promise<T> {
  const context = jobs.getStore();
  if (!context) return await work();
  const versioned = context.job.input?.features?.dispatch === 1;
  const renderedDigest = versioned ? digest(query) : undefined;
  const purpose = versioned ? purposeOfStep(role) : "source";
  const previous =
    versioned &&
    workflowState(context.job.state).stages.find(
      s => s.stage === role && s.renderedDigest === renderedDigest && s.status === "failed"
    );
  const stage = startJobStage(context.job, versioned ? role : context.job.step, ["verified-search-documents"], []);
  if (versioned)
    Object.assign(stage, {
      action: role.split(".")[0],
      purpose,
      renderedDigest,
      operationKey: digest([role, renderedDigest]),
      retried: !!previous
    });
  stage.policy = "search";
  stage.promptBytes = Buffer.byteLength(query);
  await coordinateModelResult(context.persist);
  try {
    const result = await dispatch.run({ stageId: stage.id, generationId: stage.id }, () =>
      measure("search", { role, logicalId: stage.operationKey || stage.id, retry: Number(!!previous) }, () =>
        withAiPurpose(purpose, work)
      )
    );
    stage.status = "completed";
    return result;
  } catch (error) {
    stage.status = "failed";
    throw error;
  } finally {
    stage.finishedAt = new Date().toISOString();
    stage.durationMs = Date.now() - Date.parse(stage.startedAt);
    await coordinateModelResult(context.persist);
  }
}

/** Keep all statements, bounds, I/O and samples. Omit private data and unrelated judge filenames/metadata. */
export function mathematicalContext(snapshot: {
  statements: unknown;
  samples: unknown;
  judgeInfo: Record<string, unknown>;
}) {
  return {
    statements: snapshot.statements,
    samples: snapshot.samples,
    limits: {
      timeLimit: snapshot.judgeInfo?.timeLimit,
      memoryLimit: snapshot.judgeInfo?.memoryLimit,
      fileIo: snapshot.judgeInfo?.fileIo
    }
  };
}
