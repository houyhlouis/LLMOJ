import { Column, Entity, JoinColumn, ManyToOne, PrimaryColumn } from "typeorm";

import { ProblemEntity } from "./problem.entity";

@Entity("problem_statement_revision")
export class ProblemStatementRevisionEntity {
  @PrimaryColumn()
  problemId: number;

  @ManyToOne(() => ProblemEntity, { onDelete: "CASCADE" })
  @JoinColumn({ name: "problemId", foreignKeyConstraintName: "FK_problem_statement_revision_problem" })
  problem: Promise<ProblemEntity>;

  @Column({ type: "bigint" })
  revision: string;

  @Column({ type: "char", length: 64 })
  digest: string;

  @Column({ type: "datetime", precision: 3 })
  updatedAt: Date;
}
