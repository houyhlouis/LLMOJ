import { Column, Entity, Index, PrimaryColumn, PrimaryGeneratedColumn } from "typeorm";

/** The counts of grade changes already folded into the checkpoint by the compactor. */
@Entity("contest_score_revision")
export class ContestScoreRevisionEntity {
  @PrimaryColumn({ type: "int" }) contestId: number;

  @Column({ type: "bigint", unsigned: true, default: 0 }) officialRevision: string;

  @Column({ type: "bigint", unsigned: true, default: 0 }) virtualRevision: string;
}

/** Grade writers append independent rows even when their read snapshots overlap. */
@Entity("contest_score_change")
@Index("IDX_contest_score_change_scope", ["contestId", "isVirtual"])
export class ContestScoreChangeEntity {
  @PrimaryGeneratedColumn({ type: "bigint", unsigned: true }) id: string;

  @Column({ type: "int" }) contestId: number;

  @Column({ type: "boolean" }) isVirtual: boolean;

  @Column({ type: "int", nullable: true }) submitterId: number;
}
