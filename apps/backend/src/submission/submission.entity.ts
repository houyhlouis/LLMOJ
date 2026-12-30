import { Entity, PrimaryGeneratedColumn, Index, ManyToOne, Column, JoinColumn, OneToOne } from "typeorm";

import { SubmissionStatus } from "@libreoj/judge-protocol";

import { SubmissionDetailEntity } from "./submission-detail.entity";

import { UserEntity } from "../user/user.entity";
import { ProblemEntity } from "../problem/problem.entity";

@Entity("submission")
@Index(["isPublic", "problemId", "submitterId", "status", "codeLanguage"])
@Index(["isPublic", "problemId", "status", "codeLanguage"])
@Index(["isPublic", "problemId", "codeLanguage", "submitterId"])
@Index(["isPublic", "submitterId", "status", "codeLanguage"])
@Index(["isPublic", "codeLanguage", "submitterId"])
@Index(["isPublic", "status", "codeLanguage"])
@Index(["problemId", "submitterId"])
@Index(["submitterId", "status"])
@Index(["submitTime", "submitterId"])
export class SubmissionEntity {
  @PrimaryGeneratedColumn()
  id: number;

  @Column({ type: "integer", nullable: true })
  @Index()
  contestId: number;

  @Column({ type: "integer", nullable: true })
  @Index()
  contestProblemId: number;

  @Column({ type: "varchar", length: 120, nullable: true })
  contestInputFilename: string;

  @Column({ type: "varchar", length: 120, nullable: true })
  contestOutputFilename: string;

  @Column({ default: false })
  contestSubtaskAllOrNothing: boolean;

  // An uuid to identify the judge task of the submission
  // (different for each rejudge, cleared on finish judging)
  @Column({ type: "varchar", nullable: true, length: 36 })
  @Index()
  taskId: string;

  // Keep the original queue ordering even after contest end. A legacy
  // writer can replace taskId without knowing about these columns.
  @Column({ type: "double", nullable: true })
  judgePriority?: number;

  @Column({ type: "varchar", length: 36, nullable: true })
  judgePriorityTaskId?: string;

  // By default it equals to the problem's isPublic
  @Column({ type: "boolean" })
  @Index()
  isPublic: boolean;

  // Start: Fields for "some of the problem types" only
  @Column({ type: "varchar", nullable: true, length: 20 })
  @Index()
  codeLanguage: string;

  @Column({ type: "integer", nullable: true })
  answerSize: number;

  @Column({ type: "integer", nullable: true })
  timeUsed: number;

  @Column({ type: "integer", nullable: true })
  memoryUsed: number;
  // End: Fields for "some of the problem types" only

  @Column({ type: "integer", nullable: true })
  @Index()
  score: number;

  @Column({ type: "enum", enum: SubmissionStatus })
  @Index()
  status: SubmissionStatus;

  // For backward compatibility it's nullable
  @Column({ type: "integer", nullable: true })
  totalOccupiedTime: number;

  @Column({ type: "datetime" })
  @Index()
  submitTime: Date;

  @ManyToOne(() => ProblemEntity, { onDelete: "CASCADE" })
  @JoinColumn()
  problem: Promise<ProblemEntity>;

  @Column()
  @Index()
  problemId: number;

  @ManyToOne(() => UserEntity)
  @JoinColumn()
  submitter: Promise<UserEntity>;

  @Column()
  @Index()
  submitterId: number;

  // The problem data version it is (being) judged with; null for submissions from before data versions
  @Column({ type: "integer", nullable: true })
  problemDataVersionId: number;

  // What its result was judged with (see `JudgeRuntimeEntity`); null while it's judged, for a result from before
  // runtimes were recorded, or from a judge client that announces none
  @Column({ type: "integer", nullable: true })
  judgeRuntimeId: number;

  @OneToOne(() => SubmissionDetailEntity, submissionDetail => submissionDetail.submission)
  detail: Promise<SubmissionDetailEntity>;
}
