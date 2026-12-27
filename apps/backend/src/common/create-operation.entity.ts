import { Column, Entity, Index, PrimaryColumn } from "typeorm";

// No cascade from the created resource. A lost reply must not recreate a deleted record.
@Entity("site_operation")
@Index("IDX_site_operation_age", ["acceptedAt"])
export class CreateOperationEntity {
  @PrimaryColumn({ type: "int" }) ownerId: number;
  @PrimaryColumn({ type: "char", length: 36 }) operationId: string;
  @PrimaryColumn({ type: "varchar", length: 16 }) action: string;
  @Column({ type: "char", length: 64 }) digest: string;
  @Column({ type: "varchar", length: 36 }) recordId: string;
  @Column({ type: "datetime", precision: 3 }) acceptedAt: Date;
}
