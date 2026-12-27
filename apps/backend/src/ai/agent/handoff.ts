import { aiContractDigest } from "@libreoj/judge-protocol";

import { authorizeEndpoint, workerRequirements, type AdmissionPolicy } from "./estimate";
import { estimateView, type Selection } from "./admission-schema";

import { aiSite } from "../configuration/site";

import type { AiProblemSnapshot } from "../ai-artifact-publisher.service";
import { resolveAiFileIo } from "../ai-file-io";
import { aiJobFeatures } from "../ai-job-options";
import { planAttempt } from "../ai-task-plan";
import { AiError, type AiConfiguration } from "../ai.types";
import { AiJobEntity } from "../ai.entity";
import { dataPlan, workflowSettingsDigest } from "../graph/admission";
import { stableSnapshot } from "../graph/state";
import { EMPTY_HEAD } from "../operation/job-lock";

/** This is a new data candidate. A previous solution check never qualifies an official case. */
export function estimateData(
  choice: Extract<Selection, { goal: "data" }>,
  snapshot: AiProblemSnapshot,
  config: AiConfiguration,
  policy: AdmissionPolicy,
  source: Buffer
) {
  const { goal, expectedOwnerId, expectedRevision, problemId, fromSolution, count } = choice;
  if (!aiSite().manifest) throw new AiError("AI_MANIFEST_DISABLED");
  const input: AiJobEntity["input"] = {
    engine: "graph",
    confirmedSettings: workflowSettingsDigest(config),
    count,
    features: aiJobFeatures(),
    workflow: "default",
    candidatePreview: true,
    corpusPolicy: "private",
    allocationMode: "coverage"
  };
  const plan = dataPlan(input, snapshot, config, policy.site);
  authorizeEndpoint(config.llm, policy);
  const state = {
    completed: [],
    graphBase: EMPTY_HEAD,
    pinnedReference: fromSolution,
    testdataSnapshotHash: stableSnapshot(snapshot),
    stdFileIo: resolveAiFileIo(snapshot.judgeInfo) ?? null,
    referenceSource: { kind: "solution", sha256: fromSolution.digest, validated: false }
  };
  const job = Object.assign(new AiJobEntity(), {
    ownerId: expectedOwnerId,
    problemId,
    action: "testdata",
    input,
    state: { ...state, stdCode: source.toString() }
  });
  const { estimate } = planAttempt({ action: "testdata", input, job, snapshot, config });
  const { task } = plan;
  const scopeDigest = aiContractDigest([1, choice, plan, input, estimate]);
  return {
    input,
    state,
    firstTokens: 0,
    view: estimateView.parse({
      version: 1,
      goal,
      problemId,
      expectedOwnerId,
      expectedRevision,
      scopeDigest,
      engine: "graph",
      review: "candidate",
      permissions: ["site", "ai", "modify", "readEvidence", "generate", "editData"],
      obligations: task.obligations,
      samples: snapshot.samples.length,
      cases: count,
      assurance: "official-candidate",
      context: null,
      models: [
        {
          role: "data",
          model: config.llm.model,
          mode: "graph",
          reasoning: config.llm.reasoning || null,
          retention: config.providerRetention ?? null,
          outputTokens: Math.min(config.llm.maxTokens ?? 16384, task.budget.outputTokens / task.budget.modelTurns)
        }
      ],
      retentionDays: task.policy.retentionDays,
      execution: task.policy.execution,
      requires: workerRequirements(!!input.features.wholeProgram, false),
      generations: { minimum: estimate.min, ordinary: estimate.ordinary.max, maximum: estimate.maximum },
      budget: task.budget,
      price: null
    })
  };
}
