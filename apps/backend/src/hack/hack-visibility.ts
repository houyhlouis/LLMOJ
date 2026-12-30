import { teamCapabilitySql, teamResourceVisibilitySql } from "../team/team-access";
import type { UserEntity } from "../user/user.entity";
import { UserPrivilegeService, UserPrivilegeType as P } from "../user/user-privilege.service";

// The target can differ from the historical resource on the hack. Check both.
// These expressions use the same read, management and archive rules as teamResourceAccess.
function teamScope(kind: "problem" | "contest", user: UserEntity) {
  const id = `s.${kind}Id`;
  const match = `tr.kind = '${kind}' AND tr.resourceId = ${id}`;
  const userId = Number.isSafeInteger(user?.id) && user.id > 0 ? user.id : 0;
  const global = user?.isAdmin ? "1 = 1" : teamCapabilitySql(userId, "ManageTeams", false);
  const belongs = `EXISTS (SELECT 1 FROM team_resource tr WHERE ${match})`;
  const exists = `EXISTS (SELECT 1 FROM team_resource tr JOIN team t ON t.id = tr.teamId WHERE ${match})`;
  const manager = !userId
    ? "0 = 1"
    : `EXISTS (
    SELECT 1 FROM team_resource tr JOIN team t ON t.id = tr.teamId
    LEFT JOIN team_member tm ON tm.teamId = t.id AND tm.userId = ${userId}
    WHERE ${match} AND t.archived = 0 AND tr.archived = 0
      AND (${global} OR t.ownerId = ${userId} OR
        (tm.status = 'member' AND JSON_CONTAINS(tm.permissions, '"${kind}s"'))))`;
  return {
    belongs,
    manager,
    visible: `(${teamResourceVisibilitySql(kind, id, user)} AND (NOT ${belongs} OR ${exists}))`
  };
}

function grant(level: number) {
  return `(EXISTS (SELECT 1 FROM permission_for_user pu WHERE pu.objectType = 'Problem'
    AND pu.objectId = p.id AND pu.userId = :viewer AND pu.permissionLevel >= ${level})
    OR EXISTS (SELECT 1 FROM permission_for_group pg JOIN group_membership gm ON gm.groupId = pg.groupId
      WHERE pg.objectType = 'Problem' AND pg.objectId = p.id AND gm.userId = :viewer
      AND pg.permissionLevel >= ${level}))`;
}

/** Resolve constant capability overrides once. Only row-dependent fallbacks are SQL. */
export async function hackTargetVisibility(
  user: UserEntity,
  privileges: UserPrivilegeService,
  allowPublicEdit: boolean
) {
  const has = (permission: P) => privileges.userHasPrivilege(user, permission);
  const decide = async (permission: P, fallback: string) => {
    if (await privileges.permissionDecision(user, permission, false)) return "1 = 1";
    return (await privileges.permissionDecision(user, permission, true)) ? fallback : "0 = 1";
  };

  const practice = async () => {
    if (!user) return "s.isPublic = 1";
    const team = teamScope("problem", user);
    const read = await decide(P.ReadAnySubmissionCode, "s.isPublic = 1");
    if (read === "1 = 1") return read;
    const solved = (await has(P.ReadCodeAfterAccepted))
      ? `(s.isPublic = 1 AND EXISTS (SELECT 1 FROM submission ac WHERE ac.problemId = s.problemId
          AND ac.submitterId = :viewer AND ac.contestId IS NULL AND ac.status = 'Accepted'))`
      : "0 = 1";
    const paths = ["s.submitterId = :viewer", read, solved];
    if (await has(P.ViewProblem)) {
      const manage = await has(P.ManageProblem);
      const hidden = await decide(P.ViewHiddenProblem, manage ? "1 = 1" : grant(1));
      const view = `(p.isPublic = 1 OR p.ownerId = :viewer OR ${hidden})`;
      const editable = allowPublicEdit ? "1 = 1" : "p.isPublic = 0";
      const write = manage ? "1 = 1" : `(${editable} AND (p.ownerId = :viewer OR ${grant(2)}))`;
      const edit = async (permission: P) => {
        const ordinary = await decide(permission, write);
        const teamEdit = (await privileges.permissionDecision(user, permission, true)) ? team.manager : "0 = 1";
        return `((NOT ${team.belongs} AND ${view} AND ${ordinary}) OR ${teamEdit})`;
      };
      paths.push(`EXISTS (SELECT 1 FROM problem p WHERE p.id = s.problemId AND
        ((p.ownerId = :viewer AND ${await edit(P.EditOwnProblem)})
          OR (p.ownerId <> :viewer AND ${await edit(P.EditAnyProblem)})))`);
    }
    return `(${paths.join(" OR ")})`;
  };

  const contest = async () => {
    if (!(await has(P.ViewContest))) return "0 = 1";
    const team = teamScope("contest", user);
    const ordinary =
      user && (user.isAdmin || (await has(P.ManageContest)))
        ? "1 = 1"
        : user && (await has(P.EditContest))
          ? "(c.ownerId = :viewer OR JSON_CONTAINS(c.adminIds, :viewerJson))"
          : "0 = 1";
    const teamEdit = user && (await privileges.permissionDecision(user, P.EditContest, true)) ? team.manager : "0 = 1";
    const manager = `((NOT ${team.belongs} AND ${ordinary}) OR ${teamEdit})`;
    const open = (await has(P.ViewHiddenContest)) ? "1 = 1" : `(c.isPublic = 1 OR ${team.belongs})`;
    // Virtual participation masks all hacks after the official contest ends.
    const ended = `(c.endTime <= :wallNow AND NOT EXISTS (
      SELECT 1 FROM contest_virtual_participation v WHERE v.contestId = c.id AND v.userId = :viewer
        AND v.startTime <= :wallNow AND v.endTime > :wallNow))`;
    return `EXISTS (SELECT 1 FROM contest c WHERE c.id = s.contestId AND
      (${manager} OR (${open} AND c.startTime <= :wallNow AND
        (${ended} OR (c.endTime > :wallNow AND (c.rule = 'acm' OR s.submitterId = :viewer))))))`;
  };

  const [practiceRule, contestRule] = await Promise.all([practice(), contest()]);
  const visible = `((s.contestId IS NULL AND ${teamScope("problem", user).visible} AND ${practiceRule})
      OR (s.contestId IS NOT NULL AND ${teamScope("contest", user).visible} AND ${contestRule}))`;
  return {
    sql: user?.isAdmin ? `(s.id IS NULL OR ${visible})` : `(s.id IS NOT NULL AND ${visible})`,
    parameters: { viewer: user?.id ?? null, viewerJson: String(user?.id ?? null), wallNow: new Date() }
  };
}
