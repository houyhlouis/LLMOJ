import { Column, Entity, Index, JoinColumn, ManyToOne, PrimaryColumn, PrimaryGeneratedColumn } from "typeorm";

import { ContestEntity } from "./contest.entity";

import { Locale } from "../common/locale.type";
import { JsonColumn } from "../database/json-column";
import { UserEntity } from "../user/user.entity";

export type ClarificationTexts = Partial<Record<Locale, string>>;
export type AnswerVisibility = "public" | "private";

@Entity("contest_clarification")
@Index("IDX_clarification_contest", ["contestId", "id"])
@Index("IDX_clarification_published", ["contestId", "hidden", "publicSince", "id"])
@Index("IDX_clarification_quota", ["authorId", "contestId", "kind", "createdAt"])
export class ContestClarificationEntity {
  @PrimaryGeneratedColumn() id: number;

  @ManyToOne(() => ContestEntity, { onDelete: "CASCADE" })
  @JoinColumn({ name: "contestId", foreignKeyConstraintName: "FK_clarification_contest" })
  contest: Promise<ContestEntity>;

  @Column() contestId: number;

  @ManyToOne(() => UserEntity, { onDelete: "CASCADE" })
  @JoinColumn({ name: "authorId", foreignKeyConstraintName: "FK_clarification_author" })
  author: Promise<UserEntity>;

  @Column() authorId: number;

  @Column({ type: "varchar", length: 12 }) kind: "question" | "announcement";

  @Column({ type: "int", nullable: true }) problemId: number;

  @JsonColumn() contents: ClarificationTexts;

  @Column({ type: "datetime", precision: 3 }) createdAt: Date;

  // Beginning of the current uninterrupted public interval, including a manager's latest unhide.
  @Column({ type: "datetime", precision: 3, nullable: true }) publicSince: Date;

  @Column() hidden: boolean;

  @Column() revision: number;

  // A deleted jury account removes its answers. An older public answer must never become current by accident.
  @Column({ type: "int", nullable: true }) latestAnswerId: number;
}

@Entity("contest_clarification_answer")
@Index("IDX_clarification_timeline", ["clarificationId", "answeredAt", "id"])
@Index("IDX_clarification_juror", ["authorId"])
export class ContestClarificationAnswerEntity {
  @PrimaryGeneratedColumn() id: number;

  @ManyToOne(() => ContestClarificationEntity, { onDelete: "CASCADE" })
  @JoinColumn({ name: "clarificationId", foreignKeyConstraintName: "FK_clarification_answer" })
  clarification: Promise<ContestClarificationEntity>;

  @Column() clarificationId: number;

  @ManyToOne(() => UserEntity, { onDelete: "CASCADE" })
  @JoinColumn({ name: "authorId", foreignKeyConstraintName: "FK_clarification_juror" })
  author: Promise<UserEntity>;

  @Column() authorId: number;

  @Column({ type: "varchar", length: 8 }) visibility: AnswerVisibility;

  @JsonColumn() contents: ClarificationTexts;

  @Column({ type: "datetime", precision: 3 }) answeredAt: Date;
}

@Entity("contest_clarification_read")
@Index("IDX_clarification_reader", ["userId"])
export class ContestClarificationReadEntity {
  @ManyToOne(() => ContestClarificationEntity, { onDelete: "CASCADE" })
  @JoinColumn({ name: "clarificationId", foreignKeyConstraintName: "FK_clarification_read" })
  clarification: Promise<ContestClarificationEntity>;

  @PrimaryColumn({ type: "int" }) clarificationId: number;

  @ManyToOne(() => UserEntity, { onDelete: "CASCADE" })
  @JoinColumn({ name: "userId", foreignKeyConstraintName: "FK_clarification_reader" })
  user: Promise<UserEntity>;

  @PrimaryColumn({ type: "int" }) userId: number;

  @Column() revision: number;

  @Column() answerId: number;
}
