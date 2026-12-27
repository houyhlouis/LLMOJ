import { Column, Entity, JoinColumn, ManyToOne, PrimaryColumn } from "typeorm";

import { SubmissionEntity } from "./submission.entity";

import type { ScoringSubmission } from "../contest/contest-scoring";
import { JsonColumn } from "../database/json-column";

export type SubtaskGrade = Pick<ScoringSubmission, "subtasks" | "scoring">;

// One atomic array per verdict. Array positions are the subtask indexes. JSON keeps both
// historical doubles and the exact numerator/denominator strings without decimal rounding.
@Entity("submission_subtask_score")
export class SubmissionSubtaskScoreEntity {
  @ManyToOne(() => SubmissionEntity, { onDelete: "CASCADE" })
  @JoinColumn({ name: "submissionId", foreignKeyConstraintName: "FK_subtask_score_submission" })
  submission: Promise<SubmissionEntity>;

  @PrimaryColumn({ type: "int" }) submissionId: number;
  @Column({ type: "int", nullable: true }) versionId: number;
  @Column({ type: "varchar", length: 36, nullable: true }) taskId: string;
  @Column({ type: "int", nullable: true }) fence: number;
  @Column({ type: "char", length: 64 }) resultDigest: string;
  @Column({ type: "varchar", length: 32 }) status: string;
  @JsonColumn() grade: SubtaskGrade;
  @Column({ type: "datetime", precision: 3 }) updatedAt: Date;
}

@Entity("contest_score_backfill")
export class ContestScoreBackfillEntity {
  @PrimaryColumn({ type: "int" }) id: number;
  @Column({ type: "int" }) lastId: number;
  @Column({ type: "int" }) throughId: number;
}
