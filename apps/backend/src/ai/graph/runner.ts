import { aiContractDigest } from "@libreoj/judge-protocol";
import type { DataSource } from "typeorm";

import { activeNode, currentNode } from "./context";
import { LEASE_MS, ReadyQueue } from "./queue";

import { transactionWithRetry } from "../../database/transaction-retry";
import { AiError } from "../ai.types";
import {
  aiCancellationError,
  currentAiRuntime,
  databaseConflictCode,
  renewalError,
  withAiRuntime
} from "../ai-runtime";
import type { AiJobEntity } from "../ai.entity";
import { AiArtifactStore, sameRef, toArtifact } from "../artifact/artifact-store";
import { AiArtifactEntity } from "../artifact/artifact.entity";
import type { FileService } from "../../file/file.service";
import type { Pool } from "../operation/claims";
import { AiOperationEntity } from "../operation/operation.entity";
import { AiOperationStore } from "../operation/operation-store";
import { EMPTY_HEAD, identity, lockRun, type JobRun } from "../operation/job-lock";
import type { Lease } from "../operation/lease";
import { AiWorkspaceStore } from "../workspace/workspace-store";
import { type Artifact, type Dependency, type Operation, type Receipt, type Ref } from "../v2/contracts";
import { check } from "../v2/schema";

const pools: Record<Operation["kind"], Pool> = {
  model: "model",
  search: "model",
  judge: "judge",
  verify: "judge",
  tool: "local",
  seal: "local",
  publish: "local"
};
export type Output = { ref: Ref; operationId?: string };
export type Use = { input: Output; purpose: Dependency["purpose"] };
export interface Node {
  name: string;
  kind: Operation["kind"];
  role: Artifact["role"];
  basis: unknown;
  parents: Use[];
  origin?: Artifact["origin"];
  head?: string;
}
export type Product = {
  bytes: Buffer;
  existing?: Ref;
  executionId?: string;
  proofs?: (subject: Ref, operation: Operation) => Receipt[];
};
export type Value = Output & { bytes: Buffer; operation: Operation; reused: boolean };
const transports = new Set([
  "DATABASE_CONFLICT_UNCERTAIN",
  "PROVIDER_ACKNOWLEDGEMENT_UNKNOWN",
  "PROVIDER_RESULT_UNRECOVERABLE",
  "RESPONSE_RECOVERY_EXPIRED"
]);

export class NodeRunner {
  readonly artifacts: AiArtifactStore;
  readonly workspace: AiWorkspaceStore;
  readonly operations: AiOperationStore;
  readonly run: JobRun;
  readonly signal: AbortSignal;

  constructor(
    readonly db: DataSource,
    files: FileService,
    readonly job: AiJobEntity,
    quota: number,
    readonly authorize: () => Promise<unknown>
  ) {
    this.run = { jobId: job.id, ownerId: job.ownerId, runToken: job.runToken };
    this.artifacts = new AiArtifactStore(db, files, quota);
    this.workspace = new AiWorkspaceStore(db, this.artifacts);
    this.operations = new AiOperationStore(db, this.workspace, {
      model: { slots: 16, perOwner: 8 },
      judge: { slots: 8, perOwner: 4 },
      local: { slots: 8, perOwner: 4 }
    });
    const signal = currentAiRuntime()?.signal;
    const timeout = AbortSignal.timeout(Math.max(1, Date.parse(job.state.graphDeadline) - Date.now()));
    this.signal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  }

  /** A model session can commit a workspace independently of this worker's checkpoint. */
  async syncWorkspace() {
    const { head } = await transactionWithRetry(this.db, "READ COMMITTED", m => lockRun(m, this.run));
    const snapshot = await this.workspace.snapshot(this.run, "verifier");
    if (snapshot.digest !== (head?.digest ?? EMPTY_HEAD)) throw new AiError("WORKSPACE_CONFLICT");
    if (head) this.job.state.workspace = head;
    else delete this.job.state.workspace;
    this.job.state.graphBase = snapshot.digest;
  }

  plan(node: Node) {
    const { task } = this.job.input;
    const requires = node.parents.map(({ input, purpose }): Dependency => ({
      ...(input.operationId ? { upstreamId: input.operationId } : {}),
      artifact: input.ref,
      requiredDigest: input.ref.digest,
      purpose,
      compatibilityHash: aiContractDigest([purpose, input.ref.digest, node.basis])
    }));
    return {
      version: 1 as const,
      jobId: this.job.id,
      node: node.name,
      kind: node.kind,
      inputs: [],
      requires,
      workspaceHead: node.head ?? this.job.state.graphBase ?? EMPTY_HEAD,
      policy: aiContractDigest([1, node.kind, task.policy.engine, node.basis]),
      deadline: this.job.state.graphDeadline as string,
      limits: task.budget
    };
  }

  async execute(
    node: Node,
    work: (lease: Lease, operation: Operation) => Promise<Product>,
    finish?: (lease: Lease, output: Ref) => Promise<Ref>
  ): Promise<Value> {
    const plan = this.plan(node);
    const scheduled = await this.operations.enqueue(this.run, plan).catch(error => {
      // Previous outputs retain the base on which they were made. A new edit starts at today's committed head.
      const head = this.job.state.workspace?.digest;
      if (
        !(error instanceof AiError) ||
        error.code !== "WORKSPACE_CONFLICT" ||
        !head ||
        plan.workspaceHead === head ||
        node.head
      )
        throw error;
      return this.operations.enqueue(this.run, { ...plan, workspaceHead: head });
    });
    const { operation, status, outputArtifactId } = scheduled;
    if (status === "completed") {
      if (node.kind === "publish")
        return {
          ref: node.parents[0].input.ref,
          operationId: operation.id,
          bytes: Buffer.alloc(0),
          operation,
          reused: true
        };
      const info = await this.artifacts.get(this.run, outputArtifactId, operation.id);
      check(
        info.role === node.role &&
          aiContractDigest(info.parents) === aiContractDigest(node.parents.map(p => p.input.ref))
      );
      const { bytes } = await this.artifacts.read(this.run, info.ref, "verifier");
      return { ref: info.ref, operationId: operation.id, bytes, operation, reused: true };
    }
    if (status === "blocked") {
      const row = await this.db.manager.findOneByOrFail(AiOperationEntity, { id: operation.id, ...identity(this.run) });
      if (row.outcome === "uncertain" && !this.job.state.graphAuthorized?.includes(row.id))
        throw new AiError("PROVIDER_ACKNOWLEDGEMENT_UNKNOWN");
      if (row.outcome === "conflict") throw new AiError("OPERATION_DEPENDENCY_CONFLICT");
      await this.operations.resume(this.run, row.id, row.outcome as "uncertain" | "inconclusive");
    }
    if (["expired", "failed", "cancelled"].includes(status)) throw new AiError("OPERATION_DEADLINE");
    const pool = pools[node.kind];
    const queue = ReadyQueue.for(this.db, this.operations, pool);
    const localJob =
      pool === "judge" && this.job.input.policy.execution === "local" && !this.job.state.graphLocal
        ? this.job.id
        : undefined;
    // Speculative builds can be cancelled by a sibling while the job is still active.
    const context = currentAiRuntime();
    const parent = context?.signal ? AbortSignal.any([this.signal, context.signal]) : this.signal;
    const claim = await queue.take(operation.id, operation.deadline, parent, localJob, this.run.runToken);
    const { lease } = claim;
    const lost = new AbortController();
    const signal = AbortSignal.any([lost.signal, parent]);
    let sent = false;
    const timer = setInterval(() => {
      this.operations.renew(lease, LEASE_MS).catch(error => lost.abort(renewalError(error, sent)));
    }, LEASE_MS / 3);
    timer.unref();
    try {
      check(lease.runToken === this.run.runToken && claim.operation.logicalKey === operation.logicalKey);
      if (!claim.started) await this.operations.start(lease);
      await this.authorize();
      const run = async () => {
        signal.throwIfAborted();
        const product = await work(lease, claim.operation);
        if (node.kind === "publish")
          return {
            ref: node.parents[0].input.ref,
            operationId: operation.id,
            bytes: product.bytes,
            operation: claim.operation,
            reused: false
          };
        const draft = product.existing
          ? { ref: product.existing }
          : await this.artifacts
              .put(
                lease,
                {
                  role: node.role,
                  origin: node.origin || "verifier",
                  name: node.name,
                  visibility: "holdout",
                  parents: node.parents.map(p => p.input.ref),
                  expiresAt: null
                },
                product.bytes
              )
              .catch(async error => {
                if (!sent || node.kind !== "model" || node.role !== "proposal" || !databaseConflictCode(error, true))
                  throw error;
                // Renew the lease even for a negative read. A committed draft can
                // survive a lost write acknowledgement and must match this answer.
                await currentAiRuntime().checkActive();
                const saved = await this.proposal(lease).catch(() => undefined);
                if (saved?.bytes.equals(product.bytes)) return { ref: saved.existing };
                if (saved === null) {
                  const checkpoint = await context.loadResponse?.(operation.logicalKey).catch(() => undefined);
                  if (
                    checkpoint?.lifecycle === "terminal" &&
                    !checkpoint.responseId &&
                    checkpoint.terminalStatus === "completed"
                  )
                    throw new AiError("PROVIDER_RESULT_UNRECOVERABLE");
                }
                throw new AiError("DATABASE_CONFLICT_UNCERTAIN");
              });
        const workspace = await finish?.(lease, draft.ref);
        try {
          await this.operations.complete(lease, {
            output: draft.ref,
            workspace,
            executionId: product.executionId,
            receipts: product.proofs?.(draft.ref, claim.operation)
          });
        } catch (error) {
          if (!workspace) throw error;
          const { head } = await transactionWithRetry(this.db, "READ COMMITTED", m => lockRun(m, this.run)).catch(
            readError => {
              // A failed read cannot authorize a checkpoint. Preserve the original error.
              throw readError instanceof AiError ? readError : error;
            }
          );
          if (head) this.job.state.workspace = head;
          else delete this.job.state.workspace;
          if (!head || !sameRef(head, workspace)) throw error;
        }
        if (workspace) this.job.state.workspace = workspace;
        // Failure here leaves a disposable task for the ordinary execution sweep.
        await currentNode()
          ?.acknowledge?.()
          .catch(() => undefined);
        return {
          ref: draft.ref,
          operationId: operation.id,
          bytes: product.bytes,
          operation: claim.operation,
          reused: false
        };
      };
      return await activeNode.run({ lease, operation: claim.operation }, () =>
        context
          ? withAiRuntime(
              {
                ...context,
                signal,
                onRequestSent: () => {
                  sent = true;
                  context.onRequestSent?.();
                },
                checkActive: async () => {
                  signal.throwIfAborted();
                  await context.checkActive?.();
                  await this.operations.renew(lease, LEASE_MS);
                }
              },
              run
            )
          : run()
      );
    } catch (error) {
      const transport = error instanceof AiError && transports.has(error.code);
      const conflict =
        sent && !transport && (databaseConflictCode(error, true) ?? databaseConflictCode(signal.reason, true));
      const uncertain = transport || conflict;
      await this.operations
        .stop(lease, uncertain ? "blocked" : "ready", uncertain ? "uncertain" : "inconclusive")
        .catch(() => undefined);
      if (conflict) throw new AiError(conflict);
      if (signal.aborted && !uncertain) throw aiCancellationError(signal);
      throw error;
    } finally {
      clearInterval(timer);
      queue.release(localJob);
    }
  }

  /** A complete proposal can precede the transaction which marks the turn complete. */
  async proposal(lease: Lease) {
    const row = await this.db.manager.findOne(AiArtifactEntity, {
      where: { ...identity(lease), operationId: lease.operationId, role: "proposal" },
      order: { revision: "DESC" }
    });
    if (!row) return null;
    const { bytes, info } = await this.artifacts.read(lease, toArtifact(row).ref, "verifier");
    return { bytes, existing: info.ref };
  }
}
