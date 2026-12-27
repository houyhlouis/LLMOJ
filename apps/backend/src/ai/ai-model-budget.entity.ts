import { Entity, PrimaryColumn, Column } from "typeorm";

import type { BudgetLedger } from "./model/budget";

import { JsonColumn } from "../database/json-column";

/** Lifetime holds outlive the rolling account quota and survive a worker restart. */
@Entity("ai_model_budget")
export class AiModelBudgetEntity {
  @PrimaryColumn({ type: "varchar", length: 36 }) jobId: string;
  @Column() ownerId: number;
  @JsonColumn() ledger: BudgetLedger;
}
