import { Column, Entity, JoinColumn, ManyToOne, PrimaryColumn } from "typeorm";

import { ContestRejudgeBatchEntity } from "./contest-rejudge.entity";

import { JsonColumn } from "../database/json-column";
import type { SubmissionEntity } from "../submission/submission.entity";
import type { StoredSubmissionProgress } from "../submission/submission-detail.entity";

export const candidateMode = () => process.env.LLMOJ_CONTEST_REJUDGE_CANDIDATES === "1";

export type CandidatePhase = "pending" | "applied" | "discarded" | "reverted" | "stale";
export type CandidateImage = Pick<
  SubmissionEntity,
  "status" | "score" | "timeUsed" | "memoryUsed" | "totalOccupiedTime" | "problemDataVersionId" | "judgeRuntimeId"
> & { result: StoredSubmissionProgress };

@Entity("contest_rejudge_candidate")
export class ContestRejudgeCandidateEntity {
  @ManyToOne(() => ContestRejudgeBatchEntity, { onDelete: "CASCADE" })
  @JoinColumn({ name: "batchId", foreignKeyConstraintName: "FK_candidate_batch" })
  batch: Promise<ContestRejudgeBatchEntity>;

  @PrimaryColumn({ type: "int" }) batchId: number;

  @Column({ type: "varchar", length: 12 }) phase: CandidatePhase;

  @Column({ type: "char", length: 64 }) baseline: string;

  @Column({ type: "char", length: 64, nullable: true }) published: string;

  // Audit ID of the last publication or revert, in the same transaction as the official results.
  @Column({ type: "int", nullable: true }) revision: number;
}

@Entity("contest_rejudge_candidate_result")
export class ContestRejudgeCandidateResultEntity {
  @ManyToOne(() => ContestRejudgeCandidateEntity, { onDelete: "CASCADE" })
  @JoinColumn({ name: "batchId", foreignKeyConstraintName: "FK_candidate_result_batch" })
  candidate: Promise<ContestRejudgeCandidateEntity>;

  @PrimaryColumn({ type: "int" }) batchId: number;

  @PrimaryColumn({ type: "int" }) submissionId: number;

  @JsonColumn() prior: CandidateImage;

  @JsonColumn({ nullable: true }) judged: CandidateImage;
}
