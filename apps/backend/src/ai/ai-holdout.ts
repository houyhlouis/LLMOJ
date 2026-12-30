import { createHash } from "crypto";

import { aiContractDigest, AiCorpusCase, AiHoldoutExclusion, validHoldoutExclusion } from "@libreoj/judge-protocol";
import { EntityManager, In } from "typeorm";

import { AiJobEntity } from "./ai.entity";
import { AiError } from "./ai.types";
import type { EvidenceRequest } from "./ai-evidence-policy";
import { evidenceOrigin } from "./ai-evidence-policy";
import { AiObservationEntity } from "./ai-observation.entity";
import { AiManifestFileEntity, AiTestdataManifestEntity } from "./ai-testdata-manifest.entity";
import { clearDependentEvidence } from "./ai-dependency-receipts";
import type { AiWorkflowState } from "./ai-workflow-state";

export type DevelopmentPurpose = "debug_generator" | "debug_solution" | "debug_checker";

interface Retirement {
  observationId: string;
  input: string;
  subtask: number;
  purpose: DevelopmentPurpose;
  actor: number;
  retiredAt: string;
  replacement?: { input: string; manifestId: string; operation: string };
}
const denied = () => new AiError("EVIDENCE_UNAVAILABLE");
const ledger = (job: AiJobEntity): Retirement[] => job.state?.retirements || [];

export function retiredObservation(job: AiJobEntity, id: string) {
  return ledger(job).some(entry => entry.observationId === id);
}

function invalidate(job: AiJobEntity) {
  const { state } = job;
  clearDependentEvidence(state, true);
  if (state.dataset) {
    state.datasetRevision = (state.datasetRevision || 1) + 1;
    delete state.dataset;
  }
  for (const key of [
    "generated",
    "qualityValidation",
    "caseProgress",
    "technical",
    "sharedQualificationOffset",
    "testdataPublishedSnapshotHash",
    "testdataManifestId",
    "referenceRetryRevision"
  ])
    delete state[key];
  const workflow = state.workflow as AiWorkflowState | undefined;
  if (workflow) {
    workflow.candidates = [];
    workflow.corpus = workflow.corpus.filter(item => item.class !== "sealed_final");
    delete workflow.receipts;
    workflow.regressions = workflow.regressions.filter(item => !retiredObservation(job, item.observationId));
    for (const regression of workflow.regressions) regression.replay = "pending";
  }
  for (const revision of state.repair?.revisions || []) {
    delete revision.test;
    delete revision.result;
  }
}

/** Called under the problem and job locks. Refuse a case that might already support a live installation. */
export async function retireHoldout(
  manager: EntityManager,
  job: AiJobEntity,
  row: AiObservationEntity,
  actor: number,
  purpose: DevelopmentPurpose
) {
  if (
    !["debug_generator", "debug_solution", "debug_checker"].includes(purpose) ||
    job.status !== "failed" ||
    row.jobId !== job.id ||
    row.expiresAt <= new Date() ||
    row.observation.caseOrigin !== "protected_holdout" ||
    evidenceOrigin(row.observation) !== "protected_holdout"
  )
    throw denied();
  const input = row.observation.artifacts.find(a => a.role === "input");
  const { subtask } = row.observation;
  if (
    !input?.stored ||
    input.size !== input.originalSize ||
    !/^[a-f0-9]{64}$/.test(input.sha256) ||
    !Number.isSafeInteger(subtask) ||
    subtask < 1
  )
    throw denied();
  const previous = ledger(job).find(item => item.input === input.sha256);
  if (previous) {
    if (previous.observationId !== row.id || previous.purpose !== purpose || previous.actor !== actor) throw denied();
    return false;
  }
  if (
    job.state.testdataManifestId ||
    job.state.generated ||
    ledger(job).length >= 1024 ||
    (await manager.existsBy(AiJobEntity, { problemId: job.problemId, status: In(["queued", "running"]) })) ||
    (await manager.existsBy(AiTestdataManifestEntity, {
      problemId: job.problemId,
      state: In(["staging", "sealed", "pending", "approved"])
    }))
  )
    throw denied();
  job.state.retirements = [
    ...ledger(job),
    {
      observationId: row.id,
      input: input.sha256,
      subtask,
      actor,
      purpose,
      retiredAt: new Date().toISOString()
    }
  ];
  invalidate(job);
  return true;
}

/** The problem lock excludes retirement while a generation job is active. Keep exclusions across new jobs. */
export async function loadExclusions(manager: EntityManager, job: AiJobEntity) {
  const entries: { retired?: string | Retirement[]; legacy?: string | string[] }[] = await manager.query(
    `SELECT JSON_EXTRACT(state, '$.retirements') AS retired,
       CASE WHEN JSON_LENGTH(state,'$.repair.revisions') >
          COALESCE(JSON_LENGTH(JSON_EXTRACT(state,'$.repair.revisions[*].caseOrigin')),0)
       THEN JSON_EXTRACT(state,'$.repair.revisions[*].observationId') END AS legacy
     FROM ai_job WHERE problemId=? AND
       (JSON_EXTRACT(state, '$.retirements') IS NOT NULL OR JSON_LENGTH(state, '$.repair.revisions')>0)`,
    [job.problemId]
  );
  const hashes = new Set<string>(job.state.holdoutExclusion?.retired || []);
  for (const item of ledger(job)) hashes.add(item.input);
  const legacy = new Set<string>();
  for (const entry of entries) {
    const items: Retirement[] = typeof entry.retired === "string" ? JSON.parse(entry.retired) : entry.retired;
    for (const item of items || []) hashes.add(item.input);
    const ids: string[] = typeof entry.legacy === "string" ? JSON.parse(entry.legacy) : entry.legacy;
    for (const id of ids || []) legacy.add(id);
  }
  // Earlier workers could include generated input in repairs. Exclude every retained, identifiable
  // exposure even after evidence expires. No legacy observation is upgraded to development access.
  if (legacy.size) {
    const rows = await manager.findBy(AiObservationEntity, { id: In([...legacy]) });
    for (const { observation } of rows) {
      if (observation.caseOrigin || evidenceOrigin(observation) !== "protected_holdout") continue;
      const input = observation.artifacts.find(a => a.role === "input");
      if (input && input.size === input.originalSize) hashes.add(input.sha256);
    }
  }
  if (!hashes.size) return;
  const policy: AiHoldoutExclusion = { version: 1, retired: [...hashes].sort() };
  if (!validHoldoutExclusion(policy)) throw denied();
  if (aiContractDigest(job.state.holdoutExclusion || null) !== aiContractDigest(policy)) invalidate(job);
  job.state.holdoutExclusion = policy;
}

export function exclusionRequest(job: AiJobEntity): AiHoldoutExclusion | undefined {
  const policy = job.state?.holdoutExclusion;
  if (!policy && !ledger(job).length) return undefined;
  if (!validHoldoutExclusion(policy) || ledger(job).some(item => !policy.retired.includes(item.input))) throw denied();
  return policy;
}

export function confirmExclusion(policy: AiHoldoutExclusion, operation: string, proof: unknown) {
  if (policy && (!operation || proof !== aiContractDigest({ policy, operation }))) throw denied();
}

/** Match distinct independently verified inputs to retired cases before staging any files. */
export function replacementReceipt(
  job: AiJobEntity,
  corpus: AiCorpusCase[],
  operation: string,
  proof: unknown,
  request?: EvidenceRequest
) {
  const policy = exclusionRequest(job);
  if (!policy) return undefined;
  confirmExclusion(policy, operation, proof);
  const used = new Set(policy.retired);
  if (corpus.some(item => used.has(item.input.sha256))) throw denied();
  for (const sample of [...(request?.samples || []), ...(request?.protocolSamples || [])])
    used.add(createHash("sha256").update(sample.input).digest("hex"));
  for (const pair of request?.sampleFiles || []) {
    const hash = request.sampleSnapshot?.hashes[pair.inputFile];
    if (!hash) throw denied();
    used.add(hash);
  }
  const seen = new Set<string>();
  for (const item of corpus) {
    if (seen.has(item.input.sha256)) used.add(item.input.sha256);
    seen.add(item.input.sha256);
  }
  const replacements = ledger(job).map(item => {
    const next = corpus.find(
      c =>
        c.caseOrigin === "protected_holdout" &&
        c.subtask === item.subtask &&
        /^[a-f0-9]{64}$/.test(c.input.sha256) &&
        !used.has(c.input.sha256)
    );
    if (!next) throw denied();
    used.add(next.input.sha256);
    return { ...item, replacement: { input: next.input.sha256, operation } };
  });
  return (manifestId: string) => {
    if (replacements.length)
      job.state.retirements = replacements.map(item => ({
        ...item,
        replacement: { ...item.replacement, manifestId }
      }));
  };
}

/** Only trusted internal development can consume a retired input, after its successor is sealed and committed. */
export async function developmentCase(
  manager: EntityManager,
  job: AiJobEntity,
  row: AiObservationEntity,
  actor: number,
  purpose: DevelopmentPurpose
) {
  const retired = ledger(job).find(item => item.observationId === row.id);
  const replacement = retired?.replacement;
  const artifact = row.observation.artifacts.find(a => a.role === "input");
  if (
    !replacement ||
    row.jobId !== job.id ||
    retired.actor !== actor ||
    retired.purpose !== purpose ||
    !artifact?.stored ||
    artifact.sha256 !== retired.input ||
    artifact.size !== artifact.originalSize ||
    row.expiresAt <= new Date() ||
    job.status !== "completed" ||
    replacement.manifestId !== job.state.testdataManifestId ||
    exclusionRequest(job).retired.includes(replacement.input) ||
    !(await manager.existsBy(AiTestdataManifestEntity, {
      id: replacement.manifestId,
      jobId: job.id,
      problemId: job.problemId,
      state: In(["pending", "approved"])
    })) ||
    !(await manager.existsBy(AiManifestFileEntity, { manifestId: replacement.manifestId, sha256: replacement.input }))
  )
    throw denied();
  return {
    size: artifact.size,
    identity: aiContractDigest([retired, artifact]),
    verify(bytes: Buffer) {
      if (bytes.length !== artifact.size || createHash("sha256").update(bytes).digest("hex") !== retired.input)
        throw denied();
      return { caseOrigin: "development" as const, purpose, input: bytes };
    }
  };
}
