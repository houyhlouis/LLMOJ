import { aiContractDigest, type DevelopmentPredicate } from "@libreoj/judge-protocol";

import { names, type Fault, type Source, type Check, type ReviewReason } from "./contract";

import { AI_REPAIR_LIMITS, routeAiFailure, type AiRoutedFailure } from "../ai-repair";
import { interrupted } from "../tools/development-evidence";

type Route = { action: "review"; reason: ReviewReason } | { action: "patch" | "confirm" | "reject" };
const kinds: Record<Fault["verdict"], AiRoutedFailure["kind"]> = {
  compile: "compile_error",
  invalid: "validator_rejection",
  generator: "runtime_error",
  time: "time_limit",
  memory: "memory_limit",
  runtime: "runtime_error",
  mismatch: "solver_disagreement",
  oracle: "runtime_error"
};

export function evidenceKey(fault: Fault) {
  const {
    verdict,
    source,
    basis,
    evidence: { report }
  } = fault;
  const { failure } = report;
  return aiContractDigest([
    source.author,
    source.role,
    verdict,
    basis,
    failure.input,
    failure.expected,
    verdict === "compile" ? failure.diagnostic?.replace(/\d+:\d+:/g, "") : null
  ]);
}

export const timing = (p: Fault["verdict"]) => p === "time" || p === "memory";

/** A changed phase or a fresh attempt UUID is not new evidence. */
export class RepairRouter {
  private readonly errors = new Map<string, number>();
  private readonly rejected = new Set<string>();
  readonly patches: { before: Source; after: Source; failure: Fault["evidence"]["ref"] }[] = [];
  constructor(
    private readonly rounds: number,
    private readonly equivalent: number
  ) {}

  route(fault: Fault): Route {
    const { source, phase, evidence, verdict, basis } = fault;
    if (evidence.report.status === "unstable") return { action: "review", reason: "unstable" };
    if (
      evidence.report.status !== "failed" ||
      !evidence.report.failure ||
      evidence.report.truncated ||
      interrupted(evidence.report, evidence.compiler)
    )
      return { action: "review", reason: "inconclusive" };
    const role = names[source.role];
    const decision = routeAiFailure(
      {
        kind: kinds[verdict],
        execution: evidence.compiler,
        phase,
        role,
        ...(verdict === "mismatch" && { expectedBasis: basis === "sample" ? "official_sample" : "candidate_oracle" })
      },
      { tutorialReference: false, customChecker: false, aiWritten: () => source.author !== "owner" }
    );
    if (verdict === "oracle" || (verdict === "mismatch" && basis === "generated" && !fault.corroborated))
      return { action: "review", reason: "attribution" };
    if (timing(verdict) && !fault.confirmed) return { action: "confirm" };
    if (source.author === "owner") return { action: "reject" };
    const generatedRejection =
      verdict === "invalid" && basis === "generated" && ["generator", "small-generator"].includes(source.role);
    if (!(
      generatedRejection ||
      (fault.corroborated && verdict === "mismatch") ||
      (decision.action === "repair" && decision.role === role)
    ))
      return { action: "review", reason: "attribution" };
    const key = evidenceKey(fault);
    const times = this.errors.get(key) ?? 0;
    if (this.rejected.has(source.ref.digest) || times >= Math.min(1, this.equivalent))
      return { action: "review", reason: "repeat" };
    if (this.patches.length >= Math.min(this.rounds, AI_REPAIR_LIMITS.automatic))
      return { action: "review", reason: "limit" };
    this.errors.set(key, times + 1);
    this.rejected.add(source.ref.digest);
    return { action: "patch" };
  }
  accept(fault: Fault, after: Source) {
    const before = fault.source;
    if (
      before.author !== after.author ||
      before.role !== after.role ||
      before.name !== after.name ||
      before.ref.id === after.ref.id ||
      this.rejected.has(after.ref.digest)
    )
      return false;
    this.patches.push({ before, after, failure: fault.evidence.ref });
    return true;
  }
}

export function regressionKey(fault: Fault, subject: Source, profile: string) {
  return aiContractDigest([evidenceKey(fault), subject.ref, fault.verdict, profile]);
}

/** Plan each exact regression once even if the targeted witness also appears in retained history. */
export function regressionPlans(faults: Fault[], subject: Source, helpers: Source[], profile: string) {
  const unique = new Map<string, Check>();
  for (const fault of faults) {
    const { verdict, basis, evidence } = fault;
    if (
      basis !== "generated" ||
      !["time", "memory", "runtime", "mismatch"].includes(verdict) ||
      subject.role !== fault.source.role ||
      subject.author !== fault.source.author
    )
      continue;
    const key = regressionKey(fault, subject, profile);
    if (unique.has(key)) continue;
    const { input, expected } = evidence.report.failure;
    unique.set(key, {
      phase: "replay",
      kind: "replay_failure",
      subject,
      sources: [
        subject,
        ...helpers.filter(s => s.role === "validator" || (s.role === "oracle" && verdict === "mismatch"))
      ],
      cases: [{ input, ...(expected !== undefined && { expected }) }],
      predicate: verdict as DevelopmentPredicate,
      count: timing(verdict) ? 3 : 1,
      witness: evidence.ref
    });
  }
  return [...unique.values()];
}
