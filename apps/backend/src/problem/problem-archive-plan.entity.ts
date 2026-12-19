import { Column, Entity, Index, PrimaryColumn } from "typeorm";

import type { ImportTestDataZipResponseDto } from "./dto/import-test-data-zip.dto";

import { JsonColumn } from "../database/json-column";

export interface ArchivePlanReceipt {
  choiceDigest: string;
  result: Pick<ImportTestDataZipResponseDto, "importedFiles" | "detectedTestcases" | "nameMap" | "skippedFiles"> & {
    judgeInfoRevision: string;
    digest: string;
  };
}

@Entity("problem_archive_plan")
@Index("IDX_archive_plan_upload", ["uploadSessionId", "expiresAt"])
@Index("IDX_archive_plan_expiry", ["expiresAt"])
export class ProblemArchivePlanEntity {
  @PrimaryColumn({ type: "char", length: 36 }) id: string;
  @Column({ type: "int" }) problemId: number;
  @Column({ type: "int" }) ownerId: number;
  @Column({ type: "char", length: 36 }) uploadSessionId: string;
  @Column({ type: "char", length: 36 }) archiveUuid: string;
  @Column({ type: "char", length: 64 }) archiveSha256: string;
  @Column({ type: "varchar", length: 256 }) baseRevision: string;
  @Column({ type: "char", length: 64 }) digest: string;
  @Column({ type: "boolean" }) replaceExisting: boolean;
  @Column({ type: "datetime", precision: 3 }) expiresAt: Date;
  @JsonColumn({ nullable: true }) receipt: ArchivePlanReceipt | { problemId: number } | null;
}
