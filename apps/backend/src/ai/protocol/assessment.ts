/* eslint-disable no-await-in-loop -- Recheck bounded physical observations in order. */
import { aiContractDigest, parseAiCorpus, type ProtocolStage, type ProtocolRequest } from "@libreoj/judge-protocol";
import type { EntityManager } from "typeorm";

import { malformedPlan } from "./defaults";
import { observe, type ProbeResult } from "./operations";
import type { ProtocolChoice } from "./schema";

import { verificationPolicy, type Obligation } from "../verification/policy";
import { confirmedAttempt, unproven } from "../verification/evidence";
import { evaluateFixtures, recheckControls, type ControlEvidence, type ControlScope } from "../verification/controls";
import type { Fixture } from "../verification/fixtures";
import { AiArtifactEntity } from "../artifact/artifact.entity";
import { AiSessionEntity, AiOperationEntity } from "../operation/operation.entity";
import { hashBytes } from "../graph/state";
import type { Ref } from "../v2/contracts";

type Wire = Parameters<typeof confirmedAttempt>;
export interface OfficialRun {
  request: Wire[1] & {
    cases: { subtask: number; seed: number }[];
    protocolSamples: { input: string }[];
    boundaryCases: unknown[];
    graderCode?: string;
  };
  result: Wire[2] & {
    validation: {
      inputsPassed: number;
      protocolCasesPassed: number;
      protocolSamplesPassed: number;
      sampleInputsPassed: number;
      boundariesPassed: number;
      boundaryDigest: string;
    };
  };
}
export interface ProtocolDecision {
  protocol: true;
  jobId: string;
  goal: ProtocolChoice["goal"];
  type: ProtocolRequest["problemType"];
  policy: string;
  candidate: Ref;
  primary: Ref;
  independent: Ref;
  examples: { ref: Ref; stages: ProtocolStage[] }[];
  probes: ProbeResult[];
  official?: {
    pair: [OfficialRun, OfficialRun];
    scope: ControlScope;
    fixtures: Fixture[];
    controls: ControlEvidence[];
    subtasks: number[];
  };
}
const digest = aiContractDigest;
const helperSource = (r: { interactorCode?: string; managerCode?: string }) => r.interactorCode || r.managerCode;
function distinct(a: string, b: string) {
  const normalize = (s: string) => s.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|\s/g, "");
  return !!normalize(a) && !!normalize(b) && normalize(a) !== normalize(b);
}
export async function assessProtocol(db: EntityManager, p: ProtocolDecision) {
  const policy = verificationPolicy(p.goal, p.type, { review: p.goal === "data" });
  if (p.policy !== policy.digest || !p.examples.length || p.examples.length > 100 || p.probes.length > 231)
    throw unproven();
  const findings: Partial<Record<Obligation, "pass" | "fail" | "inconclusive">> = {};
  const proofs: string[] = [];
  const files = await Promise.all(
    [p.candidate, p.primary, p.independent].map(async ref => {
      const file = await db.findOneBy(AiArtifactEntity, {
        id: ref.id,
        jobId: p.jobId,
        digest: ref.digest,
        revision: ref.revision
      });
      if (!file || (file.expiresAt && +file.expiresAt <= Date.now())) throw unproven();
      return file;
    })
  );
  const helper = p.type === "Interaction" ? "interactor" : "manager";
  const [solution, primary, second] = files;
  if (
    solution.role !== "solution" ||
    primary.role !== helper ||
    second.role !== helper ||
    second.origin !== "model" ||
    !second.sessionId ||
    primary.sessionId === second.sessionId ||
    solution.sessionId === second.sessionId ||
    new Set(files.map(f => f.ownerId)).size !== 1
  )
    throw unproven();
  const author = await db.findOneBy(AiSessionEntity, { jobId: p.jobId, id: second.sessionId, ownerId: second.ownerId });
  if (
    author?.role !== "verifier" ||
    author.ordinal !== 1 ||
    !(await db.findOneBy(AiOperationEntity, {
      jobId: p.jobId,
      id: second.operationId,
      sessionId: second.sessionId,
      status: "completed"
    }))
  )
    throw unproven();
  const [inspection, ...rest] = p.probes;
  const { request: inspected, report } = await observe(db, p.jobId, inspection);
  if (
    inspected.protocol.kind !== "inspect" ||
    report.status !== "passed" ||
    inspected.problemType !== p.type ||
    (primary.origin === "snapshot"
      ? hashBytes(helperSource(inspected)) !== primary.digest
      : !!inspected.protocol.original)
  )
    throw unproven();
  proofs.push(inspection.receipt);
  const codes: string[] = [];
  for (const file of [primary, second]) {
    const calls = [
      { kind: "link" },
      ...p.examples.map((_, i) => ({ kind: "simulate", index: i })),
      ...malformedPlan(p.examples).calls.map(call => ({ kind: "malformed", ...call }))
    ];
    for (const expected of calls) {
      const item = rest.shift();
      if (!item) throw unproven();
      const { request: r, report: result } = await observe(db, p.jobId, item);
      const plan = r.protocol;
      const e = "index" in expected ? p.examples[expected.index] : null;
      if (
        result.status !== "passed" ||
        plan.pin !== report.pin ||
        plan.inspection !== inspection.receipt ||
        plan.kind !== expected.kind ||
        hashBytes(helperSource(r)) !== file.digest ||
        (plan.mutation?.stage === 1 ? !!r.stdCode : hashBytes(r.stdCode) !== solution.digest) ||
        digest(plan.mutation ?? null) !== digest("mutation" in expected ? expected.mutation : null) ||
        (e && (hashBytes(plan.example.input) !== e.ref.digest || digest(plan.example.stages) !== digest(e.stages)))
      )
        throw unproven();
      if (plan.kind === "link") codes.push(helperSource(r));
      proofs.push(item.receipt);
    }
  }
  if (rest.length || !distinct(codes[0], codes[1])) throw unproven();
  for (const name of ["snapshot", "abi", "framing", "simulation", "samples", "solution", "isolation"] as const)
    findings[name] = "pass";
  if (p.goal === "data" && p.official) {
    const { scope, fixtures, controls, subtasks, pair } = p.official;
    if (scope.policy !== p.policy || scope.jobId !== p.jobId || !scope.validatorCode || !subtasks.length)
      throw unproven();
    await recheckControls(db, controls);
    proofs.push(...controls.map(c => c.receipt));
    findings.validatorControls = evaluateFixtures(scope, fixtures, controls, subtasks).validator;
    if (findings.validatorControls === "pass") findings.validator = "pass";
    for (const [index, { request: r, result }] of pair.entries()) {
      const v = result.validation;
      const corpus = parseAiCorpus(result.corpus, r.cases.length);
      if (
        !corpus ||
        !r.dataset ||
        !r.makeCode ||
        r.jobId !== p.jobId ||
        r.problemType !== p.type ||
        r.validatorCode !== scope.validatorCode ||
        digest(r.profiles) !== digest(scope.profiles) ||
        digest(r.taskContract) !== digest(inspected.taskContract) ||
        r.graderCode !== inspected.graderCode ||
        digest(r.extraSourceFiles) !== digest(inspected.extraSourceFiles) ||
        hashBytes(r.stdCode) !== solution.digest ||
        helperSource(r) !== codes[index] ||
        v.protocolCasesPassed !== r.cases.length ||
        v.inputsPassed !== r.cases.length ||
        v.protocolSamplesPassed !== p.examples.length ||
        v.sampleInputsPassed !== p.examples.length ||
        v.boundariesPassed !== r.boundaryCases.length ||
        v.boundaryDigest !== digest(r.boundaryCases) ||
        digest(r.protocolSamples.map(s => hashBytes(s.input))) !== digest(p.examples.map(e => e.ref.digest)) ||
        !subtasks.every(t => corpus.some(c => c.subtask === t)) ||
        new Set(corpus.map(c => c.input.sha256)).size !== corpus.length ||
        corpus.some((c, i) => c.subtask !== r.cases[i].subtask || p.examples.some(e => e.ref.digest === c.input.sha256))
      )
        throw unproven();
      const proof = await confirmedAttempt(db, r, result);
      proofs.push(proof.id);
    }
    if (
      pair[0].request.makeCode !== pair[1].request.makeCode ||
      digest(pair[0].request.cases) !== digest(pair[1].request.cases) ||
      digest(pair[0].request.dataset) !== digest(pair[1].request.dataset) ||
      digest(pair[0].result.corpus) !== digest(pair[1].result.corpus)
    )
      throw unproven();
    for (const name of ["plan", "legality", "generator", "coverage"] as const) findings[name] = "pass";
  }
  if (new Set(proofs).size !== proofs.length) throw unproven();
  return {
    policy,
    findings,
    proofs,
    basis: digest([p.policy, p.jobId, p.candidate, p.primary, p.independent, p.examples, proofs])
  };
}
