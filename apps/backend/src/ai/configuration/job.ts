import type { EntityManager } from "typeorm";

import { workflowBudget, attemptSeconds } from "./budget";
import { aiSite, captureSettings, withSettings } from "./site";

import { attemptDeadline } from "../model/budget";
import { selectRoute } from "../rollout/policy";
import { engineAtAdmission, workflowSettingsDigest } from "../graph/admission";
import type { AiConfigurationService } from "../ai-configuration.service";
import type { AiAction, AiJobEntity } from "../ai.entity";
import { providerBindingHash } from "../ai-responses";
import { AiError, type AiConfiguration } from "../ai.types";
import type { AiPolicy } from "../../settings/ai-policy.service";
import type { UserEntity } from "../../user/user.entity";
import { aiEndpointRefusal, type AiEndpointPolicyService } from "../../settings/ai-endpoint-policy.service";
import { isAllowedPrivateHost, validateBaseUrl } from "../ai-provider";

export async function jobRoute(
  manager: EntityManager,
  owner: UserEntity,
  action: AiAction,
  type: string,
  data = false
) {
  const chosen = await selectRoute(manager, owner, data && type && type !== "Traditional" ? "testdata" : action, type);
  const engine = engineAtAdmission(action, chosen.work === "protocol" ? "legacy" : chosen.engine);
  return { ...chosen, engine } as const;
}

export async function newJobSettings(
  manager: EntityManager,
  owner: UserEntity,
  action: AiAction,
  type: string,
  site: AiPolicy,
  data = action === "testdata" || action === "all",
  preferences?: AiConfiguration["workflowLimits"]
) {
  return workflowBudget(
    captureSettings(await jobRoute(manager, owner, action, type, data), site),
    action,
    data,
    site,
    preferences
  );
}

// Only pre-digest jobs may carry an inline model selection.
export function admittedModel(job: AiJobEntity, current: AiConfiguration) {
  const prior = job.input?.settings?.model;
  if (!prior) return current;
  if (providerBindingHash(current.llm) !== prior.binding) throw new AiError("AI_SCOPE_CHANGED");
  return {
    ...current,
    llm: { ...current.llm, ...prior.llm },
    modelPolicies: prior.modelPolicies,
    sourcePolicy: prior.sourcePolicy
  };
}

export function runWithJob<T>(job: AiJobEntity, work: () => T) {
  return withSettings(job.input?.settings, work);
}

export async function recheckControls(
  job: AiJobEntity,
  actor: UserEntity,
  site: AiPolicy,
  endpoints: AiEndpointPolicyService,
  config: AiConfigurationService,
  manager?: EntityManager
) {
  if (site.paused) throw new AiError("AI_PAUSED");
  if (!endpoints || !manager || !config?.config) return;
  const policy = await endpoints.get(manager);
  const current = await runWithJob(job, async () => {
    const live = await config.config(actor.id, manager, true);
    if (job.input?.confirmedSettings && workflowSettingsDigest(live) !== job.input.confirmedSettings)
      throw new AiError("AI_SCOPE_CHANGED");
    return live;
  });
  const models = [current.llm];
  if ((job.action === "solve" || job.action === "verify") && config.selectModel) {
    const goal = job.action;
    const roles = goal === "verify" ? (["verifier"] as const) : (["solver", "verifier"] as const);
    const selected = await Promise.all(roles.map(role => config.selectModel(actor.id, goal, role, undefined, manager)));
    models.splice(0, 1, ...selected.map(v => v.model));
  }
  for (const model of models) {
    if (!model?.baseUrl) continue;
    const url = validateBaseUrl(model.baseUrl);
    const error = aiEndpointRefusal(policy, url, {
      administrator: !!actor.isAdmin,
      privateDestination: false,
      serverApproved: isAllowedPrivateHost(url)
    });
    if (error) throw new AiError(error);
  }
}

export function checkElapsed(job: AiJobEntity) {
  const saved = job.input?.settings;
  const seconds = attemptSeconds(job);
  if (saved && seconds != null && Date.now() - (saved.attemptAt ?? saved.admittedAt) >= seconds * 1000)
    throw new AiError("AI_BUDGET_EXCEEDED", attemptDeadline);
}

export function manifestEnabled(job: AiJobEntity) {
  return (job.input?.settings ?? aiSite()).manifest;
}
