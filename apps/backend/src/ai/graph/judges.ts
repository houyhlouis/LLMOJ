import { aiContractDigest, parseAiReplayRuns } from "@libreoj/judge-protocol";

import { currentGraph } from "./context";
import { finalDirectory } from "./execution-port";
import { buildIdentity, prerequisites, rolePurpose, use } from "./dependencies";
import type { Use, Output } from "./runner";
import { outputOf } from "./state";

import { currentExecution } from "../ai-operation";
import { PROMOTIONS, VERIFIED_FILES } from "../ai-promotion";
import type { AiExecutionService } from "../ai-execution.service";
import { AiVerificationReceiptEntity } from "../ai-verification-receipt.entity";
import { AiError } from "../ai.types";
import { readProof } from "../operation/receipts";
import type { Receipt } from "../v2/contracts";

type Request = Parameters<AiExecutionService["run"]>[1];
type Message = Awaited<ReturnType<AiExecutionService["run"]>>;
type Kind = "build" | "qualification" | "samples" | "final" | "run";

function encode(result: Message) {
  return Buffer.from(
    JSON.stringify({
      version: 1,
      result,
      ...(result[PROMOTIONS] && { promotions: [...result[PROMOTIONS]] }),
      ...(result[VERIFIED_FILES] && { verified: [...result[VERIFIED_FILES]] })
    })
  );
}

function decode(bytes: Buffer): Message {
  const saved = JSON.parse(bytes.toString());
  if (saved.version !== 1 || !currentExecution(saved.result)) throw new AiError("INVALID_SANDBOX_RESPONSE");
  if (saved.promotions) saved.result[PROMOTIONS] = new Map(saved.promotions);
  if (saved.verified) saved.result[VERIFIED_FILES] = new Map(saved.verified);
  return saved.result;
}

export function participants(request: Request, targets: { id: string }[]) {
  const roles = [
    "make",
    "std",
    "validator",
    ...(request.checkerCode ? ["checker"] : []),
    "quality-small-make",
    "quality-oracle",
    "quality-alt-0"
  ];
  for (const candidate of request.quality.challenges) {
    const i = targets.findIndex(t => t.id === candidate.id);
    if (i < 0) throw new AiError("INVALID_SANDBOX_RESPONSE");
    roles.push(`quality-challenge-${i}`);
  }
  return roles;
}

const collected = new WeakMap<object, Output>();
export async function acceptQualification(result: Message, role: string) {
  const graph = currentGraph();
  if (graph) {
    const output = collected.get(result);
    if (!output) throw new AiError("INVALID_SANDBOX_RESPONSE");
    const execution = currentExecution(result);
    const name = `qualified.${role}`;
    const { qualification } = result;
    const cases = qualification.fuzzPassed;
    const accepted = await graph.runner.execute(
      {
        name,
        kind: "verify",
        parents: [use(output, "evidence")],
        basis: aiContractDigest(qualification),
        role: "comparison"
      },
      async () => ({
        bytes: Buffer.from(JSON.stringify({ version: 1, qualification })),
        proofs: (subject, operation): Receipt[] => [
          {
            version: 1,
            operationId: operation.id,
            attemptId: execution.attemptId,
            kind: "qualification",
            basis: aiContractDigest([operation.logicalKey, output.ref]),
            subject,
            policy: operation.policy,
            runtime: execution.runtime,
            profile: result.validation.profiles,
            fresh: false,
            outcome: "pass",
            counters: { cases, passed: cases },
            createdAt: new Date().toISOString()
          }
        ]
      })
    );
    graph.links[name] = outputOf(accepted);
  }
}

export function hasEvidence(
  rows: AiVerificationReceiptEntity[],
  operation: { id: string; logicalKey: string; policy: string },
  result: Message,
  digest: string,
  profile: string
) {
  if (rows.length !== 1) return false;
  try {
    const proof = readProof(rows[0]);
    const execution = currentExecution(result);
    return (
      (!rows[0].expiresAt || rows[0].expiresAt.getTime() > Date.now()) &&
      proof.outcome ===
        (proof.kind === "build" && parseAiReplayRuns(result.replay?.runs, 1)?.[0]?.outcome !== "passed"
          ? "fail"
          : "pass") &&
      proof.operationId === operation.id &&
      proof.subject.digest === digest &&
      proof.profile === profile &&
      proof.policy === operation.policy &&
      proof.attemptId === execution.attemptId &&
      aiContractDigest(proof.runtime) === aiContractDigest(execution.runtime) &&
      proof.basis === aiContractDigest([operation.logicalKey, result.operation.key])
    );
  } catch {
    return false;
  }
}

/** A runner record is execution evidence. The caller must still check every domain-specific obligation before sealing. */
export async function judgeNode(request: Request, work: () => Promise<Message>, replay?: string) {
  const graph = currentGraph();
  if (!graph) return await work();
  const { runner, links } = graph;
  const { job } = runner;
  const parents: Use[] = [];
  let name: string;
  let kind: Kind;
  let basis: string;
  const profile = aiContractDigest(request.profiles);
  if (request.operation === "replay" && request.replay.check === "compile" && !replay) {
    const { role } = request.replay;
    const source = await graph.program(role, request.replay.programs[role]);
    name = `build.${role}`;
    kind = "build";
    parents.push(use(source, rolePurpose(role)));
    basis = buildIdentity(request, job.input.policy.verifier);
  } else {
    if (replay) {
      name = "replay";
      kind = "run";
      for (const role of Object.keys(request.replay.programs)) parents.push(use(links[`src.${role}`], "source"));
    } else if (request.operation === "validate-reference") {
      name = "tutorial.validate";
      kind = "samples";
      parents.push(use(links.tutorial, "source"), use(links["build.validator"], "build"), use(graph.source, "sample"));
      if (request.checkerCode) parents.push(use(links["build.checker"], "build"));
    } else {
      const final = request.operation !== "qualify";
      const roles = job.input.protocol
        ? ["make", "std", "validator", request.interactorCode ? "interactor" : "manager"]
        : participants(request, job.state.qualityPlan.targets);
      name = final ? "final" : `preflight.${roles[roles.length - 1]}`;
      kind = final ? "final" : "qualification";
      parents.push(...prerequisites(links, roles, final), use(graph.source, "sample"));
    }
    basis = aiContractDigest({
      ...request,
      sampleSnapshot: undefined,
      confirmedAttempts: undefined,
      dataset: job.state.dataset,
      exclusion: job.state.holdoutExclusion,
      verifier: job.input.policy.verifier,
      replay
    });
  }
  let actual: Message;
  const run = async (recheck?: string) =>
    await runner.execute(
      {
        name,
        kind: "judge",
        parents,
        basis: [
          basis,
          recheck,
          ...(kind === "final" && job.state.graphSealRevision ? [job.state.graphSealRevision] : [])
        ],
        role: kind === "build" ? "build" : "report",
        origin: "judge"
      },
      async () => {
        actual = await work();
        const execution = currentExecution(actual);
        const key = actual?.operation?.key;
        if (
          !execution ||
          !key ||
          actual?.validation?.profiles !== profile ||
          (kind === "build" && request.buildReceipts && !actual.buildReceiptId)
        )
          throw new AiError("INVALID_SANDBOX_RESPONSE");
        const outcome =
          kind === "build" && parseAiReplayRuns(actual.replay?.runs, 1)?.[0]?.outcome !== "passed" ? "fail" : "pass";
        return {
          bytes: encode(actual),
          executionId: actual.operation.task || execution.attemptId,
          proofs: (subject, operation): Receipt[] => [
            {
              version: 1,
              operationId: operation.id,
              attemptId: execution.attemptId,
              kind: kind === "build" ? "build" : "operation",
              subject,
              basis: aiContractDigest([operation.logicalKey, key]),
              profile,
              runtime: execution.runtime,
              policy: operation.policy,
              fresh: actual.operation.result === "new" && !execution.reuse?.builds,
              outcome,
              counters: {},
              createdAt: new Date().toISOString()
            }
          ]
        };
      }
    );
  let value = await run();
  if (value.reused) {
    const result = decode(value.bytes);
    const rows = await runner.db.manager.findBy(AiVerificationReceiptEntity, {
      jobId: job.id,
      operationId: value.operationId
    });
    if (!hasEvidence(rows, value.operation, result, value.ref.digest, profile)) {
      value = await run(aiContractDigest([value.operationId, rows]));
      if (value.reused) {
        const proof = await runner.db.manager.findBy(AiVerificationReceiptEntity, {
          jobId: job.id,
          operationId: value.operationId
        });
        if (!hasEvidence(proof, value.operation, decode(value.bytes), value.ref.digest, profile))
          throw new AiError("INVALID_SANDBOX_RESPONSE");
      }
    }
  }
  const result = actual || decode(value.bytes);
  if (kind === "qualification") collected.set(result, outputOf(value));
  else links[name] = outputOf(value);
  if (kind === "final" && value.reused && result.operation.task && graph.execution) {
    await runner.authorize();
    const directory = finalDirectory(job, graph.execution);
    const view: AiExecutionService = Object.create(graph.execution, { outputDirectory: { value: () => directory } });
    return await view.recollectFinal(job, result);
  }
  return result;
}
