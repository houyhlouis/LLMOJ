import { aiContractDigest } from "@libreoj/judge-protocol";
import type { EntityManager } from "typeorm";

import { artifact, controlDigest, reviewedControls, standalone, type GoalChoice } from "./goals-schema";
import { publicDomains } from "./examples";
import { authorPrompt, proposalOptions, writer, type Part } from "./prompt";

import { verificationPolicy } from "./policy";

import { initialTurn } from "../ai-model-session";
import { fitContext, taskSpecification } from "../model/context";
import { definitions } from "../tools/registry";

import { estimateView, type EstimateModel } from "../agent/admission-schema";
import type { FileService } from "../../file/file.service";
import { quote, siteMaximum, effectiveLimits, siteBudgets } from "../model/limits";
import { AiArtifactStore } from "../artifact/artifact-store";
import { authorizeEndpoint, type AdmissionPolicy } from "../agent/estimate";
import type { AiProblemSnapshot } from "../ai-artifact-publisher.service";
import type { AiConfigurationService } from "../ai-configuration.service";
import { aiJobFeatures } from "../ai-job-options";
import { aiRunProfiles } from "../ai-run-profiles";
import { configuredChecker } from "../ai-test-plan";
import { publicationBase } from "../ai-testdata-plan";
import { AiJobEntity } from "../ai.entity";
import { AiError, type AiConfiguration, type LlmConfiguration } from "../ai.types";
import { SOURCE_MODEL_LIMIT } from "../ai-source-search";

import { dataPlan, verificationSteps, workflowSettingsDigest } from "../graph/admission";
import { aiSite } from "../configuration/site";
import { siteLimits } from "../configuration/budget";
import { stricterRetention } from "../model/retention";
import { stableSnapshot } from "../graph/state";
import { authorizeTurn, type ModelPolicy } from "../model/settings";
import { EMPTY_HEAD } from "../operation/job-lock";
import { task, type JobScope } from "../v2/contracts";
import { ProblemFileEntity, ProblemFileType } from "../../problem/problem-file.entity";
import { ProblemActiveDataEntity } from "../../problem/problem-active-data.entity";
import type { ProblemEntity } from "../../problem/problem.entity";

/** Source discovery uses graph metadata calls, not an author session.
 * Its reviews share the job token ceilings. Searches reserve two credits each. */
export function reviewEstimate(
  required: boolean,
  config: AiConfiguration,
  policy: AdmissionPolicy,
  limits: ReturnType<typeof siteLimits>,
  descriptions: EstimateModel[],
  providers: LlmConfiguration[]
) {
  if (!required) return { turns: 0, searches: 0 };
  const model = { ...config.llm, ...config.modelPolicies?.metadata };
  authorizeEndpoint(model, policy);
  if (!model.apiKey || !model.model) throw new AiError("LLM_NOT_CONFIGURED");
  providers.push(model);
  descriptions.unshift({
    role: "source",
    model: model.model,
    outputTokens: Math.min(model.maxTokens ?? 16384, limits.tokens, limits.outputTokens),
    mode: "graph",
    reasoning: model.reasoning || null,
    retention: null
  });
  const searches = quote("", "", 0, 0, 2 * 8)?.cost ?? null;
  return { turns: SOURCE_MODEL_LIMIT, searches };
}

export interface Selected {
  name: "solution" | "oracle" | "alternative" | "validator" | "checker";
  policy: ModelPolicy;
  mode: "action" | "native";
  outputLimit: number;
}
export interface GoalSettings {
  version: 1;
  parallel?: true;
  split?: true;
  choice: GoalChoice;
  models: Selected[];
  subtasks: number;
  context: number;
  baseline: string;
  active: { id: number; digest: string; generation: string } | null;
  helper: { validator?: string; checker?: string };
  revision: string;
  original?: {
    id: string;
    revision: number;
    source: string;
    role: string;
    failure: string;
    exclusion?: import("@libreoj/judge-protocol").AiHoldoutExclusion;
  };
}
const required = ["buildReceipts", "semanticControls"] as const;
export function requirements(
  official: boolean,
  whole: boolean,
  meanings = false,
  smallSearch = false,
  batches = false
) {
  return [
    ...required,
    ...(meanings ? (["targetMeanings"] as const) : []),
    ...(official && smallSearch ? (["smallGeneratorSearch"] as const) : []),
    ...(official && smallSearch && batches ? (["searchBatches"] as const) : []),
    ...(official
      ? ([
          "verifiedTargets",
          "datasetSeeds",
          "verificationReceipts",
          "protectedSamples",
          "sharedQualification",
          "filteredQualification",
          "selfEvalProbe",
          "holdoutExclusion"
        ] as const)
      : []),
    ...(whole ? (["wholeProgram"] as const) : [])
  ];
}
export function admittedRequirements(input: AiJobEntity["input"]) {
  return requirements(
    input.candidatePreview,
    !!input.features?.wholeProgram,
    !!input.verification?.targetMeanings,
    !!input.features?.smallGeneratorSearch,
    !!input.features?.searchBatches
  );
}
export function policyFor(s: GoalChoice) {
  return verificationPolicy(s.goal, "Traditional", {
    review: !standalone(s),
    restoring: s.restoring,
    ...(s.repair && { artifact: s.repair.artifact })
  });
}
export async function activePin(manager: EntityManager, problemId: number) {
  const row = await manager.findOneBy(ProblemActiveDataEntity, { problemId });
  return row ? { id: row.versionId, digest: row.digest, generation: String(row.generation) } : null;
}
export async function checkActive(manager: EntityManager, job: AiJobEntity) {
  if (
    job.input.verification &&
    aiContractDigest(await activePin(manager, job.problemId)) !== aiContractDigest(job.input.verification.active)
  )
    throw new AiError("PROBLEM_CHANGED_DURING_AI");
}

export function repairsFor(job: AiJobEntity) {
  const failure = job.state.verificationFailure;
  if (
    job.status !== "failed" ||
    !failure ||
    !job.state.verificationInputs ||
    !job.input.verification ||
    job.state.graphRetired ||
    job.input.verification.helper[failure.role] ||
    !failure.source ||
    !failure.file ||
    !failure.owner ||
    (failure.kind === "controls"
      ? failure.file !== failure.role || failure.owner !== failure.role
      : failure.owner !== "solution" || failure.file !== { generator: "make", solution: "std" }[failure.role]) ||
    !(
      (failure.kind === "controls" && ["validator", "checker"].includes(failure.role) && !job.input.candidatePreview) ||
      (failure.kind === "compile" && ["generator", "solution"].includes(failure.role) && job.input.candidatePreview)
    )
  )
    return [];
  return [failure.role as "validator" | "checker" | "solution" | "generator"];
}
async function repairSource(
  m: EntityManager,
  s: GoalChoice,
  baseline: string,
  storage: FileService,
  reads?: Map<string, Buffer>
) {
  const from = s.repair;
  const old = await m.findOneBy(AiJobEntity, { id: from.id, ownerId: s.expectedOwnerId, problemId: s.problemId });
  const settings = old?.input?.verification;
  const failure = old?.state?.verificationFailure;
  if (
    !settings ||
    old.revision !== from.revision ||
    old.status !== "failed" ||
    settings.baseline !== baseline ||
    !repairsFor(old).includes(from.artifact) ||
    from.artifact !== failure?.role ||
    !failure?.source ||
    !["controls", "compile"].includes(failure.kind) ||
    settings.helper[from.artifact]
  )
    throw new AiError("STALE_REVISION");
  const store = new AiArtifactStore(m.connection, storage, old.input.task.budget.storedBytes);
  const scope = { jobId: old.id, ownerId: old.ownerId };
  const handle = old.input.task.settings;
  if (!reads)
    return {
      read: async () => new Map([[handle.id, (await store.read(scope, handle, "verifier")).bytes]])
    };
  const prepared = reads.get(handle.id);
  if (!prepared) throw new AiError("STALE_REVISION");
  const { bytes } = await store.read(scope, handle, "verifier", m, prepared);
  const original: GoalChoice = JSON.parse(bytes.toString()).verification.choice;
  if (controlDigest(original) !== settings.controlDigest || original.expectedRevision !== s.expectedRevision)
    throw new AiError("STALE_REVISION");
  return {
    controls: original.controls,
    restoring: original.goal === "repair" ? original.restoring : original.goal,
    candidateSubmissionIds: old.input.candidateSubmissionIds,
    active: settings.active,
    count: old.input.count,
    exclusion: old.state.holdoutExclusion,
    id: old.id,
    revision: old.revision,
    source: String(failure.source),
    role: from.artifact,
    failure: String(failure.kind)
  };
}

export async function prepareGoal(
  manager: EntityManager,
  s: GoalChoice,
  snapshot: AiProblemSnapshot,
  problem: ProblemEntity,
  configuration: AiConfigurationService,
  policy: AdmissionPolicy,
  storage: FileService,
  reads?: Map<string, Buffer>
) {
  const { problemId, expectedOwnerId: owner, expectedRevision, goal } = s;
  const { judgeInfo: info } = snapshot;
  const official = !standalone(s);
  if (
    snapshot.type !== "Traditional" ||
    Object.keys(info.extraSourceFiles || {}).length ||
    (info.subtasks?.length && s.controls?.some(c => c.subtask > info.subtasks.length))
  )
    throw new AiError("UNSUPPORTED_AI_TASK_CONTRACT");
  if (!aiSite().manifest && official) throw new AiError("AI_MANIFEST_DISABLED");
  const features = aiJobFeatures();
  if (
    !features.dispatch ||
    !features.buildReceipts ||
    (official && (!features.verificationReceipts || !features.datasetSeeds || !features.sharedQualification))
  )
    throw new AiError("AI_TASK_NEEDS_CONFIGURATION");
  const files = await manager.findBy(ProblemFileEntity, { problemId });
  const baseline = publicationBase(snapshot, files, problem);
  const recovered = s.repair ? await repairSource(manager, s, baseline, storage, reads) : null;
  if (recovered && "read" in recovered) return { read: recovered.read } as const;
  const existing = info.subtasks?.reduce((n, g) => n + (g.testcases?.length ?? 0), 0) ?? 0;
  if (goal === "strengthen" && existing > 1000) throw new AiError("INVALID_TEST_COUNT");
  const count =
    recovered?.count ??
    s.count ??
    (goal === "strengthen" ? Math.min(1000, Math.max(5, existing + 4 * (info.subtasks?.length || 1))) : 20);
  s = {
    ...s,
    ...(recovered && {
      controls: recovered.controls,
      restoring: recovered.restoring,
      candidateSubmissionIds: recovered.candidateSubmissionIds
    }),
    ...(!standalone(s) && { count })
  };
  const input: AiJobEntity["input"] = {
    engine: "graph",
    features,
    count,
    workflow: "default",
    corpusPolicy: "private",
    allocationMode: "coverage",
    candidatePreview: official,
    ...(s.candidateSubmissionIds && { candidateSubmissionIds: s.candidateSubmissionIds })
  };
  const configured = configuredChecker(
    Object.assign(new AiJobEntity(), { action: "testdata", input, state: {} }),
    snapshot
  );
  const active = await activePin(manager, problemId);
  if (recovered && (!recovered.restoring || aiContractDigest(recovered.active) !== aiContractDigest(active)))
    throw new AiError("STALE_REVISION");
  const named = (filename: string) =>
    files.find(f => f.type === ProblemFileType.TestData && f.filename === filename)?.uuid;
  const helper: GoalSettings["helper"] = {};
  const validator = named(info.selfEval?.validatorFile || "validator.cpp");
  if (validator) helper.validator = validator;
  if (configured?.type === "custom") helper.checker = named(configured.filename);
  if ((configured?.type === "custom" && !helper.checker) || (info.selfEval?.validatorFile && !validator))
    throw new AiError("AI_PROTOCOL_HELPER_MISSING");
  if (
    (goal === "strengthen" || s.restoring === "strengthen") &&
    (!info.subtasks?.length || !info.subtasks.some(t => t.testcases?.length))
  )
    throw new AiError("NO_TESTDATA");
  const existingHelper = !!helper[artifact(s)];
  const original = recovered
    ? {
        id: recovered.id,
        revision: recovered.revision,
        role: recovered.role,
        source: recovered.source,
        exclusion: recovered.exclusion,
        failure: recovered.failure
      }
    : undefined;
  const { config: raw, settings } = await configuration.modelSettings(owner, manager);
  const config = {
    ...raw,
    workflowLimits: settings.preferences.budgets,
    providerRetention: stricterRetention(settings.preferences.retention ?? "background")
  };
  input.confirmedSettings = workflowSettingsDigest(config);
  const plan = dataPlan(input, snapshot, config, policy.site);
  const check = policyFor(s);
  reviewedControls(s, configured?.type, configured?.type === "floats" ? configured.precision : undefined);
  aiRunProfiles(
    problem.type,
    info,
    {
      timeLimitMs: info.timeLimit || 1000,
      memoryLimitMiB: info.memoryLimit || 256,
      needsSpj: artifact(s) === "checker" || configured?.type === "custom"
    },
    null,
    !!features.wholeProgram
  );
  const startedAt = Date.now();
  const subtasks = info.subtasks?.length || 0;
  const needClaims = !subtasks || s.controls?.length !== subtasks;
  const domains = publicDomains(snapshot, subtasks);
  // Only a configured count proves coverage at admission. Open the
  // classifier session only if the actual proposals leave questions.
  const missingLabels =
    !subtasks ||
    Array.from({ length: subtasks }, (_, i) => i + 1).some(
      id =>
        !s.controls?.some(row => row.subtask === id) &&
        (!domains.has(id) || !!helper.checker || artifact(s) === "checker")
    );
  const needsLabels = official && !original && missingLabels;
  const roles: Selected["name"][] = original
    ? [official ? "solution" : (artifact(s) as "validator" | "checker")]
    : official
      ? ["solution", "oracle", "alternative"]
      : [
          ...(existingHelper && !needClaims ? [] : [artifact(s) as "validator" | "checker"]),
          ...(needClaims ? ["oracle" as const] : []),
          ...(needClaims && missingLabels ? ["alternative" as const] : [])
        ];
  // Full package authoring needs three independent contexts. Keep every data ceiling, including explicit session caps.
  const data = effectiveLimits("data", settings.preferences.budgets?.data || {});
  const cap = Math.min(siteBudgets().data?.sessions ?? 3, settings.preferences.budgets?.data?.sessions ?? 3);
  const third = official || roles.length > 2;
  const ceilings = { ...data, sessions: third ? cap : data.sessions };
  const models: Selected[] = [];
  const descriptions: EstimateModel[] = [];
  const providers = [];
  for (const name of roles) {
    const role = name === "solution" ? "solver" : name === "alternative" || name === "oracle" ? "verifier" : name;
    const {
      policy: bound,
      model,
      outputLimit
      // eslint-disable-next-line no-await-in-loop -- Reuse the locked settings reader.
    } = await configuration.selectModel(owner, third ? "complete" : "data", role, { limits: ceilings }, manager);
    authorizeEndpoint(model, policy);
    if (!model.apiKey || !model.model) throw new AiError("LLM_NOT_CONFIGURED");
    bound.startedAt = startedAt;
    if (bound.proof) bound.proof = { ...bound.proof, endpoint: "" };
    models.push({ name, policy: bound, outputLimit, mode: "action" });
    providers.push(model);
  }
  let minimum = roles.length + Number(needsLabels);
  const { budget } = plan.task;
  const limits = siteLimits(third ? "complete" : "data", policy.site, ceilings, ...models.map(m => m.policy.limits));
  budget.modelTurns = Math.min(budget.modelTurns, limits.turns);
  budget.sessions = limits.sessions;
  budget.tools = Math.min(budget.tools, limits.toolCalls);
  budget.totalTokens = Math.min(budget.totalTokens, limits.tokens);
  budget.outputTokens = budget.modelTurns * limits.outputTokens;
  budget.wallMs = Math.min(budget.wallMs, limits.wallSeconds * 1000);
  budget.costMicros = limits.cost == null ? null : Math.floor(limits.cost * 1e6);
  if (budget.sessions < roles.length || budget.tools < minimum || budget.modelTurns < minimum || !budget.wallMs)
    throw new AiError("AI_BUDGET_EXCEEDED");
  const meanings = official && (configured?.type === "custom" || configured?.type === "floats");
  const requires = requirements(
    official,
    !!features.wholeProgram,
    meanings,
    !!features.smallGeneratorSearch,
    !!features.searchBatches
  );
  const revision = aiContractDigest([snapshot, baseline, active, s, check.digest, original || null]);
  const context = Math.min(49152, siteMaximum("LLMOJ_AI_AGENT_MAX_CONTEXT"));
  if (!context) throw new AiError("AI_BUDGET_EXCEEDED");
  const spec = taskSpecification(snapshot, {
    contract: plan.task.contract,
    ...(subtasks && {
      subtasks: info.subtasks.map((g, i) => ({ id: i + 1, points: g.points, constraints: undefined }))
    })
  });
  // Tiny statements and tight budgets keep the combined drafts. Separate
  // programs still use the original three author identities and limits.
  const prose = snapshot.statements.reduce(
    (n, statement) => n + statement.contentSections.reduce((m, c) => m + Buffer.byteLength(c.text || ""), 0),
    0
  );
  const split =
    official &&
    !original &&
    prose >= 128 &&
    Math.min(budget.modelTurns, budget.tools, policy.site.userDailyRequests || Infinity) >= minimum + 2 &&
    budget.totalTokens >= (minimum + 2) * (limits.outputTokens + Buffer.byteLength(spec) + 4096);
  const parts: Part[] = split ? [...roles, "generator", "targets"] : roles;
  if (split) minimum += 2;
  const prompt = {
    helper,
    models,
    subtasks,
    choice: s,
    parallel: true as const,
    ...(split && { split: true as const })
  };
  let firstTokens = 0;
  let firstCost = 0;
  for (const name of parts) {
    const index = models.findIndex(m => m.name === writer(name));
    const selected = models[index];
    const model = providers[index];
    const { policy: bound, outputLimit } = selected;
    const tools = definitions(bound.role, goal, true, true).filter(t =>
      ["submit_artifacts", "request_review"].includes(t.name)
    );
    const only = original && ({ generator: "make", solution: "std" }[original.role] ?? original.role);
    const initial = initialTurn(model, goal, bound.role, spec, EMPTY_HEAD, tools, {
      policy: bound,
      outputLimit,
      contextLimit: context,
      generationId: "",
      signal: new AbortController().signal,
      instructions: authorPrompt(name, prompt, only),
      proposal: proposalOptions(name, prompt, only)
    });
    const { turn, stream, retention } = authorizeTurn(model, initial, bound, bound, false);
    const fitted = fitContext(
      { ...model, reasoning: turn.reasoningBudget, maxTokens: outputLimit },
      turn,
      { limits: { resultBytes: 6144 } },
      undefined,
      budget.totalTokens,
      { stream, storeFalse: model.type === "chat" && retention !== "background" }
    ).context;
    selected.mode = turn.mode;
    if (name !== "generator" && name !== "targets")
      descriptions.push({
        role: name,
        model: model.model,
        outputTokens: fitted.reservedOutput,
        mode: turn.mode,
        reasoning: turn.reasoningBudget || null,
        retention: turn.mode === "native" ? retention : "none"
      });
    if (needsLabels && name === "alternative") {
      // The examples do not yet exist. Reserve the same-sized envelope as
      // the independent full solution. Actual labels are fitted again.
      firstTokens += fitted.requestBytes + 128 + fitted.reservedOutput;
      firstCost += quote(model.type, model.model, fitted.requestBytes + 128, fitted.reservedOutput)?.cost ?? 0;
    }
    firstTokens += fitted.requestBytes + 128 + fitted.reservedOutput;
    firstCost += quote(model.type, model.model, fitted.requestBytes + 128, fitted.reservedOutput)?.cost ?? 0;
  }
  if (budget.costMicros != null && firstCost > budget.costMicros / 1e6) throw new AiError("AI_BUDGET_EXCEEDED");
  const privateSettings: GoalSettings = {
    version: 1,
    choice: s,
    parallel: true,
    ...(split && { split: true as const }),
    models,
    subtasks,
    context,
    baseline,
    active,
    helper,
    revision,
    ...(original && { original })
  };
  input.verification = {
    goal,
    ...(meanings && { targetMeanings: 1 as const }),
    baseline,
    active,
    helper,
    controlDigest: controlDigest(s),
    ...(s.repair && { repairedFrom: s.repair })
  };
  const policySnapshot = { ...plan.task.policy, engine: "hybrid" as const, verifier: check.digest };
  const definition = {
    ...plan.task,
    goal,
    expectedRevision,
    obligations: verificationSteps(plan.task.obligations, check.steps),
    policy: policySnapshot,
    budget
  };
  const review = reviewEstimate(
    definition.obligations.includes("source"),
    config,
    policy,
    limits,
    descriptions,
    providers
  );
  let price = null;
  if (providers.length) {
    const rates = providers.map(model => [
      quote(model.type, model.model, budget.totalTokens, 0),
      quote(model.type, model.model, 0, budget.outputTokens)
    ]);
    if (review.searches !== null && rates.every(([rate, output]) => rate && output)) {
      const maximumMicros = Math.ceil(
        1e6 * (Math.max(...rates.map(r => r[0].cost)) + Math.max(...rates.map(r => r[1].cost)) + review.searches)
      );
      if (Number.isSafeInteger(maximumMicros))
        price = { currency: rates[0][0].currency, date: rates[0][0].date, maximumMicros };
    }
    if (!price && budget.costMicros != null) throw new AiError("AI_PRICE_UNKNOWN");
  }
  const scopeDigest = aiContractDigest([
    revision,
    input,
    definition,
    context,
    price,
    descriptions,
    plan.settings,
    models.map(m => ({ ...m.policy, startedAt: 0 })),
    requires,
    helper,
    { parallel: true, minimum, ...(split && { split: true }) }
  ]);

  if (firstTokens > budget.totalTokens) throw new AiError("AI_BUDGET_EXCEEDED");
  return {
    workflowBudget: { task: third ? "complete" : "data", limits } as const,
    officialPlan: definition,
    settings: { ...plan.settings, verification: privateSettings },
    input,
    firstTokens,
    view: estimateView.parse({
      version: 1,
      goal,
      problemId,
      expectedOwnerId: owner,
      expectedRevision,
      scopeDigest,
      engine: "hybrid",
      price,
      context,
      assurance: official ? "official-candidate" : "controls",
      review: official ? "candidate" : "private",
      permissions: ["site", "ai", "modify", "readEvidence", "generate", "editData"],
      obligations: definition.obligations,
      cases: official ? input.count : 0,
      samples: snapshot.samples.length,
      models: descriptions,
      execution: policySnapshot.execution,
      retentionDays: policySnapshot.retentionDays,
      requires,
      baseline: goal === "strengthen" || s.restoring === "strengthen" ? baseline : null,
      existingHelper,
      reviewedSubtasks: (s.controls ?? []).map(c => c.subtask),
      generations: {
        minimum,
        ordinary: minimum,
        maximum: Math.min(budget.modelTurns, minimum + (minimum ? budget.repairs : 0) + review.turns)
      },
      budget
    })
  };
}
export function saveGoal(
  store: AiArtifactStore,
  scope: JobScope,
  snapshot: AiProblemSnapshot,
  plan: Exclude<Awaited<ReturnType<typeof prepareGoal>>, { read: unknown }>
) {
  const source = store.stageRoot(scope, "statement", snapshot);
  const settings = store.stageRoot(scope, "settings", plan.settings);
  const { input } = plan;
  input.task = task.parse({ ...plan.officialPlan, id: scope.jobId, ownerId: scope.ownerId, source, settings });
  input.policy = input.task.policy;
  const state = {
    completed: [],
    ...(plan.settings.verification.original?.exclusion && {
      holdoutExclusion: plan.settings.verification.original.exclusion
    }),
    graphBase: EMPTY_HEAD,
    testdataSnapshotHash: stableSnapshot(snapshot)
  };
  return { input, state };
}
