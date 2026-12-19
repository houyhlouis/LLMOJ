import { Column, Entity, Index, PrimaryColumn } from "typeorm";

export type ArchiveUploadState = "uploading" | "sealed" | "cancelled";

@Entity("problem_archive_upload")
@Index("IDX_problem_archive_upload_expiry", ["expiresAt"])
export class ProblemArchiveUploadEntity {
  @PrimaryColumn({ type: "char", length: 36 }) uuid: string;

  @Column() ownerId: number;

  @Column() problemId: number;

  @Column({ type: "bigint", transformer: { to: (n: number) => n, from: (s: string) => Number(s) } })
  size: number;

  @Column({ type: "char", length: 64, nullable: true }) expectedSha256: string | null;

  @Column({ type: "char", length: 36, nullable: true }) sealedUuid: string | null;

  @Column({ type: "varchar", length: 10 }) state: ArchiveUploadState;

  @Column({ type: "datetime", precision: 3 }) createdAt: Date;

  @Column({ type: "datetime", precision: 3 }) expiresAt: Date;
}
