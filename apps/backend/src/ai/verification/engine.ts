import { createHash } from "crypto";

import {
  aiContractDigest,
  needsSelfEvalProbe,
  parseAiCorpus,
  validVerificationPolicy,
  type AiDataset,
  type AiFiniteDomain,
  type AiHoldoutExclusion,
  type AiSampleSnapshot,
  type AiVerificationPolicy
} from "@libreoj/judge-protocol";
import type { EntityManager } from "typeorm";

import { assessSelection } from "./assessment";
import { authoredSources, authorship, type Origin } from "./authorship";
import {
  controlParent,
  evaluateFixtures,
  recheckControls,
  readControls,
  type ControlEvidence,
  type ControlScope
} from "./controls";
import { checkDefects, inspectPackage, type Defect, type PackageReview } from "./coverage";

import { confirmedAttempt, unproven } from "./evidence";
import type { Fixture } from "./fixtures";
import {
  verificationPolicy,
  type Obligation,
  type PolicyOptions,
  type VerificationGoal,
  type VerificationPolicy
} from "./policy";
import { verifiedRegression, type Regression } from "./regression";
import type { selectionRows, Selection } from "./selection";

import { assessProtocol, type ProtocolDecision } from "../protocol/assessment";

import { verificationContext } from "../ai-check-receipts";
import type { AiQualityRequest } from "../ai-testdata-quality";
import { AiError } from "../ai.types";
import type { NodeRunner, Use } from "../graph/runner";

type Position = { subtask: number; seed: number };
export interface FinalRequest extends Omit<ControlScope, "revision" | "policy"> {
  operation?: "generate";
  problemType: "Traditional";
  buildReceipts: { version: 1 };
  makeCode: string;
  stdCode: string;
  dataset: AiDataset;
  verification: AiVerificationPolicy;
  quality: AiQualityRequest;
  cases: Position[];
  boundaryCases: (Position & { family: string })[];
  samples?: { input: string; output: string }[];
  sampleFiles?: { inputFile: string; outputFile: string }[];
  sampleSnapshot?: AiSampleSnapshot;
  holdoutExclusion?: AiHoldoutExclusion;
}
export interface FinalResult extends Omit<Parameters<typeof confirmedAttempt>[2], "validation"> {
  validation: {
    quality: Selection;
    profiles: string;
    inputsPassed: number;
    sampleInputsPassed: number;
    samplesPassed: number;
    boundaryDigest: string;
    boundariesPassed: number;
    exhaustive?: unknown;
    selfEvalProfiles?: string;
  };
}
export interface Plan {
  goal: Extract<VerificationGoal, "data" | "strengthen" | "complete" | "checker" | "validator" | "repair">;
  options?: PolicyOptions;
  scope: ControlScope;
  subtasks: number[];
  fixtures: Fixture[];
  corroboration?: PackageReview;
  // A repair has to pass its original regression in addition to all current controls.
  regressions?: Fixture[];
  replayKeys?: string[];
  official?: {
    assignment: string;
    targets: Defect[];
    origins: Origin[];
    challenges: Origin[];
    approvedDomains: AiFiniteDomain[];
    development: string[];
    existing?: PackageReview;
  };
}
type Outcome = "pass" | "fail" | "inconclusive";
type Findings = Partial<Record<Obligation, Outcome>>;
const denied = () => new AiError("TESTDATA_QUALITY_GATE_FAILED", "Verification obligations are incomplete");

export function policyOf(plan: Plan) {
  const policy = verificationPolicy(plan.goal, "Traditional", plan.options);
  if (
    policy.digest !== plan.scope.policy ||
    policy.official !== !!plan.official ||
    !plan.subtasks.length ||
    new Set(plan.subtasks).size !== plan.subtasks.length ||
    plan.subtasks.some(id => !Number.isInteger(id) || id < 1 || id > 1000) ||
    !plan.fixtures.length ||
    plan.fixtures.length > 16000 ||
    plan.subtasks.length > 1000 ||
    (!!plan.scope.checkerCode && !!plan.scope.checker) ||
    (plan.regressions?.length || 0) > 1000 ||
    (plan.goal === "repair" &&
      (plan.official
        ? !plan.replayKeys?.length ||
          plan.replayKeys.length > 8 ||
          new Set(plan.replayKeys).size !== plan.replayKeys.length
        : !plan.regressions?.length || plan.regressions.some(f => f.item.kind !== plan.options?.artifact)))
  )
    throw unproven();
  if (plan.official) {
    checkDefects(plan.official.targets, plan.subtasks);
    if (plan.official.development.length > 100000 || !/^[a-f0-9]{64}$/.test(plan.official.assignment)) throw unproven();
    if (
      !plan.official.targets.some(t => t.kind === "wrong") ||
      !plan.scope.validatorCode ||
      (!plan.scope.checkerCode && !plan.scope.checker) ||
      (policy.obligations.some(o => o.id === "existing") && !plan.official.existing)
    )
      throw unproven();
  }
  return policy;
}

export function officialPolicy(plan: Plan, prior: AiVerificationPolicy): AiVerificationPolicy {
  const policy = policyOf(plan);
  if (
    !policy.official ||
    !validVerificationPolicy(prior) ||
    aiContractDigest(prior.exhaustive || []) !== aiContractDigest(plan.official.approvedDomains)
  )
    throw unproven();
  const seen = new Set([...plan.official.development, ...(prior.exclude || [])]);
  for (const c of plan.corroboration?.cases || []) seen.add(c.input.sha256);
  for (const item of plan.official.existing?.cases || []) seen.add(item.input.sha256);
  for (const { item } of [...plan.fixtures, ...(plan.regressions || [])])
    seen.add(createHash("sha256").update(Buffer.from(item.input, "base64")).digest("hex"));
  const value: AiVerificationPolicy = {
    ...prior,
    official: 1,
    officialBasis: aiContractDigest(plan),
    exclude: [...seen].sort()
  };
  if (!validVerificationPolicy(value)) throw unproven();
  return value;
}

// Capture in the private plan before execution. The runner adds transport
// hints later, never a different sample set, case allocation or program.
export function assignment(request: FinalRequest) {
  return aiContractDigest({
    samples: request.samples || [],
    sampleFiles: request.sampleFiles || [],
    cases: request.cases,
    boundaryCases: request.boundaryCases,
    quality: request.quality,
    standard: request.stdCode,
    generator: request.makeCode,
    profiles: request.profiles,
    task: request.verification.task,
    dataset: request.dataset,
    retired: request.holdoutExclusion || null
  });
}
function compatible(plan: Plan, request: FinalRequest) {
  const { scope, official, subtasks } = plan;
  const { quality, verification, profiles } = request;
  const { oracle } = profiles.roles;
  if (
    !official ||
    official.assignment !== assignment(request) ||
    request.jobId !== scope.jobId ||
    request.problemType !== "Traditional" ||
    request.dataset?.version !== 1 ||
    verification?.official !== 1 ||
    aiContractDigest(verification) !== aiContractDigest(officialPolicy(plan, verification)) ||
    aiContractDigest(profiles) !== aiContractDigest(scope.profiles) ||
    request.validatorCode !== scope.validatorCode ||
    request.checkerCode !== scope.checkerCode ||
    aiContractDigest([request.checker]) !== aiContractDigest([scope.checker]) ||
    quality?.oracleDomain?.maxBytes !== 1048576 ||
    !quality.oracleDomain.method?.trim() ||
    !quality.oracleDomain.description?.trim() ||
    !oracle ||
    oracle.timeLimitMs > 5000 ||
    oracle.memoryLimitMiB > 512 ||
    !quality.alternatives.length ||
    ![profiles.roles.alternative, profiles.roles.challenge].every(
      role =>
        role &&
        role.timeLimitMs === profiles.roles.std?.timeLimitMs &&
        role.memoryLimitMiB === profiles.roles.std?.memoryLimitMiB
    ) ||
    quality.challenges.length !== official.targets.length ||
    quality.challenges.some((c, i) => {
      const target = official.targets[i];
      return (
        target.role !== `quality-challenge-${i}` ||
        target.source !== c.code ||
        target.kind !== c.kind ||
        aiContractDigest(target.subtasks) !== aiContractDigest(c.subtasks)
      );
    }) ||
    new Set(request.cases.map(c => c.subtask)).size !== subtasks.length ||
    !subtasks.every(id => request.cases.some(c => c.subtask === id)) ||
    request.cases.length > 1000 ||
    new Set(request.cases.map(c => `${c.subtask}:${c.seed}`)).size !== request.cases.length
  )
    throw unproven();
  for (const domain of official.approvedDomains) {
    const entries = request.cases.filter(c => c.subtask === domain.subtask);
    if (entries.length !== domain.inputs.length || entries.some((c, i) => c.seed !== i + 1)) throw unproven();
  }
}

async function finalEvidence(db: EntityManager, plan: Plan, request: FinalRequest, result: FinalResult) {
  compatible(plan, request);
  const { validation } = result;
  const { quality, cases } = request;
  const corpus = parseAiCorpus(result.corpus, cases.length);
  const exhaustive = plan.official.approvedDomains.map(({ subtask, inputs, proof }) => ({
    subtask,
    count: inputs.length,
    digest: aiContractDigest(inputs),
    ...(proof && { proof })
  }));
  if (aiContractDigest(validation.exhaustive || []) !== aiContractDigest(exhaustive)) throw unproven();
  const samples = (request.samples?.length || 0) + (request.sampleFiles?.length || 0);
  if (
    !corpus ||
    (samples < 1 && !plan.corroboration) ||
    validation.inputsPassed !== cases.length ||
    validation.samplesPassed !== samples ||
    validation.sampleInputsPassed !== samples ||
    validation.boundariesPassed !== request.boundaryCases.length ||
    validation.boundaryDigest !== aiContractDigest(request.boundaryCases)
  )
    throw unproven();
  const { rows, similar } = assessSelection(validation.quality, quality, cases, request.stdCode, true);
  const sources = [
    { author: "solution" as const, code: request.stdCode },
    { author: "oracle" as const, code: quality.oracleCode },
    ...quality.alternatives.map(a => ({ author: "alternative" as const, code: a.code }))
  ];
  const independence = authorship(sources, plan.official.origins);
  if (independence.isolated) await authoredSources(db, request.jobId, plan.official.origins);
  const writers = plan.official.challenges;
  if (
    writers?.length !== quality.challenges.length ||
    writers.some(
      (writer, i) =>
        writer.author !== "challenge" ||
        !writer.session ||
        writer.session === plan.official.origins.find(o => o.author === "solution")?.session ||
        writer.reads.some(r => r.author === "solution") ||
        writer.source !== createHash("sha256").update(quality.challenges[i].code).digest("hex")
    )
  )
    throw unproven();
  await authoredSources(db, request.jobId, writers);
  const normalized = {
    ...request,
    ...(needsSelfEvalProbe(request) && { selfEvalProbe: 1 as const }),
    ...(await verificationContext(db, request))
  };
  const proof = await confirmedAttempt(db, normalized, result);
  return { proof, independence: { ...independence, similar }, rows, corpus };
}

function decisions(policy: VerificationPolicy, findings: Findings) {
  return policy.obligations.map(({ id, failure, inconclusive }) => {
    const outcome = findings[id] || "inconclusive";
    const route = outcome === "pass" ? null : outcome === "fail" ? failure : inconclusive;
    return { id, outcome, route };
  });
}

export interface Evidence {
  fixtures: ControlEvidence[];
  corroboration?: ControlEvidence[];
  existing?: ControlEvidence[];
  regression?: ControlEvidence[];
  replays?: Regression[];
  final?: { request: FinalRequest; result: FinalResult };
}

function decision(
  policy: VerificationPolicy,
  findings: Findings,
  proofs: string[],
  basis: string,
  similar: boolean,
  targets: ReturnType<typeof assessSelection>["rows"],
  performance: boolean
) {
  const applicable = () => decisions(policy, findings).filter(o => o.id !== "performance" || performance);
  const preseal = applicable().filter(o => !["final", "seal", "review", "publication"].includes(o.id));
  findings.final = preseal.some(o => o.outcome === "fail")
    ? "fail"
    : preseal.every(o => o.outcome === "pass")
      ? "pass"
      : "inconclusive";
  return {
    version: 1 as const,
    policy: policy.digest,
    basis,
    proofs,
    obligations: applicable(),
    outcome: findings.final,
    similar,
    targets
  };
}

// Re-evaluate from confirmed immutable attempts on every recovery. A serialized
// decision is display data only and is never accepted back as evidence.
export async function decide(db: EntityManager, plan: Plan | ProtocolDecision, evidence: Evidence) {
  if ("protocol" in plan) {
    if (evidence.fixtures.length || evidence.final) throw unproven();
    const { policy, findings, proofs, basis } = await assessProtocol(db, plan);
    return decision(policy, findings, proofs, basis, false, undefined, true);
  }
  const policy = policyOf(plan);
  const { scope, subtasks, official } = plan;
  const findings: Findings = { snapshot: "pass" };
  const helpers = await recheckControls(db, [
    ...evidence.fixtures,
    ...(evidence.corroboration || []),
    ...(evidence.existing || []),
    ...(evidence.regression || [])
  ]);
  const proofs = evidence.fixtures.map(v => v.receipt);
  const controls = evaluateFixtures(scope, plan.fixtures, evidence.fixtures, subtasks);
  const wants = (id: Obligation) => policy.obligations.some(o => o.id === id);
  if (wants("validatorControls")) {
    findings.validatorControls = controls.validator;
    if (controls.validator === "pass") {
      findings.validator = "pass";
      findings.legality = "pass";
    }
  }
  if (wants("checkerControls")) {
    findings.checkerControls = controls.checker;
    if (controls.checker === "pass") findings.checker = "pass";
  }
  if (!official && evidence.fixtures.length) findings.compile = "pass";
  if (plan.goal === "repair" && !official) {
    const pending = new Map(plan.regressions.map(f => [aiContractDigest(f), f]));
    let passed = true;
    for (const handle of evidence.regression || []) {
      const { batch, rows } = readControls(handle, scope, "regression");
      proofs.push(handle.receipt);
      for (const row of rows) {
        const digest = batch.fixtures[row.index];
        const fixture = pending.get(digest);
        if (!fixture || !pending.delete(digest)) throw unproven();
        const [run] = row.runs;
        if (run.verdict === "score" ? run.score !== fixture.expected : (run.verdict === "accept") !== fixture.expected)
          passed = false;
      }
    }
    findings.regression = !passed ? "fail" : pending.size ? "inconclusive" : "pass";
  }
  let targets: ReturnType<typeof selectionRows>;
  let similar = false;
  if (official && evidence.final) {
    const { request, result } = evidence.final;
    const { independence, proof, rows } = await finalEvidence(db, plan, request, result);
    if (helpers && helpers !== proof.helpers) throw unproven();
    targets = rows;
    proofs.push(proof.id);
    similar = independence.similar;
    for (const id of [
      "solution",
      "challenge",
      "generator",
      "plan",
      "compile",
      "samples",
      "coverage",
      "differential",
      "agreement",
      "witnesses"
    ] as const)
      findings[id] = "pass";
    if (official.targets.some(t => t.kind === "slow")) findings.performance = "pass";
    for (const id of ["oracle", "alternative"] as const)
      findings[id] = independence.isolated && !similar ? "pass" : "inconclusive";
    if (plan.goal === "repair") {
      const replays = evidence.replays || [];
      if (replays.length === plan.replayKeys.length) {
        for (const [i, key] of plan.replayKeys.entries()) {
          const role =
            plan.options?.artifact === "solution"
              ? "std"
              : plan.options?.artifact === "generator"
                ? "make"
                : replays[i].request.replay.role;
          // eslint-disable-next-line no-await-in-loop -- Check each retained physical attempt.
          const observation = await verifiedRegression(db, key, replays[i], request, role);
          proofs.push(observation);
        }
        findings.regression = "pass";
      }
    }
    if (wants("existing")) {
      const current = official.existing;
      if (
        aiContractDigest(current.targets) !== aiContractDigest(official.targets) ||
        aiContractDigest(current.subtasks) !== aiContractDigest(subtasks) ||
        !current.solutions.some(s => s.role === "std" && s.source === request.stdCode)
      )
        throw unproven();
      const report = inspectPackage(scope, current, evidence.existing || []);
      proofs.push(...(evidence.existing || []).map(v => v.receipt));
      findings.existing =
        report.confirmed !== report.members || report.targets.some(t => t.unknown || t.invalid || !t.applicable)
          ? "inconclusive"
          : report.targets.some(t => t.detected.length)
            ? "fail"
            : "pass";
    }
  }
  if (plan.corroboration) {
    const checks = evidence.corroboration ?? [];
    const pack = plan.corroboration;
    if (
      pack.solutions.length !== (official ? 3 : 2) ||
      pack.solutions[0].source === pack.solutions[1].source ||
      (official &&
        (pack.solutions[0].source !== evidence.final?.request.stdCode ||
          pack.solutions[1].source !== evidence.final?.request.quality.oracleCode ||
          pack.solutions[2].source !== evidence.final?.request.quality.alternatives[0].code))
    )
      throw unproven();
    const claims = inspectPackage(scope, pack, checks, "proposed");
    proofs.push(...checks.map(c => c.receipt));
    if (!claims.members || claims.confirmed !== claims.members) {
      for (const id of ["samples", "agreement", "checkerControls", "validatorControls"] as const)
        if (wants(id)) findings[id] = "inconclusive";
    }
  }
  if (new Set(proofs).size !== proofs.length) throw unproven();
  return decision(
    policy,
    findings,
    proofs,
    aiContractDigest(plan),
    similar,
    targets,
    !official || official.targets.some(t => t.kind === "slow")
  );
}
export async function requireVerified(db: EntityManager, plan: Plan | ProtocolDecision, evidence: Evidence) {
  const report = await decide(db, plan, evidence);
  if (report.outcome !== "pass") throw denied();
  return report;
}

// A seal may depend on this verifier-owned artifact. Reconstruct the decision
// first, even when the operation itself was completed by the previous owner.
export async function verificationNode(runner: NodeRunner, plan: Plan, evidence: Evidence, parents: Use[]) {
  await runner.authorize();
  if (plan.scope.jobId !== runner.job.id || !parents.length) throw unproven();
  const report = await requireVerified(runner.db.manager, plan, evidence);
  const controls = [
    ...evidence.fixtures,
    ...(evidence.corroboration || []),
    ...(evidence.existing || []),
    ...(evidence.regression || [])
  ].map(controlParent);
  const bytes = Buffer.from(JSON.stringify(report));
  const verified = await runner.execute(
    {
      kind: "verify",
      name: "verification.obligations",
      role: "report",
      origin: "verifier",
      basis: aiContractDigest(report),
      parents: [...parents, ...controls]
    },
    async () => ({ bytes })
  );
  if (!verified.bytes.equals(bytes)) throw unproven();
  return { input: { operationId: verified.operationId, ref: verified.ref }, purpose: "evidence" as const };
}
