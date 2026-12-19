import { Column, Entity, Index, PrimaryColumn } from "typeorm";

export const AI_JOB_ACTION_TTL = 30 * 60 * 1000;

/** An in-flight operator action, independent of the job worker's run token. */
@Entity("ai_job_action")
@Index("IDX_ai_job_action_owner", ["ownerId", "kind", "expiresAt"])
export class AiJobActionEntity {
  @PrimaryColumn({ type: "varchar", length: 36 }) jobId: string;

  @Column({ type: "int" }) ownerId: number;

  @Column({ type: "varchar", length: 8 }) kind: "retry" | "replay";

  @Column({ type: "char", length: 36 }) token: string;

  @Column({ type: "datetime", precision: 3 }) expiresAt: Date;
}
