import { Column, Entity, EntityManager, Index, PrimaryColumn } from "typeorm";

/** Work retained until the storage or queue operation has been acknowledged. */
@Entity("problem_cleanup")
@Index("IDX_problem_cleanup_due", ["availableAt"])
export class ProblemCleanupEntity {
  @PrimaryColumn({ type: "varchar", length: 8 }) kind: "file" | "task";

  @PrimaryColumn({ type: "char", length: 36 }) uuid: string;

  @Column({ type: "datetime", precision: 3 }) availableAt: Date;
}

export async function recordCleanup(manager: EntityManager, kind: ProblemCleanupEntity["kind"], ids: string[]) {
  if (!ids.length) return;
  await manager
    .createQueryBuilder()
    .insert()
    .into(ProblemCleanupEntity)
    .values(ids.map(uuid => ({ kind, uuid, availableAt: new Date() })))
    .orIgnore()
    .execute();
}
