import {
  aiContractDigest,
  AI_EXECUTION_PROTOCOL_VERSION,
  AI_QUALITY_POLICY_VERSION,
  AI_RECEIPT_VERSION,
  developmentDataBytes,
  developmentMax,
  parseAiExecutionProfiles
} from "@libreoj/judge-protocol";
import type { EntityManager } from "typeorm";

import { grading } from "./checks";
import type { Author, Goal } from "./contract";

import { aiSite } from "../configuration/site";

import type { AiProblemSnapshot } from "../ai-artifact-publisher.service";
import type { AiConfigurationService } from "../ai-configuration.service";
import { defaultAiExecutionMode } from "../ai-execution-mode";
import { resolveAiFileIo } from "../ai-file-io";
import { aiJobFeatures } from "../ai-job-options";
import { AI_REPAIR_LIMITS } from "../ai-repair";
import { batchTaskContract } from "../ai-task-contract";
import { AiError } from "../ai.types";
import type { AiJobEntity } from "../ai.entity";
import type { AiArtifactStore } from "../artifact/artifact-store";
import { workspaceQuota } from "../graph/admission";
import { siteLimits } from "../configuration/budget";
import { siteMaximum, type TaskLimits } from "../model/limits";
import type { LlmConfiguration } from "../ai.types";
import type { ModelPolicy } from "../model/settings";
import { task, ref, type Task, type JobScope, type Ref } from "../v2/contracts";
import { check } from "../v2/schema";
import type { AiPolicy } from "../../settings/ai-policy.service";

export interface Choice {
  goal: Goal;
  reading?: string;
  independent: boolean;
  limits?: Partial<TaskLimits>;
}
interface Selection {
  role: Author;
  policy: ModelPolicy;
  outputLimit: number;
}
export interface Settings {
  version: 1;
  parallel?: true;
  reading?: string;
  independent: boolean;
  cases: number;
  context: number;
  models: Selection[];
  existing?: Ref;
}

// One submission and draft import per author. Each check keeps its physical and verified report.
export function mandatoryWork(samples: number, settings: Settings) {
  const authors = settings.models.length;
  const batches = settings.independent ? 3 : 1;
  const checks = samples ? 2 * batches : batches;
  return {
    tools: 2 * authors + checks,
    cases: batches * samples + settings.cases + (settings.independent ? 2 : 1),
    // Keep a full development response allowance plus request space for sources and public samples.
    networkBytes: developmentMax.bytes + checks * 8 * developmentDataBytes,
    artifacts: 12 * authors + 2 * checks + 2,
    storedBytes: (16 * authors + 8 * checks + 8) * developmentDataBytes
  };
}

export function samplesOf(snapshot: AiProblemSnapshot) {
  const samples = snapshot.samples.map(({ inputData: input, outputData: expected }) => ({ input, expected }));
  if (
    samples.length > 128 ||
    samples.some(item => typeof item.input !== "string" || typeof item.expected !== "string") ||
    Buffer.byteLength(JSON.stringify(samples)) > developmentDataBytes
  )
    throw new AiError("UNSUPPORTED_AI_TASK_CONTRACT");
  return samples;
}

export function checkProblem(snapshot: AiProblemSnapshot, independent: boolean, whole: boolean) {
  const info = snapshot.judgeInfo;
  if (
    snapshot.type !== "Traditional" ||
    !snapshot.statements?.length ||
    !info ||
    (info.extraSourceFiles && Object.values(info.extraSourceFiles).some(v => Object.keys(v ?? {}).length > 0)) ||
    info.subtasks?.some(s => s.timeLimit || s.memoryLimit || s.testcases?.some(c => c.timeLimit || c.memoryLimit)) ||
    (!samplesOf(snapshot).length && !independent)
  )
    throw new AiError("UNSUPPORTED_AI_TASK_CONTRACT");
  resolveAiFileIo(info);
  const profile = grading(snapshot, whole);
  if (!parseAiExecutionProfiles(profile.profiles)) throw new AiError("AI_HELPER_SETTINGS_UNSUPPORTED");
  return profile;
}

const verifier = () =>
  aiContractDigest(["solution", 1, AI_EXECUTION_PROTOCOL_VERSION, AI_QUALITY_POLICY_VERSION, AI_RECEIPT_VERSION]);

export function obligations(goal: Goal, independent: boolean, samples: boolean): Task["obligations"] {
  const work: Task["obligations"] = ["snapshot", "solution", "compile"];
  if (samples) work.push("samples");
  if (independent) work.push("oracle", "generator", "validator", "legality", "differential", "agreement");
  work.push("final", "seal");
  if (goal === "verify" && !independent) throw new AiError("UNSUPPORTED_AI_TASK_CONTRACT");
  return work;
}

/** Only immutable policy and artifact references leave admission. Credentials are resolved again at each turn. */
export async function solutionPlan(
  owner: number,
  snapshot: AiProblemSnapshot,
  configuration: AiConfigurationService,
  site: AiPolicy,
  choice: Choice,
  inspect?: (model: LlmConfiguration, role: Author) => void,
  manager?: EntityManager
) {
  const { goal, independent } = choice;
  const features = aiJobFeatures();
  if (site.paused) throw new AiError("AI_PAUSED");
  if (!features.dispatch || !features.buildReceipts) throw new AiError("AI_TASK_NEEDS_CONFIGURATION");
  const profile = checkProblem(snapshot, independent, !!features.wholeProgram);
  const required = obligations(goal, independent, !!snapshot.samples.length);
  const roles: Author[] = goal === "verify" ? ["verifier"] : independent ? ["solver", "verifier"] : ["solver"];
  const startedAt = Date.now();
  const models = await Promise.all(
    roles.map(async (role): Promise<Selection> => {
      const { model, policy, outputLimit } = await configuration.selectModel(
        owner,
        goal,
        role,
        {
          limits: choice.limits
        },
        manager
      );
      if (!model.apiKey || !model.model) throw new AiError("LLM_NOT_CONFIGURED");
      policy.startedAt = startedAt;
      if (policy.proof) policy.proof = { ...policy.proof, endpoint: "" };
      const capabilities = [
        "text",
        "outputLimit",
        "single",
        "stream",
        "arguments",
        "continuation",
        "roundTrip"
      ] as const;
      const native =
        policy.retention !== "none" &&
        capabilities.every(key => policy.proof?.results[key] === "passed") &&
        (!model.reasoning || model.reasoning === "none" || policy.proof?.results.reasoning === "passed");
      if (!native && (policy.proof?.results.action === "failed" || policy.fallback === "refuse"))
        throw new AiError("AI_CAPABILITY_REQUIRED");
      inspect?.(model, role);
      return { role, policy, outputLimit };
    })
  );
  const limits = siteLimits(goal, site, ...models.map(m => m.policy.limits));
  const { turns } = limits;
  const settings: Settings = {
    version: 1,
    ...(roles.length === 2 && { parallel: true as const }),
    ...(choice.reading && { reading: choice.reading }),
    models,
    independent,
    cases: independent ? features.developmentCases : 0,
    // The full solver schema plus the output and tool reservations exceed 32 KiB even on a short statement.
    context: Math.min(49152, siteMaximum("LLMOJ_AI_AGENT_MAX_CONTEXT"))
  };
  const budget: Task["budget"] = {
    version: 1,
    modelTurns: turns,
    sessions: limits.sessions,
    tools: limits.toolCalls,
    wallMs: limits.wallSeconds * 1000,
    totalTokens: limits.tokens,
    outputTokens: turns * limits.outputTokens,
    costMicros: limits.cost === null ? null : Math.floor(limits.cost * 1e6),
    repairs: AI_REPAIR_LIMITS.automatic,
    repeatedFailures: 2,
    storedBytes: workspaceQuota(),
    artifacts: 512,
    cases: 2000,
    cpuMs: 1200000,
    networkBytes: 64 * 1024 * 1024
  };
  if (
    turns < roles.length ||
    budget.sessions < roles.length ||
    !budget.wallMs ||
    budget.tools < roles.length ||
    !budget.totalTokens ||
    !settings.context ||
    models.some(m => !m.outputLimit)
  )
    throw new AiError("AI_BUDGET_EXCEEDED");
  const policy: Task["policy"] = {
    version: 1,
    engine: "hybrid",
    execution: defaultAiExecutionMode(),
    features: aiContractDigest(features),
    profiles: aiContractDigest(profile),
    verifier: verifier(),
    modelBinding: aiContractDigest(models.map(m => m.policy.binding)),
    capabilities: aiContractDigest(models.map(m => m.policy.proof ?? null)),
    capabilityExpiry: models.flatMap(m => (m.policy.proof ? [m.policy.proof.expiresAt] : [])).sort()[0] ?? null,
    candidateReview: false,
    comparisons: aiContractDigest([]),
    corpus: aiContractDigest(["private", independent, settings.cases]),
    provenance: aiContractDigest(["statement", snapshot.statementRevision]),
    promotion: false,
    retentionDays: aiSite().artifactDays
  };
  return { settings, policy, budget, features, required, goal };
}

export function checkSource(goal: Goal, source?: string) {
  if (
    goal === "verify"
      ? !source?.trim() ||
        Buffer.byteLength(source) > developmentDataBytes ||
        source.includes("\0") ||
        Buffer.from(source).toString() !== source
      : source !== undefined
  )
    throw new AiError("INVALID_AI_CONTRACT");
}

export function captureSolution(
  store: AiArtifactStore,
  scope: JobScope,
  snapshot: AiProblemSnapshot,
  plan: Awaited<ReturnType<typeof solutionPlan>>,
  source?: string
): AiJobEntity["input"] {
  const { settings, policy, budget, features, required, goal } = plan;
  checkSource(goal, source);
  const existing = source ? store.stageRoot(scope, "solution", source) : undefined;
  const statement = store.stageRoot(scope, "statement", snapshot);
  const config = store.stageRoot(scope, "settings", { ...settings, existing });
  const saved = task.parse({
    version: 1,
    id: scope.jobId,
    ownerId: scope.ownerId,
    problemId: snapshot.id,
    expectedRevision: String(snapshot.statementRevision),
    goal,
    policy,
    budget,
    contract: batchTaskContract(),
    source: statement,
    snapshot: aiContractDigest(snapshot),
    settings: config,
    obligations: required
  });
  return { engine: "graph", features, policy, task: saved, count: settings.cases, corpusPolicy: "private" };
}

export function validateJob(job: AiJobEntity, snapshot: AiProblemSnapshot, settings: Settings) {
  const saved = task.parse(job.input.task);
  const { policy, goal } = saved;
  check(
    (goal === "solve" || goal === "verify") &&
      job.action === goal &&
      job.input.engine === "graph" &&
      policy.engine === "hybrid" &&
      job.problemId === saved.problemId &&
      snapshot.id === saved.problemId &&
      String(snapshot.statementRevision) === saved.expectedRevision &&
      saved.id === job.id &&
      saved.ownerId === job.ownerId &&
      job.input.corpusPolicy === "private" &&
      aiContractDigest(job.input.policy) === aiContractDigest(policy) &&
      aiContractDigest(job.input.features) === policy.features &&
      aiContractDigest(batchTaskContract()) === aiContractDigest(saved.contract) &&
      aiContractDigest(snapshot) === saved.snapshot &&
      policy.verifier === verifier() &&
      settings.version === 1 &&
      (settings.reading === undefined ||
        (goal === "solve" &&
          typeof settings.reading === "string" &&
          !!settings.reading.trim() &&
          settings.reading.length <= 512)) &&
      typeof settings.independent === "boolean" &&
      !!settings.existing === (goal === "verify") &&
      !policy.promotion &&
      !policy.candidateReview &&
      settings.cases === (settings.independent ? job.input.features.developmentCases : 0) &&
      policy.corpus === aiContractDigest(["private", settings.independent, settings.cases]) &&
      aiContractDigest(saved.obligations) ===
        aiContractDigest(obligations(goal, settings.independent, !!snapshot.samples.length)) &&
      settings.models.every(
        m =>
          m.policy.task === goal &&
          m.policy.role === m.role &&
          m.policy.startedAt === settings.models[0].policy.startedAt
      ) &&
      policy.modelBinding === aiContractDigest(settings.models.map(m => m.policy.binding)) &&
      policy.capabilities === aiContractDigest(settings.models.map(m => m.policy.proof ?? null)) &&
      policy.profiles ===
        aiContractDigest(checkProblem(snapshot, settings.independent, !!job.input.features.wholeProgram))
  );
  if (settings.existing) ref.parse(settings.existing);
  return goal;
}
