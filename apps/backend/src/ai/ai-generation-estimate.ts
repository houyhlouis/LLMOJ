import type { AiConfiguration } from "./ai.types";
import type { Generation } from "./ai-task-steps";
import { modelPurpose } from "./ai-model-policy";
import { purposeOfStep } from "./ai-session";

type Range = { min: number; max: number };
export type GenerationEstimate = Range & {
  ordinary: Range;
  contingent: Range;
  maximum: number;
  contingencies: { step: string; max: number }[];
};

type Step = { step: string; reason: string; purpose?: string; model?: Generation; sharedBudget?: string };

export class TaskBranch {
  readonly steps: Step[] = [];

  local(step: string, reason: string, purpose?: string) {
    this.steps.push({ step, reason, purpose });
  }

  reuse(step: string) {
    this.local(step, "reuse");
  }

  add(model: Generation, reason = "unfinished", sharedBudget?: string) {
    if (!model.generate) this.reuse(model.role);
    else this.steps.push({ step: model.role, reason, model, sharedBudget });
  }
}

function phasePurpose(step: string) {
  if (step === "testdata.contract") return "plan";
  if (/field-repair|plan-repair|challenge-repair|target-replacement|compiler-fix/.test(step)) return "repairs";
  return purposeOfStep(step);
}

/** Add sequential steps within a branch, take the largest feasible branch across alternatives. */
export function estimateBranches(branches: TaskBranch[], config?: AiConfiguration, resumptions: string[] = []) {
  const phases = new Map<string, { action: string; purpose: string; optional: boolean; model?: string }>();
  const order: string[] = [];
  const repeats = new Map<string, string>();
  const reuses = new Set<string>();
  const contingencies = new Map<string, number>();
  const ordinary = { min: Infinity, max: 0 };
  const contingent = { min: 0, max: 0 };
  let maximum = 0;
  for (const branch of branches) {
    const pending = [...resumptions];
    const extras = new Map<string, number>();
    const shared = new Map<string, number>();
    let min = 0;
    let max = 0;
    let extra = 0;
    let cursor = 0;
    for (const { step, reason, model, purpose: localPurpose, sharedBudget } of branch.steps) {
      if (reason === "reuse") {
        reuses.add(step);
        continue;
      }
      // Keep a newly discovered protocol step before its consumers in the merged preview.
      const position = order.indexOf(step);
      if (position < 0) order.splice(cursor++, 0, step);
      else cursor = Math.max(cursor, position + 1);
      const resume = model ? pending.indexOf(step) : -1;
      const recovering = resume >= 0;
      if (recovering) pending.splice(resume, 1);
      const low = model ? Math.max(0, model.min - Number(recovering)) : 0;
      const high = model ? model.max - Number(recovering) : 0;
      if (recovering) repeats.set(step, "resume_provider");
      else if (!repeats.has(step)) repeats.set(step, reason);
      if (model?.contingent && high) {
        extras.set(step, (extras.get(step) || 0) + high);
        if (sharedBudget) shared.set(sharedBudget, Math.max(shared.get(sharedBudget) || 0, high));
        else extra += high;
      } else {
        min += low;
        max += high;
      }
      const choice = config?.modelPolicies?.[modelPurpose(step)]?.model || config?.llm?.model;
      if (!phases.has(step))
        phases.set(step, {
          action: step,
          purpose: localPurpose || phasePurpose(step),
          optional: model ? !low : reason === "optional",
          ...(model && choice ? { model: choice } : {})
        });
    }
    for (const [step, count] of extras) contingencies.set(step, Math.max(contingencies.get(step) || 0, count));
    for (const count of shared.values()) extra += count;
    ordinary.min = Math.min(ordinary.min, min);
    ordinary.max = Math.max(ordinary.max, max);
    contingent.max = Math.max(contingent.max, extra);
    maximum = Math.max(maximum, max + extra);
  }
  for (const phase of phases.values())
    if (branches.some(branch => !branch.steps.some(item => item.step === phase.action && item.reason !== "reuse")))
      phase.optional = true;
  const estimate: GenerationEstimate = {
    min: ordinary.min,
    max: maximum,
    ordinary,
    contingent,
    maximum,
    contingencies: [...contingencies].map(([step, max]) => ({ step, max }))
  };
  // A replacement contingency can coexist with a complete set of reusable sources.
  // Show what the ordinary retry actually does. Keep worst-case redraws in the paid ceiling.
  const retained = new Set(
    [...reuses].filter(
      step =>
        !repeats.has(step) ||
        (["testdata.make", "testdata.challenge"].includes(step) &&
          repeats.get(step) === "optional" &&
          branches.every(branch =>
            branch.steps.every(s => s.step !== step || s.reason === "reuse" || s.model?.contingent)
          ))
    )
  );
  return {
    estimate,
    phases: order.map(step => phases.get(step)),
    repeats: order.filter(step => !retained.has(step)).map(step => ({ step, reason: repeats.get(step) })),
    reuses: [...retained].map(step => ({ step }))
  };
}
