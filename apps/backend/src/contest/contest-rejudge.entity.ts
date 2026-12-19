import { Column, Entity, Index, JoinColumn, ManyToOne, PrimaryColumn, PrimaryGeneratedColumn } from "typeorm";

import { ContestEntity } from "./contest.entity";

import { JsonColumn } from "../database/json-column";

export const itemStatuses = ["queued", "dispatched", "done", "skipped", "failed"] as const;
export type RejudgeItemStatus = (typeof itemStatuses)[number];
export type RejudgeBatchState = "running" | "completed" | "stopped" | "cancelled";

@Entity("contest_rejudge_batch")
@Index("IDX_rejudge_operation", ["operationId"], { unique: true })
@Index("IDX_rejudge_contest", ["contestId", "id"])
@Index("IDX_rejudge_schedule", ["workAfter", "id"])
export class ContestRejudgeBatchEntity {
  @PrimaryGeneratedColumn() id: number;

  @Column({ type: "char", length: 36 }) operationId: string;

  @ManyToOne(() => ContestEntity, { onDelete: "CASCADE" })
  @JoinColumn({ name: "contestId", foreignKeyConstraintName: "FK_rejudge_contest" })
  contest: Promise<ContestEntity>;

  @Column() contestId: number;

  @Column() operatorId: number;

  @Column({ length: 24 }) operatorName: string;

  // A manager who explicitly resumes the batch authorizes its remaining work.
  @Column() actingOperatorId: number;

  @JsonColumn({ nullable: true }) selection: number[];

  @JsonColumn() pins: { problemId: number; dataVersionId: number }[];

  @Column() cutoff: number;

  @Column({ type: "varchar", length: 12 }) state: RejudgeBatchState;

  @Column({ type: "varchar", length: 40, nullable: true }) reason: string;

  @Column({ type: "datetime", precision: 3 }) createdAt: Date;

  @Column({ type: "datetime", precision: 3, nullable: true }) finishedAt: Date;

  // While leased, workAfter is the database-clock expiry. Otherwise it paces the next slice.
  @Column({ type: "datetime", precision: 3, nullable: true }) workAfter: Date;

  @Column({ type: "char", length: 36, nullable: true }) leaseToken: string;
}

@Entity("contest_rejudge_item")
@Index("IDX_rejudge_work", ["batchId", "status", "submissionId"])
@Index("IDX_rejudge_pin", ["dataVersionId", "status"])
@Index("IDX_rejudge_task", ["taskId"], { unique: true })
export class ContestRejudgeItemEntity {
  @ManyToOne(() => ContestRejudgeBatchEntity, { onDelete: "CASCADE" })
  @JoinColumn({ name: "batchId", foreignKeyConstraintName: "FK_rejudge_item_batch" })
  batch: Promise<ContestRejudgeBatchEntity>;

  @PrimaryColumn({ type: "int" }) batchId: number;

  // No submission FK: a removed submission still has a visible outcome in this operation.
  @PrimaryColumn({ type: "int" }) submissionId: number;

  @Column() submitterId: number;

  @Column() problemId: number;

  @Column({ type: "int", nullable: true }) dataVersionId: number;

  @Column({ type: "varchar", length: 12 }) status: RejudgeItemStatus;

  @Column({ type: "varchar", length: 40, nullable: true }) reason: string;

  @Column({ type: "char", length: 36, nullable: true }) taskId: string;

  @Column({ type: "datetime", precision: 3, nullable: true }) finishedAt: Date;
}
