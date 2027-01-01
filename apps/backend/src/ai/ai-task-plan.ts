import { plannedAdapter } from "./adapters/linked";
import type { AiJobEntity } from "./ai.entity";
import { AiError, type AiConfiguration, type AiRetryFrom } from "./ai.types";
import type { AiProblemSnapshot } from "./ai-artifact-publisher.service";
import { TaskBranch, estimateBranches } from "./ai-generation-estimate";
import { deterministicStatement } from "./ai-import-extraction";
import { declaredAiProblemType, resolveAiImportType } from "./ai-import-type";
import { compileAiTask, sourceDecision, type AiTask, type TaskInput, type TaskState } from "./ai-task-definition";
import {
  type Generation,
  challengeSteps,
  contractInputs,
  difficultyStep,
  discardUnboundPrograms,
  draftSteps,
  generation,
  programSteps,
  protocolMode,
  referenceSamples,
  repairSteps,
  sourceStep,
  tagStep,
  translationStep,
  tutorialStep
} from "./ai-task-steps";
import { cleanSavedPlan } from "./ai-test-plan";
import { pendingCorrection, recoveryEnabled } from "./ai-authoring-validation";
import { retainedFieldRepair } from "./ai-plan-schema";
import type { AiStageAttempt } from "./ai-workflow-state";

type Attempt = {
  action: AiJobEntity["action"];
  pendingUrl?: boolean;
  input: TaskInput;
  config?: AiConfiguration;
  job?: AiJobEntity;
  mode?: AiRetryFrom;
  snapshot?: AiProblemSnapshot;
  snapshotHash?: string;
  factsDigest?: string;
  repairKind?: string;
  resumptions?: string[];
};

function protocols({ action, input, job, snapshot }: Attempt, state: TaskState) {
  const draft = action === "import" && !job?.problemId;
  const fixed = snapshot?.type || (!draft && state.technical?.problemType);
  const declared =
    input.problemType ||
    declaredAiProblemType(input.markdown || "") ||
    (draft && deterministicStatement(input)?.problemType);
  const type = fixed || resolveAiImportType(input.markdown || "", state.importStatement, input.problemType);
  const possible =
    draft && !declared && !state.importStatement ? ["Traditional", "Interaction", "Communication"] : [type];
  return possible.flatMap(name => {
    const unknownMode = draft && name === "Communication" && !input.communicationMode && !state.communicationMode;
    const modes = unknownMode ? ["run-twice", "grader"] : [protocolMode(input, state, snapshot)];
    return modes.map(mode => ({ type: name, mode }));
  });
}

function dataSteps(
  branch: TaskBranch,
  attempt: Attempt,
  state: TaskState,
  type: string,
  mode: string,
  tutorialFirst: boolean
) {
  const { job, snapshot } = attempt;
  if (state.testdataManifestId) {
    branch.local("testdata.publish", "finish_publication", "publication");
    return;
  }
  if (!state.testdataSnapshotHash) discardUnboundPrograms(state);
  const traditional = type === "Traditional";
  const canReuse = snapshot
    ? !!referenceSamples(state, snapshot, traditional)
    : tutorialFirst || attempt.action !== "import";
  const steps = programSteps(state, type, mode, canReuse, snapshot, job, attempt.input);
  const reason =
    attempt.mode === "regenerate"
      ? "owner_requested"
      : attempt.mode === "std"
        ? "unverified_dependencies"
        : "missing_artifact";
  const recovery = recoveryEnabled(attempt.input, state);
  if (recovery && steps.plan.generate && pendingCorrection(state, "plan-repair"))
    branch.add(generation("testdata.plan-repair"), "plan_pending");
  else {
    branch.add(steps.plan, reason);
    if (recovery && steps.plan.generate && !state.authoringRepairs?.["plan-repair"])
      branch.add(generation("testdata.plan-repair", 0, 1, true), "optional");
  }
  if (traditional && state.differentialPlan?.status === "pending")
    branch.add(generation("testdata.quality-plan"), "owner_requested");
  else if (steps.quality) branch.add(steps.quality, reason);
  if (steps.fieldRepair) branch.add(steps.fieldRepair, "plan_pending");
  const program = (step: Generation | false) => {
    if (!step) return;
    branch.add(step, attempt.mode === "std" && step.role === "testdata.std" ? "owner_requested" : reason);
    if (
      step.role !== "testdata.grader" &&
      (step.role !== "testdata.checker" ||
        step.generate ||
        state.checkerCode ||
        snapshot?.judgeInfo?.checker?.type === "custom")
    )
      branch.local(`compile.${step.role.split(".")[1]}`, "verify_runtime", "qualification");
  };
  const replacing = traditional && recovery && pendingCorrection(state, "target-replacement");
  if (replacing) branch.add(generation("testdata.target-replacement"), "plan_pending");
  program(replacing ? generation("testdata.make") : steps.make);
  program(steps.checker);
  program(steps.validator);
  if (!traditional) program(steps.helper);
  program(steps.grader);
  if (steps.std.contingent) branch.local("testdata.reference-validate", "optional", "qualification");
  program(steps.std);
  if (traditional) {
    program(steps.smallMake);
    program(steps.oracle);
    program(steps.alternative);
    const challenges = challengeSteps(state);
    const pending = recovery && pendingCorrection(state, "challenge-repair");
    for (const [index, challenge] of challenges.entries()) {
      if (replacing && replacing.targetIds.includes(state.qualityPlan.targets[index].id))
        program(generation("testdata.challenge"));
      else if (pending && pending.issue.ordinal === index + 1 && challenge.generate)
        program(generation("testdata.challenge-repair"));
      else program(challenge);
    }
    if (recovery) {
      if (!state.authoringRepairs?.["target-replacement"] && !state.protectedBaseline) {
        branch.add(generation("testdata.target-replacement", 0, 1, true), "optional");
        branch.add(generation("testdata.make", 0, 1, true), "optional");
        branch.add(generation("testdata.challenge", 0, state.qualityPlan?.targets?.length || 4, true), "optional");
      }
      if (
        !state.authoringRepairs?.["challenge-repair"] &&
        (challenges.some(s => s.generate) ||
          (!state.protectedBaseline && !state.authoringRepairs?.["target-replacement"]) ||
          replacing)
      )
        branch.add(generation("testdata.challenge-repair", 0, 1, true), "optional");
    }
    branch.local("testdata.qualify", "revalidate_witnesses", "qualification");
  }
  const repairs = repairSteps(state, attempt.repairKind);
  if (repairs.owner) {
    branch.local(state.repair.pending.role, "owner_requested", "repairs");
    branch.add(repairs.owner, "owner_requested");
  }
  branch.local(
    "testdata.validate-samples",
    attempt.mode === "validate-samples" ? "owner_requested" : "validate_inputs",
    "qualification"
  );
  branch.local("testdata.generate-data", "validate_inputs", "qualification");
  if (repairs.remaining) for (const step of repairs.alternatives) branch.add(step, "optional", "repair");
  branch.local("testdata.publish", "finish_publication", "publication");
}

function compileBranch(task: AiTask, attempt: Attempt, state: TaskState, type: string, mode: string) {
  const { input, job, snapshot } = attempt;
  const branch = new TaskBranch();
  const traditional = type === "Traditional";
  let contractChecked = false;
  let translationMayChangeContract = false;
  let mayDiscover = false;
  let tutorialFirst = false;
  for (const { name, completed, contract } of task.actions) {
    if (completed) {
      branch.reuse(name);
      continue;
    }
    if (contract && !contractChecked) {
      if (!traditional)
        branch.add(
          job && snapshot
            ? contractInputs(job, snapshot, type).step
            : generation("testdata.contract", state.pendingTaskContract || plannedAdapter(input, snapshot) ? 0 : 1)
        );
      contractChecked = true;
    } else if (contract && translationMayChangeContract && !traditional && !plannedAdapter(input, snapshot)) {
      branch.add(generation("testdata.contract", 0, 1, true), "optional");
      translationMayChangeContract = false;
    }
    switch (name) {
      case "import": {
        // A URL preview has no extraction turn, including before the read and before graph hydration on retry.
        const local = !!job?.problemId || !!attempt.pendingUrl || !!state.importOrigin;
        const { extract, fileIo } = draftSteps(input, state, local, traditional);
        branch.add(extract);
        if (input.authoring === 1 && extract.generate && !input.image && input.markdown)
          branch.add(generation("import.field-repair", 0, 1, true), "optional");
        if (!extract.generate) branch.local("import", "finish_publication");
        if (fileIo.generate) branch.add(fileIo, "optional");
        break;
      }
      case "source": {
        const decision = sourceDecision(attempt.config, snapshot?.originalProblem, task.required);
        if (decision === "existing_author_source") branch.reuse(name);
        else {
          branch.local(name, task.required ? "unfinished" : "optional");
          if (decision === "review") {
            const { step } = sourceStep(input, state, snapshot);
            branch.add(step, "optional");
            mayDiscover = !snapshot?.originalProblem?.trim();
          }
        }
        break;
      }
      case "translate": {
        const { step, plan } = translationStep(input, snapshot);
        branch.add(step);
        translationMayChangeContract =
          contractChecked && step.generate && (input.features?.prompts !== 1 || !!plan?.target || !snapshot);
        break;
      }
      case "tags":
        branch.add(tagStep);
        break;
      case "difficulty":
        branch.add(difficultyStep(snapshot, snapshot?.originalProblem, mayDiscover).step);
        break;
      case "tutorial": {
        const { step } = tutorialStep(state, attempt.snapshotHash, attempt.factsDigest);
        branch.add(step);
        if (input.authoring === 1 && step.generate && step.role === "tutorial") {
          branch.add(generation("tutorial.translate"));
          if (input.features?.tutorialRevision === 1)
            branch.add(generation("tutorial.correct", 0, 1, true), "optional");
        }
        if (!step.generate) branch.local(name, "finish_publication");
        tutorialFirst = true;
        break;
      }
      case "testdata":
        dataSteps(branch, attempt, state, type, mode, tutorialFirst);
        break;
      case "solve":
      case "verify":
        throw new AiError("INVALID_AI_ACTION");
      default: {
        const invalid: never = name;
        throw new AiError("INVALID_AI_ACTION", invalid);
      }
    }
  }
  return branch;
}

/** Recovery keeps a paid operation. A retry after a rejected or expired response starts a new one. */
function resumedSteps(job?: AiJobEntity) {
  if (!job) return [];
  const { workflow } = job.state;
  const roles: string[] = [];
  for (const [role, budget] of Object.entries(job.state.authoringRepairs || {}))
    if (budget?.status === "pending" && budget.generationId) roles.push(`testdata.${role}`);
  if (retainedFieldRepair(job.state)) roles.push("testdata.field-repair");
  if (job.error?.startsWith("RESPONSE_RECOVERY_INTERRUPTED")) {
    const stages: AiStageAttempt[] = workflow?.stages || [];
    const failed = stages
      .slice()
      .reverse()
      .find(stage => stage.generationId && stage.status !== "completed");
    const step = failed?.stage || job.step || job.action;
    const role = step === "import" ? "import.extract" : step.startsWith("source") ? "source.review" : step;
    if (!roles.includes(role)) roles.push(role);
  }
  return roles;
}

export function planAttempt(attempt: Attempt) {
  const { action, input, job, config } = attempt;
  const state = job?.state || {};
  const task = compileAiTask(action, input, config, state);
  cleanSavedPlan(state);
  const branches = protocols(attempt, state).map(({ type, mode }) =>
    compileBranch(task, attempt, { ...state }, type, mode)
  );
  const work = estimateBranches(branches, config, attempt.resumptions || resumedSteps(job));
  if (config)
    task.checkConfiguration(work.estimate.maximum > 0 || work.repeats.some(step => step.reason === "resume_provider"));
  return { task, ...work };
}
