import { Column, Entity, Index, PrimaryColumn } from "typeorm";

import type {
  AiDevelopmentInput,
  AiPreparationCounts,
  AiDomainProof,
  AiBuildItem,
  AiBuildSubject,
  AiRuntimeIdentity,
  AiCheck
} from "@libreoj/judge-protocol";

import type { Receipt } from "./v2/contracts";

import { JsonColumn } from "../database/json-column";

export interface TransferSummary {
  version: 1;
  kind: "storage";
  operationKey: string;
  operation: string;
  phase: "local" | "backend" | "delivery" | "worker" | "publication";
  taskId?: string;
  counts: import("@libreoj/judge-protocol").AiStorage;
}

interface ExecutionSummary {
  phase?: "development";
  version: 1;
  operationKey: string;
  operation: string;
  capability: {
    buildReceipts: 1;
    verificationReceipts?: 1;
    protocolExecution?: 1;
    protocolDefaults?: 1;
    semanticControls?: 1;
    verifiedTargets?: 1;
    targetMeanings?: 1;
    smallGeneratorSearch?: 1;
    searchBatches?: 1;
    compoundExecution?: 1;
  };
  startedAt: string;
  finishedAt: string;
}

export type BuildSummary = ExecutionSummary & {
  kind: "build";
  subject: AiBuildSubject;
  item: AiBuildItem;
  ordinal: number;
};

export type CheckSummary = ExecutionSummary & {
  kind: "run" | "comparison";
  item: AiCheck;
  observation: string;
  subjectDigest: string;
  credit: string | null;
};

export type OperationSummary = ExecutionSummary & {
  controls?: string;
  finalDigest?: string;
  rejectedTarget?: { role: string; reason: string };
  protocol?: {
    pin: string;
    kind: import("@libreoj/judge-protocol").ProtocolPlan["kind"];
    plan: string;
    report: string;
    runs: import("@libreoj/judge-protocol").ProtocolRun[];
    diagnosis?: import("@libreoj/judge-protocol").ProtocolDiagnosis;
  };
  experiment?: {
    status: string;
    compiler?: import("./tools/development-evidence").CompilerExit;
    counts: import("@libreoj/judge-protocol").DevelopmentReport["counts"];
    report: string;
  };
  kind: "operation";
  dataset?: import("@libreoj/judge-protocol").AiDataset;
  generatorDraw?: import("@libreoj/judge-protocol").AiGeneratorDraw;
  runtime: AiRuntimeIdentity;
  builds: string[];
  unusedSearch?: { count: number; digest: string; cpuMs: number };
  draws?: string[];
  inputs?: string[];
  development?: { source: string; inputs: AiDevelopmentInput[] };
  smallFailures?: { program: string; subtask: number }[];
  discovery?: { subtask: number; digest: string; proof: AiDomainProof };
  preparation?: AiPreparationCounts;
  counters: {
    freshBuilds: number;
    reusedBuilds: number;
    compilerSteps: number;
    programLaunches?: number;
    comparisons?: number;
    isolatedComparisons?: number;
    generatedWitnesses?: number;
    reproductions?: number;
    reusedRuns?: number;
    reusedComparisons?: number;
    confirmations?: number;
  };
  verification?: { task: string; interface: string; comparator: unknown };
};

/** Private observations. A stored result does not itself authorize reuse or publication. */
@Entity("ai_verification_receipt")
@Index("IDX_ai_receipt_expiry", ["expiresAt"])
@Index("IDX_ai_receipt_subject", ["subjectDigest", "policyHash", "runtimeHash"])
@Index("IDX_ai_receipt_job", ["jobId", "kind", "outcome"])
@Index("UQ_ai_receipt_attempt", ["operationId", "attemptId", "kind", "subjectDigest", "basisDigest"], { unique: true })
export class AiVerificationReceiptEntity {
  @PrimaryColumn({ type: "varchar", length: 36 }) id: string;

  @Column({ type: "varchar", length: 36 }) jobId: string;

  @Column({ type: "varchar", length: 36 }) operationId: string;

  @Column({ type: "varchar", length: 32 }) kind:
    "build" | "operation" | "run" | "comparison" | "storage" | `proof.${Receipt["kind"]}`;

  @Column({ type: "char", length: 64 }) subjectDigest: string;

  @Column({ type: "char", length: 64 }) basisDigest: string;

  @Column({ type: "char", length: 64 }) policyHash: string;

  @Column({ type: "char", length: 64 }) runtimeHash: string;

  @Column({ type: "char", length: 64 }) profileHash: string;

  @Column({ type: "varchar", length: 36 }) attemptId: string;

  @Column({ type: "tinyint" }) fresh: number;

  @Column({ type: "varchar", length: 24 }) outcome: "pass" | "fail" | "inconclusive";

  @Column({ type: "varchar", length: 36, nullable: true }) evidenceArtifactId: string;

  @JsonColumn() summary:
    BuildSummary | OperationSummary | CheckSummary | TransferSummary | { version: 1; kind: "proof"; receipt: Receipt };

  @Column({ type: "datetime", precision: 3 }) createdAt: Date;

  @Column({ type: "datetime", precision: 3, nullable: true }) expiresAt: Date;
}
