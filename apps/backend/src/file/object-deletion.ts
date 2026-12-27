import { createHash } from "crypto";

import { EntityManager, In, IsNull, LessThan, LessThanOrEqual } from "typeorm";

import { FileEntity } from "./file.entity";
import { FilePinEntity, ObjectDeletionEntity as Removal } from "./object-deletion.entity";

import { assertLockLeasesCurrent, assertLockLeasesHeld, LockLeaseLostError } from "../redis/lock-lease";

const BATCH = 250;
const LEASE = 120000;
const TOMBSTONE = 30 * 86400000;
const key = (name: string) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(name)
    ? name
    : createHash("sha256").update(name).digest("hex").slice(0, 36);

export interface RemovalResult {
  requested: number;
  deleted: number;
}

type StoreError = { Key?: string; Code?: string; key?: string; code?: string; Error?: { Key?: string; Code?: string } };
type Remove = (names: string[]) => Promise<StoreError[]>;
type Retained = (manager: EntityManager, names: string[]) => Promise<Set<string>>;

function category(code?: string) {
  if (code === "AccessDenied" || code === "InvalidAccessKeyId") return "AccessDenied";
  if (code === "SlowDown" || code === "ServiceUnavailable") return "Unavailable";
  if (code === "ETIMEDOUT" || code === "TimeoutError") return "Timeout";
  return "StorageError";
}

// S3 quiet mode names only failed keys. A malformed error cannot be attributed
// to any one request, so the entire batch must be retried.
async function outcomes(names: string[], remove: Remove) {
  const failed = new Map<string, string>();
  if (!names.length) return failed;
  await assertLockLeasesCurrent();
  assertLockLeasesHeld();
  try {
    const errors = await remove(names);
    if (!Array.isArray(errors)) throw new Error("No storage acknowledgement");
    for (const error of errors) {
      const name = error.Key ?? error.key ?? error.Error?.Key;
      if (!names.includes(name)) throw new Error("Unidentified removal failure");
      const code = error.Code ?? error.code ?? error.Error?.Code;
      if (code !== "NoSuchKey") failed.set(name, category(code));
    }
  } catch (error) {
    if (error instanceof LockLeaseLostError) throw error;
    for (const name of names) failed.set(name, category(error?.code));
  }
  return failed;
}

export async function pinFile(
  manager: EntityManager,
  uuid: string,
  kind: string,
  holder: string,
  expiresAt: Date = null
) {
  const file = await manager.findOne(FileEntity, {
    select: ["uuid"],
    where: { uuid },
    lock: { mode: "pessimistic_read" }
  });
  if (!file) throw new Error("File unavailable");
  const holderHash = createHash("sha256").update(holder).digest("hex");
  await manager
    .createQueryBuilder()
    .insert()
    .into(FilePinEntity)
    .values({ uuid, kind, holderHash, createdAt: new Date(), expiresAt })
    .orIgnore()
    .execute();
}

// Reduced legacy worker schemas do not have the file outbox. In the full schema
// the hold is created and released inside the artifact owner's transaction.
export async function pinArtifact(manager: EntityManager, row: { id: string; objectUuid: string; expiresAt: Date }) {
  if (manager.connection?.hasMetadata?.(FilePinEntity))
    await pinFile(manager, row.objectUuid, "artifact", row.id, row.expiresAt);
}

export async function releaseArtifacts(manager: EntityManager, rows: { id: string }[]) {
  if (!rows.length || !manager.connection?.hasMetadata?.(FilePinEntity)) return;
  const hashes = rows.map(({ id }) => createHash("sha256").update(id).digest("hex"));
  await manager.delete(FilePinEntity, { kind: "artifact", holderHash: In(hashes) });
}

export async function releaseFilePins(manager: EntityManager, kind: string, holder: string) {
  await manager.delete(FilePinEntity, { kind, holderHash: createHash("sha256").update(holder).digest("hex") });
}

// Called inside the transaction relinquishing ownership, or after listing an
// abandoned key. Repeated requests never reset a retry delay or an active lease.
export async function requestDeletion(manager: EntityManager, files: { uuid: string; sha256?: string }[]) {
  const now = new Date();
  for (let start = 0; start < files.length; start += BATCH) {
    const values = files.slice(start, start + BATCH).map(({ uuid: objectName, sha256 }) => {
      if (!objectName || objectName.startsWith("temporary/") || Buffer.byteLength(objectName) > 1024)
        throw new Error("Invalid storage key");
      return ["minio", key(objectName), objectName, sha256 ?? null, now, now, 0, 0];
    });
    // A completed staging key may have been written again with a still-valid form.
    // eslint-disable-next-line no-await-in-loop -- Bound SQL parameters per batch.
    await manager.query(
      "INSERT INTO object_deletion (storage,uuid,objectName,expectedDigest,requestedAt,nextEligibleAt,attempt,fence) VALUES ? " +
        "ON DUPLICATE KEY UPDATE requestedAt=IF(completedAt IS NULL,requestedAt,VALUES(requestedAt)), " +
        "nextEligibleAt=IF(completedAt IS NULL,nextEligibleAt,VALUES(nextEligibleAt)), " +
        "attempt=IF(completedAt IS NULL,attempt,0), completedAt=NULL",
      [values]
    );
  }
}

export class ObjectDeletionQueue {
  constructor(
    private readonly db: EntityManager,
    private readonly retained: Retained,
    private readonly remove: Remove
  ) {}

  async prune(now = new Date()) {
    const rows = await this.db.find(Removal, {
      select: ["uuid"],
      where: { storage: "minio", completedAt: LessThan(new Date(+now - TOMBSTONE)) },
      take: BATCH
    });
    if (rows.length)
      await this.db.delete(Removal, {
        storage: "minio",
        uuid: In(rows.map(row => row.uuid)),
        completedAt: LessThan(new Date(+now - TOMBSTONE))
      });
  }

  private async claim(ids: string[], now: Date) {
    return await this.db.transaction("READ COMMITTED", async manager => {
      const where = {
        storage: "minio",
        completedAt: IsNull(),
        nextEligibleAt: LessThanOrEqual(now),
        ...(ids && { uuid: In(ids) })
      };
      const rows = await manager.find(Removal, {
        where: [
          { ...where, leaseUntil: IsNull() },
          { ...where, leaseUntil: LessThanOrEqual(now) }
        ],
        order: { nextEligibleAt: "ASC", uuid: "ASC" },
        take: BATCH,
        lock: { mode: "pessimistic_write" }
      });
      if (rows.length)
        await manager.update(
          Removal,
          { storage: "minio", uuid: In(rows.map(r => r.uuid)) },
          {
            leaseUntil: new Date(+now + LEASE),
            attempt: () => "attempt+1",
            fence: () => "fence+1"
          }
        );
      return new Map(rows.map(row => [row.uuid, String(BigInt(row.fence) + BigInt(1))]));
    });
  }

  private async turn(ids: string[], now: Date): Promise<RemovalResult> {
    const claims = await this.claim(ids, now);
    if (!claims.size) return { requested: 0, deleted: 0 };
    // A process that dies here leaves a recoverable lease. Hold the current
    // queue and registry locks through the single bounded storage request.
    return await this.db.transaction("REPEATABLE READ", async manager => {
      const rows = await manager.find(Removal, {
        where: { storage: "minio", uuid: In([...claims.keys()]), completedAt: IsNull() },
        order: { uuid: "ASC" },
        lock: { mode: "pessimistic_write" }
      });
      const active = rows.filter(row => String(row.fence) === claims.get(row.uuid) && row.leaseUntil > now);
      if (active.some(row => key(row.objectName) !== row.uuid || row.objectName.startsWith("temporary/")))
        throw new Error("Invalid stored deletion identity");
      if (!active.length) return { requested: 0, deleted: 0 };
      const retained = await this.retained(
        manager,
        active.map(row => row.objectName)
      );
      const names = active.filter(row => !retained.has(row.objectName)).map(row => row.objectName);
      const errors = await outcomes(names, this.remove);
      const groups = new Map<string, string[]>();
      for (const row of active) {
        const code = retained.has(row.objectName) ? "Retained" : (errors.get(row.objectName) ?? null);
        if (!groups.has(code)) groups.set(code, []);
        groups.get(code).push(row.uuid);
      }
      for (const [errorCode, uuids] of groups) {
        // eslint-disable-next-line no-await-in-loop -- One update per category under the locked fence.
        await manager.update(
          Removal,
          { storage: "minio", uuid: In(uuids) },
          {
            errorCode,
            leaseUntil: null,
            completedAt: errorCode ? null : now,
            nextEligibleAt: errorCode
              ? () => "TIMESTAMPADD(SECOND, LEAST(3600, 30 * POW(2, LEAST(attempt-1, 7))), CURRENT_TIMESTAMP(3))"
              : now
          }
        );
      }
      return { requested: names.length, deleted: names.length - errors.size };
    });
  }

  async drain(names?: string[], now = new Date()): Promise<RemovalResult> {
    if (!names) return await this.turn(null, now);
    const result = { requested: 0, deleted: 0 };
    for (let start = 0; start < names.length; start += BATCH) {
      // eslint-disable-next-line no-await-in-loop -- Bound memory and storage calls.
      const batch = await this.turn(names.slice(start, start + BATCH).map(key), now);
      result.requested += batch.requested;
      result.deleted += batch.deleted;
    }
    return result;
  }
}
