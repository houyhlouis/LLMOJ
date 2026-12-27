import { In, type EntityManager } from "typeorm";

import {
  AiManifestFileEntity as Member,
  AiTestdataManifestEntity as Manifest
} from "../ai/ai-testdata-manifest.entity";

// Called while the problem is locked. The manifest owns only its installed
// members. Historical grading and rollback have separate version pins.
export async function detachManifestFiles(manager: EntityManager, problemId: number, uuids?: string[]) {
  if (!manager.connection?.hasMetadata?.(Member) || (uuids && !uuids.length)) return;
  const installed = await manager.find(Manifest, {
    where: { problemId, installed: true },
    select: ["id"],
    lock: { mode: "pessimistic_write" }
  });
  if (!installed.length) return;
  const ids = installed.map(m => m.id);
  await manager.delete(Member, { manifestId: In(ids), ...(uuids && { uuid: In(uuids) }) });
  const kept = new Set(
    (await manager.find(Member, { where: { manifestId: In(ids) }, select: ["manifestId"] })).map(m => m.manifestId)
  );
  const empty = ids.filter(id => !kept.has(id));
  if (empty.length)
    await manager.update(
      Manifest,
      { id: In(empty) },
      { installed: false, expiresAt: new Date(Date.now() + 30 * 86400000) }
    );
}
