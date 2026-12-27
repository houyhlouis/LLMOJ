import { EntityManager, In } from "typeorm";

import { hasTeamPermission } from "../team/team-access";
import { TeamEntity, TeamMemberEntity, TeamResourceEntity } from "../team/team.entity";
import type { UserEntity } from "../user/user.entity";

// Walk the two existing (batchId, submissionId) primary keys once. The reviewed
// set is immutable. Sort its unique owners before taking any authorization locks.
export async function candidateOwnerIds(manager: EntityManager, batchId: number) {
  const owners = new Set<number>();
  let after = 0;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop -- Each page starts after the previous primary key.
    const page: { submissionId: number; submitterId: number }[] = await manager.query(
      "SELECT r.submissionId,i.submitterId FROM contest_rejudge_candidate_result r " +
        "STRAIGHT_JOIN contest_rejudge_item i ON i.batchId=r.batchId AND i.submissionId=r.submissionId " +
        "WHERE r.batchId=? AND r.submissionId>? ORDER BY r.submissionId LIMIT 512",
      [batchId, after]
    );
    for (const row of page) owners.add(row.submitterId);
    if (page.length < 512) return [...owners].sort((a, b) => a - b);
    after = page[page.length - 1].submissionId;
  }
}

// Same owner read policy as teamResourceAccess(..., "contest", id). Keep the
// team -> resource -> membership lock order and explicit-deny precedence.
export async function candidateOwnersAllowed(
  manager: EntityManager,
  contestId: number,
  owners: number[],
  lock: boolean
) {
  const where = { kind: "contest" as const, resourceId: contestId };
  const locking = lock ? { lock: { mode: "pessimistic_read" as const } } : {};
  let resource = await manager.findOneBy(TeamResourceEntity, where);
  let team: TeamEntity;
  if (resource) {
    team = await manager.findOne(TeamEntity, {
      where: { id: resource.teamId },
      select: ["id", "archived", "ownerId"],
      ...locking
    });
    if (lock) resource = await manager.findOne(TeamResourceEntity, { where, ...locking });
    if (!team || resource?.teamId !== team.id) return false;
  }

  // For a non-team contest the owner FK on the validated submission ensures
  // existence. There is no membership or capability decision to serialize.
  if (!resource) return true;
  const invited = new Set(resource.invitedUserIds);
  /* eslint-disable no-await-in-loop -- Owners and current team rights in bounded ID order. */
  for (let i = 0; i < owners.length; i += 256) {
    const keys = owners.slice(i, i + 256);
    const users = await manager.query(
      `SELECT u.id,u.isAdmin,COALESCE(v.allowed,1) canView,COALESCE(m.allowed,p.userId IS NOT NULL) canManage ` +
        `FROM user u LEFT JOIN user_permission_rule v ON v.userId=u.id AND v.permission='ViewTeam' ` +
        `LEFT JOIN user_permission_rule m ON m.userId=u.id AND m.permission='ManageTeams' ` +
        `LEFT JOIN user_privilege p ON p.userId=u.id AND p.privilegeType='ManageTeams' ` +
        `WHERE u.id IN (?) ORDER BY u.id${lock ? " LOCK IN SHARE MODE" : ""}`,
      [keys]
    );
    if (users.length !== keys.length) return false;
    const members = await manager.find(TeamMemberEntity, {
      where: { teamId: team.id, userId: In(keys) },
      select: ["userId", "permissions", "status"],
      order: { userId: "ASC" },
      ...locking
    });
    const byId = new Map(members.map(m => [m.userId, m]));
    for (const user of users) {
      if (!user.isAdmin && !Number(user.canView)) return false;
      const member = byId.get(user.id);
      if (hasTeamPermission(team, member, user as UserEntity, "contests", !!Number(user.canManage))) continue;
      if (team.archived || resource.archived) return false;
      if (member?.status === "member" || resource.visibility === "public") continue;
      if (resource.visibility !== "invite" || member?.status === "blocked" || !invited.has(user.id)) return false;
    }
  }
  /* eslint-enable no-await-in-loop */
  return true;
}
