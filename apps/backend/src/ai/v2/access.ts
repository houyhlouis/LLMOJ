import { DataSource } from "typeorm";

import { AiJobEntity } from "../ai.entity";
import type { AiJobCoordinator } from "../ai-job-coordinator.service";
import { AiError } from "../ai.types";
import { UserPrivilegeType } from "../../user/user-privilege.service";
import type { UserEntity } from "../../user/user.entity";

export type Head = Pick<AiJobEntity, "id" | "ownerId" | "action" | "problemId" | "revision" | "status" | "attempt">;

/** Always constrain the lookup to the caller, including for administrators. */
export async function authorizedHead(
  db: DataSource,
  coordinator: AiJobCoordinator,
  user: UserEntity,
  id: string,
  legacy = false
): Promise<Head> {
  if (!user) throw new AiError("PERMISSION_DENIED");
  const head = await db.getRepository(AiJobEntity).findOne({
    where: { id, ownerId: user.id },
    select: ["id", "ownerId", "action", "problemId", "revision", "status", "attempt"]
  });
  if (!head || head.ownerId !== user.id) throw new AiError("NO_SUCH_JOB");
  if (!legacy) await coordinator.requirePrivilege(user, UserPrivilegeType.ViewSite);
  await coordinator.assertJobAccess(user, head);
  if (!legacy) await coordinator.assertEvidenceRead(user);
  return head;
}

export async function unchangedLegacy(
  db: DataSource,
  coordinator: AiJobCoordinator,
  user: UserEntity,
  id: string,
  revision: number
) {
  const head = await authorizedHead(db, coordinator, user, id, true);
  if (head.revision !== revision || !(await coordinator.canReadEvidence(user))) return false;
  // These two legacy panels include live information outside the job's revision.
  return await db
    .createQueryBuilder(AiJobEntity, "j")
    .where({ id, ownerId: user.id, revision })
    .andWhere("JSON_VALUE(j.state, '$.testdataManifestId') IS NULL")
    .andWhere("COALESCE(JSON_LENGTH(j.state,'$.tutorialBindings'),0)=0")
    .andWhere("COALESCE(JSON_LENGTH(j.state,'$.discussionIds'),0)=0")
    .getExists();
}
