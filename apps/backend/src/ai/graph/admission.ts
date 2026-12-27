import {
  aiContractDigest,
  AI_EXECUTION_PROTOCOL_VERSION,
  AI_QUALITY_POLICY_VERSION,
  AI_RECEIPT_VERSION
} from "@libreoj/judge-protocol";

import type { AiProblemSnapshot } from "../ai-artifact-publisher.service";
import { defaultAiExecutionMode } from "../ai-execution-mode";
import { promotionEnabled } from "../ai-promotion";
import { providerBindingHash } from "../ai-responses";
import { batchTaskContract } from "../ai-task-contract";
import { exactCodeforcesRating } from "../codeforces-calibration";
import { deterministicStatement } from "../ai-import-extraction";
import { searchBinding } from "../ai-search-session";
import { compileAiTask } from "../ai-task-definition";
import type { AiJobEntity, AiAction } from "../ai.entity";
import { AiError, type AiConfiguration } from "../ai.types";
import type { AiArtifactStore } from "../artifact/artifact-store";
import { task, type Task, type JobScope } from "../v2/contracts";
import { integer } from "../v2/schema";
import type { AiPolicy } from "../../settings/ai-policy.service";

export function engineAtAdmission(action: AiAction, value = process.env.LLMOJ_AI_ENGINE) {
  if (value && value !== "graph" && value !== "legacy") throw new AiError("UNSUPPORTED_AI_ENGINE");
  return value === "graph" &&
    ["testdata", "import", "all", "metadata", "tags", "source", "difficulty", "translate", "tutorial"].includes(action)
    ? "graph"
    : "legacy";
}

const setting = (name: string, fallback: number, maximum: number) =>
  integer(1, maximum).parse(process.env[name] ? Number(process.env[name]) : fallback);

export function workspaceQuota() {
  return setting("LLMOJ_AI_WORKSPACE_QUOTA", 256 * 1024 * 1024, Number.MAX_SAFE_INTEGER);
}

export function modelSettings(config: AiConfiguration) {
  const { model, type, reasoning, maxTokens, structuredOutput, responsesRecovery } = config.llm;
  return {
    version: 1,
    binding: providerBindingHash(config.llm),
    llm: { model, type, reasoning, maxTokens, structuredOutput, responsesRecovery },
    providerRetention: config.providerRetention,
    modelPolicies: config.modelPolicies,
    sourcePolicy: config.sourcePolicy,
    searchBinding: config.search?.apiKey ? searchBinding(config.search) : null
  };
}

export function workflowSettingsDigest(config: AiConfiguration) {
  return aiContractDigest({
    ...modelSettings(config),
    searchBinding: config.search ? searchBinding(config.search) : null,
    required: process.env.LLMOJ_AI_REQUIRE_VERIFIED_PROVENANCE === "1"
  });
}

function obligations(input: AiJobEntity["input"], definition: ReturnType<typeof compileAiTask>): Task["obligations"] {
  const names: Task["obligations"] = ["snapshot"];
  for (const { name } of definition.actions) {
    if (name === "solve" || name === "verify") throw new AiError("UNSUPPORTED_AI_TASK_CONTRACT");
    if (name !== "testdata") {
      names.push(name);
      continue;
    }
    names.push(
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
      input.candidatePreview ? "review" : "publication"
    );
  }
  return names;
}
export function authoringGoal(action: AiAction, data: boolean): Task["goal"] {
  if (action === "testdata") return "data";
  if (action === "tutorial") return action;
  if (data) return "complete";
  return action === "import" ? "import" : "metadata";
}

export function dataPlan(
  input: AiJobEntity["input"],
  snapshot: AiProblemSnapshot,
  config: AiConfiguration,
  policy: AiPolicy,
  action: AiAction = "testdata"
) {
  const definition = compileAiTask(action, input, config);
  if (
    (definition.testdata && (snapshot?.type || input.problemType || "Traditional") !== "Traditional") ||
    input.features?.dispatch !== 1 ||
    (!snapshot?.id && action !== "import")
  )
    throw new AiError("UNSUPPORTED_AI_TASK_CONTRACT");
  const local =
    definition.actions.length === 1 &&
    ((action === "import" && !!deterministicStatement(input)) ||
      (action === "difficulty" &&
        (snapshot?.difficulty != null || exactCodeforcesRating(snapshot?.originalProblem || "") != null)));
  definition.checkConfiguration(!local);
  if (policy.paused) throw new AiError("AI_PAUSED");
  const settings = modelSettings(config);
  const contract = batchTaskContract();
  const material = snapshot || {
    version: 1,
    markdown: input.markdown,
    image: input.image,
    nativeStatement: input.nativeStatement
  };
  const turns = Math.min(
    policy.jobRequests || Infinity,
    setting("LLMOJ_AI_AGENT_MAX_TURNS", ["all", "import"].includes(action) ? 32 : 24, 100000)
  );
  const budget = {
    version: 1,
    wallMs: setting("LLMOJ_AI_MAX_JOB_SECONDS", 2700, 604800) * 1000,
    modelTurns: turns,
    tools: setting("LLMOJ_AI_AGENT_MAX_TOOL_CALLS", 100, 100000),
    sessions: 2,
    repairs: 3,
    cpuMs: Number.MAX_SAFE_INTEGER,
    networkBytes: Number.MAX_SAFE_INTEGER,
    storedBytes: workspaceQuota(),
    artifacts: 4096,
    cases: 1000,
    outputTokens:
      turns *
      Math.max(config.llm.maxTokens || 16384, ...Object.values(config.modelPolicies || {}).map(p => p.maxTokens || 0)),
    totalTokens: policy.userDailyTokens || Number.MAX_SAFE_INTEGER,
    repeatedFailures: 2,
    costMicros: null
  };
  return {
    material,
    settings,
    task: {
      version: 1,
      ...(snapshot ? { problemId: snapshot.id } : {}),
      goal: authoringGoal(action, definition.testdata),
      contract,
      snapshot: aiContractDigest(material),
      obligations: obligations(input, definition),
      budget,
      policy: {
        version: 1,
        engine: "graph",
        features: aiContractDigest(input.features),
        modelBinding: settings.binding,
        capabilities: aiContractDigest(contract),
        capabilityExpiry: null,
        execution: defaultAiExecutionMode(),
        profiles: aiContractDigest(snapshot?.judgeInfo || {}),
        verifier: aiContractDigest([
          AI_EXECUTION_PROTOCOL_VERSION,
          AI_QUALITY_POLICY_VERSION,
          AI_RECEIPT_VERSION,
          process.env.LLMOJ_AI_VERIFICATION_POLICY || "default"
        ]),
        candidateReview: !!input.candidatePreview,
        comparisons: aiContractDigest(input.candidateSubmissionIds || []),
        corpus: aiContractDigest([input.corpusPolicy, input.allocationMode, input.count]),
        provenance: aiContractDigest([settings.sourcePolicy, definition.required]),
        promotion: promotionEnabled(),
        retentionDays: setting("LLMOJ_AI_ARTIFACT_RETENTION", 30, 3650)
      }
    } as const
  };
}

export function captureTask(
  artifacts: AiArtifactStore,
  scope: JobScope,
  input: AiJobEntity["input"],
  snapshot: AiProblemSnapshot,
  config: AiConfiguration,
  policy: AiPolicy,
  action: AiAction = "testdata"
) {
  const plan = dataPlan(input, snapshot, config, policy, action);
  const source = artifacts.stageRoot(scope, "statement", plan.material);
  const selected = artifacts.stageRoot(scope, "settings", plan.settings);
  return task.parse({
    ...plan.task,
    id: scope.jobId,
    ownerId: scope.ownerId,
    source,
    settings: selected
  });
}

export async function admittedConfiguration(artifacts: AiArtifactStore, job: AiJobEntity, config: AiConfiguration) {
  const { input } = job;
  const saved = task.parse(input.task);
  const scope = { jobId: job.id, ownerId: job.ownerId };
  const { policy } = saved;
  if (
    saved.goal !== authoringGoal(job.action, compileAiTask(job.action, input, config).testdata) ||
    saved.id !== job.id ||
    saved.ownerId !== job.ownerId ||
    (job.action === "import" ? !!saved.problemId : saved.problemId !== job.problemId) ||
    policy.engine !== "graph" ||
    aiContractDigest(policy) !== aiContractDigest(input.policy) ||
    policy.features !== aiContractDigest(input.features) ||
    policy.candidateReview !== !!input.candidatePreview ||
    policy.comparisons !== aiContractDigest(input.candidateSubmissionIds || []) ||
    policy.corpus !== aiContractDigest([input.corpusPolicy, input.allocationMode, input.count]) ||
    (!job.state?.testdataManifestId && policy.promotion !== promotionEnabled()) ||
    (input.authoring === 1 &&
      aiContractDigest(obligations(input, compileAiTask(job.action, input, config))) !==
        aiContractDigest(saved.obligations)) ||
    (!input.authoring && compileAiTask(job.action, input, config).required && !saved.obligations.includes("source"))
  )
    throw new AiError("AI_TASK_NEEDS_CONFIGURATION");
  const settings = JSON.parse((await artifacts.read(scope, saved.settings, "verifier")).bytes.toString()) as ReturnType<
    typeof modelSettings
  >;
  if (
    settings.version !== 1 ||
    settings.binding !== policy.modelBinding ||
    (settings.searchBinding !== undefined &&
      settings.searchBinding !== (config.search?.apiKey ? searchBinding(config.search) : null)) ||
    ((saved.goal !== "data" || !job.state?.testdataManifestId) &&
      providerBindingHash(config.llm) !== policy.modelBinding)
  )
    throw new AiError("RESPONSE_PROVIDER_BINDING_CHANGED");
  return {
    ...config,
    llm: { ...settings.llm, apiKey: config.llm.apiKey, baseUrl: config.llm.baseUrl },
    modelPolicies: settings.modelPolicies,
    sourcePolicy:
      policy.provenance === aiContractDigest([settings.sourcePolicy, true]) ? "required" : settings.sourcePolicy
  };
}
