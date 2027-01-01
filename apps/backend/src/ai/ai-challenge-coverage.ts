import { createHash } from "crypto";

import { type AiCheck, aiContractDigest } from "@libreoj/judge-protocol";

import type { AiJobEntity } from "./ai.entity";
import { AiError } from "./ai.types";
import { recoveryEnabled } from "./ai-authoring-validation";

type Candidate = { id: string; kind: string; subtasks: number[] };
type Summary = { ordinal: number; group: number; passed: number; wrong: number; resource: number; runtime: number };
type State = AiJobEntity["state"];
const digest = (code: string) => createHash("sha256").update(code).digest("hex");

// Summarize only receipts that passed the same coverage checks used for admission.
// The runner restores plan ordinals even for a batch containing a single repaired target.
export function qualificationCounts(checks: AiCheck[], candidates: Candidate[], indexes: number[]) {
  const groups = new Map<string, number>();
  const results = new Map<string, Summary>();
  for (const check of checks)
    if (check.phase === "differential" && check.role === "validator" && check.outcome === "pass" && !check.basis)
      groups.set(check.input, Number(check.args[0]));
  const counted = new Set<string>();
  for (const check of checks) {
    if (
      check.phase !== "differential" ||
      !(check.basis === "candidate_oracle" || (!check.basis && ["RE", "TLE", "MLE"].includes(check.outcome)))
    )
      continue;
    const found = check.role.match(/^quality-challenge-(\d+)$/);
    if (!found) continue;
    const slot = indexes.indexOf(Number(found[1]));
    const group = groups.get(check.input);
    if (!candidates[slot]?.subtasks.includes(group) || !Number.isSafeInteger(indexes[slot])) continue;
    const ordinal = indexes[slot] + 1;
    const key = `${ordinal}:${group}`;
    const evidence = `${key}:${check.input}`;
    if (counted.has(evidence)) continue;
    counted.add(evidence);
    const row = results.get(key) || { ordinal, group, passed: 0, wrong: 0, resource: 0, runtime: 0 };
    if (check.outcome === "pass") row.passed++;
    else if (check.outcome === "WA") row.wrong++;
    else if (check.outcome === "RE") row.runtime++;
    else if (check.outcome === "TLE" || check.outcome === "MLE") row.resource++;
    else continue;
    results.set(key, row);
  }
  return [...results.values()].sort((a, b) => a.ordinal - b.ordinal || a.group - b.group);
}

export function rememberQualification(
  state: State,
  checks: AiCheck[] | undefined,
  candidates: Candidate[],
  indexes: number[]
) {
  if (!checks?.length) return;
  const summary = qualificationCounts(checks, candidates, indexes);
  if (!summary.length) return;
  const before: Summary[] = state.challengeCoverage || [];
  const zero = summary.filter(row => !row.passed);
  const signature = aiContractDigest(zero);
  if (zero.length && state.lastZeroPass === signature) state.repeatedZeroPass = true;
  state.lastZeroPass = zero.length ? signature : undefined;
  state.challengeCoverage = [...before.filter(row => !indexes.includes(row.ordinal - 1)), ...summary];
}

export function pairingIndex(job: AiJobEntity): number | undefined {
  const { state, input } = job;
  if (
    job.status !== "failed" ||
    !recoveryEnabled(input, state) ||
    !state.dataset ||
    state.pairRevision ||
    state.protectedBaseline ||
    state.generated ||
    state.testdataManifestId ||
    !state.testdataSnapshotHash ||
    !state.plan ||
    !state.qualityPlan ||
    !job.error?.startsWith("TESTDATA_QUALITY_GATE_FAILED")
  )
    return undefined;
  const review = state.repair?.review;
  const blocked = state.workflow?.blocking;
  const role =
    review?.kind === "invalid_challenge"
      ? review.role
      : blocked?.kind === "qualification_failed" && blocked.failureKind === "invalid_challenge"
        ? blocked.role
        : undefined;
  const match = role?.match(/^quality-challenge-([0-3])$/);
  if (!match) return undefined;
  const index = Number(match[1]);
  const target = state.qualityPlan.targets[index];
  const artifacts = state.qualityArtifacts;
  if (
    target?.kind !== "wrong" ||
    artifacts?.challenges?.[index]?.id !== target.id ||
    !(artifacts.smallMakeCode || state.graphLinks?.["src.quality-small-make"]) ||
    !(artifacts.oracleCode || state.graphLinks?.["src.quality-oracle"])
  )
    return undefined;
  const zero = state.challengeCoverage?.some((row: Summary) => row.ordinal === index + 1 && !row.passed);
  // Old jobs recorded only the missing-pass review. Never use a baseline or a different class of failure.
  if (zero || (review?.reason === "UNCHANGED" && review.kind === "invalid_challenge")) return index;
  return undefined;
}

// One paired revision, previewed as two ordinary programs. The oracle, alternative,
// accepted reference, public examples, targets and full-size generator are immutable.
export function revisePair(job: AiJobEntity, state: State, index: number) {
  const roles = ["quality-small-make", `quality-challenge-${index}`];
  const artifacts = structuredClone(state.qualityArtifacts);
  const oldSources = [artifacts.smallMakeCode, artifacts.challenges[index].code];
  const previous: Record<string, string> = {};
  if (job.input.engine === "graph") {
    state.graphLinks = { ...state.graphLinks };
    state.graphTurnRevisions = { ...state.graphTurnRevisions };
  }
  state.dependencies = structuredClone(state.dependencies);
  state.workflow = structuredClone(state.workflow);
  for (const [slot, role] of roles.entries()) {
    previous[role] = oldSources[slot] ? digest(oldSources[slot]) : state.graphLinks[`src.${role}`]?.ref.digest;
    if (!previous[role]) throw new AiError("INVALID_RETRY_MODE");
    if (job.input.engine === "graph") {
      state.graphTurnRevisions[role] = state.graphLinks[`turn.${role}`]?.ref.id ?? job.revision;
      for (const prefix of ["turn", "src", "build"]) delete state.graphLinks[`${prefix}.${role}`];
    }
    if (state.dependencies?.version === 1) {
      delete state.dependencies.sources[role];
      delete state.dependencies.builds[role];
      state.dependencies.qualifications = {};
      delete state.dependencies.publication;
    }
    if (state.workflow?.compiled) delete state.workflow.compiled[role];
  }
  delete artifacts.smallMakeCode;
  delete artifacts.challenges[index];
  state.qualityArtifacts = artifacts;
  state.pairRevision = { index, previous };
  if (state.workflow) {
    state.workflow.candidates = [];
    delete state.workflow.receipts;
    delete state.workflow.blocking;
  }
  for (const field of [
    "qualityValidation",
    "caseProgress",
    "qualificationReceipts",
    "sharedQualificationOffset",
    "generationFailure",
    "challengeCoverage",
    "lastZeroPass",
    "repeatedZeroPass"
  ])
    delete state[field];
  return state;
}

export function requireNewPairSource(state: State, role: string, source: string) {
  if (state.pairRevision?.previous?.[role] === digest(source)) throw new AiError("AI_UNCHANGED_PATCH");
}

export const variedBatches =
  "Include ordinary passing files as well as separate discriminating files for every applicable subtask. In multi-query files a single fixed counterexample defeats the whole file. Never inject the same distinguishing query into every file. Generate entire neutral files of diverse, easy valid queries even for fixed large batch sizes. Keep other files for boundary, adversarial and mixed cases.";
export const revisedProbe =
  "Design a fresh implementation of this same target. Its natural defect must be selective. It must pass complete ordinary files in EVERY targeted group, including large multi-query batches, without recognizing particular inputs. Keep independent discriminating files meaningful.";
