import { Column, Entity, JoinColumn, ManyToOne, PrimaryColumn } from "typeorm";

import { ProblemEntity } from "./problem.entity";

@Entity("problem_active_data")
export class ProblemActiveDataEntity {
  @PrimaryColumn()
  problemId: number;

  @ManyToOne(() => ProblemEntity, { onDelete: "CASCADE" })
  @JoinColumn({ name: "problemId", foreignKeyConstraintName: "FK_problem_active_data_problem" })
  problem: Promise<ProblemEntity>;

  @Column()
  versionId: number;

  @Column({ type: "char", length: 64 })
  digest: string;

  // Empty until the publisher has checked the final inputs, including changes by older writers.
  @Column({ type: "char", length: 64 })
  revision: string;

  @Column({ type: "bigint" })
  generation: string;
}
