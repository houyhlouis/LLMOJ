import { createHash, randomUUID } from "crypto";

import { Injectable } from "@nestjs/common";
import { InjectDataSource } from "@nestjs/typeorm";

import { DataSource, EntityManager, LessThan } from "typeorm";

import type { AuthorReservation } from "./model/author-wave";
import { assertSession } from "./operation/dependencies";
import { lockRun, type JobRun } from "./operation/job-lock";
import { lockLease } from "./operation/lease";
import { admittedSettings } from "./configuration/site";

import { currentNode } from "./graph/context";
import { dispatchIntent } from "./graph/transport";
import { AiModelBudgetEntity } from "./ai-model-budget.entity";
import { AiReservationEntity } from "./ai-reservation.entity";
import { dropHolds, reserveTask, taskRequest } from "./model/budget";
import {
  AiAdmission,
  AiRequestMetadata,
  AiUsageRecord,
  aiCancellationError,
  currentAiRuntime,
  isBillableRequest
} from "./ai-runtime";
import { AiError } from "./ai.types";

import { afterPrimary } from "../database/primary-key";

import { AiPolicy, AiPolicyService } from "../settings/ai-policy.service";
import { transactionWithRetry } from "../database/transaction-retry";
import { UserEntity } from "../user/user.entity";

export const AI_BUDGET_WINDOW_MS = 24 * 3600 * 1000;
const RESERVATION_RETENTION_MS = 48 * 3600 * 1000;
const BILLABLE_USAGE_SQL =
  "((target = 'llm' AND operation = 'generate') OR (target = 'search' AND operation IN ('search', 'tools/call')))";
/** A local refusal proves no request left the server. Upstream HTTP errors alone do not establish zero usage. */
const UNBILLED_ERRORS = new Set(["PRIVATE_ENDPOINT_BLOCKED"]);

export interface AiBudgetUsage {
  /** Reported tokens in the window plus tokens held for unconfirmed requests. */
  tokens: number;
  /** Billable requests in the window, including those still running. */
  requests: number;
  /** Tokens held for requests that are running or whose usage the provider didn't report. */
  heldTokens: number;
}

export function aiResponseHash(
  jobId: string | undefined,
  host: string,
  responseId: string,
  accountBinding?: string,
  generationId?: string
): string {
  return createHash("sha256")
    .update(
      `${jobId || "connection"}\n${host}\n${responseId}${accountBinding ? `\n${accountBinding}` : ""}${generationId ? `\ngeneration:${generationId}` : ""}`
    )
    .digest("hex");
}

/**
 * The single admission point for AI provider requests (see meterProviderRequest): the site-wide pause, the number
 * of simultaneous requests, each job's request limit, and each account's 24-hour budget. A billable request holds a
 * conservative reservation until the provider reports its real usage.
 */
@Injectable()
export class AiAdmissionService {
  private running = 0;

  private waiting = new Set<() => void>();

  private lastCleanup = 0;

  constructor(
    @InjectDataSource() private readonly db: DataSource,
    private readonly policies: AiPolicyService
  ) {}

  /** Provider requests running and waiting for a slot in this process. */
  load(): { running: number; waiting: number } {
    return { running: this.running, waiting: this.waiting.size };
  }

  async admit(
    ownerId: number,
    jobId: string | undefined,
    metadata: AiRequestMetadata,
    signal?: AbortSignal
  ): Promise<AiAdmission> {
    signal = currentAiRuntime()?.signal ?? signal;
    let policy = await this.policies.get();
    let waited = false;
    // Jobs wait for a free slot; a request someone is waiting for in the browser is refused instead.
    for (;;) {
      if (signal?.aborted) throw aiCancellationError(signal);
      if (policy.paused) throw new AiError("AI_PAUSED");
      if (this.running < policy.concurrentRequests) break;
      if (!jobId) throw new AiError("AI_BUSY");
      // eslint-disable-next-line no-await-in-loop -- Waiting for a slot; each pass re-reads the policy.
      await this.wait(signal);
      waited = true;
      // eslint-disable-next-line no-await-in-loop -- See above.
      policy = await this.policies.get();
    }
    const admitted = admittedSettings();
    if (jobId && admitted) policy = { ...policy, jobRequests: admitted.jobRequests };
    this.running++;
    const billable = isBillableRequest(metadata);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.running--;
      const waiting = [...this.waiting];
      this.waiting.clear();
      for (const wake of waiting) wake();
    };
    try {
      // Permission may have changed while waiting in the provider queue.
      if (waited) await currentAiRuntime()?.checkActive?.();
      const reservationId = billable ? await this.reserve(ownerId, jobId, metadata, policy) : undefined;
      this.cleanup();
      return { reservationId, release };
    } catch (error) {
      release();
      throw error;
    }
  }

  private wait(signal?: AbortSignal) {
    return new Promise<void>(resolve => {
      let timer: ReturnType<typeof setTimeout> = null;
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", done);
        this.waiting.delete(done);
        resolve();
      };
      // Re-check now and then: the policy may have changed, or a slot freed in a request that failed early.
      timer = setTimeout(done, 1000);
      signal?.addEventListener("abort", done, { once: true });
      this.waiting.add(done);
    });
  }

  // With the owner locked, settlement replaces the open reservation with
  // usage atomically. A provider slot may still be held after that commit.
  private async reservedRequests(manager: EntityManager, ownerId: number, jobId: string) {
    const [row] = await manager.query(
      `SELECT (SELECT COUNT(DISTINCT COALESCE(generationId, id)) FROM ai_usage
        WHERE ownerId = ? AND jobId = ? AND ${BILLABLE_USAGE_SQL}) +
        (SELECT COUNT(*) FROM ai_reservation WHERE ownerId = ? AND jobId = ? AND settledAt IS NULL) AS requests`,
      [ownerId, jobId, ownerId, jobId]
    );
    return Number(row.requests);
  }

  async reserveAuthors(run: JobRun, requests: AuthorReservation[]) {
    if (requests.length > 3) throw new AiError("AI_BUDGET_EXCEEDED");
    const { ownerId, jobId } = run;
    const held = requests.map(() => randomUUID());
    const lock = async (manager: EntityManager) => {
      if (!(await manager.findOne(UserEntity, { where: { id: ownerId }, lock: { mode: "pessimistic_write" } })))
        throw new AiError("PERMISSION_DENIED");
    };
    await transactionWithRetry(this.db, "READ COMMITTED", async manager => {
      await lockRun(manager, run);
      for (const { request } of requests) {
        // eslint-disable-next-line no-await-in-loop -- Same locked job and transaction.
        await assertSession(manager, run, request.sessionId);
      }
      await lock(manager);
      const policy = await this.policies.get(manager);
      if (policy.paused) throw new AiError("AI_PAUSED");
      // A worker can die after reserving the wave but before it has a slot.
      await dropHolds(manager, ownerId, jobId, () => true);
      if (!held.length) return;
      const entries = (await manager.findOneBy(AiModelBudgetEntity, { ownerId, jobId }))?.ledger.entries ?? [];
      const pending = requests
        .map((r, i) => ({ ...r, id: held[i] }))
        .filter(({ request }) => !entries.some(row => row.generationId === request.generationId));
      const used = await this.usage(ownerId, manager);
      const tokens = pending.reduce((n, p) => n + p.metadata.reserveTokens, 0);
      if (
        (policy.userDailyRequests && used.requests + pending.length > policy.userDailyRequests) ||
        (policy.userDailyTokens && used.tokens + tokens > policy.userDailyTokens)
      )
        throw new AiError("AI_BUDGET_EXCEEDED");
      const cap = admittedSettings()?.jobRequests ?? policy.jobRequests;
      if (cap && (await this.reservedRequests(manager, ownerId, jobId)) + pending.length > cap)
        throw new AiError("AI_JOB_REQUEST_LIMIT");
      for (const { id, metadata, request } of pending) {
        // eslint-disable-next-line no-await-in-loop -- Each entry must see all preceding holds.
        await reserveTask(manager, ownerId, jobId, metadata, request, cap, id);
        // eslint-disable-next-line no-await-in-loop -- All reservations commit together before any dispatch.
        await manager.insert(AiReservationEntity, {
          id,
          ownerId,
          jobId,
          tokens: metadata.reserveTokens,
          responseHash: null
        });
      }
    });
    return async () => {
      if (!held.length) return;
      await transactionWithRetry(this.db, "READ COMMITTED", async manager => {
        await lock(manager);
        await dropHolds(manager, ownerId, jobId, id => held.some(h => h === id));
      });
    };
  }

  private async reserve(ownerId: number, jobId: string | undefined, metadata: AiRequestMetadata, policy: AiPolicy) {
    const tokens = metadata.reserveTokens || 0;
    const task = taskRequest.getStore();
    const graph = ["model", "search"].includes(currentNode()?.operation.kind) ? currentNode() : undefined;
    if (!task && !graph && !(jobId && policy.jobRequests) && !policy.userDailyTokens && !policy.userDailyRequests)
      return undefined;
    if (policy.userDailyTokens && tokens > policy.userDailyTokens) throw new AiError("AI_REQUEST_EXCEEDS_BUDGET");
    return await transactionWithRetry(this.db, graph ? "READ COMMITTED" : undefined, async manager => {
      // Acquire the job and lease before the owner, as in publication. The intent rolls back
      // with a refused reservation. The transport cannot start until this transaction commits.
      if (graph?.operation.kind === "model") await dispatchIntent(manager, metadata);
      if (graph?.operation.kind === "search") await lockLease(manager, graph.lease);
      // Under REPEATABLE READ even the policy lookup would pin a usage snapshot from
      // before competing reservations committed. Lock the owner before any consistent read.
      if (!(await manager.findOne(UserEntity, { where: { id: ownerId }, lock: { mode: "pessimistic_write" } })))
        throw new AiError("PERMISSION_DENIED");
      policy = await this.policies.get(manager);
      const captured = admittedSettings();
      if (jobId && captured) policy = { ...policy, jobRequests: captured.jobRequests };
      if (policy.paused) throw new AiError("AI_PAUSED");
      if (task && graph?.operation.kind === "model" && task.author)
        await dropHolds(manager, ownerId, jobId, (_, generation) => generation === task.generationId);
      const cap = Math.min(
        policy.jobRequests || Infinity,
        graph && !task ? graph.operation.limits.modelTurns : Infinity
      );
      if (jobId && Number.isFinite(cap) && (await this.reservedRequests(manager, ownerId, jobId)) >= cap)
        throw new AiError("AI_JOB_REQUEST_LIMIT");
      if (policy.userDailyRequests || policy.userDailyTokens) {
        const used = await this.usage(ownerId, manager);
        if (
          (policy.userDailyRequests && used.requests + 1 > policy.userDailyRequests) ||
          (policy.userDailyTokens && used.tokens + tokens > policy.userDailyTokens)
        )
          throw new AiError("AI_BUDGET_EXCEEDED");
      }
      if (task) await reserveTask(manager, ownerId, jobId, metadata, task, policy.jobRequests);
      const id = randomUUID();
      await manager.insert(AiReservationEntity, { id, ownerId, jobId: jobId || null, tokens, responseHash: null });
      return id;
    });
  }

  async usage(ownerId: number, manager: EntityManager = this.db.manager): Promise<AiBudgetUsage> {
    const since = new Date(Date.now() - AI_BUDGET_WINDOW_MS);
    const [reported] = await manager.query(
      `SELECT COALESCE(SUM(${BILLABLE_USAGE_SQL}), 0) AS requests,
        COALESCE(SUM(COALESCE(inputTokens, 0) + COALESCE(outputTokens, 0)), 0) AS tokens
        FROM ai_usage WHERE ownerId = ? AND createdAt >= ?`,
      [ownerId, since]
    );
    const [held] = await manager.query(
      `SELECT COALESCE(SUM(tokens), 0) AS tokens, COALESCE(SUM(settledAt IS NULL), 0) AS requests
        FROM ai_reservation WHERE ownerId = ? AND createdAt >= ?`,
      [ownerId, since]
    );
    return {
      tokens: Number(reported.tokens) + Number(held.tokens),
      requests: Number(reported.requests) + Number(held.requests),
      heldTokens: Number(held.tokens)
    };
  }

  /**
   * Called with the usage record, inside its transaction. A reservation is released when the provider reports the
   * request's usage, or nothing was billed; otherwise its unreported remainder keeps counting for 24 hours. Reported partial usage is not counted twice.
   */
  async settle(
    manager: EntityManager,
    ownerId: number,
    jobId: string | undefined,
    record: AiUsageRecord,
    reservationId: string | undefined,
    confirmed: boolean,
    responseHash: string | null
  ) {
    const reservations = manager.getRepository(AiReservationEntity);
    const handle = record.pendingResponseId || record.responseId;
    const knownResponseHash =
      responseHash ||
      (handle
        ? aiResponseHash(
            jobId,
            record.host,
            handle,
            record.accountBinding,
            record.requestAttempt != null ? record.generationId : undefined
          )
        : null);
    if (knownResponseHash && confirmed) await reservations.delete({ ownerId, responseHash: knownResponseHash });
    const reportedTokens = Math.max(0, Number(record.inputTokens || 0) + Number(record.outputTokens || 0));
    if (!reservationId) {
      if (knownResponseHash && !confirmed && reportedTokens)
        await reservations.update(
          { ownerId, responseHash: knownResponseHash },
          { tokens: () => `GREATEST(0, tokens - ${reportedTokens})` }
        );
      return;
    }
    if (confirmed || record.target === "search" || UNBILLED_ERRORS.has(record.errorCode))
      await reservations.delete({ id: reservationId, ...afterPrimary(manager, { ownerId }) });
    else
      await reservations.update(
        { id: reservationId, ...afterPrimary(manager, { ownerId }) },
        {
          settledAt: new Date(),
          ...(reportedTokens ? { tokens: () => `GREATEST(0, tokens - ${reportedTokens})` } : {}),
          ...(knownResponseHash ? { responseHash: knownResponseHash } : {})
        }
      );
  }

  private cleanup() {
    if (Date.now() - this.lastCleanup < 3600 * 1000) return;
    this.lastCleanup = Date.now();
    this.db
      .getRepository(AiReservationEntity)
      .delete({ createdAt: LessThan(new Date(Date.now() - RESERVATION_RETENTION_MS)) })
      .catch(() => undefined);
  }
}
