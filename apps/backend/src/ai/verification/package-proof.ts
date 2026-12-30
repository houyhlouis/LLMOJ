import { aiContractDigest } from "@libreoj/judge-protocol";
import { In, type EntityManager } from "typeorm";

import { receiptDigest, unproven, verifyPins } from "./evidence";
import { checkActive } from "./goals-plan";

import { AiVerificationReceiptEntity } from "../ai-verification-receipt.entity";
import type { AiJobEntity } from "../ai.entity";
import { AiArtifactEntity } from "../artifact/artifact.entity";
import { AiOperationEntity } from "../operation/operation.entity";
import type { Output } from "../graph/runner";

export async function pinProof(manager: EntityManager, job: AiJobEntity, output: Output, ids: string[]) {
  if (!ids.length || ids.length > 4096 || new Set(ids).size !== ids.length) throw unproven();
  const pins = [];
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    // eslint-disable-next-line no-await-in-loop -- Bound private receipt reads.
    const rows = await manager.findBy(AiVerificationReceiptEntity, { jobId: job.id, id: In(chunk) });
    if (
      rows.length !== chunk.length ||
      rows.some(
        r =>
          r.kind !== "operation" ||
          (!r.fresh &&
            !(
              job.input.protocol &&
              r.summary.kind === "operation" &&
              ["link", "inspect"].includes(r.summary.protocol?.kind)
            )) ||
          r.outcome !== "pass"
      )
    )
      throw unproven();
    pins.push(...rows.map(r => ({ id: r.id, digest: receiptDigest(r) })));
  }
  job.state.verificationProof = {
    output,
    pins,
    clock: "datetime",
    final: job.state.graphLinks.final?.ref.digest,
    policy: job.input.policy.verifier,
    settings: job.input.task.settings.digest
  };
}

// The legacy candidate endpoint and crash recovery share the same locked check.
export async function verifyPackage(manager: EntityManager, job: AiJobEntity, baseline: string) {
  if (!job.input.verification) return;
  const proof = job.state.verificationProof;
  if (
    !job.input.candidatePreview ||
    baseline !== job.input.verification.baseline ||
    job.state.verificationReport?.state !== "pass" ||
    !proof?.output?.operationId ||
    !proof.pins?.length ||
    proof.clock !== "datetime" ||
    proof.final !== job.state.graphLinks?.final?.ref.digest ||
    !proof.final ||
    proof.settings !== job.input.task.settings.digest ||
    proof.policy !== job.input.policy.verifier ||
    aiContractDigest(proof.output) !== aiContractDigest(job.state.graphLinks?.verified)
  )
    throw unproven();
  await checkActive(manager, job);
  const { operationId, ref } = proof.output;
  const where = { ownerId: job.ownerId, jobId: job.id };
  const op = await manager.findOneBy(AiOperationEntity, {
    ...where,
    id: operationId,
    kind: "verify",
    status: "completed",
    outputArtifactId: ref.id
  });
  const file = await manager.findOneBy(AiArtifactEntity, {
    ...where,
    id: ref.id,
    operationId,
    role: "report",
    origin: "verifier",
    digest: ref.digest
  });
  if (!op || !file || (file.expiresAt && +file.expiresAt <= Date.now())) throw unproven();
  await verifyPins(manager, job.id, proof.pins);
}
