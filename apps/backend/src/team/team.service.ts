import { promises as fs } from "fs";
import os from "os";
import path from "path";

import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException
} from "@nestjs/common";
import { InjectDataSource } from "@nestjs/typeorm";

import { Brackets, DataSource, EntityManager, In, SelectQueryBuilder } from "typeorm";
import { v4 as uuid } from "uuid";

import {
  TeamEntity,
  TeamMemberEntity,
  TeamMemberGroupEntity,
  TeamResourceEntity,
  TeamAssignmentEntity,
  TeamFileEntity,
  TeamFileUploadEntity,
  TeamInvitationEntity,
  TeamPermission,
  TeamResourceKind,
  TEAM_PERMISSIONS,
  TEAM_FILE_QUOTA,
  TEAM_FILE_PART_SIZE
} from "./team.entity";
import { hasTeamPermission, rethrowTeamConflict, teamResourceVisibilitySql } from "./team-access";
import { TEAM_RESOURCE_LISTS, TeamRequestDto } from "./team-request.dto";

import { copyProtectedFiles } from "../ai/ai-sample-provenance";
import { beginCreate, CreateRequest } from "../common/create-operation";
import { UserEntity } from "../user/user.entity";
import { UserService } from "../user/user.service";
import { UserPrivilegeService, UserPrivilegeType } from "../user/user-privilege.service";
import { GroupEntity } from "../group/group.entity";
import { GroupMembershipEntity } from "../group/group-membership.entity";
import { PermissionForGroupEntity } from "../permission/permission-for-group.entity";
import { PermissionObjectType } from "../permission/permission-object-type.enum";
import { ProblemService } from "../problem/problem.service";
import { ProblemAccessService, ProblemPermissionType } from "../problem/problem-access.service";
import { lockProblemRow } from "../problem/problem-row-lock";
import { ProblemEntity, ProblemType } from "../problem/problem.entity";
import { ProblemContentSectionType } from "../problem/problem-content.interface";
import { privateDataForCopy } from "../problem/problem-test-data-privacy";
import { ProblemFileEntity } from "../problem/problem-file.entity";
import { ProblemJudgeInfoEntity } from "../problem/problem-judge-info.entity";
import { Locale } from "../common/locale.type";
import { DiscussionService } from "../discussion/discussion.service";
import { DiscussionEntity } from "../discussion/discussion.entity";
import { discussionVisibilitySql } from "../discussion/discussion-visibility";
import { ContestEntity } from "../contest/contest.entity";
import { csvCell, csvDocument } from "../common/csv";
import { normalizeContestLanguages } from "../contest/contest-languages";

import { isContestRule } from "../contest/contest-rules";
import { SubmissionEntity } from "../submission/submission.entity";
import { FileService, MinioSignFor } from "../file/file.service";
import { FileEntity } from "../file/file.entity";
import { uploadPartCount, uploadPartSize } from "../file/multipart-upload";
import { AuditService, AuditLogObjectType } from "../audit/audit.service";

const TEAM_PAGE_SIZE = 30;
// INSTR treats every character of the bound search term literally.
const matches = (column: string) => `INSTR(LOWER(${column}), LOWER(:search)) > 0`;
const memberNameMatch = `(m.userId = :searchId OR EXISTS (SELECT 1 FROM user u WHERE u.id = m.userId
  AND (${matches("u.username")} OR ${matches("u.nickname")})))`;

// The ID alternative belongs inside each resource's visibility check, before counting or paging.
function searchRows<T>(query: SelectQueryBuilder<T>, search: string, id: string, predicate: string) {
  if (!search) return;
  const value = Number(/^#?(\d+)$/.exec(search)?.[1]);
  const searchId = Number.isSafeInteger(value) && value > 0 ? value : null;
  query.andWhere(predicate, { search, searchId });
  if (searchId) query.orderBy(`CASE WHEN ${id} = :searchId THEN 0 ELSE 1 END`, "ASC");
}

const FILE_UPLOAD_LIFETIME = 24 * 3600 * 1000;
// A completing upload keeps its reservation and parts at least this long while it's sealed
const FILE_SEALING_TIME = 30 * 60 * 1000;

interface AssignmentScore {
  score: number;
  status: SubmissionEntity["status"];
  submissionId: number;
}

function integer(value: unknown): number {
  if (!Number.isSafeInteger(value) || Number(value) < 1) throw new BadRequestException("Invalid ID");
  return Number(value);
}
function text(value: unknown, limit: number, required = false): string {
  if (typeof value !== "string" || value.length > limit || (required && !value.trim()))
    throw new BadRequestException("Invalid text");
  return value;
}
/** See common/csv.ts */
export const teamCsvCell = (value: unknown) => csvCell(value == null ? null : String(value));

@Injectable()
export class TeamService {
  constructor(
    @InjectDataSource() private readonly db: DataSource,
    private readonly users: UserService,
    private readonly privileges: UserPrivilegeService,
    private readonly problems: ProblemService,
    private readonly problemAccess: ProblemAccessService,
    private readonly discussions: DiscussionService,
    private readonly files: FileService,
    private readonly audit: AuditService
  ) {}

  private async isManager(user: UserEntity, db: DataSource | EntityManager = this.db): Promise<boolean> {
    return (
      !!user &&
      (await this.privileges.userHasPrivilege(
        user,
        UserPrivilegeType.ManageTeams,
        db instanceof EntityManager ? db : undefined
      ))
    );
  }

  private login(user: UserEntity): void {
    if (!user) throw new ForbiddenException("Login required");
  }

  async access(
    user: UserEntity,
    teamId: number,
    permission?: TeamPermission,
    db: DataSource | EntityManager = this.db,
    lock = false
  ) {
    if (
      !(await this.privileges.userHasPrivilege(
        user,
        UserPrivilegeType.ViewSite,
        db instanceof EntityManager ? db : undefined
      ))
    )
      throw new ForbiddenException();
    let team: TeamEntity;
    try {
      team = await db
        .getRepository(TeamEntity)
        .findOne({ where: { id: integer(teamId) }, ...(lock ? { lock: { mode: "pessimistic_write" as const } } : {}) });
    } catch (error) {
      rethrowTeamConflict(error);
    }
    if (!team) throw new NotFoundException("Team not found");
    const member = user
      ? await db.getRepository(TeamMemberEntity).findOneBy({ teamId: team.id, userId: user.id })
      : null;
    const isTeamManager = await this.isManager(user, db);
    if (
      !(await this.privileges.userHasPrivilege(
        user,
        UserPrivilegeType.ViewTeam,
        db instanceof EntityManager ? db : undefined
      ))
    )
      throw new ForbiddenException();
    if (permission && !hasTeamPermission(team, member, user, permission, isTeamManager))
      throw new ForbiddenException("Team permission required");
    if (team.archived && !(isTeamManager || team.ownerId === user?.id)) throw new NotFoundException("Team archived");
    return { team, member, isTeamManager };
  }

  private async requireMember(user: UserEntity, teamId: number, db: DataSource | EntityManager = this.db) {
    const result = await this.access(user, teamId, undefined, db);
    if (!result.isTeamManager && result.member?.status !== "member")
      throw new ForbiddenException("Team membership required");
    return result;
  }

  private async activeAccess(user: UserEntity, teamId: number, permission: TeamPermission, manager?: EntityManager) {
    const result = await this.access(user, teamId, permission, manager, !!manager);
    if (result.team.archived) throw new ConflictException("Restore the team before changing its resources");
    return result;
  }

  private meta(team: TeamEntity) {
    const meta = { ...team };
    delete meta.permissionGroupId;
    return {
      ...meta,
      quotaUsed: Number(team.quotaUsed),
      quotaLimit: Number(team.quotaLimit)
    };
  }

  private joinMeta(team: TeamEntity) {
    return { id: team.id, name: team.name, joinPolicy: team.joinPolicy };
  }

  /** Knowing a team ID permits an explicit join request, never browsing private team content. */
  async joinPreview(user: UserEntity, teamId: number) {
    this.login(user);
    const { team, member } = await this.access(user, teamId);
    if (member?.status === "blocked") throw new ForbiddenException("You are on the team blacklist");
    return {
      team: this.joinMeta(team),
      membership: member ? { status: member.status, application: member.application } : null
    };
  }

  async list(user: UserEntity, mine = false, query = "", page = 1) {
    this.login(user);
    if (typeof mine !== "boolean") throw new BadRequestException("Invalid team filter");
    if (!(await this.privileges.userHasPrivilege(user, UserPrivilegeType.ViewSite))) throw new ForbiddenException();
    if (!(await this.privileges.userHasPrivilege(user, UserPrivilegeType.ViewTeam))) throw new ForbiddenException();
    const qb = this.db.getRepository(TeamEntity).createQueryBuilder("t");
    // The legacy mine flag is accepted for compatibility, but no public directory exists.
    qb.where(
      "EXISTS (SELECT 1 FROM team_member m WHERE m.teamId = t.id AND m.userId = :userId AND m.status IN ('member','applicant'))",
      { userId: user.id }
    );
    if (query) qb.andWhere("t.name LIKE :query", { query: `%${query.replace(/[\\%_]/g, c => `\\${c}`)}%` });
    const [teams, total] = await qb
      .orderBy("t.id", "DESC")
      .skip((page - 1) * 30)
      .take(30)
      .getManyAndCount();
    const memberships = teams.length
      ? await this.db
          .getRepository(TeamMemberEntity)
          .findBy({ teamId: In(teams.map(team => team.id)), userId: user.id })
      : [];
    return {
      teams: teams.map(team => {
        const membership = memberships.find(member => member.teamId === team.id);
        return membership?.status === "member"
          ? { ...this.meta(team), membershipStatus: "member" }
          : { ...this.joinMeta(team), membershipStatus: "applicant" };
      }),
      total,
      pageSize: 30
    };
  }

  async create(user: UserEntity, data: TeamRequestDto & CreateRequest) {
    this.login(user);
    if (
      !(await this.privileges.userHasPrivilege(user, UserPrivilegeType.ViewSite)) ||
      !(await this.privileges.userHasPrivilege(user, UserPrivilegeType.ViewTeam))
    )
      throw new ForbiddenException();
    if (!(await this.privileges.permissionDecision(user, UserPrivilegeType.CreateTeam, true)))
      throw new ForbiddenException();
    const name = text(data.name, 80, true).trim();
    let team: TeamEntity;
    try {
      await this.db.transaction(async manager => {
        if (
          !(await this.privileges.userHasPrivilege(user, UserPrivilegeType.ViewSite, manager)) ||
          !(await this.privileges.userHasPrivilege(user, UserPrivilegeType.ViewTeam, manager)) ||
          !(await this.privileges.permissionDecision(user, UserPrivilegeType.CreateTeam, true, manager))
        )
          throw new ForbiddenException();
        const operation = await beginCreate(manager, user, "team", data);
        if (operation?.recordId) {
          const state = await this.requireMember(operation.actor, Number(operation.recordId), manager);
          team = state.team;
          return;
        }
        const group = await manager.save(
          GroupEntity,
          manager.create(GroupEntity, { name: `team:${uuid()}`, memberCount: 1 })
        );
        team = await manager.save(
          TeamEntity,
          manager.create(TeamEntity, {
            name,
            ownerId: user.id,
            description: text(data.description ?? "", 200000),
            announcement: "",
            permissionGroupId: group.id,
            joinPolicy: data.joinPolicy ?? "approval",
            groupChangeLocked: false,
            archived: false,
            memberCount: 1,
            quotaLimit: TEAM_FILE_QUOTA,
            quotaUsed: 0,
            createdAt: new Date()
          })
        );
        await manager.save(
          TeamMemberEntity,
          manager.create(TeamMemberEntity, {
            teamId: team.id,
            userId: user.id,
            status: "member",
            groupId: null,
            note: "",
            application: "",
            permissions: [],
            joinedAt: new Date()
          })
        );
        await manager.save(
          GroupMembershipEntity,
          manager.create(GroupMembershipEntity, { userId: user.id, groupId: group.id, isGroupAdmin: false })
        );
        await this.audit.logInTransaction(
          manager,
          user.id,
          "team.create",
          { teamId: team.id, name },
          { type: AuditLogObjectType.Group, id: team.permissionGroupId }
        );
        await operation?.save(team.id);
      });
    } catch (error) {
      if (
        error instanceof ConflictException ||
        error instanceof ForbiddenException ||
        error instanceof NotFoundException
      )
        throw error;
      if (await this.db.getRepository(TeamEntity).countBy({ name }))
        throw new ConflictException("Team name already exists");
      throw error;
    }
    return { teamId: team.id };
  }

  async save(user: UserEntity, data: TeamRequestDto) {
    const result = await this.db.transaction(async manager => {
      const { team } = await this.access(user, data.teamId, "settings", manager, true);
      if (
        data.archived !== undefined &&
        data.archived !== team.archived &&
        !((await this.isManager(user, manager)) || user?.id === team.ownerId)
      )
        throw new ForbiddenException("Only the owner may archive or restore a team");
      Object.assign(team, {
        name: text(data.name, 80, true).trim(),
        description: text(data.description ?? "", 200000),
        announcement: text(data.announcement ?? "", 200000),
        joinPolicy: data.joinPolicy ?? team.joinPolicy,
        groupChangeLocked: data.groupChangeLocked ?? team.groupChangeLocked,
        archived: data.archived ?? team.archived
      });
      return await manager.save(team);
    });
    await this.audit.log("team.update", AuditLogObjectType.Group, result.permissionGroupId, { teamId: result.id });
    return {};
  }

  private async problemTitles(user: UserEntity, ids: number[]) {
    const problems = (await this.problems.findProblemsByExistingIds(ids, { fields: "titles", visibleTo: user })).filter(
      problem => problem && !problem.isArchived
    );
    if (!problems.length) return new Map<number, string>();
    const titles = await this.problems.getProblemLocalizedTitles(
      problems,
      problems.map(problem => problem.locales[0])
    );
    return new Map(problems.map((problem, i) => [problem.id, titles[i]]));
  }

  private async groupPage(teamId: number, groupPage: number, groupPageSize = TEAM_PAGE_SIZE) {
    const [groups, groupTotal] = await this.db.getRepository(TeamMemberGroupEntity).findAndCount({
      where: { teamId },
      order: { id: "ASC" },
      skip: (integer(groupPage) - 1) * groupPageSize,
      take: groupPageSize
    });
    return { groups, groupPage, groupPageSize, groupTotal };
  }

  // Apply the same read checks as title hydration before counting matches.
  private async titleMatch(user: UserEntity, kind: "problem" | "contest" | "discussion") {
    if (kind === "contest") {
      if (!(await this.privileges.userHasPrivilege(user, UserPrivilegeType.ViewContest))) return "0 = 1";
      return `EXISTS (SELECT 1 FROM contest c WHERE c.id = r.resourceId
        AND ${teamResourceVisibilitySql("contest", "c.id", user)} AND (c.id = :searchId OR ${matches("c.title")}))`;
    }
    const viewProblems = await this.privileges.userHasPrivilege(user, UserPrivilegeType.ViewProblem);
    if (kind === "problem") {
      if (!viewProblems) return "0 = 1";
      // Membership of this team resource supersedes ordinary problem grants.
      return `EXISTS (SELECT 1 FROM problem p LEFT JOIN localized_content lc
        ON lc.objectId = p.id AND lc.type = 'ProblemTitle' AND lc.locale = JSON_VALUE(p.locales, '$[0]')
        WHERE p.id = r.resourceId AND ${teamResourceVisibilitySql("problem", "p.id", user)}
          AND (p.id = :searchId OR ${matches("lc.data")}))`;
    }
    const visible = discussionVisibilitySql(user, {
      viewProblems,
      viewDiscussions: await this.privileges.userHasPrivilege(user, UserPrivilegeType.ViewDiscussion),
      manageDiscussions: await this.privileges.userHasPrivilege(user, UserPrivilegeType.ManageDiscussion),
      manageProblems: await this.privileges.userHasPrivilege(user, UserPrivilegeType.ManageProblem),
      hiddenProblemWithGrant: await this.privileges.permissionDecision(user, UserPrivilegeType.ViewHiddenProblem, true),
      hiddenProblemWithoutGrant: await this.privileges.permissionDecision(
        user,
        UserPrivilegeType.ViewHiddenProblem,
        false
      )
    });
    return `EXISTS (SELECT 1 FROM discussion WHERE discussion.id = r.resourceId
      AND ${visible} AND (discussion.id = :searchId OR ${matches("discussion.title")}))`;
  }

  private async resourcePage(
    user: UserEntity,
    teamId: number,
    member: TeamMemberEntity,
    permissions: TeamPermission[],
    offset: number,
    resource: TeamRequestDto["resource"],
    search: string,
    archived: boolean
  ) {
    const manage = permissions.includes(resource);
    const includeArchived = manage && archived;
    if (resource === "files") {
      const files = this.db
        .getRepository(TeamFileEntity)
        .createQueryBuilder("f")
        .select(["f.id", "f.name", "f.teamId", "f.size", "f.uploaderId", "f.archived", "f.createdAt"])
        .where("f.teamId = :teamId", { teamId });
      if (!includeArchived) files.andWhere("f.archived = 0");
      searchRows(files, search, "f.id", `(f.id = :searchId OR ${matches("f.name")})`);
      const [rows, total] = await files.addOrderBy("f.id", "ASC").skip(offset).take(TEAM_PAGE_SIZE).getManyAndCount();
      return { rows, total };
    }
    if (resource === "assignments") {
      const assignments = this.db
        .getRepository(TeamAssignmentEntity)
        .createQueryBuilder("a")
        .select(["a.id", "a.title", "a.deadline", "a.archived"])
        .addSelect("JSON_LENGTH(a.items)", "itemCount")
        .where("a.teamId = :teamId", { teamId });
      if (!includeArchived) assignments.andWhere("a.archived = 0");
      searchRows(assignments, search, "a.id", `(a.id = :searchId OR ${matches("a.title")})`);
      if (!manage)
        assignments.andWhere(
          `((JSON_LENGTH(a.assignedUserIds) = 0 AND JSON_LENGTH(a.assignedGroupIds) = 0)
            OR JSON_CONTAINS(a.assignedUserIds, :viewer)
            OR JSON_CONTAINS(a.assignedGroupIds, :groupId))`,
          { viewer: String(member.userId), groupId: String(member.groupId) }
        );
      const [total, page] = await Promise.all([
        assignments.clone().getCount(),
        assignments
          .addOrderBy("a.id", "ASC")
          .offset(offset)
          .limit(TEAM_PAGE_SIZE)
          .getRawAndEntities<{ itemCount: number }>()
      ]);
      return { total, rows: page.entities.map((a, i) => ({ ...a, itemCount: Number(page.raw[i].itemCount) })) };
    }
    const kind = ({ problems: "problem", contests: "contest", discussions: "discussion" } as const)[resource];
    const query = this.db
      .getRepository(TeamResourceEntity)
      .createQueryBuilder("r")
      .select(["r.id", "r.resourceId", "r.visibility", "r.archived"])
      .where("r.teamId = :teamId AND r.kind = :kind", { teamId, kind });
    if (!includeArchived) query.andWhere("r.archived = 0");
    if (search) searchRows(query, search, "r.resourceId", await this.titleMatch(user, kind));
    if (kind === "problem")
      query.andWhere("NOT EXISTS (SELECT 1 FROM problem p WHERE p.id = r.resourceId AND p.isArchived = 1)");
    const invites = kind === "contest" && manage;
    if (invites) query.addSelect(["r.inviteCode", "r.invitedUserIds"]);
    const [resources, total] = await query
      .addOrderBy("r.id", "ASC")
      .skip(offset)
      .take(TEAM_PAGE_SIZE)
      .getManyAndCount();
    const ids = resources.map(row => row.resourceId);
    let titles = new Map<number, string>();
    if (ids.length && kind === "problem") titles = await this.problemTitles(user, ids);
    if (ids.length && kind === "discussion") {
      const rows = await this.discussions.findVisibleDiscussionsByIds(user, ids);
      titles = new Map(rows.map(row => [row.id, row.title]));
    }
    if (
      ids.length &&
      kind === "contest" &&
      (await this.privileges.userHasPrivilege(user, UserPrivilegeType.ViewContest))
    ) {
      // A team contest's audience supersedes its old public and manager flags.
      const rows = await this.db
        .getRepository(ContestEntity)
        .createQueryBuilder("c")
        .select(["c.id", "c.title"])
        .innerJoin(TeamResourceEntity, "r", "r.kind = 'contest' AND r.teamId = :teamId AND r.resourceId = c.id", {
          teamId
        })
        .where("c.id IN (:...ids)", { ids })
        .andWhere(teamResourceVisibilitySql("contest", "c.id", user))
        .getMany();
      titles = new Map(rows.map(row => [row.id, row.title]));
    }
    return {
      total,
      rows: resources.map(r => ({
        id: r.resourceId,
        resourceId: r.resourceId,
        ...(titles.has(r.resourceId) ? { title: titles.get(r.resourceId) } : { unavailable: true }),
        archived: r.archived,
        visibility: r.visibility,
        ...(invites ? { inviteCode: r.inviteCode, invitedUserIds: r.invitedUserIds } : {})
      }))
    };
  }

  async get(user: UserEntity, teamId: number, page = 1, groupPage = 1, options: TeamRequestDto = {}) {
    const { team, member, isTeamManager } = await this.access(user, teamId);
    const permissions = TEAM_PERMISSIONS.filter(permission =>
      hasTeamPermission(team, member, user, permission, isTeamManager)
    );
    const empty = { problems: [], contests: [], discussions: [], assignments: [], files: [] };
    if (!(isTeamManager || member?.status === "member")) {
      if (member?.status !== "applicant") throw new ForbiddenException("Team membership required");
      return {
        team: this.joinMeta(team),
        membership: { status: "applicant", userId: member.userId, application: member.application },
        permissions: [],
        groups: [],
        resources: empty
      };
    }
    const offset = (integer(page) - 1) * TEAM_PAGE_SIZE;
    const { resource, groupPageSize } = options;
    const lists = resource ? [resource] : TEAM_RESOURCE_LISTS;
    const search = options.search?.trim();
    // Older tabs receive every permitted archive flag and filter on the client.
    const archived = options.archived ?? (!resource && !search);
    const [groups, pages] = await Promise.all([
      !resource || options.groupPage != null || groupPageSize != null
        ? this.groupPage(teamId, groupPage, groupPageSize ?? TEAM_PAGE_SIZE)
        : undefined,
      Promise.all(
        lists.map(name => this.resourcePage(user, teamId, member, permissions, offset, name, search, archived))
      )
    ]);
    return {
      team: this.meta(team),
      membership: member ? { ...member, note: permissions.includes("members") ? member.note : undefined } : null,
      permissions,
      ...groups,
      page,
      pageSize: TEAM_PAGE_SIZE,
      resourceTotals: Object.fromEntries(lists.map((name, i) => [name, pages[i].total])),
      resources: Object.fromEntries(lists.map((name, i) => [name, pages[i].rows]))
    };
  }

  private async setStatus(
    manager: EntityManager,
    team: TeamEntity,
    member: TeamMemberEntity,
    status: "member" | "applicant" | "blocked" | null
  ) {
    const wasMember = member.status === "member";
    if (wasMember && status !== "member") {
      await manager.delete(GroupMembershipEntity, { userId: member.userId, groupId: team.permissionGroupId });
      team.memberCount--;
      member.permissions = [];
      member.groupId = null;
    }
    if (!wasMember && status === "member") {
      await manager.save(
        GroupMembershipEntity,
        manager.create(GroupMembershipEntity, {
          userId: member.userId,
          groupId: team.permissionGroupId,
          isGroupAdmin: false
        })
      );
      team.memberCount++;
      member.joinedAt = new Date();
    }
    if (status) {
      member.status = status;
      await manager.save(member);
    } else await manager.remove(member);
    await manager.update(GroupEntity, team.permissionGroupId, { memberCount: team.memberCount });
    await manager.save(team);
  }

  async join(user: UserEntity, data: TeamRequestDto) {
    this.login(user);
    return await this.db.transaction(async manager => {
      const { team, member: existing } = await this.access(user, data.teamId, undefined, manager, true);
      if (team.archived || team.joinPolicy === "closed")
        throw new ForbiddenException("Team is not accepting applications");
      if (existing?.status === "blocked") throw new ForbiddenException("You are on the team blacklist");
      if (existing?.status === "member") return { status: "member" };
      const member =
        existing ??
        manager.create(TeamMemberEntity, {
          teamId: team.id,
          userId: user.id,
          status: "applicant",
          groupId: null,
          permissions: [],
          note: "",
          joinedAt: new Date()
        });
      member.application = text(data.message ?? "", 2000);
      const status = team.joinPolicy === "open" ? "member" : "applicant";
      await this.setStatus(manager, team, member, status);
      return { status };
    });
  }

  async leave(user: UserEntity, teamId: number) {
    this.login(user);
    await this.db.transaction(async manager => {
      const { team, member } = await this.access(user, teamId, undefined, manager, true);
      if (team.ownerId === user.id) throw new ForbiddenException("Transfer ownership before leaving");
      if (!member || member.status === "blocked") throw new ForbiddenException();
      await this.setStatus(manager, team, member, null);
    });
    return {};
  }

  async members(user: UserEntity, teamId: number, page = 1, groupPage = 1, options: TeamRequestDto = {}) {
    const { team, member, isTeamManager } = await this.requireMember(user, teamId);
    const manage = hasTeamPermission(team, member, user, "members", isTeamManager);
    const { status, group, userIds } = options;
    if (userIds != null && (!userIds.length || userIds.length > 1000 || new Set(userIds).size !== userIds.length))
      throw new BadRequestException("Select 1 to 1000 distinct members");
    const search = options.search?.trim();
    const pageSize = options.pageSize ?? TEAM_PAGE_SIZE;
    const visible = this.db
      .getRepository(TeamMemberEntity)
      .createQueryBuilder("m")
      .where("m.teamId = :teamId", { teamId });
    if (!manage) visible.andWhere("m.status = 'member'");
    const query = visible.clone();
    if (userIds) query.andWhere("m.userId IN (:...userIds)", { userIds: userIds.map(integer) });
    const filterStatus = status && status !== "all" && (manage || status !== "active");
    if (filterStatus)
      query.andWhere("m.status = :status", {
        status: { active: "member", pending: "applicant", blocked: "blocked" }[status]
      });
    if (group === "none") query.andWhere("m.groupId IS NULL");
    else if (group != null) query.andWhere("m.groupId = :group", { group });
    searchRows(query, search, "m.userId", manage ? `(${memberNameMatch} OR ${matches("m.note")})` : memberNameMatch);
    query.addOrderBy("m.joinedAt", "ASC").addOrderBy("m.id", "ASC");
    const [[members, total], memberTotal, ids, groups] = await Promise.all([
      query
        .clone()
        .skip((integer(page) - 1) * pageSize)
        .take(pageSize)
        .getManyAndCount(),
      filterStatus || group != null || search || userIds ? visible.getCount() : undefined,
      manage && options.ids === true
        ? query.select("m.userId", "userId").limit(1000).getRawMany<{ userId: number }>()
        : undefined,
      this.groupPage(teamId, groupPage, options.groupPageSize ?? TEAM_PAGE_SIZE)
    ]);
    const userRows = await this.users.findUsersByExistingIds(members.map(m => m.userId));
    return {
      page,
      pageSize,
      total,
      memberTotal: memberTotal ?? total,
      ...(ids && { ids: ids.map(row => row.userId) }),
      members: await Promise.all(
        members.map(async (m, i) => ({
          ...m,
          userMeta: userRows[i] ? await this.users.getUserMeta(userRows[i], user) : null,
          note: manage ? m.note : undefined,
          application: manage ? m.application : undefined
        }))
      ),
      ...groups
    };
  }

  async manageMembers(user: UserEntity, data: TeamRequestDto) {
    if (!data.userIds?.length || data.userIds.length > 1000) throw new BadRequestException("Select members");
    const { action } = data;
    if (!["approve", "reject", "remove", "block", "unblock", "setGroup", "note", "permissions"].includes(action))
      throw new BadRequestException("Invalid action");
    await this.db.transaction(async manager => {
      const { team, isTeamManager } = await this.activeAccess(user, data.teamId, "members", manager);
      if (action === "permissions" && user.id !== team.ownerId && !isTeamManager)
        throw new ForbiddenException("Only the owner may appoint administrators");
      if (
        action === "permissions" &&
        (!Array.isArray(data.permissions) || data.permissions.some(p => !TEAM_PERMISSIONS.includes(p)))
      )
        throw new BadRequestException("Invalid permissions");
      if (
        action === "setGroup" &&
        data.groupId &&
        !(await manager.findOneBy(TeamMemberGroupEntity, { id: data.groupId, teamId: team.id, archived: false }))
      )
        throw new BadRequestException("Unknown member group");
      for (const userId of [...new Set(data.userIds)]) {
        if (userId === team.ownerId && !["note", "setGroup"].includes(action))
          throw new ForbiddenException("The team owner cannot be removed or demoted");
        // eslint-disable-next-line no-await-in-loop
        let member = await manager.findOneBy(TeamMemberEntity, { teamId: team.id, userId: integer(userId) });
        if (!member && action === "block") {
          // eslint-disable-next-line no-await-in-loop
          if (!(await manager.countBy(UserEntity, { id: userId }))) throw new BadRequestException("User not found");
          member = manager.create(TeamMemberEntity, {
            teamId: team.id,
            userId,
            status: "applicant",
            groupId: null,
            permissions: [],
            note: "",
            application: "",
            joinedAt: new Date()
          });
        }
        if (!member) throw new NotFoundException("Member not found");
        if (
          member.permissions.length &&
          !["note", "setGroup"].includes(action) &&
          user.id !== team.ownerId &&
          !isTeamManager
        )
          throw new ForbiddenException("Only the owner may remove or change administrators");
        if (action === "approve") {
          if (member.status !== "applicant") throw new ConflictException("Not an application");
          // eslint-disable-next-line no-await-in-loop
          await this.setStatus(manager, team, member, "member");
        } else if (action === "reject") {
          if (member.status !== "applicant") throw new ConflictException("Not an application");
          // eslint-disable-next-line no-await-in-loop
          await this.setStatus(manager, team, member, null);
        } else if (action === "remove" || action === "unblock") {
          if (action === "unblock" && member.status !== "blocked") throw new ConflictException("Not blacklisted");
          // eslint-disable-next-line no-await-in-loop
          await this.setStatus(manager, team, member, null);
        } else if (action === "block") {
          // eslint-disable-next-line no-await-in-loop
          await this.setStatus(manager, team, member, "blocked");
        } else {
          if (member.status !== "member") throw new ConflictException("User is not a member");
          if (action === "setGroup") member.groupId = data.groupId ?? null;
          else if (action === "note") member.note = text(data.note ?? "", 2000);
          else member.permissions = [...new Set(data.permissions)];
          // eslint-disable-next-line no-await-in-loop
          await manager.save(member);
        }
      }
    });
    await this.audit.log("team.members", AuditLogObjectType.User, user.id, {
      teamId: data.teamId,
      action,
      userIds: data.userIds
    });
    return {};
  }

  async transfer(user: UserEntity, data: TeamRequestDto) {
    await this.db.transaction(async manager => {
      const { team } = await this.activeAccess(user, data.teamId, "settings", manager);
      if (user.id !== team.ownerId && !(await this.isManager(user, manager)))
        throw new ForbiddenException("Only the owner may transfer ownership");
      const newOwner = await manager.findOneBy(TeamMemberEntity, {
        teamId: team.id,
        userId: integer(data.userId),
        status: "member"
      });
      if (!newOwner) throw new BadRequestException("The new owner must be a team member");
      team.ownerId = newOwner.userId;
      await manager.save(team);
    });
    await this.audit.log("team.transfer", AuditLogObjectType.User, user.id, {
      teamId: data.teamId,
      userId: data.userId
    });
    return {};
  }

  async saveGroup(user: UserEntity, data: TeamRequestDto) {
    return await this.db.transaction(async manager => {
      await this.activeAccess(user, data.teamId, "members", manager);
      let group = data.id
        ? await manager.findOneBy(TeamMemberGroupEntity, { id: data.id, teamId: data.teamId })
        : manager.create(TeamMemberGroupEntity, { teamId: data.teamId });
      if (!group) throw new NotFoundException();
      group.name = text(data.name, 80, true).trim();
      group.archived = data.archived ?? false;
      group = await manager.save(group);
      if (group.archived)
        await manager.update(TeamMemberEntity, { teamId: data.teamId, groupId: group.id }, { groupId: null });
      return { id: group.id };
    });
  }

  async changeGroup(user: UserEntity, data: TeamRequestDto) {
    this.login(user);
    await this.db.transaction(async manager => {
      const { team, member } = await this.access(user, data.teamId, undefined, manager, true);
      if (member?.status !== "member" || team.archived) throw new ForbiddenException();
      if (team.groupChangeLocked) throw new ForbiddenException("Changing member groups is locked");
      if (
        data.groupId &&
        !(await manager.findOneBy(TeamMemberGroupEntity, { id: data.groupId, teamId: team.id, archived: false }))
      )
        throw new BadRequestException("Group not found");
      member.groupId = data.groupId ?? null;
      await manager.save(member);
    });
    return {};
  }

  private resourcePermission(kind: TeamResourceKind): TeamPermission {
    return { problem: "problems", contest: "contests", discussion: "discussions", assignment: "assignments" }[
      kind
    ] as TeamPermission;
  }

  private async registerResource(manager: EntityManager, team: TeamEntity, kind: TeamResourceKind, resourceId: number) {
    await manager.save(
      TeamResourceEntity,
      manager.create(TeamResourceEntity, {
        teamId: team.id,
        kind,
        resourceId,
        visibility: "private",
        invitedUserIds: [],
        inviteCode: null,
        archived: false
      })
    );
    if (kind === "problem" || kind === "discussion")
      await manager.save(
        PermissionForGroupEntity,
        manager.create(PermissionForGroupEntity, {
          groupId: team.permissionGroupId,
          objectType: kind === "problem" ? PermissionObjectType.Problem : PermissionObjectType.Discussion,
          objectId: resourceId,
          permissionLevel: 1
        })
      );
  }

  private async problemCreator(manager: EntityManager, id: number) {
    const actor = await manager.findOne(UserEntity, { where: { id }, lock: { mode: "pessimistic_read" } });
    if (!actor || !(await this.privileges.permissionDecision(actor, UserPrivilegeType.CreateProblem, true, manager)))
      throw new ForbiddenException();
    return actor;
  }

  async createProblem(user: UserEntity, data: TeamRequestDto) {
    const { team } = await this.access(user, data.teamId, "problems");
    if (team.archived) throw new ConflictException("Restore the team first");
    if (!(await this.privileges.permissionDecision(user, UserPrivilegeType.CreateProblem, true)))
      throw new ForbiddenException();
    if (!data.sourceProblemId) {
      const problem = await this.problems.createProblem(
        user,
        ProblemType.Traditional,
        {
          localizedContents: [
            {
              locale: Locale.zh_CN,
              title: "新建团队题目",
              contentSections: [{ type: ProblemContentSectionType.Text, sectionTitle: "题目描述", text: "" }]
            }
          ],
          samples: [],
          problemTagIds: []
        },
        [],
        async (created, manager, statement) => {
          const current = await this.activeAccess(user, team.id, "problems", manager);
          await this.audit.logInTransaction(
            manager,
            user.id,
            "problem.create",
            { teamId: team.id, type: created.type, statement },
            { type: AuditLogObjectType.Problem, id: created.id }
          );
          await this.registerResource(manager, current.team, "problem", created.id);
        },
        async manager => {
          const actor = await this.problemCreator(manager, user.id);
          await this.activeAccess(actor, team.id, "problems", manager);
        }
      );
      return { problemId: problem.id };
    }
    const source = await this.problems.findProblemById(integer(data.sourceProblemId));
    if (
      !source ||
      !(await this.problemAccess.userHasPermission(user, source, ProblemPermissionType.Modify)) ||
      !(await this.privileges.permissionDecision(user, UserPrivilegeType.ReadProblemData, true))
    )
      throw new ForbiddenException("Copying requires permission to modify the source problem and read its data");
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "llmoj-team-copy-"));
    const clonedFiles: { source: ProblemFileEntity; uuid: string; size: number; sha256: string }[] = [];
    let committed = false;
    try {
      const sourceFiles = await this.db.getRepository(ProblemFileEntity).findBy({ problemId: source.id });
      if (sourceFiles.length > 10000) throw new BadRequestException("Too many problem files");
      for (const file of sourceFiles) {
        const local = path.join(directory, uuid());
        // eslint-disable-next-line no-await-in-loop
        const size = await this.files.downloadFileToPath(file.uuid, local, 2147483647);
        const copiedUuid = uuid();
        const clone = { source: file, uuid: copiedUuid, size, sha256: null as string };
        clonedFiles.push(clone);
        // eslint-disable-next-line no-await-in-loop
        clone.sha256 = await this.files.uploadFile(copiedUuid, local);
        // eslint-disable-next-line no-await-in-loop
        await fs.unlink(local);
      }
      const problemId = await this.db.transaction("SERIALIZABLE", async manager => {
        const lockedSource = await lockProblemRow(manager, source.id);
        if (!lockedSource) throw new NotFoundException();
        const sourceResource = await manager.findOneBy(TeamResourceEntity, { kind: "problem", resourceId: source.id });
        const teamIds = [...new Set([team.id, ...(sourceResource ? [sourceResource.teamId] : [])])].sort(
          (a, b) => a - b
        );
        // Problem edits lock the source first. Cross-team copies then take all team locks in ID order.
        for (const id of teamIds) {
          // eslint-disable-next-line no-await-in-loop -- Preserve deterministic team row order across opposite-direction copies.
          await manager.findOne(TeamEntity, { where: { id }, lock: { mode: "pessimistic_write" } });
        }
        const actor = await this.problemCreator(manager, user.id);
        const current = await this.activeAccess(actor, team.id, "problems", manager);
        if (
          !(await this.privileges.permissionDecision(actor, UserPrivilegeType.ReadProblemData, true, manager)) ||
          !(await this.problemAccess.userHasPermission(
            actor,
            lockedSource,
            ProblemPermissionType.Modify,
            undefined,
            manager
          ))
        )
          throw new ForbiddenException();
        const currentFiles = await manager.findBy(ProblemFileEntity, { problemId: source.id });
        if (
          currentFiles.length !== clonedFiles.length ||
          currentFiles.some(
            f =>
              !clonedFiles.some(
                c => c.source.filename === f.filename && c.source.type === f.type && c.source.uuid === f.uuid
              )
          )
        )
          throw new ConflictException("Source files changed; retry copying");
        const problem = await manager.save(
          ProblemEntity,
          manager.create(ProblemEntity, {
            displayId: null,
            type: lockedSource.type,
            privateTestData: privateDataForCopy(lockedSource.privateTestData, currentFiles),
            isPublic: false,
            publicTime: null,
            ownerId: user.id,
            locales: lockedSource.locales,
            difficulty: lockedSource.difficulty,
            originalProblem: lockedSource.originalProblem,
            originalProblemTitle: lockedSource.originalProblemTitle,
            submissionCount: 0,
            acceptedSubmissionCount: 0
          })
        );
        // Include previously removed data as well as files receiving fresh object identities.
        await copyProtectedFiles(manager, lockedSource.id, problem.id);
        const judge = await manager.findOneBy(ProblemJudgeInfoEntity, { problemId: source.id });
        if (!judge) throw new ConflictException("Source problem is incomplete");
        await manager.save(
          ProblemJudgeInfoEntity,
          manager.create(ProblemJudgeInfoEntity, {
            problemId: problem.id,
            judgeInfo: judge.judgeInfo,
            submittable: judge.submittable
          })
        );
        const statement = await this.problems.copyStatement(manager, lockedSource, problem);
        await this.audit.logInTransaction(
          manager,
          user.id,
          "problem.create",
          { teamId: team.id, sourceProblemId: lockedSource.id, type: problem.type, statement },
          { type: AuditLogObjectType.Problem, id: problem.id }
        );
        for (const clone of clonedFiles) {
          // eslint-disable-next-line no-await-in-loop
          await manager.save(
            FileEntity,
            manager.create(FileEntity, {
              uuid: clone.uuid,
              size: clone.size,
              uploadTime: new Date(),
              sha256: clone.sha256
            })
          );
          // eslint-disable-next-line no-await-in-loop
          await manager.save(
            ProblemFileEntity,
            manager.create(ProblemFileEntity, {
              problemId: problem.id,
              type: clone.source.type,
              filename: clone.source.filename,
              uuid: clone.uuid
            })
          );
        }
        await this.registerResource(manager, current.team, "problem", problem.id);
        return problem.id;
      });
      committed = true;
      return { problemId };
    } catch (error) {
      return rethrowTeamConflict(error);
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
      if (!committed) clonedFiles.forEach(file => this.files.deleteUnfinishedUploadedFile(file.uuid));
    }
  }

  async createContest(user: UserEntity, data: TeamRequestDto) {
    const startTime = new Date(data.startTime);
    const endTime = new Date(data.endTime);
    if (
      !Number.isFinite(+startTime) ||
      !Number.isFinite(+endTime) ||
      +startTime >= +endTime ||
      !isContestRule(data.rule)
    )
      throw new BadRequestException("Invalid contest time or rule");
    return await this.db.transaction(async manager => {
      const { team } = await this.activeAccess(user, data.teamId, "contests", manager);
      if (!(await this.privileges.permissionDecision(user, UserPrivilegeType.CreateContest, true, manager)))
        throw new ForbiddenException();
      const invitedUserIds = await this.validUserIds(manager, data.invitedUserIds ?? []);
      const contest = await manager.save(
        ContestEntity,
        manager.create(ContestEntity, {
          title: text(data.title, 160, true),
          subtitle: text(data.subtitle ?? "", 20000),
          description: text(data.description ?? "", 200000),
          rule: data.rule,
          ruleOptions: null,
          startTime,
          endTime,
          ownerId: user.id,
          adminIds: [],
          isPublic: data.visibility === "public",
          hideStatistics: false,
          languages: normalizeContestLanguages(data.languages?.length ? data.languages : ["cpp", "python"]),
          createdAt: new Date()
        })
      );
      await this.registerResource(manager, team, "contest", contest.id);
      await manager.update(
        TeamResourceEntity,
        { kind: "contest", resourceId: contest.id },
        {
          visibility: data.visibility ?? "private",
          invitedUserIds,
          inviteCode: data.visibility === "invite" ? uuid() : null
        }
      );
      return { contestId: contest.id };
    });
  }

  async updateContestAccess(user: UserEntity, data: TeamRequestDto) {
    if (!["private", "public", "invite"].includes(data.visibility)) throw new BadRequestException();
    return await this.db.transaction(async manager => {
      await this.activeAccess(user, data.teamId, "contests", manager);
      const resource = await manager.findOneBy(TeamResourceEntity, {
        teamId: data.teamId,
        kind: "contest",
        resourceId: integer(data.contestId)
      });
      if (!resource) throw new NotFoundException();
      resource.visibility = data.visibility;
      resource.invitedUserIds = await this.validUserIds(manager, data.invitedUserIds ?? []);
      resource.inviteCode = data.visibility === "invite" ? (resource.inviteCode ?? uuid()) : null;
      await manager.save(resource);
      await manager.update(ContestEntity, resource.resourceId, { isPublic: resource.visibility === "public" });
      return { inviteCode: resource.inviteCode };
    });
  }

  async createDiscussion(user: UserEntity, data: TeamRequestDto) {
    const { team } = await this.requireMember(user, data.teamId);
    if (team.archived) throw new ConflictException("Restore the team first");
    if (!(await this.discussions.userHasCreateDiscussionPermission(user)))
      throw new ForbiddenException("Posting discussions is disabled for this user");
    const problem = data.problemId ? await this.problems.findProblemById(integer(data.problemId)) : null;
    if (
      data.problemId &&
      (!problem || !(await this.problemAccess.userHasPermission(user, problem, ProblemPermissionType.View)))
    )
      throw new ForbiddenException("Problem unavailable");
    const discussion = await this.discussions.createDiscussion(
      user,
      text(data.title, 80, true),
      text(data.content ?? "", 2000000),
      problem,
      async (created, manager) => {
        const current = await this.requireMember(user, team.id, manager);
        created.isPublic = false;
        await manager.update(DiscussionEntity, created.id, { isPublic: false });
        await this.registerResource(manager, current.team, "discussion", created.id);
      },
      async manager => {
        const current = await this.access(user, team.id, undefined, manager, true);
        if (current.team.archived || (!current.isTeamManager && current.member?.status !== "member"))
          throw new ForbiddenException();
        if (!(await this.discussions.userHasCreateDiscussionPermission(user, undefined, manager)))
          throw new ForbiddenException();
        if (
          problem &&
          !(await this.problemAccess.userHasPermission(user, problem, ProblemPermissionType.View, undefined, manager))
        )
          throw new ForbiddenException();
      }
    );
    return { discussionId: discussion.id };
  }

  async archiveResource(user: UserEntity, data: TeamRequestDto) {
    if (!["problem", "contest", "discussion", "assignment"].includes(data.kind) || typeof data.archived !== "boolean")
      throw new BadRequestException();
    const permission = this.resourcePermission(data.kind);
    const key = { teamId: data.teamId, kind: data.kind, resourceId: integer(data.resourceId) };
    if (data.kind === "problem") {
      // Never acquire a problem lock on behalf of a caller without authority
      // over this team, or for an ID belonging to someone else's team.
      await this.activeAccess(user, data.teamId, permission);
      if (!(await this.db.getRepository(TeamResourceEntity).existsBy(key))) throw new NotFoundException();
    }
    // The membership lookup must see changes committed while waiting for the team lock.
    await this.db.transaction("READ COMMITTED", async manager => {
      const missing = data.kind === "problem" && !(await lockProblemRow(manager, key.resourceId));
      await this.activeAccess(user, data.teamId, permission, manager);
      if (missing) throw new NotFoundException();
      const resource = await manager.findOne(TeamResourceEntity, { where: key, lock: { mode: "pessimistic_write" } });
      if (!resource) throw new NotFoundException();
      resource.archived = data.archived;
      await manager.save(resource);
      if (data.kind === "assignment")
        await manager.update(
          TeamAssignmentEntity,
          { teamId: data.teamId, id: data.resourceId },
          { archived: data.archived }
        );
    });
    return {};
  }

  private assigned(assignment: TeamAssignmentEntity, member: TeamMemberEntity): boolean {
    return (
      member?.status === "member" &&
      ((!assignment.assignedUserIds.length && !assignment.assignedGroupIds.length) ||
        assignment.assignedUserIds.includes(member.userId) ||
        assignment.assignedGroupIds.includes(member.groupId))
    );
  }

  async saveAssignment(user: UserEntity, data: TeamRequestDto) {
    if (
      !Array.isArray(data.items) ||
      data.items.length > 1000 ||
      new Set(data.items.map(i => i.problemId)).size !== data.items.length
    )
      throw new BadRequestException("Invalid or duplicate assignment items");
    const deadline = data.deadline ? new Date(data.deadline) : null;
    if (deadline && !Number.isFinite(+deadline)) throw new BadRequestException("Invalid deadline");
    return await this.db.transaction(async manager => {
      const problems = await manager.find(ProblemEntity, {
        where: { id: In(data.items.map(item => integer(item.problemId))) },
        order: { id: "ASC" },
        lock: { mode: "pessimistic_read" }
      });
      const { team } = await this.activeAccess(user, data.teamId, "assignments", manager);
      if (problems.length !== data.items.length) throw new ForbiddenException("Problem unavailable");
      const assignedUserIds = [...new Set(data.assignedUserIds ?? [])];
      const assignedGroupIds = [...new Set(data.assignedGroupIds ?? [])];
      if (
        assignedUserIds.length &&
        (await manager.countBy(TeamMemberEntity, {
          teamId: team.id,
          userId: In(assignedUserIds),
          status: "member"
        })) !== assignedUserIds.length
      )
        throw new BadRequestException("Assignments may target team members only");
      if (
        assignedGroupIds.length &&
        (await manager.countBy(TeamMemberGroupEntity, {
          teamId: team.id,
          id: In(assignedGroupIds),
          archived: false
        })) !== assignedGroupIds.length
      )
        throw new BadRequestException("Unknown assignment group");
      for (const problem of problems) {
        let available = false;
        if (!problem.isArchived) {
          // eslint-disable-next-line no-await-in-loop -- Authorization uses this transaction's locking reads.
          available = await this.problemAccess.userHasPermission(
            user,
            problem,
            ProblemPermissionType.View,
            undefined,
            manager
          );
        }
        if (!available) throw new ForbiddenException("Problem unavailable");
      }
      let assignment = data.id
        ? await manager.findOneBy(TeamAssignmentEntity, { id: data.id, teamId: team.id })
        : manager.create(TeamAssignmentEntity, { teamId: team.id, createdAt: new Date() });
      if (!assignment) throw new NotFoundException();
      Object.assign(assignment, {
        title: text(data.title, 160, true),
        description: text(data.description ?? "", 200000),
        items: data.items,
        deadline,
        assignedUserIds,
        assignedGroupIds,
        archived: data.archived ?? false
      });
      assignment = await manager.save(assignment);
      if (!data.id) await this.registerResource(manager, team, "assignment", assignment.id);
      await manager.update(
        TeamResourceEntity,
        { kind: "assignment", resourceId: assignment.id },
        { archived: assignment.archived }
      );
      return { id: assignment.id };
    });
  }

  private async assignmentView(user: UserEntity, data: TeamRequestDto, exporting = false) {
    const { team, member, isTeamManager } = await this.requireMember(user, data.teamId);
    const canManage = hasTeamPermission(team, member, user, "assignments", isTeamManager);
    if (exporting && !canManage) throw new ForbiddenException("Team permission required");
    const assignment = await this.db
      .getRepository(TeamAssignmentEntity)
      .findOneBy({ teamId: team.id, id: integer(data.id) });
    if (!assignment) throw new NotFoundException();
    if (!canManage && (assignment.archived || !this.assigned(assignment, member)))
      throw new ForbiddenException("This assignment is not assigned to you");
    const members = this.db
      .getRepository(TeamMemberEntity)
      .createQueryBuilder("m")
      .select(["m.id", "m.userId", "m.groupId"])
      .where("m.teamId = :teamId AND m.status = 'member'", { teamId: team.id })
      .orderBy("m.id", "ASC");
    if (canManage) members.addSelect("m.note");
    else members.andWhere("m.userId = :viewer", { viewer: user.id });
    const { assignedUserIds, assignedGroupIds } = assignment;
    if (assignedUserIds.length || assignedGroupIds.length)
      members.andWhere(
        new Brackets(q => {
          if (assignedUserIds.length) q.orWhere("m.userId IN (:...assignedUserIds)", { assignedUserIds });
          if (assignedGroupIds.length) q.orWhere("m.groupId IN (:...assignedGroupIds)", { assignedGroupIds });
        })
      );
    const titles = await this.problemTitles(
      user,
      assignment.items.map(item => item.problemId)
    );
    const details = assignment.items.map(item =>
      titles.has(item.problemId) ? { ...item, title: titles.get(item.problemId) } : { ...item, unavailable: true }
    );
    const resultsVisible = await this.privileges.userHasPrivilege(user, UserPrivilegeType.ViewSubmission);
    return {
      members,
      assignment,
      details,
      canManage,
      resultsVisible,
      resultProblemIds: resultsVisible ? [...titles.keys()] : []
    };
  }

  private async assignmentRows(
    { assignment, resultProblemIds, resultsVisible, canManage }: Awaited<ReturnType<TeamService["assignmentView"]>>,
    members: TeamMemberEntity[]
  ) {
    const userRows = await this.users.findUsersByExistingIds(
      members.map(m => m.userId),
      true
    );
    const scores = new Map(members.map(m => [m.userId, new Map<number, AssignmentScore>()]));
    if (members.length && resultProblemIds.length) {
      // Rank only this page's practice attempts. The existing (problemId, submitterId)
      // index covers the pair lookup. A higher ID wins a tie even at 0 or 100.
      const earned = `CASE WHEN s.status = 'Accepted' THEN 100 WHEN s.status IN ('Fake','Hacked') THEN 0
        WHEN s.score < 0 THEN 0 WHEN s.score > 100 THEN 100 ELSE s.score END`;
      const attempts = this.db
        .getRepository(SubmissionEntity)
        .createQueryBuilder("s")
        .select("s.id", "submissionId")
        .addSelect("s.problemId", "problemId")
        .addSelect("s.submitterId", "submitterId")
        .addSelect("s.status", "status")
        .addSelect(earned, "score")
        .addSelect(
          `ROW_NUMBER() OVER (PARTITION BY s.submitterId, s.problemId ORDER BY ${earned} DESC, s.id DESC)`,
          "place"
        )
        .where("s.submitterId IN (:...ids) AND s.problemId IN (:...problems)", {
          ids: members.map(m => m.userId),
          problems: resultProblemIds
        })
        .andWhere("s.contestId IS NULL AND s.score IS NOT NULL");
      if (assignment.deadline) attempts.andWhere("s.submitTime <= :deadline", { deadline: assignment.deadline });
      const winners = await this.db
        .createQueryBuilder()
        .select(["ranked.submissionId", "ranked.problemId", "ranked.submitterId", "ranked.status", "ranked.score"])
        .from(`(${attempts.getQuery()})`, "ranked")
        .setParameters(attempts.getParameters())
        .where("ranked.place = 1")
        .getRawMany<AssignmentScore & { submitterId: number; problemId: number }>();
      for (const { submitterId, problemId, submissionId, status, score } of winners)
        scores.get(submitterId).set(problemId, { score: Number(score), status, submissionId });
    }
    const rows = members.map((m, i) => {
      const results = {};
      let total = 0;
      for (const problemId of resultProblemIds) {
        const best = scores.get(m.userId).get(problemId);
        results[problemId] = best
          ? { ...best, accepted: best.status === "Accepted" }
          : { score: 0, status: null, submissionId: null, accepted: false };
        total += best?.score ?? 0;
      }
      return {
        userId: m.userId,
        username: userRows[i]?.username ?? String(m.userId),
        note: canManage ? m.note : undefined,
        groupId: m.groupId,
        total: resultsVisible ? total : null,
        problems: results
      };
    });
    return rows;
  }

  async assignment(user: UserEntity, data: TeamRequestDto) {
    const view = await this.assignmentView(user, data);
    const page = integer(data.page ?? 1);
    const pageSize = data.pageSize ?? TEAM_PAGE_SIZE;
    const search = data.search?.trim();
    if (search) {
      searchRows(view.members, search, "m.userId", memberNameMatch);
      view.members.addOrderBy("m.id", "ASC");
    }
    const [members, total] = await view.members
      .skip((page - 1) * pageSize)
      .take(pageSize)
      .getManyAndCount();
    const rows = await this.assignmentRows(view, members);
    const { assignment, details, canManage, resultsVisible } = view;
    return { assignment, details, rows, canManage, resultsVisible, page, pageSize, total };
  }

  async exportAssignment(user: UserEntity, data: TeamRequestDto) {
    const view = await this.assignmentView(user, data, true);
    const { assignment } = view;
    let csv = csvDocument([
      ["用户ID", "用户名", "分组ID", "备注", "总分", ...assignment.items.map(i => `题目${i.problemId}`)]
    ]);
    // Retain only the CSV and one page of the score matrix. Ascending IDs
    // keep the traversal stable if a membership disappears between pages.
    let after = 0;
    for (;;) {
      // eslint-disable-next-line no-await-in-loop -- The next member ID depends on this page.
      const members = await view.members.clone().andWhere("m.id > :after", { after }).take(TEAM_PAGE_SIZE).getMany();
      if (!members.length) break;
      // eslint-disable-next-line no-await-in-loop -- Discard each matrix before reading the next.
      const rows = await this.assignmentRows(view, members);
      for (const row of rows) {
        const cells = [
          row.userId,
          row.username,
          row.groupId,
          row.note,
          row.total,
          ...assignment.items.map(i => row.problems[i.problemId]?.score)
        ];
        csv += `\r\n${cells.map(csvCell).join(",")}`;
      }
      if (members.length < TEAM_PAGE_SIZE) break;
      after = members[members.length - 1].id;
    }
    return { filename: `team-${data.teamId}-assignment-${assignment.id}.csv`, csv };
  }

  async prepareFileUpload(user: UserEntity, data: TeamRequestDto) {
    if (!Number.isSafeInteger(data.size) || data.size < 0) throw new BadRequestException("Invalid file size");
    let expiredObjects: string[] = [];
    const result = await this.db.transaction(async manager => {
      const { team } = await this.access(user, data.teamId, undefined, manager, true);
      await this.requireMember(user, team.id, manager);
      if (team.archived) throw new ConflictException();
      const reservations = await manager.findBy(TeamFileUploadEntity, { teamId: team.id });
      const expired = reservations.filter(upload => +upload.expiresAt <= Date.now());
      expiredObjects = expired.flatMap(upload => [upload.uuid, ...upload.parts]);
      if (expired.length) await manager.delete(TeamFileUploadEntity, { uuid: In(expired.map(upload => upload.uuid)) });
      const reserved = reservations
        .filter(upload => +upload.expiresAt > Date.now())
        .reduce((sum, upload) => sum + upload.size, 0);
      if (Number(team.quotaUsed) + reserved + data.size > Math.min(Number(team.quotaLimit), TEAM_FILE_QUOTA))
        throw new BadRequestException("TEAM_QUOTA_EXCEEDED");
      const upload = await manager.save(
        TeamFileUploadEntity,
        manager.create(TeamFileUploadEntity, {
          uuid: uuid(),
          teamId: team.id,
          userId: user.id,
          size: data.size,
          parts: Array.from({ length: uploadPartCount(data.size) }, () => uuid()),
          expiresAt: new Date(Date.now() + FILE_UPLOAD_LIFETIME)
        })
      );
      return {
        uploadSession: {
          uuid: upload.uuid,
          size: upload.size,
          partSize: TEAM_FILE_PART_SIZE,
          partCount: upload.parts.length
        },
        ...(upload.parts.length
          ? {}
          : { signedUploadRequest: await this.files.signTeamUploadPart(upload.uuid, upload.size, upload.expiresAt) })
      };
    });
    if (expiredObjects.length) await this.files.discardUploads(expiredObjects).catch(() => undefined);
    return result;
  }

  private async pendingFileUpload(manager: EntityManager, user: UserEntity, teamId: number, objectUuid: string) {
    if (typeof objectUuid !== "string" || !objectUuid) throw new BadRequestException("Upload UUID required");
    const upload = await manager.findOneBy(TeamFileUploadEntity, { uuid: objectUuid, teamId, userId: user.id });
    if (!upload || +upload.expiresAt <= Date.now()) throw new BadRequestException("FILE_UPLOAD_EXPIRED");
    return upload;
  }

  async prepareFileUploadPart(user: UserEntity, data: TeamRequestDto) {
    return await this.db.transaction(async manager => {
      const { team } = await this.access(user, data.teamId, undefined, manager, true);
      await this.requireMember(user, team.id, manager);
      if (team.archived) throw new ConflictException();
      const upload = await this.pendingFileUpload(manager, user, team.id, data.uuid);
      if (!Number.isSafeInteger(data.part) || data.part < 1 || data.part > upload.parts.length)
        throw new BadRequestException("Invalid upload part");
      const size = uploadPartSize(upload.size, data.part);
      return {
        signedUploadRequest: await this.files.signTeamUploadPart(upload.parts[data.part - 1], size, upload.expiresAt)
      };
    });
  }

  async cancelFileUpload(user: UserEntity, data: TeamRequestDto) {
    if (typeof data.uuid !== "string" || !data.uuid) throw new BadRequestException("Upload UUID required");
    const upload = await this.db.transaction(async manager => {
      await this.access(user, data.teamId, undefined, manager, true);
      await this.requireMember(user, data.teamId, manager);
      const pending = await manager.findOneBy(TeamFileUploadEntity, {
        uuid: data.uuid,
        teamId: data.teamId,
        userId: user.id
      });
      if (pending) await manager.delete(TeamFileUploadEntity, { uuid: pending.uuid });
      return pending;
    });
    if (upload) await this.files.discardUploads([upload.uuid, ...upload.parts]).catch(() => undefined);
    return {};
  }

  /**
   * Completes an upload in three steps, so that the team is locked only briefly (review 4.2): a short transaction
   * checks the upload and keeps its reservation; the upload is sealed (its parts copied to the file's own object)
   * without any lock; another short transaction checks membership, the team and the upload again, and registers the
   * file. A member removed meanwhile, or an upload cancelled meanwhile, gets no file, and the sealed copy is deleted.
   */
  async uploadFile(user: UserEntity, data: TeamRequestDto) {
    if (!data.uploadInfo) throw new BadRequestException("Upload information required");
    if (!data.uploadInfo.uuid)
      return await this.prepareFileUpload(user, { teamId: data.teamId, size: data.uploadInfo.size });
    const name = text(data.name, 240, true);
    // eslint-disable-next-line no-control-regex -- File names must exclude control bytes and path separators.
    if (/[\u0000-\u001f/\\]/.test(name)) throw new BadRequestException("Invalid filename");
    const upload = await this.db.transaction(async manager => {
      const { team } = await this.access(user, data.teamId, undefined, manager, true);
      await this.requireMember(user, team.id, manager);
      if (team.archived) throw new ConflictException();
      const pending = await this.pendingFileUpload(manager, user, team.id, data.uploadInfo.uuid);
      if (pending.size !== data.uploadInfo.size) throw new BadRequestException("FILE_SIZE_MISMATCH");
      if (await this.files.isUploadRegistered(pending.uuid, manager)) throw new BadRequestException("FILE_UUID_EXISTS");
      if (+pending.expiresAt < Date.now() + FILE_SEALING_TIME) {
        pending.expiresAt = new Date(Date.now() + FILE_SEALING_TIME);
        await manager.save(pending);
      }
      return pending;
    });
    // Team files aren't judged, and can be large: hashed in the background. The sealed copy can't change meanwhile.
    const sealed = await this.files.sealUpload(
      upload.uuid,
      upload.size,
      upload.parts.map((part, index) => ({
        uuid: part,
        size: uploadPartSize(upload.size, index + 1)
      })),
      false,
      true
    );
    if (sealed === "FILE_NOT_UPLOADED") throw new BadRequestException(sealed);
    let completed: { fileId: number };
    try {
      completed = await this.db.transaction(async manager => {
        const { team } = await this.access(user, data.teamId, undefined, manager, true);
        await this.requireMember(user, team.id, manager);
        if (team.archived) throw new ConflictException();
        const pending = await manager.findOneBy(TeamFileUploadEntity, {
          uuid: upload.uuid,
          teamId: team.id,
          userId: user.id
        });
        if (!pending) throw new BadRequestException("FILE_UPLOAD_EXPIRED");
        if (sealed.size + Number(team.quotaUsed) > Math.min(Number(team.quotaLimit), TEAM_FILE_QUOTA))
          throw new BadRequestException("TEAM_QUOTA_EXCEEDED");
        const result = await this.files.registerSealedUpload(sealed, manager);
        if (!(result instanceof FileEntity)) throw new BadRequestException(result);
        const file = await manager.save(
          TeamFileEntity,
          manager.create(TeamFileEntity, {
            teamId: team.id,
            name,
            uuid: result.uuid,
            size: result.size,
            uploaderId: user.id,
            archived: false,
            createdAt: new Date()
          })
        );
        team.quotaUsed = Number(team.quotaUsed) + result.size;
        await manager.save(team);
        await manager.delete(TeamFileUploadEntity, { uuid: pending.uuid });
        return { fileId: file.id };
      });
    } catch (e) {
      await this.files.discardSealedUpload(sealed);
      throw e;
    }
    await this.files.discardUploads([upload.uuid, ...upload.parts]).catch(() => undefined);
    return completed;
  }

  async downloadFile(user: UserEntity, data: TeamRequestDto) {
    const { team, member, isTeamManager } = await this.requireMember(user, data.teamId);
    const file = await this.db.getRepository(TeamFileEntity).findOneBy({ id: integer(data.id), teamId: team.id });
    if (!file || (file.archived && !hasTeamPermission(team, member, user, "files", isTeamManager)))
      throw new NotFoundException();
    return {
      url: await this.files.signDownloadLink({
        uuid: file.uuid,
        downloadFilename: file.name,
        signFor: MinioSignFor.UserDownload,
        expiresSeconds: 60
      })
    };
  }

  async archiveFile(user: UserEntity, data: TeamRequestDto) {
    if (typeof data.archived !== "boolean") throw new BadRequestException();
    await this.db.transaction(async manager => {
      await this.activeAccess(user, data.teamId, "files", manager);
      const result = await manager.update(
        TeamFileEntity,
        { id: integer(data.id), teamId: data.teamId },
        { archived: data.archived }
      );
      if (!result.affected) throw new NotFoundException();
    });
    return {};
  }

  private async validUserIds(manager: EntityManager, ids: number[]) {
    if (!Array.isArray(ids) || ids.length > 10000 || ids.some(id => !Number.isSafeInteger(id) || id < 1))
      throw new BadRequestException("Invalid users");
    const unique = [...new Set(ids)];
    if (unique.length && (await manager.countBy(UserEntity, { id: In(unique) })) !== unique.length)
      throw new BadRequestException("User not found");
    return unique;
  }

  async createInvitation(user: UserEntity, data: TeamRequestDto) {
    const expiresAt = data.expiresAt ? new Date(data.expiresAt) : new Date(Date.now() + 7 * 24 * 3600 * 1000);
    if (!Number.isFinite(+expiresAt) || +expiresAt <= Date.now())
      throw new BadRequestException("Invalid invitation expiry");
    return await this.db.transaction(async manager => {
      const { team } = await this.activeAccess(user, data.teamId, "members", manager);
      if (data.userId) await this.validUserIds(manager, [data.userId]);
      const invitation = await manager.save(
        TeamInvitationEntity,
        manager.create(TeamInvitationEntity, {
          teamId: team.id,
          token: uuid(),
          userId: data.userId ?? null,
          maxUses: data.userId ? 1 : (data.maxUses ?? 1),
          uses: 0,
          expiresAt,
          active: true
        })
      );
      return { invitation };
    });
  }

  async invitations(user: UserEntity, teamId: number) {
    await this.access(user, teamId, "members");
    return {
      invitations: await this.db.getRepository(TeamInvitationEntity).find({ where: { teamId }, order: { id: "DESC" } })
    };
  }

  async deactivateInvitation(user: UserEntity, data: TeamRequestDto) {
    await this.db.transaction(async manager => {
      await this.activeAccess(user, data.teamId, "members", manager);
      if (
        !(await manager.update(TeamInvitationEntity, { teamId: data.teamId, id: integer(data.id) }, { active: false }))
          .affected
      )
        throw new NotFoundException();
    });
    return {};
  }

  async acceptInvitation(user: UserEntity, token: string) {
    this.login(user);
    if (!token) throw new BadRequestException();
    const invitation = await this.db.getRepository(TeamInvitationEntity).findOneBy({ token });
    if (!invitation) throw new NotFoundException("Invitation not found");
    return await this.db.transaction(async manager => {
      const { team, member: existing } = await this.access(user, invitation.teamId, undefined, manager, true);
      const locked = await manager.findOne(TeamInvitationEntity, {
        where: { id: invitation.id },
        lock: { mode: "pessimistic_write" }
      });
      if (
        team.archived ||
        !locked.active ||
        locked.uses >= locked.maxUses ||
        +locked.expiresAt <= Date.now() ||
        (locked.userId && locked.userId !== user.id)
      )
        throw new ForbiddenException("Invitation expired, exhausted, or assigned to another user");
      if (existing?.status === "blocked") throw new ForbiddenException("You are on the team blacklist");
      if (existing?.status === "member") return { teamId: team.id, status: "member" };
      const member =
        existing ??
        manager.create(TeamMemberEntity, {
          teamId: team.id,
          userId: user.id,
          status: "applicant",
          groupId: null,
          note: "",
          application: "",
          permissions: [],
          joinedAt: new Date()
        });
      await this.setStatus(manager, team, member, "member");
      locked.uses++;
      await manager.save(locked);
      return { teamId: team.id, status: "member" };
    });
  }

  async acceptContestInvitation(user: UserEntity, token: string) {
    this.login(user);
    if (!token) throw new BadRequestException();
    const invitation = await this.db
      .getRepository(TeamResourceEntity)
      .findOneBy({ kind: "contest", inviteCode: token });
    if (!invitation) throw new NotFoundException("Invitation not found");
    return await this.db.transaction(async manager => {
      const { team, member } = await this.access(user, invitation.teamId, undefined, manager, true);
      const locked = await manager.findOne(TeamResourceEntity, {
        where: { id: invitation.id },
        lock: { mode: "pessimistic_write" }
      });
      if (team.archived || locked.archived || locked.visibility !== "invite" || member?.status === "blocked")
        throw new ForbiddenException();
      if (!locked.invitedUserIds.includes(user.id)) {
        if (locked.invitedUserIds.length >= 10000) throw new ConflictException("Invitation participant limit reached");
        locked.invitedUserIds.push(user.id);
        await manager.save(locked);
      }
      return { contestId: locked.resourceId };
    });
  }
}
