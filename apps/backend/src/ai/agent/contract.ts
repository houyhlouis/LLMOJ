import type {
  DevelopmentPlan,
  DevelopmentReport,
  DevelopmentProgram,
  DevelopmentPredicate
} from "@libreoj/judge-protocol";

import type { Ref, Receipt } from "../v2/contracts";
import type { CompilerExit } from "../tools/development-evidence";

export type Goal = "solve" | "verify";
export type Author = "solver" | "verifier";
export type Source = {
  author: Author | "owner";
  role: "solution" | "oracle" | "validator" | "small-generator" | "generator";
  name: string;
  ref: Ref;
};
export type Proposal = {
  head: string;
  files: Source[];
  proposal: Ref;
  explanation: string;
  complexity: string;
};
export const names: Record<Source["role"], DevelopmentProgram> = {
  solution: "std",
  oracle: "quality-oracle",
  "small-generator": "quality-small-make",
  generator: "make",
  validator: "validator"
};
export type Phase = "admission" | "preflight" | "final" | "replay";
export type Check = {
  phase: Phase;
  kind: "compile" | "run_samples" | "validate_cases" | "differential_test" | "minimize_failure" | "replay_failure";
  subject: Source;
  sources: Source[];
  cases: DevelopmentPlan["cases"];
  count: number;
  predicate?: DevelopmentPredicate;
  first?: number;
  witness?: Ref;
  retry?: number;
};
export type Evidence = {
  ref: Ref;
  receipt: Receipt;
  report: DevelopmentReport;
  failedBuild?: DevelopmentProgram;
  compiler?: CompilerExit;
  tokenIdentity?: boolean;
};
export type Fault = {
  phase: Phase;
  source: Source;
  evidence: Evidence;
  verdict: DevelopmentReport["failure"]["verdict"];
  basis: "compile" | "sample" | "generated";
  corroborated?: boolean;
  confirmed?: boolean;
};
export type Edit = { head: string; file: Source };
export type Answer = Proposal | { review: Ref };
export type Correction = Edit | { review: Ref };
export interface Port {
  author(role: Author): Promise<Answer>;
  repair(fault: Fault): Promise<Correction>;
  test(head: string, plan: Check): Promise<Evidence>;
  active(): Promise<void>;
}
export type ReviewReason =
  "request" | "repeat" | "limit" | "attribution" | "unstable" | "inconclusive" | "similar" | "coverage";
export type Outcome =
  | { verdict: "passed" }
  | { verdict: "counterexample" | "rejected"; failure: Ref }
  | { verdict: "review"; reason: ReviewReason; failure?: Ref };
export interface Scope {
  goal: Goal;
  reading?: string;
  samples: DevelopmentPlan["cases"];
  existing?: Ref;
  independent: boolean;
  cases: number;
  profile: string;
  repairs: number;
  equivalent: number;
}
