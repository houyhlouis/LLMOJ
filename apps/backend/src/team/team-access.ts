import { ConflictException } from "@nestjs/common";

import { DataSource, EntityManager, In } from "typeorm";

import { TeamEntity, TeamMemberEntity, TeamPermission, TeamResourceEntity, TeamResourceKind } from "./team.entity";

import { isTransactionConflict } from "../database/transaction-retry";
import {
  AccessSnapshot,
  AccessTransaction,
  accessLock,
  answeringRequest,
  readOnce
} from "../access/access-transaction";
import { cachedCapabilities } from "../access/capability-records";
import { UserPrivilegeEntity, UserPrivilegeType } from "../user/user-privilege.entity";
import { UserPermissionRuleEntity } from "../access/user-permission-rule.entity";

import type { UserEntity } from "../user/user.entity";

export function hasTeamPermission(
  team: TeamEntity,
  member: TeamMemberEntity,
  user: UserEntity,
  permission: TeamPermission,
  globalManager = false
): boolean {
  return (
    !!user &&
    (user.isAdmin ||
      globalManager ||
      team.ownerId === user.id ||
      (member?.status === "member" && member.permissions.includes(permission)))
  );
}

export function teamCapabilitySql(userId: number, permission: "ViewTeam" | "ManageTeams", fallback: boolean): string {
  if (!userId) return fallback ? "1 = 1" : "0 = 1";
  return `(CASE WHEN EXISTS (SELECT 1 FROM user_permission_rule ur WHERE ur.userId = ${userId} AND ur.permission = '${permission}')
    THEN (SELECT ur.allowed FROM user_permission_rule ur WHERE ur.userId = ${userId} AND ur.permission = '${permission}' LIMIT 1)
    WHEN EXISTS (SELECT 1 FROM user_privilege up WHERE up.userId = ${userId} AND up.privilegeType = '${permission}') THEN 1
    ELSE ${fallback ? 1 : 0} END = 1)`;
}

function readScope(source: DataSource | AccessTransaction) {
  if ("snapshot" in source) return source;
  return source instanceof EntityManager ? undefined : answeringRequest();
}

async function teamCapability(
  source: DataSource | AccessTransaction,
  user: UserEntity,
  permission: UserPrivilegeType,
  fallback: boolean
): Promise<boolean> {
  if (user?.isAdmin) return true;
  if (!user) return fallback;
  const db = "snapshot" in source ? source.snapshot : source;
  const scope = readScope(source);
  if (scope) {
    const { rules, privileges } = await cachedCapabilities(scope, db, user.id);
    return rules.get(permission) ?? (privileges.has(permission) || fallback);
  }
  const lock = source instanceof EntityManager ? accessLock(source) : {};
  const rule = await db
    .getRepository(UserPermissionRuleEntity)
    .findOne({ where: { userId: user.id, permission }, ...lock });
  if (rule) return rule.allowed;
  return (
    !!(await db
      .getRepository(UserPrivilegeEntity)
      .findOne({ where: { userId: user.id, privilegeType: permission }, ...lock })) || fallback
  );
}

interface TeamReads {
  resources: Map<string, Promise<TeamResourceEntity | null>>;
  teams: Map<number, Promise<TeamEntity | null>>;
  members: Map<string, Promise<TeamMemberEntity | null>>;
}

const reads = new WeakMap<object, TeamReads>();

function teamReads(scope: object): TeamReads {
  if (!scope) return undefined;
  let cache = reads.get(scope);
  if (!cache) {
    cache = { resources: new Map(), teams: new Map(), members: new Map() };
    reads.set(scope, cache);
  }
  return cache;
}

/** A left join in the same snapshot can supply the resource, including a miss. */
export function rememberTeamResource(
  view: AccessSnapshot,
  kind: TeamResourceKind,
  id: number,
  row: TeamResourceEntity | null
) {
  teamReads(view).resources.set(`${kind}:${id}`, Promise.resolve(row));
}

/** Store the rows, including misses, so list and individual checks can share their reads. */
export async function prefetchTeamResources(db: DataSource, kind: TeamResourceKind, resourceIds: number[]) {
  const cache = teamReads(answeringRequest());
  if (!cache) return;
  const ids = [...new Set(resourceIds)].filter(id => !cache.resources.has(`${kind}:${id}`));
  if (!ids.length) return;
  const rows = db
    .getRepository(TeamResourceEntity)
    .find({
      select: ["resourceId", "teamId", "visibility", "invitedUserIds", "archived"],
      where: { kind, resourceId: In(ids) }
    })
    .then(resources => new Map(resources.map(resource => [resource.resourceId, resource])));
  await Promise.all(
    ids.map(id => readOnce(cache.resources, `${kind}:${id}`, async () => (await rows).get(id) ?? null))
  );
}

/** A team ACL takes precedence over the resource's old public/owner/ACL fields. null identifies ordinary resources. */
async function evaluateTeamResourceAccess(
  source: DataSource | AccessTransaction,
  user: UserEntity,
  kind: TeamResourceKind,
  resourceId: number,
  permission: TeamPermission | "read" | "post" | "reviewReplies" = "read"
): Promise<boolean | null> {
  const db = "snapshot" in source ? source.snapshot : source;
  const lock = source instanceof EntityManager ? accessLock(source) : {};
  const cache = teamReads(readScope(source));
  const loadResource = () => db.getRepository(TeamResourceEntity).findOne({ where: { kind, resourceId } });
  let resource = await (cache ? readOnce(cache.resources, `${kind}:${resourceId}`, loadResource) : loadResource());
  if (!resource) return null;
  if (!(await teamCapability(source, user, UserPrivilegeType.ViewTeam, true))) return false;
  const globalManager = await teamCapability(source, user, UserPrivilegeType.ManageTeams, false);
  const loadTeam = () => db.getRepository(TeamEntity).findOne({ where: { id: resource.teamId }, ...lock });
  const team = await (cache ? readOnce(cache.teams, resource.teamId, loadTeam) : loadTeam());
  if (!team) return false;
  // Mutations consistently lock team -> resource -> member, matching TeamService.
  // Locating the team without a lock is safe because resource ownership is immutable.
  if (source instanceof EntityManager) {
    const current = await db.getRepository(TeamResourceEntity).findOne({ where: { kind, resourceId }, ...lock });
    if (!current || current.teamId !== team.id) return false;
    resource = current;
  }
  const loadMember = () =>
    db.getRepository(TeamMemberEntity).findOne({ where: { teamId: team.id, userId: user.id }, ...lock });
  const member = user
    ? await (cache ? readOnce(cache.members, `${team.id}:${user.id}`, loadMember) : loadMember())
    : null;
  const manager = hasTeamPermission(
    team,
    member,
    user,
    kind === "problem"
      ? "problems"
      : kind === "contest"
        ? "contests"
        : kind === "discussion"
          ? "discussions"
          : "assignments",
    globalManager
  );
  // Discussion managers retain read access to pending replies in the archive.
  if (permission === "reviewReplies") return kind === "discussion" && manager;
  if (team.archived || resource.archived) return manager && permission === "read";
  if (permission === "post") return manager || member?.status === "member";
  if (permission !== "read") return hasTeamPermission(team, member, user, permission, globalManager);
  if (manager || member?.status === "member") return true;
  if (kind === "contest" && resource.visibility === "public") return true;
  return (
    kind === "contest" &&
    resource.visibility === "invite" &&
    !!user &&
    member?.status !== "blocked" &&
    resource.invitedUserIds.includes(user.id)
  );
}

export function rethrowTeamConflict(error: unknown): never {
  const value = error as { code?: string; errno?: number; driverError?: { code?: string; errno?: number } };
  const driver = value?.driverError ?? value;
  if (isTransactionConflict(error) || driver?.code === "ER_LOCK_WAIT_TIMEOUT" || driver?.errno === 1205)
    throw new ConflictException("Team permissions or resources changed concurrently; reload and retry");
  throw error;
}

export async function teamResourceAccess(
  source: DataSource | AccessTransaction,
  user: UserEntity,
  kind: TeamResourceKind,
  resourceId: number,
  permission: TeamPermission | "read" | "post" | "reviewReplies" = "read"
): Promise<boolean | null> {
  try {
    return await evaluateTeamResourceAccess(source, user, kind, resourceId, permission);
  } catch (error) {
    return rethrowTeamConflict(error);
  }
}

/** The predicate is applied before pagination and counting to prevent title/count leaks. IDs are sanitized integers. */
export function teamResourceVisibilitySql(kind: TeamResourceKind, idExpression: string, user: UserEntity): string {
  if (user?.isAdmin) return "1 = 1";
  const userId = Number.isSafeInteger(user?.id) ? user.id : 0;
  const permission =
    kind === "problem"
      ? "problems"
      : kind === "contest"
        ? "contests"
        : kind === "discussion"
          ? "discussions"
          : "assignments";
  const invited =
    kind === "contest"
      ? `OR (tr.visibility = 'public' AND tr.archived = 0 AND t.archived = 0) OR (tr.visibility = 'invite' AND tr.archived = 0 AND t.archived = 0 AND ${userId} > 0 AND JSON_CONTAINS(tr.invitedUserIds, '${userId}') AND NOT EXISTS (SELECT 1 FROM team_member tb WHERE tb.teamId = t.id AND tb.userId = ${userId} AND tb.status = 'blocked'))`
      : "";
  return `(NOT EXISTS (SELECT 1 FROM team_resource tr WHERE tr.kind = '${kind}' AND tr.resourceId = ${idExpression}) OR (${teamCapabilitySql(
    userId,
    "ViewTeam",
    true
  )} AND (${teamCapabilitySql(
    userId,
    "ManageTeams",
    false
  )} OR EXISTS (SELECT 1 FROM team_resource tr INNER JOIN team t ON t.id = tr.teamId LEFT JOIN team_member tm ON tm.teamId = t.id AND tm.userId = ${userId} WHERE tr.kind = '${kind}' AND tr.resourceId = ${idExpression} AND ((tm.status = 'member' AND t.archived = 0 AND tr.archived = 0) OR (${userId} > 0 AND (t.ownerId = ${userId} OR (tm.status = 'member' AND JSON_CONTAINS(tm.permissions, '"${permission}"')))) ${invited})))))`;
}
