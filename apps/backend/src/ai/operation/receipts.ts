import { randomUUID } from "crypto";

import { aiContractDigest } from "@libreoj/judge-protocol";
import type { EntityManager } from "typeorm";

import { AiVerificationReceiptEntity } from "../ai-verification-receipt.entity";
import { artifactRows, sameRef } from "../artifact/artifact-store";
import { receipt, type JobScope, type Operation, type Receipt, type Ref } from "../v2/contracts";
import { check, list } from "../v2/schema";

export async function saveProofs(
  manager: EntityManager,
  scope: JobScope,
  op: Operation,
  output: Ref | null,
  proofs: Receipt[]
) {
  if (!proofs.length) return;
  const subjects = [
    ...op.inputs,
    ...op.requires.map(item => item.artifact).filter(Boolean),
    ...(output ? [output] : [])
  ];
  const parsed = list(receipt, 128).parse(proofs);
  const required = parsed.flatMap(r => [r.subject, ...(r.evidence ? [r.evidence] : [])]);
  await artifactRows(manager, scope, required);
  const rows = parsed.map((r): AiVerificationReceiptEntity => {
    check(r.operationId === op.id && r.policy === op.policy && subjects.some(item => sameRef(item, r.subject)));
    return {
      id: randomUUID(),
      jobId: scope.jobId,
      operationId: op.id,
      kind: `proof.${r.kind}`,
      subjectDigest: r.subject.digest,
      basisDigest: r.basis,
      policyHash: r.policy,
      profileHash: r.profile,
      runtimeHash: aiContractDigest(r.runtime),
      attemptId: r.attemptId,
      fresh: Number(r.fresh),
      outcome: r.outcome,
      evidenceArtifactId: r.evidence?.id ?? null,
      summary: { version: 1, kind: "proof", receipt: r },
      createdAt: new Date(r.createdAt),
      expiresAt: null
    };
  });
  await manager.insert(AiVerificationReceiptEntity, rows);
}

export function readProof(row: AiVerificationReceiptEntity): Receipt {
  check(row.summary?.version === 1 && row.summary.kind === "proof");
  const r = receipt.parse(row.summary.receipt);
  check(
    row.kind === `proof.${r.kind}` &&
      row.operationId === r.operationId &&
      row.attemptId === r.attemptId &&
      row.subjectDigest === r.subject.digest &&
      row.basisDigest === r.basis &&
      row.policyHash === r.policy &&
      row.profileHash === r.profile &&
      row.runtimeHash === aiContractDigest(r.runtime) &&
      row.fresh === Number(r.fresh) &&
      row.outcome === r.outcome &&
      row.evidenceArtifactId === (r.evidence?.id ?? null) &&
      row.createdAt.toISOString() === r.createdAt
  );
  return r;
}
