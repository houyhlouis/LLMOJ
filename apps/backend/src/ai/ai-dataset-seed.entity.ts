import { Column, Entity, Index, PrimaryColumn } from "typeorm";

@Entity("ai_dataset_seed")
@Index("IDX_ai_seed_expiry", ["expiresAt"])
@Index("IDX_ai_seed_owner", ["ownerId", "jobId"])
@Index("UQ_ai_seed_revision", ["jobId", "datasetRevision"], { unique: true })
export class AiDatasetSeedEntity {
  @PrimaryColumn({ type: "varchar", length: 36 }) id: string;
  @Column({ type: "varchar", length: 36 }) jobId: string;
  @Column({ type: "int" }) ownerId: number;
  @Column({ type: "int" }) datasetRevision: number;
  @Column({ type: "int" }) policyVersion: number;
  @Column({ type: "int" }) keyVersion: number;
  @Column({ type: "varbinary", length: 128, nullable: true }) ciphertext: Buffer;
  @Column({ type: "datetime", precision: 3 }) createdAt: Date;
  @Column({ type: "datetime", precision: 3, nullable: true }) expiresAt: Date;
  @Column({ type: "datetime", precision: 3, nullable: true }) retiredAt: Date;
}
