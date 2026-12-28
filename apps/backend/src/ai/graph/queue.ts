import { randomUUID } from "crypto";

import type { DataSource } from "typeorm";

import type { Claim, Pool } from "../operation/claims";
import type { AiOperationStore } from "../operation/operation-store";
import { aiCancellationError } from "../ai-runtime";
import { AiError } from "../ai.types";
import { AiOperationEntity } from "../operation/operation.entity";

const pendingQueues = new WeakMap<DataSource, Map<Pool, ReadyQueue>>();
export const LEASE_MS = 30000;
type Ticket = {
  resolve: (claim: Claim) => void;
  reject: (reason: unknown) => void;
  signal?: AbortSignal;
  localJob?: string;
  startToken?: string;
  deadline: number;
};

/** A coordinator only bids on callbacks reconstructed from its claimed jobs. SQL picks the owner and winner. */
export class ReadyQueue {
  private readonly waiting = new Map<string, Ticket>();
  private readonly local = new Set<string>();
  private readonly worker = randomUUID();
  private polling = false;
  private notified = false;

  constructor(
    private readonly db: DataSource,
    private readonly operations: AiOperationStore,
    private readonly pool: Pool
  ) {}

  static for(db: DataSource, operations: AiOperationStore, pool: Pool) {
    let queues = pendingQueues.get(db);
    if (!queues) pendingQueues.set(db, (queues = new Map()));
    if (!queues.has(pool)) queues.set(pool, new ReadyQueue(db, operations, pool));
    return queues.get(pool);
  }

  take(id: string, deadline: string, signal?: AbortSignal, localJob?: string, startToken?: string) {
    return new Promise<Claim>((resolve, reject) => {
      if (this.waiting.has(id)) throw new AiError("OPERATION_CONFLICT");
      this.waiting.set(id, { resolve, reject, signal, localJob, startToken, deadline: Date.parse(deadline) });
      this.wake();
    });
  }

  release(localJob?: string) {
    if (localJob) this.local.delete(localJob);
    this.wake();
  }

  private wake() {
    if (!this.waiting.size) return;
    if (this.polling) {
      this.notified = true;
      return;
    }
    this.notified = false;
    this.polling = true;
    this.drain()
      .catch(error => {
        for (const ticket of this.waiting.values()) ticket.reject(error);
        this.waiting.clear();
      })
      .finally(() => {
        this.polling = false;
        // A ticket can arrive between the last drain check and this continuation.
        if (this.notified) this.wake();
        else if (this.waiting.size) setTimeout(() => this.wake(), 120);
      });
  }

  private async drain() {
    for (;;) {
      for (const [id, ticket] of this.waiting) {
        if (ticket.signal?.aborted || ticket.deadline <= Date.now()) {
          this.waiting.delete(id);
          ticket.reject(
            ticket.signal?.aborted ? aiCancellationError(ticket.signal) : new AiError("OPERATION_DEADLINE")
          );
        }
      }
      const eligible = [...this.waiting].filter(([, ticket]) => !this.local.has(ticket.localJob)).map(([id]) => id);
      if (!eligible.length) return;
      const starts = new Map(eligible.map(id => [id, this.waiting.get(id).startToken] as const));
      // eslint-disable-next-line no-await-in-loop -- Recompute eligibility after each grant.
      const claim = await this.operations.claim(this.pool, this.worker, LEASE_MS, eligible, starts);
      if (!claim) {
        // eslint-disable-next-line no-await-in-loop -- Detect blocked tickets after an unsuccessful bid.
        const rows = await this.db.manager
          .createQueryBuilder(AiOperationEntity, "op")
          .select(["op.id", "op.status"])
          .where("op.id IN (:...eligible)", { eligible })
          .andWhere("op.status NOT IN ('ready','claimed','running')")
          .getMany();
        for (const row of rows) {
          this.waiting.get(row.id)?.reject(new AiError("OPERATION_DEPENDENCY_CONFLICT"));
          this.waiting.delete(row.id);
        }
        return;
      }
      const ticket = this.waiting.get(claim.operation.id);
      this.waiting.delete(claim.operation.id);
      if (ticket.localJob) this.local.add(ticket.localJob);
      ticket.resolve(claim);
    }
  }
}
