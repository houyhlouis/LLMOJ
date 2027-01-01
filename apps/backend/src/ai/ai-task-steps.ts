import { aiContractDigest } from "@libreoj/judge-protocol";

import { plannedAdapter } from "./adapters/linked";

import type { AiJobEntity } from "./ai.entity";
import type { AiProblemSnapshot } from "./ai-artifact-publisher.service";
import { releasedHeaders } from "./ai-attachment-review";
import { deterministicStatement } from "./ai-import-extraction";
import { parseAiImportHints } from "./ai-import-hints";
import { detectImportFileIoEvidence } from "./ai-import-metadata";
import { mathematicalContext } from "./ai-model-policy";
import { PLAN_LIMITS } from "./ai-plan-definition";
import { developmentProposal } from "./ai-plan-schema";
import { authoredSource, promptSource, publicPromptHeaders } from "./ai-prompt-projection";
import { hasFloatingOutputTolerance, inlineReferenceSamples } from "./ai-reference";
import { AI_REPAIR_LIMITS, repairState } from "./ai-repair";
import { importSourceCandidates, sourceReviewBudget } from "./ai-source-search";
import type { TaskInput, TaskState } from "./ai-task-definition";
import { multipleAnswers, specialJudge } from "./ai-judge-detection";
import { configuredChecker } from "./ai-test-plan";
import { translationPlan } from "./ai-translation";
import { sha256Of, tutorialBindingsOf } from "./ai-tutorial-binding";
import { exactCodeforcesRating } from "./codeforces-calibration";

type Program =
  | "make"
  | "checker"
  | "validator"
  | "interactor"
  | "manager"
  | "grader"
  | "std"
  | "small-make"
  | "oracle"
  | "alternative"
  | "challenge";
export type GenerationRole =
  | "import.extract"
  | "import.file-io"
  | "import.field-repair"
  | "source.review"
  | "translate"
  | "tags"
  | "difficulty"
  | "tutorial"
  | "tutorial.translate"
  | "tutorial.correct"
  | `testdata.${Program | "contract" | "plan" | "quality-plan" | "plan-repair" | "challenge-repair" | "target-replacement" | "field-repair" | "compiler-fix" | "repair"}`;

export function generation<R extends GenerationRole>(role: R, min = 1, max = min, contingent = false) {
  return { role, min, max, contingent, generate: max > 0 };
}

export type Generation = ReturnType<typeof generation>;
const missing = <R extends GenerationRole>(role: R, retained: unknown) => generation(role, retained ? 0 : 1);
const conditional = <R extends GenerationRole>(role: R, max = 1) => generation(role, 0, max, true);

export function draftSteps(input: TaskInput, state: TaskState, created: boolean, traditional: boolean) {
  const markdown = input.markdown || "";
  const imageCheck =
    !created &&
    traditional &&
    input.image &&
    input.authoring !== 1 &&
    !state.importIoVerification &&
    !Object.prototype.hasOwnProperty.call(parseAiImportHints(markdown), "fileIo") &&
    detectImportFileIoEvidence(markdown).kind === "unspecified";
  return {
    extract: missing("import.extract", created || state.importStatement || deterministicStatement(input)),
    fileIo: conditional("import.file-io", imageCheck ? 1 : 0)
  };
}

export function contractInputs(job: AiJobEntity, snapshot: AiProblemSnapshot, type: string) {
  const projected = job.input?.features?.prompts === 1;
  const source = projected ? authoredSource(promptSource(snapshot), job.state.generatedTranslation) : null;
  const references = source ? publicPromptHeaders(source, releasedHeaders(job)) : releasedHeaders(job);
  const fingerprint = aiContractDigest(source ? { source, references, type } : mathematicalContext(snapshot));
  const current = job.state.workflow?.contract;
  const saved = plannedAdapter(job.input, snapshot)?.contract ?? job.state.pendingTaskContract;
  const reuse = current?.value && current.snapshot === fingerprint;
  return {
    source,
    references,
    fingerprint,
    saved,
    step: missing("testdata.contract", type === "Traditional" || saved || reuse)
  };
}

export function sourceStep(
  input: TaskInput,
  state: TaskState,
  snapshot?: AiProblemSnapshot,
  original = snapshot?.originalProblem
) {
  const origin = state.importOrigin || input.urlMaterial;
  const sourceHints = origin
    ? [origin.canonicalUrl]
    : [...(state.sourceHints || importSourceCandidates(input.markdown || "")), ...(original?.trim() ? [original] : [])];
  const options = {
    sourceHints,
    ...(origin && { onlySourceHints: true }),
    initialTrace: state.sourceSearchTrace,
    boundedReviews: input.features?.sourceReviews === 1,
    reviewBytes: input.features?.sourceReviewBytes
  };
  return { options, step: conditional("source.review", sourceReviewBudget(snapshot, options)) };
}

export function translationStep(input: TaskInput, snapshot?: AiProblemSnapshot) {
  const plan =
    snapshot &&
    translationPlan(
      snapshot.statements,
      snapshot.samples.length,
      input.translationTarget,
      input.translationMode === "review"
    );
  return { plan, step: generation("translate", plan ? 1 : 0, !snapshot || plan ? 1 : 0) };
}

export function difficultyStep(
  snapshot?: AiProblemSnapshot,
  original = snapshot?.originalProblem,
  mayDiscover = false
) {
  const rating = exactCodeforcesRating(original || "");
  const required = snapshot?.difficulty == null && rating == null;
  return { rating, step: generation("difficulty", required && !mayDiscover ? 1 : 0, Number(required)) };
}

export function tutorialStep(state: TaskState, snapshotHash?: string, factsDigest?: string) {
  if (state.tutorialCorrection) {
    const pending = tutorialBindingsOf(state).filter(
      binding => binding.sha256 !== sha256Of(String(state.stdCode).trim())
    );
    return { pending, step: generation("tutorial.correct", Number(pending.length > 0)) };
  }
  const published = state.discussionIds?.zh_CN && state.discussionIds?.en_US;
  const retained =
    state.tutorialContents &&
    (!snapshotHash || state.tutorialSnapshotHash === snapshotHash) &&
    (!factsDigest || state.tutorialFactsDigest === factsDigest);
  return { step: missing("tutorial", published || retained) };
}

export const tagStep = generation("tags");

export function protocolMode(input: TaskInput, state: TaskState, snapshot?: AiProblemSnapshot) {
  const info = snapshot?.judgeInfo;
  return (
    state.communicationMode ||
    input.communicationMode ||
    (info?.grader || info?.communicationMode === "grader" ? "grader" : "run-twice")
  );
}

export function checkerStep(state: TaskState, configured: boolean, snapshot?: AiProblemSnapshot, input?: TaskInput) {
  if (configured || state.checkerCode) return generation("testdata.checker", 0);
  const selected = input?.judgeReview?.checker;
  if (selected === "exact") return generation("testdata.checker", 0);
  const statements =
    snapshot?.statements ??
    input?.urlMaterial?.statement.localizedContents ??
    input?.nativeStatement?.localizedContents;
  const text = statements?.flatMap(s => s.contentSections?.map(c => c.text) || []).join("\n") || input?.markdown || "";
  const tolerance =
    selected === "constructive" ||
    selected === "points" ||
    selected === "tolerance" ||
    (statements && hasFloatingOutputTolerance(statements)) ||
    multipleAnswers(text) ||
    specialJudge(text);
  if (state.plan || tolerance) return generation("testdata.checker", Number(!!state.plan?.needsSpj || !!tolerance));
  return conditional("testdata.checker");
}

export function challengeSteps(state: TaskState) {
  const artifacts = state.qualityArtifacts?.version === 1 ? state.qualityArtifacts : undefined;
  const targets: { id: string }[] | undefined = state.qualityPlan?.targets;
  if (!targets)
    return [{ ...generation("testdata.challenge", PLAN_LIMITS.targets[0], PLAN_LIMITS.targets[1]), index: -1 }];
  return targets.map(target => {
    const index = artifacts?.challenges?.findIndex((item: { id: string }) => item?.id === target.id) ?? -1;
    return { ...missing("testdata.challenge", index >= 0), index };
  });
}

export function qualitySteps(state: TaskState) {
  const candidate = developmentProposal(state)?.candidate;
  const proposal = candidate !== undefined;
  const repair = state.planRepair;
  const available =
    !state.qualityPlan && ((proposal && repair?.status === "repairing" && !state.planNewMethod) || !repair?.spent);
  return {
    candidate,
    quality: missing("testdata.quality-plan", state.qualityPlan || proposal),
    fieldRepair:
      available &&
      (proposal ? generation("testdata.field-repair") : conditional("testdata.field-repair", PLAN_LIMITS.fieldRepairs))
  };
}

export function programSteps(
  state: TaskState,
  type: string,
  mode: string,
  fallback: boolean,
  snapshot?: AiProblemSnapshot,
  job?: AiJobEntity,
  input: TaskInput = job?.input
) {
  const traditional = type === "Traditional";
  const info = snapshot?.judgeInfo;
  const adapter = type === "Interaction" ? plannedAdapter(input, snapshot) : undefined;
  const builtIn = adapter?.kind === "apio-hack";
  const known = traditional && job && snapshot && configuredChecker(job, snapshot);
  const artifacts =
    traditional && state.qualityPlan && state.qualityArtifacts?.version === 1 ? state.qualityArtifacts : undefined;
  const helper = type === "Interaction" ? "interactor" : "manager";
  const retained = info?.[helper]?.filename && info[helper].language;
  const { quality, fieldRepair } = qualitySteps(state);
  return {
    plan: missing("testdata.plan", state.plan || builtIn),
    quality: traditional && quality,
    fieldRepair: traditional && fieldRepair,
    make: missing("testdata.make", builtIn || ((!traditional || state.qualityPlan) && state.makeCode)),
    checker: traditional && checkerStep(state, !!known, snapshot, input),
    validator: missing("testdata.validator", state.validatorCode || builtIn),
    helper: missing(`testdata.${helper}`, builtIn || state[`${helper}Code`] || retained),
    grader:
      type === "Communication" &&
      mode === "grader" &&
      missing("testdata.grader", state.graderCode || info?.grader?.filename),
    std:
      !state.stdCode && !state.generationFailure && fallback
        ? conditional("testdata.std")
        : missing("testdata.std", state.stdCode),
    smallMake: missing("testdata.small-make", artifacts?.smallMakeCode),
    oracle: missing("testdata.oracle", artifacts?.oracleCode),
    alternative: missing("testdata.alternative", artifacts?.alternatives?.length)
  };
}

export function referenceSamples(state: TaskState, snapshot: AiProblemSnapshot, traditional: boolean) {
  const samples = inlineReferenceSamples(snapshot.samples);
  if (traditional) return samples.length + (snapshot.judgeInfo?.hiddenSamples?.length || 0);
  return Array.isArray(state.protocolSamples)
    ? state.protocolSamples.length
    : snapshot.judgeInfo?.runSamples
      ? samples.length
      : 0;
}

export function repairRole(kind: string) {
  return kind === "compile_error" ? "testdata.compiler-fix" : "testdata.repair";
}

export function repairSteps(state: TaskState, reviewKind?: string) {
  const repairs = repairState({ ...state });
  const owner = repairs.pending && generation(repairRole(reviewKind));
  const remaining = Math.max(
    0,
    Math.min(
      AI_REPAIR_LIMITS.automatic - repairs.automatic,
      AI_REPAIR_LIMITS.total - repairs.revisions.length - Number(!!owner)
    )
  );
  // Both model policies consume the same lifetime budget.
  return {
    owner,
    remaining,
    alternatives: [conditional("testdata.repair", remaining), conditional("testdata.compiler-fix", remaining)]
  };
}

export function discardUnboundPrograms(state: TaskState) {
  // Legacy checkpoints have no proof of which statement/settings produced their cached code.
  for (const field of [
    "plan",
    "makeCode",
    "stdCode",
    "stdFileIo",
    "referenceSource",
    "interactorCode",
    "managerCode",
    "graderCode",
    "protocolExtraSourceFiles",
    "protocolPublicHeaderNames",
    "checkerCode",
    "validatorCode",
    "qualityPlan",
    "qualityArtifacts",
    "qualityValidation",
    "generated",
    "testdataPublishedSnapshotHash"
  ])
    delete state[field];
}
