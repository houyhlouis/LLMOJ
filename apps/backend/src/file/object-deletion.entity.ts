import { Column, Entity, Index, PrimaryColumn } from "typeorm";

@Entity("object_deletion")
@Index("IDX_object_deletion_due", ["completedAt", "nextEligibleAt"])
@Index("IDX_object_deletion_lease", ["leaseUntil"])
export class ObjectDeletionEntity {
  @PrimaryColumn({ type: "varchar", length: 32 }) storage: string;
  @PrimaryColumn({ type: "char", length: 36 }) uuid: string;
  // Staging keys and multipart paths have no UUID of their own.
  @Column({ type: "varchar", length: 1024 }) objectName: string;
  @Column({ type: "char", length: 64, nullable: true }) expectedDigest: string;
  @Column({ type: "datetime", precision: 3 }) requestedAt: Date;
  @Column({ type: "datetime", precision: 3 }) nextEligibleAt: Date;
  @Column({ type: "integer" }) attempt: number;
  @Column({ type: "datetime", precision: 3, nullable: true }) leaseUntil: Date;
  @Column({ type: "bigint" }) fence: string;
  @Column({ type: "varchar", length: 64, nullable: true }) errorCode: string;
  @Column({ type: "datetime", precision: 3, nullable: true }) completedAt: Date;
}

@Entity("file_pin")
@Index("IDX_file_pin_holder", ["kind", "holderHash"])
@Index("IDX_file_pin_expiry", ["expiresAt"])
export class FilePinEntity {
  @PrimaryColumn({ type: "char", length: 36 }) uuid: string;
  @PrimaryColumn({ type: "varchar", length: 32 }) kind: string;
  @PrimaryColumn({ type: "char", length: 64 }) holderHash: string;
  @Column({ type: "datetime", precision: 3 }) createdAt: Date;
  // A review deadline. Only explicit release by the holder makes the bytes collectible.
  @Column({ type: "datetime", precision: 3, nullable: true }) expiresAt: Date;
}
