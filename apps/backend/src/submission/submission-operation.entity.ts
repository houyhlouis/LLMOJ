import { Column, Entity, Index, PrimaryColumn } from "typeorm";

/** Deleting a record must not free its operation key for an accidental second admission. */
@Entity("submission_operation")
@Index("IDX_submission_operation_age", ["acceptedAt"])
export class SubmissionOperationEntity {
  @PrimaryColumn({ type: "int" }) ownerId: number;

  @PrimaryColumn({ type: "char", length: 36 }) operationId: string;

  @PrimaryColumn({ type: "varchar", length: 64 }) resource: string;

  @Column({ type: "char", length: 64 }) digest: string;

  @Column({ type: "datetime", precision: 3 }) acceptedAt: Date;

  // The resource prefix determines whether the ID identifies a submission, Hack, evaluation or problem.
  @Column({ type: "int", name: "submissionId" }) recordId: number;
}
