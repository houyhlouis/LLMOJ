import { Entity, JoinColumn, ManyToOne, PrimaryColumn } from "typeorm";

import { ProblemEntity } from "../problem/problem.entity";

/** Content identity survives renames, reuploads and the cleanup of an old manifest's storage ledger. */
@Entity("ai_generated_file")
export class AiGeneratedFileEntity {
  @PrimaryColumn()
  problemId: number;

  @ManyToOne(() => ProblemEntity, { onDelete: "CASCADE" })
  @JoinColumn({ name: "problemId", foreignKeyConstraintName: "FK_ai_generated_file_problem" })
  problem: Promise<ProblemEntity>;

  @PrimaryColumn({ type: "char", length: 64 })
  sha256: string;
}
