import type { AiArtifactEntity } from "./artifact.entity";

import type { AiOperationEntity, AiOperationDependencyEntity, AiSessionEntity } from "../operation/operation.entity";
import type { AiVerificationReceiptEntity } from "../ai-verification-receipt.entity";
import { refs } from "../v2/contracts";

type Proof = Pick<AiVerificationReceiptEntity, "id" | "operationId" | "evidenceArtifactId" | "expiresAt"> & {
  subject?: string;
};
export type Inventory = {
  artifacts: AiArtifactEntity[];
  operations: AiOperationEntity[];
  dependencies: AiOperationDependencyEntity[];
  sessions: AiSessionEntity[];
  proofs: Proof[];
};

/** Recompute incoming references from surviving roots under the job lock. Unrooted cycles retire together. */
export function collectible(
  rows: Inventory,
  now: Date,
  release: { artifacts: boolean; operations: boolean },
  roots: string[] = []
) {
  const edges = new Map<string, string[]>();
  const counts = new Map<string, number>();
  const pending = [...roots];
  const link = (from: string, ...to: string[]) => edges.set(from, [...(edges.get(from) ?? []), ...to.filter(Boolean)]);
  const retained = (expiry: Date, released: boolean) => (expiry ? expiry > now : !released);
  for (const a of rows.artifacts) {
    if (retained(a.expiresAt, release.artifacts)) pending.push(a.id);
    link(a.id, a.operationId, a.sessionId, ...refs.parse(a.parentIds.refs).map(ref => ref.id));
  }
  for (const op of rows.operations) {
    if (!release.operations || retained(op.expiresAt, release.operations) || op.leaseUntil > now) pending.push(op.id);
    link(op.id, op.inputArtifactId, op.outputArtifactId, op.sessionId);
  }
  for (const dep of rows.dependencies) link(dep.operationId, dep.upstreamId, dep.artifactId);
  for (const s of rows.sessions) {
    if (!release.operations || s.status === "active" || s.expiresAt > now) pending.push(s.id);
    link(s.id, s.contextArtifactId, s.continuationArtifactId);
  }
  for (const proof of rows.proofs) {
    if (!release.operations || proof.expiresAt > now) pending.push(proof.id);
    link(proof.id, proof.operationId, proof.evidenceArtifactId, proof.subject);
  }
  while (pending.length) {
    const id = pending.pop();
    const count = counts.get(id) ?? 0;
    counts.set(id, count + 1);
    if (!count) pending.push(...(edges.get(id) ?? []));
  }
  const unused = ({ id }: { id: string }) => !counts.has(id);
  return {
    artifacts: rows.artifacts.filter(unused),
    operations: rows.operations.filter(unused),
    sessions: rows.sessions.filter(unused),
    proofs: rows.proofs.filter(unused)
  };
}
