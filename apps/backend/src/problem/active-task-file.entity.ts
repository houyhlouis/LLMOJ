import { Entity, Index, PrimaryColumn } from "typeorm";

/** One immutable snapshot may name a file more than once. A retry owns a new task ID. */
@Entity("active_task_file")
@Index("IDX_active_task_file_task", ["taskId"])
export class ActiveTaskFileEntity {
  @PrimaryColumn({ type: "char", length: 36 })
  uuid: string;

  @PrimaryColumn({ type: "char", length: 36 })
  taskId: string;
}
