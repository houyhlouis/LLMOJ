import { Column, Entity, Index, PrimaryColumn } from "typeorm";

import { JsonColumn } from "../../database/json-column";
import type { Dependency, Limits, Operation, operationOutcome, operationStatus } from "../v2/contracts";
import type { Parsed } from "../v2/schema";

@Entity("ai_session")
@Index("IDX_ai_session_expiry", ["expiresAt"])
@Index("IDX_ai_session_owner", ["ownerId", "status", "updatedAt"])
@Index("UQ_ai_session_role", ["jobId", "role", "ordinal"], { unique: true })
export class AiSessionEntity {
  @PrimaryColumn({ type: "varchar", length: 36 }) id: string;
  @Column({ type: "varchar", length: 36 }) jobId: string;
  @Column() ownerId: number;
  @Column({ type: "varchar", length: 32 }) role: string;
  @Column() ordinal: number;
  @Column({ type: "char", length: 64 }) bindingHash: string;
  @Column({ type: "char", length: 64 }) capabilitiesHash: string;
  @Column({ type: "varchar", length: 200 }) model: string;
  @Column({ type: "char", length: 64 }) policyHash: string;
  @Column({ type: "varchar", length: 36, nullable: true }) contextArtifactId: string;
  @Column({ type: "varchar", length: 36, nullable: true }) continuationArtifactId: string;
  @JsonColumn() budget: Limits;
  @JsonColumn() spent: Limits;
  @Column({ type: "varchar", length: 24 }) status: "active" | "closed" | "cancelled";
  @Column() revision: number;
  @Column({ type: "datetime", precision: 3 }) createdAt: Date;
  @Column({ type: "datetime", precision: 3 }) updatedAt: Date;
  @Column({ type: "datetime", precision: 3 }) expiresAt: Date;
}

@Entity("ai_operation")
@Index("IDX_ai_operation_expiry", ["expiresAt"])
@Index("IDX_ai_operation_job", ["jobId", "status"])
@Index("IDX_ai_operation_owner", ["ownerId", "status", "createdAt"])
@Index("IDX_ai_operation_lease", ["status", "leaseUntil"])
@Index("IDX_ai_operation_ready", ["status", "nextEligibleAt", "id"])
@Index("UQ_ai_operation_logical", ["jobId", "logicalKey"], { unique: true })
export class AiOperationEntity {
  @PrimaryColumn({ type: "varchar", length: 36 }) id: string;
  @Column({ type: "varchar", length: 36 }) jobId: string;
  @Column() ownerId: number;
  @Column({ type: "varchar", length: 36, nullable: true }) sessionId: string;
  @Column({ type: "char", length: 64 }) logicalKey: string;
  @Column({ type: "varchar", length: 32 }) kind: Operation["kind"];
  @Column({ type: "varchar", length: 24 }) status: Parsed<typeof operationStatus>;
  @Column({ type: "varchar", length: 36, nullable: true }) inputArtifactId: string;
  @Column({ type: "varchar", length: 36, nullable: true }) outputArtifactId: string;
  @Column({ type: "char", length: 64 }) policyHash: string;
  @Column({ type: "char", length: 64 }) workspaceHead: string;
  @JsonColumn() budget: {
    version: 1;
    node: string;
    limits: Limits;
    inputs: number;
    development?: import("../tools/development").Allocation;
  };
  @Column({ type: "datetime", precision: 3 }) nextEligibleAt: Date;
  @Column({ type: "datetime", precision: 3 }) deadline: Date;
  @Column({ type: "varchar", length: 36, nullable: true }) leaseOwner: string;
  @Column({ type: "datetime", precision: 3, nullable: true }) leaseUntil: Date;
  @Column({ type: "bigint" }) fence: string;
  @Column() attempt: number;
  @Column({ type: "varchar", length: 36, nullable: true }) executionId: string;
  @Column({ type: "varchar", length: 36, nullable: true }) generationId: string;
  @Column({ type: "varchar", length: 48, nullable: true }) outcome: Parsed<typeof operationOutcome>;
  @Column({ type: "datetime", precision: 3 }) createdAt: Date;
  @Column({ type: "datetime", precision: 3 }) updatedAt: Date;
  @Column({ type: "datetime", precision: 3, nullable: true }) expiresAt: Date;
}

@Entity("ai_operation_dependency")
@Index("IDX_ai_dependency_artifact", ["artifactId", "operationId"])
@Index("IDX_ai_dependency_upstream", ["upstreamId", "operationId"])
export class AiOperationDependencyEntity {
  @PrimaryColumn({ type: "varchar", length: 36 }) operationId: string;
  @PrimaryColumn({ type: "int" }) ordinal: number;
  @Column({ type: "varchar", length: 36, nullable: true }) upstreamId: string;
  @Column({ type: "varchar", length: 36, nullable: true }) artifactId: string;
  @Column({ type: "char", length: 64 }) requiredDigest: string;
  @Column({ type: "varchar", length: 32 }) purpose: Dependency["purpose"];
  @Column({ type: "char", length: 64 }) compatibilityHash: string;
}
