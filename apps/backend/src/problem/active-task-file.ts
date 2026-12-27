import { ServiceUnavailableException } from "@nestjs/common";

import { EntityManager, In } from "typeorm";

import { ActiveTaskFileEntity } from "./active-task-file.entity";
import { DeferredFileDeletionEntity } from "./deferred-file-deletion.entity";

import { FileEntity } from "../file/file.entity";

// Lock in the same order as settlement. A locking read also sees a deletion that
// committed while a repeatable-read transaction was waiting on the deferred row.
export async function lockRetainedFiles(manager: EntityManager, ids: string[]) {
  if (!ids.length) return true;
  const options = {
    where: { uuid: In(ids) },
    select: ["uuid" as const],
    order: { uuid: "ASC" as const },
    lock: { mode: "pessimistic_read" as const }
  };
  await manager.find(DeferredFileDeletionEntity, options);
  return (await manager.find(FileEntity, options)).length === ids.length;
}

export async function pinSnapshot(
  manager: EntityManager,
  taskId: string,
  files: Record<string, string>,
  check?: (ids: string[]) => Promise<void>
) {
  const ids = [...new Set(Object.values(files))];
  if (!ids.length) return;
  if (check) await check(ids);
  else if (!(await lockRetainedFiles(manager, ids)))
    throw new ServiceUnavailableException({ error: "DATA_VERSION_UNAVAILABLE" });
  for (let i = 0; i < ids.length; i += 1000) {
    // eslint-disable-next-line no-await-in-loop -- Bound the size of each insert on this transaction.
    await manager.insert(
      ActiveTaskFileEntity,
      ids.slice(i, i + 1000).map(uuid => ({ uuid, taskId }))
    );
  }
}

export async function releaseSnapshot(manager: EntityManager, taskId: string) {
  await manager.delete(ActiveTaskFileEntity, { taskId });
}

// Quiescent upgrades may leave old waiting jobs. Rebuild only their references in
// SQL before starting cleanup, including after a development schema sync.
export async function restoreSnapshotPins(manager: EntityManager) {
  for (const table of ["hack", "self_eval", "self_eval_set"]) {
    // eslint-disable-next-line no-await-in-loop -- One source per statement, no payloads cross the connection.
    await manager.query(
      `INSERT INTO active_task_file (uuid,taskId) SELECT f.uuid,t.taskId FROM ${table} t ` +
        "JOIN JSON_TABLE(t.snapshot, '$.testData.*' COLUMNS (uuid char(36) PATH '$')) f " +
        "WHERE t.taskId IS NOT NULL AND f.uuid IS NOT NULL ON DUPLICATE KEY UPDATE uuid=VALUES(uuid)"
    );
  }
}
