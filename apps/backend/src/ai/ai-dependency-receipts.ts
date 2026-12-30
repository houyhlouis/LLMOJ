import { aiContractDigest, type AiExecutionRecord } from "@libreoj/judge-protocol";

import type { AiJobEntity } from "./ai.entity";
import { jobProgram } from "./ai-replay";

type JobState = AiJobEntity["state"];
interface DependencyReceipts {
  version: 1;
  sources: Record<string, string>;
  builds: Record<string, string>;
  qualifications: Record<string, string>;
  publication?: string;
}

export function dependencyReceipts(job: AiJobEntity): DependencyReceipts | undefined {
  if (job.input?.features?.dependencyReceipts !== 1) return undefined;
  job.state.dependencies ||= { version: 1, sources: {}, builds: {}, qualifications: {} };
  const saved = job.state.dependencies;
  return saved.version === 1 && saved.sources && saved.builds && saved.qualifications ? saved : undefined;
}

/** Generated text can survive a compiler change. Admission of the executable still runs on the selected worker. */
function sourceIdentity(job: AiJobEntity, role: string, source: string) {
  const { state } = job;
  return aiContractDigest({
    version: 1,
    job: job.id,
    role,
    source,
    prompts: job.input.features.prompts,
    snapshot: state.testdataSnapshotHash,
    contract: state.workflow?.contract?.value,
    plan: state.plan,
    judging: state.judging,
    qualityPlan: state.qualityPlan,
    headers: state.protocolExtraSourceFiles
  });
}

export function recordAcceptedSource(
  job: AiJobEntity,
  role: string,
  source: string,
  profiles: string,
  execution: AiExecutionRecord
) {
  const receipts = dependencyReceipts(job);
  if (!receipts) return;
  const identity = sourceIdentity(job, role, source);
  receipts.sources[role] = identity;
  receipts.builds[role] = aiContractDigest({
    version: 1,
    identity,
    profiles,
    runtime: execution.runtime,
    contract: execution.contract,
    qualityPolicy: execution.qualityPolicy,
    receiptVersion: execution.receiptVersion
  });
}

export function plannedProgramRoles(state: JobState): string[] {
  const roles = ["make", "validator", "std"];
  if (state.plan?.needsSpj) roles.push("checker");
  if (state.interactorCode) roles.push("interactor");
  if (state.managerCode) roles.push("manager");
  if (state.graderCode) roles.push("grader");
  if (state.qualityPlan) {
    roles.push("quality-small-make", "quality-oracle", "quality-alt-0");
    state.qualityPlan.targets.forEach((_: unknown, index: number) => roles.push(`quality-challenge-${index}`));
  }
  return roles;
}

export function validSourceReceipt(job: AiJobEntity, role: string) {
  const code = jobProgram(job.state, role);
  return !!code && job.state.dependencies?.sources?.[role] === sourceIdentity(job, role, code);
}

export function verifiedIndependentSources(job: AiJobEntity): boolean {
  const receipts = job.state.dependencies as DependencyReceipts | undefined;
  return (
    job.input?.features?.dependencyReceipts === 1 &&
    !!job.state.testdataSnapshotHash &&
    receipts?.version === 1 &&
    !!receipts.sources &&
    !!receipts.builds &&
    !!receipts.qualifications &&
    !!job.state.qualityPlan?.targets?.length &&
    plannedProgramRoles(job.state).every(role => {
      if (role === "std") return true;
      return validSourceReceipt(job, role);
    })
  );
}

export function clearDependentEvidence(state: JobState, discardSources: boolean) {
  const previous = state.dependencies as DependencyReceipts;
  if (previous?.version !== 1) return;
  const sources = { ...previous.sources };
  const builds = { ...previous.builds };
  delete sources.std;
  delete builds.std;
  state.dependencies = {
    version: 1,
    sources: discardSources ? {} : sources,
    builds: discardSources ? {} : builds,
    qualifications: {}
  };
  if (state.workflow) state.workflow = { ...state.workflow, candidates: [], compiled: {}, receipts: undefined };
}
