import { Injectable, Inject, forwardRef } from "@nestjs/common";
import { InjectRepository, InjectDataSource } from "@nestjs/typeorm";

import { Repository, DataSource } from "typeorm";

import { GroupMembershipEntity } from "./group-membership.entity";

import { GroupEntity } from "./group.entity";

import {
  CreateGroupResponseError,
  AddUserToGroupResponseError,
  RemoveUserFromGroupResponseError,
  SetGroupAdminResponseError,
  GroupMetaDto
} from "./dto";

import { UserService } from "../user/user.service";
import { escapeLike } from "../database/database.utils";
import { UserEntity } from "../user/user.entity";
import { AuditLogObjectType, AuditService } from "../audit/audit.service";

/** Legacy group views and ACL editors expose only groups outside the team permission system. */
export function visibleGroupSql(groupIdExpression: string): string {
  return `NOT EXISTS (SELECT 1 FROM team t WHERE t.permissionGroupId = ${groupIdExpression})`;
}

@Injectable()
export class GroupService {
  constructor(
    @InjectDataSource()
    private readonly connection: DataSource,
    @InjectRepository(GroupEntity)
    private readonly groupRepository: Repository<GroupEntity>,
    @InjectRepository(GroupMembershipEntity)
    private readonly groupMembershipRepository: Repository<GroupMembershipEntity>,
    @Inject(forwardRef(() => UserService))
    private readonly userService: UserService,
    private readonly auditService: AuditService
  ) {
    this.auditService.registerObjectTypeQueryHandler(AuditLogObjectType.Group, async ids => {
      const groups = (await this.findGroupsByExistingIds(ids)).filter(Boolean);
      return new Map(await Promise.all(groups.map(async group => [group.id, await this.getGroupMeta(group)] as const)));
    });
  }

  async groupExists(id: number): Promise<boolean> {
    return (await this.groupRepository.countBy({ id })) !== 0;
  }

  async findGroupById(id: number): Promise<GroupEntity> {
    return await this.groupRepository
      .createQueryBuilder("g")
      .where("g.id = :id", { id })
      .andWhere(visibleGroupSql("g.id"))
      .getOne();
  }

  async findGroupsByExistingIds(groupIds: number[]): Promise<GroupEntity[]> {
    if (groupIds.length === 0) return [];
    const uniqueIds = Array.from(new Set(groupIds));
    const records = await this.groupRepository
      .createQueryBuilder("g")
      .where("g.id IN (:...ids)", { ids: uniqueIds })
      .andWhere(visibleGroupSql("g.id"))
      .getMany();
    const map = Object.fromEntries(records.map(record => [record.id, record]));
    return groupIds.map(groupId => map[groupId]);
  }

  async findGroupMembership(userId: number, groupId: number): Promise<GroupMembershipEntity> {
    return await this.groupMembershipRepository.findOneBy({
      userId,
      groupId
    });
  }

  async getGroupMeta(group: GroupEntity): Promise<GroupMetaDto> {
    return {
      id: group.id,
      name: group.name,
      memberCount: group.memberCount
    };
  }

  async isGroupAdmin(userId: number, groupId: number): Promise<boolean> {
    return (
      (await this.groupMembershipRepository.countBy({
        userId,
        groupId,
        isGroupAdmin: true
      })) !== 0
    );
  }

  async getGroupIdsByUserId(userId: number): Promise<number[]> {
    return (
      await this.groupMembershipRepository.findBy({
        userId
      })
    ).map(memberShip => memberShip.groupId);
  }

  async createGroup(name: string): Promise<[error: CreateGroupResponseError, group: GroupEntity]> {
    try {
      let group: GroupEntity;
      await this.connection.transaction("READ COMMITTED", async transactionalEntityManager => {
        group = new GroupEntity();
        group.name = name;
        group.memberCount = 0;
        await transactionalEntityManager.save(group);
      });

      return [null, group];
    } catch (e) {
      if (await this.groupRepository.countBy({ name })) return [CreateGroupResponseError.DUPLICATE_GROUP_NAME, null];

      throw e;
    }
  }

  async deleteGroup(group: GroupEntity): Promise<void> {
    await this.groupRepository.remove(group);
  }

  async renameGroup(group: GroupEntity, name: string): Promise<boolean> {
    try {
      group.name = name;
      await this.groupRepository.update(group.id, { name });
      return true;
    } catch (e) {
      if (await this.groupRepository.countBy({ name })) return false;

      throw e;
    }
  }

  async addUserToGroup(userId: number, group: GroupEntity): Promise<AddUserToGroupResponseError> {
    if (!(await this.userService.userExists(userId))) return AddUserToGroupResponseError.NO_SUCH_USER;

    try {
      await this.connection.transaction("READ COMMITTED", async transactionalEntityManager => {
        const groupMembership = new GroupMembershipEntity();
        groupMembership.userId = userId;
        groupMembership.groupId = group.id;
        groupMembership.isGroupAdmin = false;
        await transactionalEntityManager.save(groupMembership);
        await transactionalEntityManager.increment(GroupEntity, { id: group.id }, "memberCount", 1);
      });
    } catch (e) {
      if (
        await this.groupMembershipRepository.countBy({
          userId,
          groupId: group.id
        })
      ) {
        return AddUserToGroupResponseError.USER_ALREADY_IN_GROUP;
      }

      throw e;
    }

    return null;
  }

  async removeUserFromGroup(userId: number, group: GroupEntity): Promise<RemoveUserFromGroupResponseError> {
    if (!(await this.userService.userExists(userId))) return RemoveUserFromGroupResponseError.NO_SUCH_USER;

    return await this.connection.transaction("READ COMMITTED", async transactionalEntityManager => {
      const groupMembership = await transactionalEntityManager.findOne(GroupMembershipEntity, {
        where: { userId, groupId: group.id },
        lock: { mode: "pessimistic_write" }
      });
      if (!groupMembership) return RemoveUserFromGroupResponseError.USER_NOT_IN_GROUP;
      if (groupMembership.isGroupAdmin) return RemoveUserFromGroupResponseError.GROUP_ADMIN_CAN_NOT_BE_REMOVED;

      const deleted = await transactionalEntityManager.delete(GroupMembershipEntity, groupMembership.id);
      if (!deleted.affected) return RemoveUserFromGroupResponseError.USER_NOT_IN_GROUP;

      await transactionalEntityManager.increment(GroupEntity, { id: group.id }, "memberCount", -deleted.affected);
      return null;
    });
  }

  async setIsGroupAdmin(userId: number, groupId: number, isGroupAdmin: boolean): Promise<SetGroupAdminResponseError> {
    if (!(await this.userService.userExists(userId))) return SetGroupAdminResponseError.NO_SUCH_USER;

    const updated = await this.groupMembershipRepository.update({ userId, groupId }, { isGroupAdmin });
    return updated.affected ? null : SetGroupAdminResponseError.USER_NOT_IN_GROUP;
  }

  async searchGroup(query: string, wildcard: "Start" | "End" | "Both", maxTakeCount: number): Promise<GroupEntity[]> {
    query = escapeLike(query);
    if (wildcard === "Start" || wildcard === "Both") query = `%${query}`;
    if (wildcard === "End" || wildcard === "Both") query += "%";

    return await this.groupRepository
      .createQueryBuilder("g")
      .where("g.name LIKE :query", { query })
      .andWhere(visibleGroupSql("g.id"))
      .orderBy("g.name", "ASC")
      .take(maxTakeCount)
      .getMany();
  }

  async getUserJoinedGroups(user: UserEntity): Promise<[groups: GroupEntity[], groupsWithAdminPermission: number[]]> {
    const groupMemberships = await this.groupMembershipRepository.findBy({
      userId: user.id
    });
    const ids = groupMemberships.map(groupMembership => groupMembership.groupId);
    const groups = ids.length
      ? await this.groupRepository
          .createQueryBuilder("g")
          .where("g.id IN (:...ids)", { ids })
          .andWhere(visibleGroupSql("g.id"))
          .getMany()
      : [];
    return [
      groups,
      groupMemberships
        .filter(
          groupMembership => groupMembership.isGroupAdmin && groups.some(group => group.id === groupMembership.groupId)
        )
        .map(groupMembership => groupMembership.groupId)
    ];
  }

  async getAllGroups(): Promise<GroupEntity[]> {
    return await this.groupRepository.createQueryBuilder("g").where(visibleGroupSql("g.id")).getMany();
  }

  async getGroupMemberList(group: GroupEntity): Promise<GroupMembershipEntity[]> {
    return await this.groupMembershipRepository.findBy({
      groupId: group.id
    });
  }

  async getUserJoinedGroupsCount(user: UserEntity): Promise<number> {
    return await this.groupMembershipRepository
      .createQueryBuilder("m")
      .where("m.userId = :userId", { userId: user.id })
      .andWhere(visibleGroupSql("m.groupId"))
      .getCount();
  }
}
