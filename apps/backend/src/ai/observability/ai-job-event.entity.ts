import { Column, Entity, Index, PrimaryGeneratedColumn } from "typeorm";

import type { Span } from "./trace";

import { JsonColumn } from "../../database/json-column";

export interface TraceBatch {
  version: 1;
  traceId?: string;
  sequence?: number;
  spans: Span[];
  omitted: number;
  final: boolean;
}

@Entity("ai_job_event")
@Index("IDX_ai_job_event_expiry", ["expiresAt"])
@Index("IDX_ai_job_event_job", ["jobId", "id"])
export class AiJobEventEntity<T = TraceBatch> {
  @PrimaryGeneratedColumn({ type: "bigint" }) id: string;

  @Column({ type: "varchar", length: 36 }) jobId: string;

  @Column({ type: "varchar", length: 24 }) kind: string;

  @JsonColumn() payload: T;

  @Column({ type: "datetime", precision: 3 }) createdAt: Date;

  @Column({ type: "datetime", precision: 3 }) expiresAt: Date;
}
