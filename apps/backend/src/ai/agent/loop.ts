import { aiContractDigest, type DevelopmentPredicate } from "@libreoj/judge-protocol";

import {
  type Source,
  type Fault,
  type Check,
  type Proposal,
  type Evidence,
  type Port,
  type Scope,
  type Outcome,
  names
} from "./contract";
import { RepairRouter, regressionPlans, timing } from "./repair";

import { AiError } from "../ai.types";
import { AI_REPAIR_LIMITS } from "../ai-repair";
import { covered, interrupted } from "../tools/development-evidence";
import { check } from "../v2/schema";
import type { Ref } from "../v2/contracts";
import { EMPTY_HEAD } from "../operation/job-lock";

type Observation = { plan: Check; result: Evidence; retry?: number };
type Finding = Fault | Outcome | null;
const review = (reason: Extract<Outcome, { verdict: "review" }>["reason"], failure?: Ref): Outcome => ({
  verdict: "review",
  reason,
  failure
});
function failed({ plan, result }: Observation): Finding {
  const { report, ref } = result;
  if (report.status === "ok") return null;
  if (report.status === "limit") throw new AiError("AI_BUDGET_EXCEEDED");
  if (report.status === "unstable") return review("unstable", ref);
  if (report.status !== "failed" || !report.failure || report.truncated) return review("inconclusive", ref);
  const { verdict } = report.failure;
  if (
    plan.kind === "differential_test" &&
    ["time", "memory", "runtime", "mismatch"].includes(verdict) &&
    report.failure.expected === undefined
  )
    return review("inconclusive", ref);
  const basis =
    verdict === "compile"
      ? "compile"
      : plan.kind === "run_samples" || plan.kind === "validate_cases"
        ? "sample"
        : "generated";
  let source = plan.subject;
  if (verdict === "compile") source = plan.sources.find(f => names[f.role] === result.failedBuild);
  if (verdict === "invalid" || verdict === "generator")
    source = plan.sources.find(f =>
      basis === "sample" ? f.role === "validator" : f.role === "small-generator" || f.role === "generator"
    );
  if (verdict === "oracle") source = plan.sources.find(f => f.role === "oracle");
  if (!source) return review("attribution", ref);
  return { phase: plan.phase, source, evidence: result, verdict, basis };
}

export class Development {
  private head = EMPTY_HEAD;
  private readonly router: RepairRouter;
  private readonly history = new Map<string, Observation>();
  private readonly regressions: Fault[] = [];
  private readonly samples = new Set<string>();
  private readonly timingSamples = new Set<number>();
  private solver: Proposal;
  private independent: Proposal;
  private candidate: Source;
  private differential: Evidence;
  private retries = 0;

  constructor(
    readonly scope: Scope,
    private readonly port: Port
  ) {
    this.router = new RepairRouter(scope.repairs, scope.equivalent);
  }
  private async observe(plan: Check): Promise<Observation> {
    await this.port.active();
    const key = aiContractDigest([plan, this.scope.profile]);
    if (!this.history.has(key)) {
      const result = await this.port.test(this.head, plan);
      await this.port.active();
      this.history.set(key, { plan, result });
    }
    const observation = this.history.get(key);
    if (interrupted(observation.result.report, observation.result.compiler)) {
      // A later repair can depend on this same build. Follow the original recovery attempt.
      observation.retry ??= ++this.retries;
      if (observation.retry > AI_REPAIR_LIMITS.infrastructure) throw new AiError("SANDBOX_UNAVAILABLE");
      return await this.observe({ ...plan, retry: observation.retry });
    }
    return observation;
  }
  private async admission(sources: Source[]): Promise<Finding> {
    return failed(
      await this.observe({ phase: "admission", kind: "compile", subject: sources[0], sources, cases: [], count: 1 })
    );
  }
  private async sample(subject: Source): Promise<Finding> {
    if (!this.scope.samples.length) return null;
    const validate = subject.role === "validator";
    const cases = this.scope.samples.map(item => (validate ? { input: item.input } : item));
    if (subject.role === "solution") for (const index of this.timingSamples) cases.push(cases[index], cases[index]);
    const observation = await this.observe({
      phase: "preflight",
      kind: validate ? "validate_cases" : "run_samples",
      subject,
      sources: [subject],
      cases,
      count: cases.length
    });
    const fault = failed(observation);
    if (!fault) this.samples.add(subject.ref.id);
    return fault;
  }
  private helpers() {
    return this.independent.files.filter(f => ["validator", "small-generator", "oracle"].includes(f.role));
  }
  private async checkIndependent(): Promise<Finding> {
    const helpers = this.helpers();
    const oracle = helpers.find(f => f.role === "oracle");
    const validator = helpers.find(f => f.role === "validator");
    if (oracle.ref.digest === this.candidate.ref.digest) return review("similar");
    const issue = (await this.admission(helpers)) || (await this.sample(oracle)) || (await this.sample(validator));
    if (issue) return issue;
    const plans = regressionPlans(this.regressions, this.candidate, helpers, this.scope.profile);
    for (const plan of plans) {
      // eslint-disable-next-line no-await-in-loop -- Do not launch more regressions after a failure.
      const fault = failed(await this.observe(plan));
      if (fault) return fault;
    }
    const batch = await this.observe({
      phase: "final",
      kind: "differential_test",
      subject: this.candidate,
      sources: [this.candidate, ...helpers],
      cases: [],
      count: this.scope.cases
    });
    const fault = failed(batch);
    if (fault) return fault;
    if (batch.result.tokenIdentity) this.differential = batch.result;
    if (!covered(batch.result.report, this.scope.cases, batch.result.tokenIdentity))
      return review("coverage", batch.result.ref);
    return null;
  }
  private async checkCandidate(): Promise<Finding> {
    const files = this.solver?.files ?? [this.candidate];
    const issue = (await this.admission(files)) || (await this.sample(this.candidate));
    if (issue || !this.scope.independent) return issue;
    if (!this.independent) {
      const proposal = await this.port.author("verifier");
      if ("review" in proposal) return review("request", proposal.review);
      this.independent = proposal;
      this.head = proposal.head;
    }
    return await this.checkIndependent();
  }

  private async corroborate(fault: Fault) {
    const oracle = this.solver?.files.find(f => f.role === "oracle");
    const blind = this.helpers().find(f => f.role === "oracle");
    if (!oracle || [this.candidate.ref.digest, blind.ref.digest].includes(oracle.ref.digest)) return false;
    const { input, expected } = fault.evidence.report.failure;
    if (expected === undefined) return false;
    const observation = await this.observe({
      phase: "replay",
      kind: "run_samples",
      subject: oracle,
      sources: [oracle],
      cases: [{ input, expected }],
      count: 1,
      witness: fault.evidence.ref
    });
    return observation.result.report.status === "ok";
  }
  private async narrow(fault: Fault) {
    if (fault.basis !== "generated" || fault.verdict !== "mismatch" || fault.phase === "replay") return fault;
    const [plan] = regressionPlans([fault], this.candidate, this.helpers(), this.scope.profile);
    if (!plan) return fault;
    const reduced = await this.observe({ ...plan, kind: "minimize_failure", count: 16 });
    const result = failed(reduced);
    if (!result || !("source" in result) || result.verdict !== "mismatch")
      return review("inconclusive", reduced.result.ref);
    const original = fault.evidence.report.failure;
    const smallest = result.evidence.report.failure;
    if (original.input !== smallest.input) this.regressions.push(fault);
    return result;
  }
  private async confirm(fault: Fault) {
    const { source, basis, verdict, evidence } = fault;
    if (basis === "sample") {
      const { index } = evidence.report.failure;
      const sample = this.scope.samples[index];
      if (!sample || sample.input !== evidence.report.failure.input) return false;
      const { result } = await this.observe({
        phase: "replay",
        kind: "replay_failure",
        subject: source,
        sources: [source],
        cases: [sample],
        count: 3,
        predicate: verdict as DevelopmentPredicate,
        witness: evidence.ref
      });
      if (result.report.status !== "failed" || result.report.failure?.verdict !== verdict) return false;
      this.timingSamples.add(index);
      return true;
    }
    const [plan] = regressionPlans([fault], source, this.helpers(), this.scope.profile);
    if (!plan) return false;
    const { result } = await this.observe(plan);
    return result.report.status === "failed" && result.report.failure?.verdict === verdict;
  }
  private async resolve(observed: Fault): Promise<Outcome | null> {
    const fault = await this.narrow(observed);
    if (!("source" in fault)) return fault;
    const { source, evidence, verdict, basis } = fault;
    if (basis === "generated" && verdict === "mismatch") fault.corroborated = await this.corroborate(fault);
    let route = this.router.route(fault);
    if (route.action === "confirm") {
      if (fault.phase !== "replay" && !(await this.confirm(fault))) return review("unstable", evidence.ref);
      fault.confirmed = true;
      route = this.router.route(fault);
    }
    if (route.action === "review") return review(route.reason, evidence.ref);
    if (route.action === "reject")
      return { verdict: basis === "compile" ? "rejected" : "counterexample", failure: evidence.ref };
    check(route.action === "patch" && source.author !== "owner");
    const patch = await this.port.repair(fault);
    if ("review" in patch) return review("request", patch.review);
    if (!this.router.accept(fault, patch.file)) return review("repeat", evidence.ref);
    const group = source.author === "solver" ? this.solver : this.independent;
    group.files = group.files.map(f => (f.ref.id === source.ref.id ? patch.file : f));
    this.head = patch.head;
    if (source.ref.id === this.candidate.ref.id) {
      this.candidate = patch.file;
      if (basis === "generated" && (timing(verdict) || verdict === "runtime" || verdict === "mismatch"))
        this.regressions.push(fault);
    }
    return null;
  }
  private async iterate(): Promise<Outcome> {
    await this.port.active();
    if (this.scope.goal === "solve") {
      const proposal = await this.port.author("solver");
      if ("review" in proposal) return review("request", proposal.review);
      this.solver = proposal;
      this.head = proposal.head;
      this.candidate = proposal.files.find(f => f.role === "solution" && f.author === "solver");
    } else {
      check(this.scope.independent && !!this.scope.existing);
      this.candidate = { role: "solution", name: "src/solution.cpp", ref: this.scope.existing, author: "owner" };
    }
    check(!!this.candidate && (this.scope.samples.length > 0 || this.scope.independent));
    for (;;) {
      // eslint-disable-next-line no-await-in-loop -- The next dependency set is determined by the last verdict.
      const issue = await this.checkCandidate();
      if (!issue) return { verdict: "passed" };
      if (!("source" in issue)) return issue;
      // eslint-disable-next-line no-await-in-loop -- One attributed source at a time.
      const stop = await this.resolve(issue);
      if (stop) return stop;
    }
  }
  async run() {
    const outcome = await this.iterate();
    await this.port.active();
    const candidate = this.candidate?.ref;
    const passed = outcome.verdict === "passed";
    const samples = this.samples.has(candidate?.id) ? this.scope.samples.length : 0;
    const independent = this.differential?.report.counts;
    const observations = [...this.history.values()];
    return {
      version: 1,
      goal: this.scope.goal,
      reading: this.scope.reading,
      outcome,
      head: this.head,
      candidate,
      accepted: passed ? candidate : null,
      assurance: !passed ? "none" : independent ? "independent-small" : "samples",
      samples,
      confirmations: observations.reduce((n, { plan, result }) => {
        const actual = result.report.counts.cases;
        if (plan.kind === "replay_failure") return n + Math.max(0, actual - 1);
        return n + (plan.kind === "run_samples" ? Math.max(0, actual - this.scope.samples.length) : 0);
      }, 0),
      differential: independent
        ? { checked: independent.cases, distinct: independent.distinct, compared: independent.comparisons }
        : null,
      explanation: this.solver?.explanation,
      complexity: this.solver?.complexity,
      explanationBasis:
        this.solver && (this.router.patches.find(p => p.before.role === "solution")?.before.ref ?? candidate),
      proposals: [this.solver, this.independent].filter(Boolean).map(p => p.proposal),
      files: [...(this.solver?.files ?? []), ...(this.independent?.files ?? [])],
      repairs: this.router.patches,
      checks: observations.map(({ plan, result }) => ({
        phase: plan.phase,
        kind: plan.kind,
        subject: result.receipt.subject,
        sources: plan.sources.map(s => s.ref),
        witness: plan.witness,
        requested: plan.count,
        report: result.ref,
        receipt: result.receipt
      }))
    };
  }
}
