import { aiContractDigest } from "@libreoj/judge-protocol";

import { type AiJobEntity } from "./ai.entity";
import { AiError } from "./ai.types";
import { type AiProblemSnapshot } from "./ai-artifact-publisher.service";
import { diverseDifferential } from "./ai-authoring-validation";
import { promptSource, planDomain } from "./ai-prompt-projection";
import { acceptedPlanRevision, qualityPlanSchema } from "./ai-plan-schema";
import { normalizeAiQualityPlan } from "./ai-testdata-quality";

/** Quantities are from the public runner contract. Never derive prompts from attempted inputs or validation observations. */
export const differentialDomain = [
  "Plan the small-case generator and exact oracle together. Use identical explicit bounds in smallInputStrategy and oracleMethod.",
  "Final differential testing needs at least 64 DISTINCT complete inputs across subtasks, separate from development and the installed data.",
  "Allow hundreds of distinct inputs per nontrivial subtask where legal. Count the available input files, not permutations, solutions, or states explored by the solver.",
  "If brute force would restrict the generator to a tiny subset, design a second independent exact solver for a broader range, using a recurrence, memoization or symmetry as appropriate.",
  "You may keep literal enumeration for the very smallest cases. Specify the switch and bound the worst case PER FILE by 5 seconds and 512 MiB.",
  "Vary any legal parameters and combinations, including the composition of multi-case files. Never invent inputs for a truly finite subtask."
].join(" ");

export const differentialDraw = [
  "Ensure the first 64 positive case indices yield distinct legal files whenever possible. Use a nonrepeating enumeration of valid configurations or a broad pool with fresh draws.",
  "On EVERY nonzero redraw, including minimum and boundary indices, use the seeded testlib randomness to sample across the broad oracle-safe domain.",
  "Do not limit redraws to the same exact size, singleton, short cycle or narrow family if other legal small inputs exist.",
  "Support large positive indices too. Vary the semantic values, never just whitespace."
].join(" ");

export function differentialBasis(state: AiJobEntity["state"]) {
  return aiContractDigest([state.testdataSnapshotHash, state.plan, state.qualityPlan]);
}

export function differentialRequest(job: AiJobEntity, snapshot: AiProblemSnapshot) {
  const { state } = job;
  const revision = state.differentialPlan;
  if (
    !diverseDifferential(job) ||
    job.input.engine !== "legacy" ||
    revision?.status !== "pending" ||
    state.protectedBaseline ||
    revision.basis !== differentialBasis(state)
  )
    throw new AiError("INVALID_RETRY_MODE");
  const { oracleMethod, smallInputStrategy } = qualityPlanSchema(state.plan.subtasks).properties;
  const schema = {
    type: "object",
    additionalProperties: false,
    required: ["oracleMethod", "smallInputStrategy"],
    properties: { oracleMethod, smallInputStrategy }
  };
  const prompt = [
    "Independently design only the exact oracle and the small-input domain of this test-data plan. All challenge obligations and full-size programs stay fixed.",
    differentialDomain,
    differentialDraw,
    `Required JSON schema: ${JSON.stringify(schema)}`,
    `Problem: ${JSON.stringify(promptSource(snapshot))}`,
    `Domain: ${JSON.stringify(planDomain(state.plan, "quality"))}`
  ].join("\n");
  return { prompt, output: { name: "differential_plan", schema } };
}

/** A reply cannot change scores, targets or the full-size solution methods. */
export function acceptDifferential(job: AiJobEntity, value: unknown) {
  const { state } = job;
  const revision = state.differentialPlan;
  if (
    revision?.status !== "pending" ||
    state.protectedBaseline ||
    revision.basis !== differentialBasis(state) ||
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).length !== 2 ||
    !("smallInputStrategy" in value) ||
    !("oracleMethod" in value) ||
    !Object.prototype.hasOwnProperty.call(value, "smallInputStrategy") ||
    !Object.prototype.hasOwnProperty.call(value, "oracleMethod")
  )
    throw new AiError("INVALID_AI_QUALITY_PLAN");
  const plan = normalizeAiQualityPlan(
    { ...state.qualityPlan, smallInputStrategy: value.smallInputStrategy, oracleMethod: value.oracleMethod },
    state.plan.subtasks
  );
  state.qualityPlan = plan;
  if (state.planRepair) state.planRepair.acceptedRevision = acceptedPlanRevision(plan);
  revision.status = "accepted";
}
