import { Column, Entity, PrimaryColumn } from "typeorm";

/** An authenticated logout awaiting Redis confirmation. Only this device's session is denied. */
@Entity("session_revocation")
export class SessionRevocationEntity {
  @PrimaryColumn({ type: "int" }) userId: number;

  @PrimaryColumn({ type: "bigint" }) sessionId: number;

  @Column({ type: "datetime" }) requestedAt: Date;
}
