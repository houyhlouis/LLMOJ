import { Column, Entity, JoinColumn, ManyToOne, PrimaryColumn } from "typeorm";

import { ContestEntity } from "./contest.entity";
import { CandidateImage, ContestRejudgeCandidateEntity } from "./contest-rejudge-candidate.entity";

import { JsonColumn } from "../database/json-column";
import type { SubtaskGrade } from "../submission/contest-score-projection.entity";

export type PreparedVerdict = Omit<CandidateImage, "result"> & {
  grade: SubtaskGrade;
  resultDigest: string;
  taskId: string;
  fence: number;
};

// A short-lived optimistic read version shared by concurrent reviewers.
@Entity("contest_grade_generation")
export class ContestGradeGenerationEntity {
  @ManyToOne(() => ContestEntity, { onDelete: "CASCADE" })
  @JoinColumn({ name: "contestId", foreignKeyConstraintName: "FK_grade_generation_contest" })
  contest: Promise<ContestEntity>;

  @PrimaryColumn({ type: "int" }) contestId: number;
  @Column({ type: "char", length: 36 }) token: string;
}

@Entity("contest_grade_delta")
export class ContestGradeDeltaEntity {
  @ManyToOne(() => ContestRejudgeCandidateEntity, { onDelete: "CASCADE" })
  @JoinColumn({ name: "batchId", foreignKeyConstraintName: "FK_grade_delta_candidate" })
  candidate: Promise<ContestRejudgeCandidateEntity>;

  @PrimaryColumn({ type: "int" }) batchId: number;
  @PrimaryColumn({ type: "int" }) submissionId: number;
  @Column({ type: "char", length: 64 }) originalHash: string;
  @Column({ type: "char", length: 64 }) judgedHash: string;
  @JsonColumn() prior: PreparedVerdict;
  @JsonColumn() judged: PreparedVerdict;
}

// A single pointer exposes all, or none, of a large reviewed set. lastId identifies
// the prefix already stored in the ordinary submission, detail and history tables.
@Entity("contest_grade_release")
export class ContestGradeReleaseEntity {
  @ManyToOne(() => ContestEntity, { onDelete: "CASCADE" })
  @JoinColumn({ name: "contestId", foreignKeyConstraintName: "FK_grade_release_contest" })
  contest: Promise<ContestEntity>;

  @PrimaryColumn({ type: "int" }) contestId: number;
  @Column({ type: "int" }) batchId: number;
  @Column({ type: "int" }) actorId: number;
  @Column({ type: "varchar", length: 6 }) action: "apply" | "revert";
  @Column({ type: "datetime", precision: 3 }) activatedAt: Date;
  @Column({ type: "int" }) lastId: number;
}
