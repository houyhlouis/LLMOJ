import { aiContractDigest } from "@libreoj/judge-protocol";
import type { EntityManager } from "typeorm";

import { authorInstructions } from "./author";
import { checkSource, mandatoryWork, solutionPlan } from "./policy";
import { estimateView, type EstimateModel, type Selection } from "./admission-schema";

import { aiSite } from "../configuration/site";

import type { AiProblemSnapshot } from "../ai-artifact-publisher.service";
import type { AiConfigurationService } from "../ai-configuration.service";
import { initialTurn } from "../ai-model-session";
import { batchTaskContract } from "../ai-task-contract";
import { AiError, type LlmConfiguration } from "../ai.types";
import { fitContext, taskSpecification } from "../model/context";
import { quote } from "../model/limits";
import { rejectCredential } from "../model/provider-evidence";
import { authorizeTurn } from "../model/settings";
import { definitions } from "../tools/registry";
import { EMPTY_HEAD } from "../operation/job-lock";
import { isAllowedPrivateHost, validateBaseUrl } from "../ai-provider";
import { prices } from "../observability/accounting";
import { aiEndpointRefusal, type AiEndpointPolicy } from "../../settings/ai-endpoint-policy.service";
import type { AiPolicy } from "../../settings/ai-policy.service";

export interface AdmissionPolicy {
  site: AiPolicy;
  endpoints: AiEndpointPolicy;
  administrator: boolean;
}

export function authorizeEndpoint(model: LlmConfiguration, { administrator, endpoints }: AdmissionPolicy) {
  const url = validateBaseUrl(model.baseUrl);
  const refusal = aiEndpointRefusal(endpoints, url, {
    administrator,
    serverApproved: isAllowedPrivateHost(url),
    privateDestination: false
  });
  if (refusal) throw new AiError(refusal);
}

export function workerRequirements(whole: boolean, development = true) {
  const requires: ("buildReceipts" | "compoundExecution" | "wholeProgram")[] = ["buildReceipts"];
  if (development) requires.push("compoundExecution");
  if (whole) requires.push("wholeProgram");
  return requires;
}

export async function estimateSolution(
  choice: Selection,
  snapshot: AiProblemSnapshot,
  configuration: AiConfigurationService,
  policy: AdmissionPolicy,
  manager: EntityManager
) {
  if (choice.goal === "data") throw new AiError("INVALID_AI_CONTRACT");
  const { goal, expectedOwnerId, expectedRevision, problemId } = choice;
  const source = choice.goal === "verify" ? choice.source : undefined;
  const reading = choice.goal === "solve" ? choice.reading : undefined;
  checkSource(goal, source);
  const independent = choice.independent !== false;
  const { verification } = aiSite();
  if (!["independent", "default"].includes(verification)) throw new AiError("INVALID_SITE_MODEL_POLICY");
  if (verification === "independent" && !independent) throw new AiError("AI_INDEPENDENT_REQUIRED");
  const { costMicros, ...caps } = choice.limits ?? {};
  const limits = { ...caps, ...(costMicros != null && { cost: costMicros / 1e6 }) };
  const selected = new Map<string, LlmConfiguration>();
  const plan = await solutionPlan(
    expectedOwnerId,
    snapshot,
    configuration,
    policy.site,
    { goal, independent, limits, reading },
    (model, role) => {
      authorizeEndpoint(model, policy);
      rejectCredential(reading, model.apiKey);
      selected.set(role, model);
    },
    manager
  );
  const { settings, required, features, budget } = plan;
  const subtasks = snapshot.judgeInfo.subtasks?.map(({ points }, i) => ({ id: i + 1, points, constraints: undefined }));
  const spec = taskSpecification(snapshot, {
    contract: batchTaskContract(),
    reading: settings.reading,
    ...(subtasks?.length && { subtasks })
  });
  const minimum = settings.models.length;
  if (budget.tools < 1 + mandatoryWork(snapshot.samples.length, settings).tools)
    throw new AiError("AI_BUDGET_EXCEEDED");
  if (
    Buffer.byteLength(JSON.stringify(snapshot)) +
      Buffer.byteLength(JSON.stringify(settings)) +
      Buffer.byteLength(source ?? "") +
      Buffer.byteLength(spec) >
    budget.storedBytes
  )
    throw new AiError("WORKSPACE_QUOTA");
  let firstTokens = 0;
  let firstCost = 0;
  let maximumInput = 0;
  let maximumOutput = 0;
  let price: { currency: string; date: string; maximumMicros: number } = null;
  const models = settings.models.map(({ role, policy: admitted, outputLimit }): EstimateModel => {
    const model = selected.get(role);
    const tools = definitions(role, goal, true, true);
    const turn = initialTurn(model, goal, role, spec, EMPTY_HEAD, tools, {
      policy: admitted,
      outputLimit,
      contextLimit: settings.context,
      instructions: authorInstructions(role),
      generationId: "",
      signal: new AbortController().signal
    });
    const { turn: effective, stream, retention } = authorizeTurn(model, turn, admitted, admitted, false);
    const { reasoningBudget } = effective;
    if (
      (/^\d+$/.test(reasoningBudget) && Number(reasoningBudget) > admitted.limits.reasoningTokens) ||
      (!admitted.limits.reasoningTokens && reasoningBudget && reasoningBudget !== "none")
    )
      throw new AiError("AI_BUDGET_EXCEEDED");
    const { context } = fitContext(
      { ...model, reasoning: reasoningBudget, maxTokens: outputLimit },
      effective,
      { limits: { resultBytes: 6144 } },
      undefined,
      budget.totalTokens,
      { stream, storeFalse: model.type === "chat" && retention !== "background" }
    );
    const bytes = context.requestBytes + 128;
    firstTokens += bytes + context.reservedOutput;
    const first = quote(model.type, model.model, bytes, context.reservedOutput);
    if (!first && budget.costMicros !== null) throw new AiError("AI_PRICE_UNKNOWN");
    firstCost += first?.cost ?? 0;
    // The most expensive role in each category is a conservative bound across any sequence of turns.
    const max = quote(model.type, model.model, budget.totalTokens, 0);
    maximumInput = Math.max(maximumInput, max?.cost ?? Infinity);
    maximumOutput = Math.max(maximumOutput, quote(model.type, model.model, 0, budget.outputTokens)?.cost ?? Infinity);
    const maximum = maximumInput + maximumOutput;
    if (Number.isSafeInteger(Math.ceil(maximum * 1e6)))
      price = { date: max.date, currency: max.currency, maximumMicros: Math.ceil(maximum * 1e6) };
    else price = null;
    return {
      role,
      model: model.model,
      mode: effective.mode,
      reasoning: reasoningBudget || null,
      retention: effective.mode === "native" ? retention : "none",
      outputTokens: context.reservedOutput
    };
  });
  if (firstTokens > budget.totalTokens || (budget.costMicros !== null && firstCost > budget.costMicros / 1e6))
    throw new AiError("AI_BUDGET_EXCEEDED");
  const stable = { ...settings, models: settings.models.map(m => ({ ...m, policy: { ...m.policy, startedAt: 0 } })) };
  const scopeDigest = aiContractDigest([
    1,
    choice,
    snapshot,
    verification,
    plan.policy,
    stable,
    budget,
    required,
    models,
    models.map(m => prices(`${selected.get(m.role).type}/${m.model}`))
  ]);
  const view = estimateView.parse({
    version: 1,
    goal,
    problemId,
    expectedOwnerId,
    expectedRevision,
    scopeDigest,
    engine: "hybrid",
    review: "private",
    permissions: ["site", "ai", "modify", "readEvidence"],
    obligations: required,
    samples: snapshot.samples.length,
    cases: settings.cases,
    assurance: independent ? "independent-small" : "samples",
    models,
    context: settings.context,
    retentionDays: plan.policy.retentionDays,
    execution: plan.policy.execution,
    requires: workerRequirements(!!features.wholeProgram),
    generations: {
      minimum,
      ordinary: Math.max(minimum, Math.min(budget.modelTurns, settings.models[0].policy.limits.softTurns)),
      maximum: budget.modelTurns
    },
    budget,
    price
  });
  return { view, plan, firstTokens };
}
