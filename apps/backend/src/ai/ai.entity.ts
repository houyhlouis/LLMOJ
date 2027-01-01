import { Entity, Column, PrimaryColumn, Index, CreateDateColumn, UpdateDateColumn, VersionColumn } from "typeorm";

import type { AiJobProjection, AiStageAttempt } from "./ai-job-view";

import { JsonColumn } from "../database/json-column";

@Entity("ai_configuration")
export class AiConfigurationEntity {
  @PrimaryColumn() userId: number;

  @Column({ type: "longtext" }) encrypted: string;

  @UpdateDateColumn() updatedAt: Date;
}

export const AI_ACTIONS = [
  "metadata",
  "tags",
  "source",
  "difficulty",
  "translate",
  "tutorial",
  "testdata",
  "all",
  "import"
] as const;
// The legacy request and estimator still enumerate only their original actions.
export const AI_JOB_ACTIONS = [...AI_ACTIONS, "solve", "verify"] as const;
export type AiAction = (typeof AI_JOB_ACTIONS)[number];
export const AI_JOB_STATUSES = ["queued", "running", "completed", "failed", "cancelled"] as const;
export type AiJobStatus = (typeof AI_JOB_STATUSES)[number];

@Entity("ai_job")
@Index(["ownerId", "createdAt"])
@Index(["problemId", "status"])
@Index("UQ_ai_job_owner_operation", ["ownerId", "clientOperationId"], { unique: true })
@Index("IDX_ai_job_owner_status_created", ["ownerId", "status", "createdAt", "id"])
export class AiJobEntity {
  @PrimaryColumn({ type: "varchar", length: 36 }) id: string;

  @Column() ownerId: number;

  @Column({ nullable: true }) problemId: number;

  @Column({ type: "varchar", length: 20 }) action: AiAction;

  @Column({ type: "varchar", length: 20, default: "queued" }) status: AiJobStatus;

  @Column({ type: "varchar", length: 36, nullable: true }) runToken: string;

  @Column({ default: 0 }) progress: number;

  @Column({ type: "varchar", length: 80, default: "queued" }) step: string;

  @JsonColumn() input: {
    authoring?: 1;
    scoringPlanVersion?: 2;
    judgeReview?: import("./ai.dto").AiJudgeReviewDto;
    confirmedSettings?: string;
    confirmedRevision?: string;
    packageImport?: boolean;
    engine?: "legacy" | "graph";
    settings?: import("./configuration/site").AdmittedSettings;
    protocol?: { version: 1; baseline: string; helper: boolean; extract?: true };
    verification?: {
      targetMeanings?: 1;
      goal: import("./verification/goals-schema").Goal | "helper";
      active: import("./verification/goals-plan").GoalSettings["active"];
      helper: import("./verification/goals-plan").GoalSettings["helper"] & { interactor?: string; manager?: string };
      baseline: string;
      controlDigest: string;
      repairedFrom?: import("./verification/goals-schema").GoalChoice["repair"];
    };
    task?: import("./v2/contracts").Task;
    policy?: import("./v2/contracts").Task["policy"];
    candidatePreview?: boolean;
    candidateSubmissionIds?: number[];
    translationTarget?: import("../common/locale.type").Locale;
    translationMode?: "fill_missing" | "review";
    features?: ReturnType<typeof import("./ai-job-options").aiJobFeatures>;
    count: number;
    workflow?: import("./ai-workflow-state").AiWorkflowOption;
    corpusPolicy?: import("./ai-workflow-state").AiCorpusPolicy;
    allocationMode?: "coverage" | "score_ratio";
    metadataSteps?: import("./ai.dto").StartAiJobDto["metadataSteps"];
    skipTutorial?: boolean;
    nativeStatement?: import("./ai-import-extraction").ImportedStatement;
    urlMaterial?: import("./url-import/types").UrlMaterial;
    markdown?: string;
    image?: string;
    attachmentToken?: string;
    attachmentArchive?: string;
    attachmentSelection?: import("./ai-attachment-review").AttachmentSelection;
    problemType?: "Traditional" | "Interaction" | "Communication";
    communicationMode?: "run-twice" | "grader";
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Persisted AI checkpoints contain versioned model and runner payloads; keep backward compatibility.
  @JsonColumn() state: Record<string, any> & {
    authoringValidation?: import("./ai-authoring-validation").AuthoringValidation;
    authoringRepairs?: Partial<
      Record<import("./ai-authoring-validation").RecoveryRole, import("./ai-authoring-validation").AuthoringRecovery>
    >;
    authoringRecoveryVersion?: 1;
    generatorDiversityVersion?: 1 | 2 | 3;
    differentialDiversityVersion?: 1;
    generatorRedesigned?: true;
    differentialPlan?: {
      version: 1;
      status: "pending" | "accepted" | "review" | "closed";
      basis: string;
      generationId?: string;
    };
    reviewBeforeInstall?: true;
    rejectedRequests?: Record<string, string>;
    translationReview?: import("./ai-translation").TranslationReview;
    importOrigin?: import("./ai-url-material").ImportOrigin;
  };

  @Column({ type: "text", nullable: true }) error: string;

  @VersionColumn({ default: 1 }) revision: number;

  @Column({ default: 0 }) attempt: number;

  @Column({ type: "datetime", precision: 6, nullable: true }) stageStartedAt: Date;

  @Column({ type: "datetime", precision: 6, nullable: true }) stageEndedAt: Date;

  @JsonColumn({ nullable: true }) projection: AiJobProjection;

  @JsonColumn({ nullable: true }) timeline: {
    entries: AiStageAttempt[];
    omitted: number;
    legacyHistoryUnavailable?: boolean;
  };

  @Column({ type: "varchar", length: 36, nullable: true }) clientOperationId: string;

  @Column({ type: "char", length: 64, nullable: true }) requestDigest: string;

  @CreateDateColumn() createdAt: Date;

  @UpdateDateColumn() updatedAt: Date;
}
