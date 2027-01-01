import { Column, Entity, Index, PrimaryColumn } from "typeorm";

import { ProblemFileType } from "../problem/problem-file.entity";
import type { ProblemJudgeInfoTraditional } from "../problem-type/types/traditional/problem-judge-info.interface";
import { JsonColumn } from "../database/json-column";

export interface ManifestFile {
  type: ProblemFileType;
  filename: string;
  uuid: string;
  size: number;
  sha256: string;
}

export type ManifestState = "staging" | "sealed" | "pending" | "approved" | "discarded" | "stale" | "expired";

export interface ManifestEvidence {
  dataset?: import("@libreoj/judge-protocol").AiDataset;
  caseOrigin?: "protected_holdout";
  cases: { added: number; removed: number; kept: number };
  referenceAgreement: { agreed: number; total: number };
  rejectedPrograms: { name: string; verdict: string }[];
}

export interface ComparisonRequest {
  caseOrigin?: "shadow";
  submissionId: number;
  taskId: string | null;
  submissionDigest?: string;
}

export type ComparisonOutcome = "completed" | "failed" | "skipped" | "revoked" | "running";

export interface ComparisonWaiver {
  actorId: number;
  manifestId: string;
  time: string;
  reason: string;
  digest: string;
  outcomes: ComparisonOutcome[];
}

/** Internal proof. Never return it with the candidate's public evidence. */
interface StoredManifestEvidence extends ManifestEvidence {
  reviewedInstallation?: import("./ai-reviewed-installation").ReviewedInstallation;
  baseVersion?: 2 | 3;
  baseSections?: ReturnType<typeof import("./ai-testdata-plan").publicationSections>;
  regenerationRequired?: true;
  comparisons?: { version: 1; requests: ComparisonRequest[] };
  waiver?: ComparisonWaiver;
  translation?: { jobId: string; problemId: number; manifestId: string; before: string; after: string };
  installation?: {
    manifestId: string;
    jobId: string;
    problemId: number;
    digest: string;
    dataVersion: string;
    count: number;
    reference: string | null;
  };
}

@Entity("ai_testdata_manifest")
@Index("IDX_ai_manifest_job_created", ["jobId", "createdAt"])
@Index("IDX_ai_manifest_problem_installed", ["problemId", "installed"])
@Index("IDX_ai_manifest_expiry", ["expiresAt"])
export class AiTestdataManifestEntity {
  @PrimaryColumn({ type: "char", length: 36 }) id: string;
  @Column({ type: "varchar", length: 36 }) jobId: string;
  @Column({ type: "integer" }) problemId: number;
  @Column({ type: "varchar", length: 12 }) state: ManifestState;
  @Column({ type: "boolean" }) review: boolean;
  @Column({ type: "boolean" }) installed: boolean;
  @Column({ type: "boolean" }) invalidate: boolean;
  @Column({ type: "char", length: 64 }) base: string;
  @Column({ type: "char", length: 64 }) digest: string;
  @JsonColumn() judgeInfo: Partial<ProblemJudgeInfoTraditional>;
  @JsonColumn() evidence: StoredManifestEvidence;
  @Column({ type: "datetime", precision: 3 }) createdAt: Date;
  @Column({ type: "datetime", precision: 3 }) expiresAt: Date;
}

@Entity("ai_candidate_score")
@Index("IDX_ai_candidate_score_manifest", ["manifestId"])
export class AiCandidateScoreEntity {
  @PrimaryColumn({ type: "char", length: 36 }) taskId: string;
  @Column({ type: "char", length: 36 }) manifestId: string;
  @Column({ type: "integer" }) submissionId: number;
  @JsonColumn() before: { status: string; score: number };
  @JsonColumn({ nullable: true }) after:
    { outcome?: "completed"; status: string; score: number } | { outcome: "failed" | "revoked" } | null;
  @Column({ type: "boolean" }) active: boolean;
}

// The exact object owner is recorded before staging starts. Object maintenance checks this indexed UUID.
@Entity("ai_manifest_file")
@Index("IDX_ai_manifest_file_owner", ["manifestId"])
export class AiManifestFileEntity implements ManifestFile {
  @PrimaryColumn({ type: "char", length: 36 }) uuid: string;
  @Column({ type: "char", length: 36 }) manifestId: string;
  @Column({ type: "varchar", length: 16 }) type: ProblemFileType;
  @Column({ type: "varchar", length: 256 }) filename: string;
  @Column({ type: "bigint", transformer: { to: (n: number) => n, from: (n: string) => Number(n) } }) size: number;
  @Column({ type: "char", length: 64 }) sha256: string;
}
