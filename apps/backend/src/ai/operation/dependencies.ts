import { aiContractDigest } from "@libreoj/judge-protocol";
import { In, Raw, type EntityManager } from "typeorm";

import { identity } from "./job-lock";
import { AiOperationDependencyEntity, AiOperationEntity, AiSessionEntity } from "./operation.entity";

import { AiError } from "../ai.types";
import { AiArtifactEntity } from "../artifact/artifact.entity";
import { toArtifact } from "../artifact/artifact-store";
import { operation, plan, type Dependency, type JobScope, type OperationPlan, type Ref } from "../v2/contracts";
import { check, integer } from "../v2/schema";

export function logicalKey(value: OperationPlan) {
  const parsed = plan.parse(value);
  // Delivery timing and the worker attempt do not change the requested work.
  return aiContractDigest({ ...parsed, deadline: undefined });
}

export function dependencies(id: string, value: OperationPlan): AiOperationDependencyEntity[] {
  const inputs = value.inputs.map((artifact): Dependency => ({
    artifact,
    requiredDigest: artifact.digest,
    compatibilityHash: value.policy,
    purpose: "input"
  }));
  return [...inputs, ...value.requires].map((item, ordinal) => ({
    operationId: id,
    ordinal,
    artifactId: item.artifact?.id ?? null,
    upstreamId: item.upstreamId ?? null,
    purpose: item.purpose,
    requiredDigest: item.requiredDigest,
    compatibilityHash: item.compatibilityHash
  }));
}

export async function assertSession(manager: EntityManager, scope: JobScope, sessionId: string) {
  if (
    sessionId &&
    !(await manager.existsBy(AiSessionEntity, {
      ...identity(scope),
      id: sessionId,
      status: "active",
      expiresAt: Raw(alias => `${alias} > CURRENT_TIMESTAMP(3)`)
    }))
  )
    throw new AiError("SESSION_UNAVAILABLE");
}

/** Upstream-only edges pin logical work. An edge also naming a file pins that exact output. */
export async function resolve(
  manager: EntityManager,
  row: AiOperationEntity,
  ready = true,
  inserted?: AiOperationDependencyEntity[]
) {
  const scope = identity(row);
  const edges =
    inserted ??
    (await manager.find(AiOperationDependencyEntity, {
      where: { operationId: row.id },
      order: { ordinal: "ASC" },
      take: 513
    }));
  check(edges.length <= 512 && row.budget.version === 1);
  const upstreamIds = edges.map(e => e.upstreamId).filter(Boolean);
  const ids = edges.map(e => e.artifactId).filter(Boolean);
  const previous = upstreamIds.length ? await manager.findBy(AiOperationEntity, { ...scope, id: In(upstreamIds) }) : [];
  const artifacts = ids.length
    ? await manager.findBy(AiArtifactEntity, {
        ...scope,
        id: In(ids),
        expiresAt: Raw(alias => `(${alias} IS NULL OR ${alias} > CURRENT_TIMESTAMP(3))`)
      })
    : [];
  const sources = new Map(previous.map(item => [item.id, item]));
  const files = new Map(artifacts.map(file => [file.id, toArtifact(file).ref]));
  const inputs: Ref[] = [];
  const requires: Dependency[] = [];
  const count = integer(0, 256).parse(row.budget.inputs);
  for (const [i, edge] of edges.entries()) {
    const upstream = sources.get(edge.upstreamId);
    const artifact = files.get(edge.artifactId);
    if (
      edge.ordinal !== i ||
      (!edge.upstreamId && !edge.artifactId) ||
      (edge.artifactId && artifact?.digest !== edge.requiredDigest) ||
      (edge.upstreamId &&
        (!upstream ||
          (ready && upstream.status !== "completed") ||
          (artifact ? upstream.outputArtifactId !== artifact.id : upstream.logicalKey !== edge.requiredDigest)))
    )
      throw new AiError("OPERATION_DEPENDENCY_CONFLICT");
    if (i < count) {
      check(artifact && !upstream && edge.purpose === "input" && edge.compatibilityHash === row.policyHash);
      inputs.push(artifact);
    } else
      requires.push({
        ...(artifact ? { artifact } : {}),
        ...(upstream ? { upstreamId: upstream.id } : {}),
        purpose: edge.purpose,
        requiredDigest: edge.requiredDigest,
        compatibilityHash: edge.compatibilityHash
      });
  }
  const definition = plan.parse({
    version: 1,
    jobId: row.jobId,
    node: row.budget.node,
    ...(row.sessionId ? { sessionId: row.sessionId } : {}),
    kind: row.kind,
    inputs,
    requires,
    workspaceHead: row.workspaceHead,
    policy: row.policyHash,
    deadline: row.deadline.toISOString(),
    limits: row.budget.limits
  });
  if (
    inputs.length !== count ||
    (inputs[0]?.id ?? null) !== row.inputArtifactId ||
    logicalKey(definition) !== row.logicalKey
  )
    throw new AiError("OPERATION_DEPENDENCY_CONFLICT");
  return operation.parse({
    ...definition,
    id: row.id,
    logicalKey: row.logicalKey,
    attempt: row.attempt,
    fence: String(row.fence)
  });
}
