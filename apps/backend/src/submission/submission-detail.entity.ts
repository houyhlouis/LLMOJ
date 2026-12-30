import { Entity, PrimaryColumn, OneToOne, Column, JoinColumn, Index, Unique } from "typeorm";

import { SubmissionProgress } from "./submission-progress.interface";
import type { GradeEvidence } from "./submission-grade";
import { SubmissionEntity } from "./submission.entity";

import { JsonColumn } from "../database/json-column";

/** Local result metadata, stored with the verdict so a rejudge assigns a new time and machine. */
export type StoredSubmissionProgress = SubmissionProgress & {
  completion?: {
    judgedAt: string;
    judgeMachineId: number | null;
    taskId?: string;
    fence?: number;
    scoring?: GradeEvidence;
  };
};

@Entity("submission_detail")
// The unique index TypeORM 0.3.7 also made for this one-to-one primary key; newer TypeORM leaves it out, so it
// is declared to keep the schema of existing and new installations the same
@Unique("REL_23be757795c044a246c82e414e", ["submissionId"])
export class SubmissionDetailEntity {
  @OneToOne(() => SubmissionEntity, { onDelete: "CASCADE" })
  @JoinColumn()
  submission: Promise<SubmissionEntity>;

  @PrimaryColumn()
  submissionId: number;

  @JsonColumn()
  content: unknown;

  @Column({ type: "char", length: 36, nullable: true })
  @Index({ unique: true })
  fileUuid: string;

  @JsonColumn({ nullable: true })
  result: StoredSubmissionProgress;

  // An old writer cannot clear this marker. MariaDB sets it on every change
  // to the detail, even when the next verdict has the same score and status.
  @Column({
    type: "datetime",
    precision: 3,
    nullable: true,
    default: () => "CURRENT_TIMESTAMP(3)",
    onUpdate: "CURRENT_TIMESTAMP(3)",
    select: false,
    insert: false,
    update: false
  })
  scoreInvalidatedAt?: Date;
}
