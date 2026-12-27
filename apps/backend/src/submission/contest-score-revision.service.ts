import { Injectable, OnModuleInit, OnModuleDestroy } from "@nestjs/common";
import { InjectDataSource } from "@nestjs/typeorm";

import {
  DataSource,
  EntityManager,
  EntitySubscriberInterface,
  In,
  SelectQueryBuilder,
  TransactionCommitEvent,
  TransactionRollbackEvent
} from "typeorm";

import { ContestScoreChangeEntity, ContestScoreRevisionEntity } from "./contest-score-revision.entity";

import type { AccessSnapshot } from "../access/access-transaction";
import { logger } from "../logger";
import { RedisService } from "../redis/redis.service";

// Keep the legacy invalidation keys for rolling upgrades. Only SQL determines cache validity.
const REVISION_KEEP_SECONDS = 30 * 24 * 60 * 60;
const CHANGED_CONTESTS = "changedContestScoreKeys";

const revisionKey = (contestId: number, virtual: boolean) =>
  virtual ? `contest-virtual-score-revision:${contestId}` : `contest-score-revision:${contestId}`;

const COMPACTION_INTERVAL = 10000;
const BATCH = 5000;

function tableName(
  db: EntityManager | DataSource,
  entity: typeof ContestScoreRevisionEntity | typeof ContestScoreChangeEntity
) {
  const { metadata } = db.getRepository(entity);
  return metadata.connection.driver.escape(metadata.tableName);
}

// Read the checkpoint and all remaining increments in one statement, even at READ COMMITTED.
// IDs can commit out of order. Only the number of visible increments identifies the revision.
function revisionSql(db: EntityManager | DataSource, parameter: "?" | ":contestId") {
  const checkpoint = tableName(db, ContestScoreRevisionEntity);
  const changes = tableName(db, ContestScoreChangeEntity);
  return `SELECT CAST(COALESCE((SELECT officialRevision FROM ${checkpoint} WHERE contestId=${parameter}),0)
              + COUNT(CASE WHEN isVirtual=0 THEN 1 END) AS CHAR) official,
            CAST(COALESCE((SELECT virtualRevision FROM ${checkpoint} WHERE contestId=${parameter}),0)
              + COUNT(CASE WHEN isVirtual=1 THEN 1 END) AS CHAR) \`virtual\`
       FROM ${changes} WHERE contestId=${parameter}`;
}

interface ScoreRevision {
  official: string;
  virtual: string;
}

const boardRevisions = new WeakMap<AccessSnapshot, ScoreRevision & { contestId: number }>();

/** The aggregate contributes exactly one row regardless of the number of slots.
 * Keep both revisions as decimal strings, scoped to this read-only view. */
export async function slotsWithRevision<T>(view: AccessSnapshot, contestId: number, slots: SelectQueryBuilder<T>) {
  const { raw, entities } = await slots
    .innerJoin(`(${revisionSql(view.snapshot, ":contestId")})`, "rev", "1=1")
    .addSelect("rev.official", "official")
    .addSelect("rev.virtual", "virtual")
    .setParameter("contestId", contestId)
    .getRawAndEntities<ScoreRevision>();
  if (raw.length) boardRevisions.set(view, { contestId, official: raw[0].official, virtual: raw[0].virtual });
  return entities;
}

export async function contestScoreRevision(db: EntityManager | DataSource, contestId: number) {
  const [row]: ScoreRevision[] = await db.query(revisionSql(db, "?"), [contestId, contestId, contestId]);
  return row.official === "0" && row.virtual === "0" ? null : row;
}

@Injectable()
export class ContestScoreRevisionService implements EntitySubscriberInterface, OnModuleInit, OnModuleDestroy {
  private timer: ReturnType<typeof setInterval>;
  private compacting: Promise<unknown>;

  constructor(
    @InjectDataSource()
    private readonly connection: DataSource,
    private readonly redisService: RedisService
  ) {}

  onModuleInit(): void {
    this.connection.subscribers.push(this);
    this.timer = setInterval(() => {
      if (this.compacting) return;
      this.compacting = this.compact()
        .catch(error => logger.warn(`Contest score compaction deferred: ${error}`))
        .finally(() => {
          this.compacting = undefined;
        });
    }, COMPACTION_INTERVAL);
    this.timer.unref();
  }

  async onModuleDestroy() {
    clearInterval(this.timer);
    await this.compacting;
    const index = this.connection.subscribers.indexOf(this);
    if (index !== -1) this.connection.subscribers.splice(index, 1);
  }

  /** Only compactors write the checkpoint. A crash commits either both sides of the transfer or neither. */
  async compact(): Promise<number> {
    return await this.connection.transaction("READ COMMITTED", async manager => {
      // Leave uncommitted grades and other workers' rows for a later pass. No ID watermark is safe.
      const rows = await manager
        .createQueryBuilder(ContestScoreChangeEntity, "delta")
        .orderBy("delta.id")
        .take(BATCH)
        .setLock("pessimistic_write")
        .setOnLocked("skip_locked")
        .getMany();
      if (!rows.length) return 0;
      const counts = new Map<number, [number, number]>();
      for (const row of rows) {
        const pair = counts.get(row.contestId) ?? [0, 0];
        pair[Number(row.isVirtual)]++;
        counts.set(row.contestId, pair);
      }
      const checkpoint = tableName(manager, ContestScoreRevisionEntity);
      // Multiple backends can compact disjoint batches. Lock their checkpoints in contest order.
      const values = [...counts].sort(([a], [b]) => a - b).map(([id, pair]) => [id, ...pair]);
      await manager.query(
        `INSERT INTO ${checkpoint} (contestId, officialRevision, virtualRevision) VALUES ?
         ON DUPLICATE KEY UPDATE officialRevision=officialRevision+VALUES(officialRevision),
           virtualRevision=virtualRevision+VALUES(virtualRevision)`,
        [values]
      );
      await manager.delete(ContestScoreChangeEntity, { id: In(rows.map(row => row.id)) });
      return rows.length;
    });
  }

  /** Advance once per grade write, including writes inside savepoints. Only announcements are coalesced. */
  async noteChange(manager: EntityManager, contestId: number, virtual = false): Promise<void> {
    const changes = tableName(manager, ContestScoreChangeEntity);
    await manager.query(`INSERT INTO ${changes} (contestId, isVirtual) VALUES (?, ?)`, [contestId, Number(virtual)]);
    const key = revisionKey(contestId, virtual);
    const { queryRunner } = manager;
    if (!queryRunner?.isTransactionActive) {
      this.advance([key]);
      return;
    }
    if (!queryRunner.data[CHANGED_CONTESTS]) queryRunner.data[CHANGED_CONTESTS] = new Set<string>();
    queryRunner.data[CHANGED_CONTESTS].add(key);
  }

  afterTransactionCommit(event: TransactionCommitEvent): void {
    // A savepoint was released, not the transaction committed
    if (event.queryRunner.isTransactionActive) return;
    const changed: Set<string> = event.queryRunner.data?.[CHANGED_CONTESTS];
    if (!changed) return;
    delete event.queryRunner.data[CHANGED_CONTESTS];
    this.advance([...changed]);
  }

  afterTransactionRollback(event: TransactionRollbackEvent): void {
    if (!event.queryRunner.isTransactionActive) delete event.queryRunner.data?.[CHANGED_CONTESTS];
  }

  /** Virtual timelines include the official prefix, so both counters affect them. */
  async revision(
    contestId: number,
    virtual = false,
    db: EntityManager | DataSource | AccessSnapshot = this.connection
  ): Promise<string> {
    const known = "snapshot" in db ? boardRevisions.get(db) : undefined;
    const row =
      known?.contestId === contestId
        ? known
        : await contestScoreRevision("snapshot" in db ? db.snapshot : db, contestId);
    const official = row?.official ?? "0";
    return virtual ? `${official}:${row?.virtual ?? "0"}` : official;
  }

  // A failed announcement cannot affect the grade or hide its committed revision.
  private advance(keys: string[]): void {
    Promise.all(keys.map(key => this.redisService.increment(key, REVISION_KEEP_SECONDS))).catch(e =>
      logger.warn(`Failed to update contest score revisions: ${e}`)
    );
  }
}
