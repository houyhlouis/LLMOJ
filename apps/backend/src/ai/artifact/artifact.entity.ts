import { Column, Entity, Index, PrimaryColumn } from "typeorm";

import { JsonColumn } from "../../database/json-column";
import type { Artifact, Ref } from "../v2/contracts";

@Entity("ai_artifact")
@Index("IDX_ai_artifact_expiry", ["expiresAt"])
@Index("IDX_ai_artifact_operation", ["operationId"])
@Index("IDX_ai_artifact_object", ["objectUuid"])
@Index("IDX_ai_artifact_digest", ["ownerId", "digest"])
@Index("UQ_ai_artifact_revision", ["jobId", "role", "nameHash", "revision"], { unique: true })
export class AiArtifactEntity {
  @PrimaryColumn({ type: "varchar", length: 36 }) id: string;
  @Column() ownerId: number;
  @Column({ type: "varchar", length: 36 }) jobId: string;
  @Column({ type: "varchar", length: 36, nullable: true }) sessionId: string;
  @Column({ type: "varchar", length: 32 }) role: Artifact["role"];
  @Column({ type: "char", length: 64 }) nameHash: string;
  @Column() revision: number;
  @Column({ type: "char", length: 64 }) digest: string;
  @Column({ type: "bigint" }) size: string;
  @Column({ type: "varchar", length: 24 }) visibility: Artifact["visibility"];
  @Column({ type: "varchar", length: 32 }) origin: Artifact["origin"];
  @JsonColumn() parentIds: { version: 1; refs: Ref[] };
  @Column({ type: "varchar", length: 36 }) objectUuid: string;
  @Column({ type: "varchar", length: 36, nullable: true }) operationId: string;
  @Column({ type: "datetime", precision: 3 }) createdAt: Date;
  @Column({ type: "datetime", precision: 3, nullable: true }) expiresAt: Date;
}
