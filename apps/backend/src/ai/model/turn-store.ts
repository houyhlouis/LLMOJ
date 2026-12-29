import type { EntityManager } from "typeorm";

import type { SealedContinuation, TurnIdentity, TurnResult } from "./contracts";
import { scopeOf, type ModelSession } from "./session";

import { releaseArtifacts } from "../../file/object-deletion";

import { AiError } from "../ai.types";
import { transactionWithRetry } from "../../database/transaction-retry";
import { AiArtifactEntity } from "../artifact/artifact.entity";
import { artifactRows, toArtifact } from "../artifact/artifact-store";
import { assertSession } from "../operation/dependencies";
import { clock, EMPTY_HEAD, identity } from "../operation/job-lock";
import { lockLease, type Lease } from "../operation/lease";
import { AiOperationEntity, AiSessionEntity } from "../operation/operation.entity";
import { ref, type Ref } from "../v2/contracts";
import { check } from "../v2/schema";

interface StoredTurn {
  version: 1;
  generationId: string;
  inputDigest: string;
  role: string;
  result: TurnResult;
  memory?: string[];
}

export async function storedTurn(s: ModelSession, id: string, opId?: string, lease?: Lease) {
  const scope = scopeOf(s);
  const row = await s.db.manager.findOneBy(AiArtifactEntity, {
    ...identity(scope),
    sessionId: s.id,
    id,
    role: "proposal",
    origin: "model",
    visibility: "holdout"
  });
  if (!row || (opId && row.operationId !== opId)) throw new AiError("TURN_STORAGE_UNAVAILABLE");
  const handle = toArtifact(row).ref;
  const { bytes } = await s.artifacts.read(lease ?? scope, handle, "verifier");
  const saved: StoredTurn = JSON.parse(bytes.toString());
  check(saved.version === 1 && saved.role === s.role && Array.isArray(saved.result.calls));
  return { ...saved, ref: handle, operationId: row.operationId };
}

export class ModelTurnStore {
  constructor(
    private readonly session: ModelSession,
    private readonly lease: Lease,
    private readonly previous: string | null,
    private readonly memory: string[] = []
  ) {}

  private async verify(manager: EntityManager, t: TurnIdentity) {
    const { row, job } = await lockLease(manager, this.lease);
    const s = this.session;
    await assertSession(manager, job, s.id);
    const active = await manager.findOneBy(AiSessionEntity, { ...identity(job), id: s.id });
    if (
      !active ||
      row.id !== t.id ||
      row.generationId !== t.generationId ||
      row.status !== "running" ||
      row.kind !== "model" ||
      row.budget.node !== `turn.${t.inputDigest}` ||
      row.sessionId !== s.id ||
      row.ownerId !== t.ownerId ||
      row.jobId !== t.jobId ||
      t.sessionId !== s.id ||
      t.role !== active.role ||
      t.binding !== active.bindingHash ||
      row.workspaceHead !== t.workspaceHead ||
      row.policyHash !== active.policyHash ||
      row.attempt !== t.attempt ||
      row.fence !== t.fence ||
      row.leaseOwner !== t.leaseOwner ||
      row.deadline.toISOString() !== t.deadline ||
      active.contextArtifactId !== this.previous ||
      active.continuationArtifactId !== (t.prior?.id ?? null)
    )
      throw new AiError("TURN_IDENTITY_CONFLICT");
    if ((job.head?.digest ?? EMPTY_HEAD) !== row.workspaceHead) throw new AiError("WORKSPACE_CONFLICT");
    return active;
  }

  async begin(t: TurnIdentity) {
    const s = this.session;
    await transactionWithRetry(s.db, "READ COMMITTED", manager => this.verify(manager, t));
    const draft = await s.db.manager.findOne(AiArtifactEntity, {
      where: { ...identity(this.lease), sessionId: s.id, operationId: t.id, role: "proposal", origin: "model" },
      order: { revision: "DESC" }
    });
    if (!draft) return null;
    const saved = await storedTurn(s, draft.id, t.id, this.lease);
    check(saved.inputDigest === t.inputDigest && saved.generationId === t.generationId);
    await this.advance(t, saved.ref, saved.result);
    return saved.result;
  }

  async read(t: TurnIdentity, handle: Ref): Promise<SealedContinuation> {
    if (t.prior?.id !== handle.id) throw new AiError("CONTINUATION_UNAVAILABLE");
    await transactionWithRetry(this.session.db, "READ COMMITTED", async manager => {
      await this.verify(manager, t);
      await this.privateRef(manager, handle);
    });
    const { bytes, info } = await this.session.artifacts.read(this.lease, handle, "verifier");
    return { expiresAt: info.expiresAt, ciphertext: bytes };
  }

  private async privateRef(manager: EntityManager, handle: Ref) {
    const [row] = await artifactRows(manager, this.lease, [ref.parse(handle)]);
    if (
      row.sessionId !== this.session.id ||
      row.visibility !== "holdout" ||
      row.role !== "context" ||
      row.origin !== "system" ||
      !row.expiresAt
    )
      throw new AiError("CONTINUATION_UNAVAILABLE");
    return row;
  }

  async commit(t: TurnIdentity, result: TurnResult, state?: SealedContinuation) {
    const store = this.session.artifacts;
    const continuation =
      state &&
      (
        await store.put(
          this.lease,
          {
            role: "context",
            origin: "system",
            visibility: "holdout",
            name: `continuation.${t.sessionId}`,
            expiresAt: state.expiresAt,
            parents: []
          },
          state.ciphertext
        )
      ).ref;
    const saved: StoredTurn = {
      version: 1,
      generationId: t.generationId,
      inputDigest: t.inputDigest,
      role: t.role,
      ...(result.mode === "action" && { memory: this.memory }),
      result: continuation ? { ...result, continuation } : result
    };
    const output = await store.put(
      this.lease,
      {
        role: "proposal",
        origin: "model",
        name: `turn.${t.sessionId}`,
        visibility: "holdout",
        expiresAt: null,
        parents: []
      },
      Buffer.from(JSON.stringify(saved))
    );
    await this.advance(t, output.ref, saved.result);
    return continuation;
  }

  private async advance(t: TurnIdentity, output: Ref, result: TurnResult) {
    const s = this.session;
    let cleanup: () => Promise<void>;
    await s.operations.completeModel(this.lease, output, async manager => {
      const active = await this.verify(manager, t);
      if (s.proposalOnly) check(!result.continuation && !active.contextArtifactId);
      if (result.continuation) check((await this.privateRef(manager, result.continuation)).operationId === t.id);
      const updatedAt = await clock(manager);
      const { spent } = active;
      spent.modelTurns++;
      spent.tools += result.calls.length;
      spent.wallMs = Math.max(1, updatedAt.getTime() - active.createdAt.getTime());
      spent.totalTokens += (result.usage?.normalized.input ?? 0) + (result.usage?.normalized.output ?? 0);
      spent.outputTokens += result.usage?.normalized.output ?? 0;
      spent.costMicros =
        spent.costMicros == null || result.usage?.cost == null
          ? null
          : spent.costMicros + Math.ceil(result.usage.cost * 1e6);
      const updated = await manager.update(
        AiSessionEntity,
        { id: s.id, revision: active.revision },
        {
          revision: active.revision + 1,
          updatedAt,
          spent,
          // Stateless submissions retain their own durable operation outputs.
          // No parallel completion can overwrite another turn's context.
          contextArtifactId: s.proposalOnly ? null : output.id,
          continuationArtifactId: result.continuation?.id ?? null
        }
      );
      check(updated.affected === 1);
      if (t.prior) {
        const old = await this.privateRef(manager, t.prior);
        check(old.operationId !== t.id && !(await manager.existsBy(AiOperationEntity, { outputArtifactId: old.id })));
        await releaseArtifacts(manager, [old]);
        await manager.delete(AiArtifactEntity, { id: old.id });
        cleanup = await s.files.deleteFile(old.objectUuid, manager, true);
      }
    });
    // The durable cleanup entry covers a crash or failed object deletion after commit.
    await cleanup?.().catch(() => undefined);
  }
}
