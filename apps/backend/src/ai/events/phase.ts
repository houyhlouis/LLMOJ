import type { JobChange } from "./event-log";

import type { AiJobEntity } from "../ai.entity";
import type { JobView } from "../v2/views";

type Obligation = JobView["obligation"];

export function stepObligation(step: string): Obligation {
  if (step === "verification.controls") return "controls";
  if (step === "verification.coverage") return "coverage";
  if (/repair|replay|compiler-fix|target-replacement/.test(step)) return "repair";
  if (/plan|allocation|contract/.test(step)) return "plan";
  if (/compile/.test(step)) return "compile";
  if (/sample|reference-validate/.test(step)) return "samples";
  if (/small-make|make|generator/.test(step)) return "generator";
  if (/validator/.test(step)) return "validator";
  if (/checker/.test(step)) return "checker";
  if (/\bstd\b|reference|solution/.test(step)) return "solution";
  if (/oracle|alternative/.test(step)) return "oracle";
  if (/baseline-target|candidate-preflight/.test(step)) return "qualification";
  if (/challenge|target/.test(step)) return "challenge";
  if (/differential/.test(step)) return "differential";
  if (/agreement/.test(step)) return "agreement";
  if (/validate-inputs/.test(step)) return "legality";
  if (/search|adversarial|qualif|preflight/.test(step) && step.startsWith("testdata")) return "qualification";
  if (/generate|sandbox|quality-|final/.test(step)) return "final";
  if (/upload|seal/.test(step)) return "seal";
  if (/publish|activate/.test(step)) return "publication";
  if (/tutorial/.test(step)) return "tutorial";
  if (/import|corpus|snapshot/.test(step)) return "snapshot";
  if (/source|metadata|tags|difficulty|translate/.test(step)) return "metadata";
  return null;
}

export function failureBlocker(error: string): JobView["blocker"] {
  if (/INVALID_(?:MODEL_JSON|TEST_PLAN|GENERATED_CODE)|AI_TARGET_INFEASIBLE|AI_NOVEL_TARGET_REQUIRED/.test(error))
    return "review";
  if (/PERMISSION|PRIVILEGE/.test(error)) return "permission";
  if (/BUDGET|QUOTA|LIMIT|DEADLINE/.test(error)) return "budget";
  if (/ACKNOWLEDGEMENT|UNCERTAIN|DISPATCH_UNKNOWN/.test(error)) return "uncertain";
  if (/CHANGED|STALE|EXPIRED|CONFLICT/.test(error)) return "stale-input";
  if (/REVIEW_REQUIRED/.test(error)) return "review";
  if (/CONFIG|CAPABILITY|ENDPOINT|MODEL_|PAUSED|BINDING/.test(error)) return "configuration";
  if (/JUDGE|SANDBOX|EXECUTION/.test(error)) return "judge";
  if (/PROVIDER|RESPONSE/.test(error)) return "provider";
  return "ambiguity";
}

export function phaseOf(
  status: AiJobEntity["status"],
  step: string,
  error?: string
): Extract<JobChange, { kind: "phase" }> {
  const obligation = stepObligation(step);
  const result = (phase: JobView["phase"], blocker?: JobView["blocker"]): Extract<JobChange, { kind: "phase" }> => ({
    kind: "phase",
    phase,
    ...(obligation ? { obligation } : {}),
    ...(blocker ? { blocker } : {})
  });
  if (status === "queued") return { kind: "phase", phase: "admitted" };
  if (status === "failed") return result(status, failureBlocker(error || ""));
  if (status !== "running") return result(status);
  if (step?.endsWith(".queued"))
    return step.startsWith("testdata") ? result("wait-tool", "judge") : result("wait-model", "provider");
  if (/wait-model|provider/.test(step)) return result("wait-model", "provider");
  if (obligation === "repair") return result("repair");
  if (obligation === "snapshot") return result("snapshot");
  if (obligation === "publication") return result("activate");
  if (obligation === "seal") return result(step.includes("sealed") ? "sealed" : "qualify");
  if (["final", "qualification", "legality"].includes(obligation)) return result("qualify");
  if (["samples", "differential", "agreement", "controls", "coverage"].includes(obligation)) return result("verify");
  if (!obligation || obligation === "plan") return result("prepare");
  return result("develop");
}

export type Counter = Extract<JobChange, { kind: "progress" }>;
export function progressChange(
  job: AiJobEntity,
  step: string,
  reported?: { completed: number; total: number }
): Counter {
  const obligation = stepObligation(step);
  if (obligation && reported && Number.isSafeInteger(reported.completed) && reported.completed >= 0)
    return {
      kind: "progress",
      obligation,
      count: reported.completed,
      total: reported.total >= reported.completed && reported.total > 0 ? reported.total : null
    };
  const count = job.state?.caseProgress?.generated;
  if (!Number.isSafeInteger(count) || count < 0) return null;
  const planned = job.state?.caseAllocation?.count;
  return {
    kind: "progress",
    obligation: "final",
    count,
    total: Number.isSafeInteger(planned) && planned >= count ? planned : null
  };
}

/** Durable milestones are independent of noisy counter reports. Always publish a measured last sample. */
export function progressDue(previous: { at: number; change: Counter }, next: Counter, now: number) {
  if (!next) return false;
  if (!previous || previous.change.obligation !== next.obligation) return true;
  if (previous.change.count === next.count && previous.change.total === next.total) return false;
  return next.count === next.total || now - previous.at >= 1000;
}
