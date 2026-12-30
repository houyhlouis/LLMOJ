import { Entity, Column, PrimaryColumn, Index, CreateDateColumn } from "typeorm";

import type { AiError } from "./ai.types";

import { JsonColumn } from "../database/json-column";

@Entity("ai_usage")
@Index(["ownerId", "createdAt"])
@Index(["ownerId", "responseHash"])
@Index("IDX_ai_usage_owner_job_created", ["ownerId", "jobId", "createdAt", "id"])
export class AiUsageEntity {
  @PrimaryColumn({ type: "varchar", length: 36 }) id: string;

  @Column() ownerId: number;

  @Column({ type: "varchar", length: 36, nullable: true }) jobId: string;

  @Column({ type: "varchar", length: 10 }) target: "llm" | "search";

  @Column({ type: "varchar", length: 20 }) provider: string;

  @Column({ type: "varchar", length: 255 }) host: string;

  @Column({ type: "varchar", length: 200, default: "" }) model: string;

  @Column({ type: "varchar", length: 50 }) operation: string;

  @Column() success: boolean;

  @Column({ type: "varchar", length: 80, nullable: true }) errorCode: string;

  @Column() elapsedMs: number;

  @Column({ type: "bigint", nullable: true }) inputTokens: number;

  @Column({ type: "bigint", nullable: true }) outputTokens: number;

  @Column({ type: "bigint", nullable: true }) cachedTokens: number;

  @Column({ type: "bigint", nullable: true }) reasoningTokens: number;

  @Column({ type: "double", nullable: true }) searchCredits: number;

  @Column() usageReported: boolean;

  @Column({ type: "varchar", length: 64, nullable: true }) responseHash: string;

  /** What the request was for when it was sent (review Part IV, W01); null on requests recorded before */
  @Column({ type: "varchar", length: 20, nullable: true }) purpose: string;

  /** The logical generation: a generation and the polls recovering its response share it; null for searches */
  @Column({ type: "varchar", length: 36, nullable: true }) generationId: string;

  @Column({ type: "varchar", length: 36, nullable: true }) stageId: string;

  @Column({ type: "int", nullable: true }) requestAttempt: number;

  @JsonColumn({ nullable: true }) accounting: import("./observability/accounting").Accounting;

  @JsonColumn({ nullable: true }) diagnostics: AiError["providerDiagnostics"];

  @CreateDateColumn() createdAt: Date;
}

/** Only the opaque response handle needed to resume; never request/response text or credentials. */
@Entity("ai_response_checkpoint")
export class AiResponseCheckpointEntity {
  @PrimaryColumn() ownerId: number;

  @PrimaryColumn({ type: "varchar", length: 36 }) jobId: string;

  @PrimaryColumn({ type: "varchar", length: 64 }) requestHash: string;

  @Column({ type: "varchar", length: 255 }) responseId: string;

  @Column({ type: "varchar", length: 36, nullable: true }) generationId: string;

  @Column({ type: "varchar", length: 36, nullable: true }) stageId: string;

  @Column({ type: "varchar", length: 20, nullable: true }) purpose: string;

  @Column({ default: 0 }) requestAttempts: number;

  @Column({ type: "varchar", length: 64, nullable: true }) bindingHash: string;

  @JsonColumn({ nullable: true }) pricing: import("./ai-runtime").AiResponseCheckpoint["pricing"];

  @Column({ type: "varchar", length: 20, default: "legacy" }) lifecycle:
    "prepared" | "dispatching" | "pending" | "terminal" | "legacy";

  @Column({ type: "varchar", length: 20, nullable: true }) terminalStatus: string;

  @Column({ type: "varchar", length: 20, default: "not_requested" }) cancellation:
    "not_requested" | "requested" | "confirmed" | "failed" | "unsupported" | "not_needed";

  @Column({ type: "varchar", length: 80, nullable: true }) cancellationError: string;

  @CreateDateColumn() createdAt: Date;
}
