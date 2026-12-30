import { createHash } from "crypto";

import {
  aiContractDigest,
  validControls,
  type AiExecutionProfiles,
  type AiOutputComparison,
  type ControlItem,
  type ControlPlan,
  type ControlRequest,
  type ControlReport,
  type ControlRun
} from "@libreoj/judge-protocol";
import type { EntityManager } from "typeorm";

import { confirmedAttempt, verifyPins, unproven } from "./evidence";
import type { Fixture } from "./fixtures";

import type { AiExecutionService } from "../ai-execution.service";
import { AiError } from "../ai.types";
import { runOperation } from "../graph/execution-port";
import type { NodeRunner, Output, Use } from "../graph/runner";

export interface ControlScope {
  jobId: string;
  revision: string;
  policy: string;
  profiles: AiExecutionProfiles;
  validatorCode?: string;
  checkerCode?: string;
  checker?: AiOutputComparison;
}

export type ControlCase = { item: Extract<ControlItem, { kind: "case" }> };
export type ControlPurpose = "fixtures" | "existing" | "proposed" | "bank" | "regression";
export interface Batch {
  purpose: ControlPurpose;
  scope: ControlScope;
  fixtures: (Fixture | ControlCase)[];
  programs: ControlPlan["programs"];
}

const authorized = Symbol("private controls");
export function controlAuthorized(request: ControlRequest) {
  return request?.[authorized] === aiContractDigest(request);
}
export function controlRequest(batch: Batch): ControlRequest {
  const { scope, purpose, fixtures, programs } = batch;
  if (
    !/^[a-f0-9]{64}$/.test(scope.policy) ||
    !/^[a-f0-9]{64}$/.test(scope.revision) ||
    !["fixtures", "existing", "proposed", "bank", "regression"].includes(purpose) ||
    fixtures.some(f =>
      f.item.kind === "case" ? purpose === "fixtures" : purpose !== "fixtures" && purpose !== "regression"
    )
  )
    throw unproven();
  const { jobId, profiles, validatorCode, checkerCode, checker } = scope;
  const request: ControlRequest = {
    jobId,
    profiles,
    operation: "controls",
    problemType: "Traditional",
    cases: [],
    ...(validatorCode && { validatorCode }),
    ...(checkerCode ? { checkerCode } : { ...(checker && { checker }) }),
    buildReceipts: { version: 1 },
    controls: { version: 1, basis: aiContractDigest(batch), items: fixtures.map(f => f.item), programs }
  };
  if (!validControls(request)) throw new AiError("INVALID_AI_QUALITY_PLAN", "Unsupported verification controls");
  return Object.assign(request, { [authorized]: aiContractDigest(request) });
}

const file = (value: string) => {
  const bytes = Buffer.from(value, "base64");
  return { sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.length };
};

// Retain only case and program identities across batches. The bytes of a
// multi-gigabyte version must not accumulate in the verifier process.
function compact(batch: Batch) {
  return {
    scope: aiContractDigest(batch.scope),
    purpose: batch.purpose,
    programs: batch.programs.map(p => ({ ...p, source: aiContractDigest(p.source) })),
    fixtures: batch.fixtures.map(f =>
      f.item.kind === "case"
        ? aiContractDigest([f.item.subtask, file(f.item.input), f.item.reference ? "reference" : file(f.item.answer)])
        : aiContractDigest(f)
    )
  };
}
type Observation = {
  batch: ReturnType<typeof compact>;
  rows: ControlReport["rows"];
  proof: Awaited<ReturnType<typeof confirmedAttempt>>;
};
const saved = new WeakMap<ControlEvidence, Observation>();
const graphOutputs = new WeakMap<ControlEvidence, Output>();
export function controlParent(evidence: ControlEvidence): Use {
  const input = graphOutputs.get(evidence);
  if (!input?.operationId || !input.ref) throw unproven();
  return { purpose: "evidence", input };
}

export async function recheckControls(db: EntityManager, evidence: ControlEvidence[]) {
  for (const value of evidence) {
    const proof = saved.get(value)?.proof;
    if (!proof) throw unproven();
    // eslint-disable-next-line no-await-in-loop -- Each proof may require several pages.
    await verifyPins(db, proof.jobId, proof.pins);
  }
  const helpers = new Set(evidence.map(value => saved.get(value).proof.helpers));
  if (helpers.size > 1) throw unproven();
  return saved.get(evidence[0])?.proof.helpers;
}
export interface ControlEvidence {
  readonly receipt: string;
}

export function readControls(value: ControlEvidence, scope: ControlScope, purpose: ControlPurpose) {
  const verified = saved.get(value);
  if (!verified || verified.batch.purpose !== purpose || verified.batch.scope !== aiContractDigest(scope))
    throw unproven();
  return structuredClone(verified);
}

export async function confirmControls(
  db: EntityManager,
  batch: Batch,
  result: Parameters<typeof confirmedAttempt>[2]
): Promise<ControlEvidence> {
  const snapshot = structuredClone(batch);
  const request = controlRequest(snapshot);
  const completion = structuredClone({
    execution: result.execution,
    operation: result.operation,
    controls: result.controls,
    validation: result.validation
  });
  const proof = await confirmedAttempt(db, request, completion);
  const handle = Object.freeze({ receipt: proof.id });
  saved.set(handle, { batch: compact(snapshot), rows: completion.controls.rows, proof });
  return handle;
}

export async function controlNode(runner: NodeRunner, service: AiExecutionService, batch: Batch, parents: Use[]) {
  if (batch.purpose === "bank") throw unproven();
  const request = controlRequest(batch);
  const { job } = runner;
  if (job.id !== request.jobId || !parents.length) throw unproven();
  await runner.authorize();
  const node = await runner.execute(
    {
      kind: "judge",
      name: "verification.controls",
      origin: "judge",
      role: "report",
      parents,
      basis: aiContractDigest(request)
    },
    async () => {
      const result = await runOperation(service, runner.db, job, request, async () => undefined, runner.authorize);
      await runner.authorize();
      const { execution, operation, controls, validation } = result;
      return {
        bytes: Buffer.from(JSON.stringify({ execution, operation, controls, validation })),
        executionId: operation.task || execution.attemptId
      };
    }
  );
  const handle = await confirmControls(runner.db.manager, batch, JSON.parse(node.bytes.toString()));
  graphOutputs.set(handle, { operationId: node.operationId, ref: node.ref });
  return handle;
}

function matches(run: ControlRun, fixture: Fixture) {
  if (fixture.item.kind === "validator")
    return typeof fixture.expected === "boolean" && run.verdict === (fixture.expected ? "accept" : "reject");
  return run.verdict === "score" && run.score === fixture.expected;
}

// Compare the full pinned fixture set, even when it was split across assignments.
export function evaluateFixtures(
  scope: ControlScope,
  wanted: Fixture[],
  evidence: ControlEvidence[],
  subtasks: number[]
) {
  const pending = new Map(wanted.map(f => [aiContractDigest(f), f]));
  if (!pending.size || pending.size !== wanted.length || !subtasks.length) throw unproven();
  const failures = new Set<"validator" | "checker">();
  for (const handle of evidence) {
    const { batch, rows } = readControls(handle, scope, "fixtures");
    for (const { index, runs } of rows) {
      const digest = batch.fixtures[index];
      const fixture = pending.get(digest);
      if (!fixture || fixture.item.kind === "case" || !subtasks.includes(fixture.item.subtask)) throw unproven();
      pending.delete(digest);
      if (!matches(runs[0], fixture)) failures.add(fixture.item.kind);
    }
  }
  const status = (role: "validator" | "checker"): "pass" | "fail" | "inconclusive" => {
    if (failures.has(role)) return "fail";
    if ([...pending.values()].some(f => f.item.kind === role)) return "inconclusive";
    for (const id of subtasks) {
      const tests = wanted.filter(f => f.item.subtask === id && f.item.kind === role);
      const has = (label: string, expect: number | boolean) =>
        tests.some(f => f.label === label && f.expected === expect);
      if (role === "validator") {
        if (
          !has("legal", true) ||
          !(has("boundary", true) || tests.some(f => f.label === "legal" && f.boundary && f.expected === true)) ||
          !has("missing", false) ||
          !has("excess", false) ||
          !has("encoding", false) ||
          !tests.some(f => f.label === "whitespace") ||
          !tests.some(
            f =>
              f.expected === false && (f.semantic || !["missing", "excess", "encoding", "whitespace"].includes(f.label))
          )
        )
          return "inconclusive";
      } else if (
        !has("correct", 100) ||
        !has("missing", 0) ||
        !has("excess", 0) ||
        (scope.checker?.type !== "binary" && !(has("alternative", 100) || has("equivalent", 100))) ||
        !tests.some(f => f.expected === 0 && (f.semantic || !["missing", "excess", "nonfinite"].includes(f.label)))
      )
        return "inconclusive";
    }
    return "pass";
  };
  return { validator: status("validator"), checker: status("checker") };
}
