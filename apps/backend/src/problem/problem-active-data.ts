import { createHash } from "crypto";

import type { EntityManager } from "typeorm";

import { ProblemActiveDataEntity } from "./problem-active-data.entity";
import { ProblemDataVersionEntity } from "./problem-data-version.entity";
import { ProblemEntity } from "./problem.entity";

export type DataPin = Pick<ProblemDataVersionEntity, "id" | "digest">;

type Pointer = Pick<ProblemActiveDataEntity, "problemId" | "versionId" | "digest" | "revision" | "generation">;

// SHA-256 of the sorted definitions in deploy/judging-schema.mjs (without CREATE TRIGGER).
// Reject wrong bodies even when all names and creation timestamps are present.
const guardDefinitions = "f8ae5ce165ea5ba5b4e941125efd931389b1dffc4252557174d09c65d44c8c46";

export async function readGuardSignature(manager: EntityManager): Promise<string | null> {
  const rows: { definition: string; created: string }[] = await manager.query(
    `SELECT CONCAT(TRIGGER_NAME, ' ', ACTION_TIMING, ' ', EVENT_MANIPULATION, ' ON ',
       EVENT_OBJECT_TABLE, ' FOR EACH ROW ', ACTION_STATEMENT) AS definition, CAST(CREATED AS CHAR) AS created
       FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE()`
  );
  if (rows.length !== 10 || rows.some(row => !row.created)) return null;
  rows.sort((a, b) => (a.definition < b.definition ? -1 : a.definition > b.definition ? 1 : 0));
  const definitions = JSON.stringify(rows.map(row => row.definition));
  if (createHash("sha256").update(definitions).digest("hex") !== guardDefinitions) return null;
  return createHash("sha256")
    .update(JSON.stringify(rows.map(row => [row.definition, row.created])))
    .digest("hex");
}

// Bump the format when preprocessing changes. Bind every field and the
// effective sample limit so that even an intact old row can become stale.
function revision(row: Omit<Pointer, "revision">, sampleLimit: number, guards: string | null) {
  return createHash("sha256")
    .update(JSON.stringify([2, guards, sampleLimit, row.problemId, row.versionId, row.digest, String(row.generation)]))
    .digest("hex");
}

/** Caller holds the problem lock. Never select a version's JSON on this path. */
export async function readActiveData(
  manager: EntityManager,
  problem: ProblemEntity,
  sampleLimit: number,
  guards: string | null,
  probe = false
) {
  const query = manager
    .createQueryBuilder(ProblemActiveDataEntity, "a")
    .leftJoin(ProblemDataVersionEntity, "v", "v.id=a.versionId AND v.problemId=a.problemId")
    .select("a.problemId", "problemId")
    .addSelect("a.versionId", "versionId")
    .addSelect("a.digest", "digest")
    .addSelect("a.revision", "revision")
    .addSelect("a.generation", "generation")
    .addSelect("v.digest", "versionDigest")
    .addSelect("v.problemType", "problemType")
    .where("a.problemId=:id", { id: problem.id });
  // The shared problem lock excludes publications. A probe must leave both
  // joined rows unlocked so concurrent repairs never upgrade shared locks.
  if (!probe) query.setLock("pessimistic_read");
  const row = await query.getRawOne<Pointer & { versionDigest: string; problemType: string }>();
  if (!row || String(row.generation) === "0") return { status: "missing" as const };
  const pin = { id: row.versionId, digest: row.digest };
  if (
    row.problemType !== problem.type ||
    row.digest !== row.versionDigest ||
    !/^[a-f0-9]{64}$/.test(row.digest) ||
    !(BigInt(row.generation) > BigInt(0)) ||
    row.revision !== revision(row, sampleLimit, guards)
  )
    return { status: "stale" as const, pin };
  return { status: "valid" as const, pin };
}

/** Serialize concurrent first admissions even when an old problem has no
 * row to lock. The marker is only visible to this repairing transaction. */
export async function lockForRepair(manager: EntityManager, problemId: number) {
  await manager
    .createQueryBuilder()
    .insert()
    .into(ProblemActiveDataEntity)
    .values({ problemId, versionId: 0, revision: "", digest: "", generation: "0" })
    .orUpdate(["problemId"])
    .execute();
}

export async function writeActiveData(
  manager: EntityManager,
  version: ProblemDataVersionEntity,
  sampleLimit: number,
  guards: string | null
) {
  const { problemId } = version;
  const current = await manager.findOne(ProblemActiveDataEntity, {
    where: { problemId },
    lock: { mode: "pessimistic_write" }
  });
  const previous = BigInt(current?.generation || 0);
  const generation = (previous > BigInt(0) ? previous + BigInt(1) : BigInt(1)).toString();
  const next = { problemId, versionId: version.id, digest: version.digest, generation };
  const row = { ...next, revision: revision(next, sampleLimit, guards) };
  if (current) await manager.update(ProblemActiveDataEntity, { problemId }, row);
  else await manager.insert(ProblemActiveDataEntity, row);
}
