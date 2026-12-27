import { Injectable, Inject, forwardRef } from "@nestjs/common";
import { InjectRepository, InjectDataSource } from "@nestjs/typeorm";

import { Repository, DataSource, EntityManager } from "typeorm";

import { UserEntity } from "./user.entity";
import { UserPrivilegeEntity, UserPrivilegeType } from "./user-privilege.entity";
import { UserService } from "./user.service";

import { SetUserPrivilegesResponseError } from "./dto";

import { AccessTransaction, accessLock, accessManager, answeringRequest } from "../access/access-transaction";
import { defaultUserPermissions, guestPermissions } from "../access/permission-catalog";
import { UserPermissionRuleEntity } from "../access/user-permission-rule.entity";
import { cachedCapabilities, forgetCapabilities } from "../access/capability-records";

export { UserPrivilegeType } from "./user-privilege.entity";

@Injectable()
export class UserPrivilegeService {
  constructor(
    @InjectDataSource()
    private readonly connection: DataSource,
    @InjectRepository(UserPrivilegeEntity)
    private readonly userPrivilegeRepository: Repository<UserPrivilegeEntity>,
    @Inject(forwardRef(() => UserService))
    private readonly userService: UserService
  ) {}

  async permissionDecision(
    user: UserEntity,
    privilegeType: UserPrivilegeType,
    fallback: boolean,
    transaction?: AccessTransaction
  ): Promise<boolean> {
    if (!user) {
      // Public test data followed the problem View ACL upstream. Preserve that contextual
      // fallback without granting guests access when the original object ACL denies it.
      return fallback && (guestPermissions.has(privilegeType) || privilegeType === UserPrivilegeType.ReadProblemData);
    }
    // Management of detailed permissions is always restricted to site administrators.
    if (privilegeType === UserPrivilegeType.ManagePermissions) return user.isAdmin;
    if (user.isAdmin) return true;
    const manager = accessManager(transaction);
    const scope = transaction ? ("snapshot" in transaction ? transaction : undefined) : answeringRequest();
    if (scope) {
      const { rules, privileges } = await cachedCapabilities(scope, manager ?? this.connection, user.id);
      if (rules.has(privilegeType)) return rules.get(privilegeType);
      return privileges.has(privilegeType) || fallback;
    }
    // Locking reads use the transaction's current database state, even when an
    // earlier snapshot exists, and keep an accepted grant stable through commit.
    const ruleMatch = { userId: user.id, permission: privilegeType };
    const rule = manager
      ? await manager.findOne(UserPermissionRuleEntity, { where: ruleMatch, ...accessLock(transaction) })
      : await this.connection.getRepository(UserPermissionRuleEntity).findOneBy(ruleMatch);
    if (rule) return rule.allowed;
    const privilegeMatch = { userId: user.id, privilegeType };
    if (
      manager
        ? await manager.findOne(UserPrivilegeEntity, { where: privilegeMatch, ...accessLock(transaction) })
        : await this.userPrivilegeRepository.countBy(privilegeMatch)
    )
      return true;
    return fallback;
  }

  /** After changing a user's rules or privileges, the rest of the request sees the change. */
  forgetRequestCapabilities(userId: number): void {
    forgetCapabilities(answeringRequest(), userId);
  }

  async userHasPrivilege(
    user: UserEntity,
    privilegeType: UserPrivilegeType,
    transaction?: AccessTransaction
  ): Promise<boolean> {
    return await this.permissionDecision(
      user,
      privilegeType,
      user ? defaultUserPermissions.has(privilegeType) : guestPermissions.has(privilegeType),
      transaction
    );
  }

  async getUserPrivileges(userId: number): Promise<UserPrivilegeType[]> {
    const user = await this.userService.findUserById(userId);
    const result: UserPrivilegeType[] = [];
    for (const privilege of Object.values(UserPrivilegeType)) {
      // eslint-disable-next-line no-await-in-loop -- Privilege propagation depends on the preceding decision.
      if (await this.userHasPrivilege(user, privilege)) result.push(privilege);
    }
    return result;
  }

  async setUserPrivileges(
    userId: number,
    newPrivilegeTypes: UserPrivilegeType[],
    audit?: (manager: EntityManager, oldPrivileges: UserPrivilegeType[]) => Promise<void>
  ): Promise<SetUserPrivilegesResponseError> {
    if (!(await this.userService.userExists(userId))) return SetUserPrivilegesResponseError.NO_SUCH_USER;

    const error = await this.connection.transaction("READ COMMITTED", async transactionalEntityManager => {
      // Share the per-user serialization point used by detailed permission edits
      // and registration review transactions before changing either grant table.
      const user = await transactionalEntityManager.findOne(UserEntity, {
        where: { id: userId },
        lock: { mode: "pessimistic_write" }
      });
      if (!user) return SetUserPrivilegesResponseError.NO_SUCH_USER;
      if (audit) {
        const view = { snapshot: transactionalEntityManager };
        const privileges = Object.values(UserPrivilegeType);
        const decisions = await Promise.all(privileges.map(privilege => this.userHasPrivilege(user, privilege, view)));
        await audit(
          transactionalEntityManager,
          privileges.filter((_, index) => decisions[index])
        );
      }
      await transactionalEntityManager.delete(UserPrivilegeEntity, {
        userId
      });

      // Clearing a checkbox must also clear a previous explicit allow from the detailed editor.
      await transactionalEntityManager.delete(UserPermissionRuleEntity, { userId, allowed: true });

      // The original Privileges checkboxes can also disable default-enabled new capabilities.
      for (const permission of new Set([...defaultUserPermissions, UserPrivilegeType.FakeSubmission])) {
        // eslint-disable-next-line no-await-in-loop -- Privilege propagation depends on the preceding decision.
        await transactionalEntityManager.save(UserPermissionRuleEntity, {
          userId,
          permission,
          allowed: newPrivilegeTypes.includes(permission as UserPrivilegeType)
        });
      }
      for (const permission of newPrivilegeTypes) {
        // eslint-disable-next-line no-await-in-loop -- Privilege propagation depends on the preceding decision.
        await transactionalEntityManager.delete(UserPermissionRuleEntity, { userId, permission });
      }

      for (const newPrivilegeType of newPrivilegeTypes) {
        const userPrivilege = new UserPrivilegeEntity();
        userPrivilege.privilegeType = newPrivilegeType;
        userPrivilege.userId = userId;
        await transactionalEntityManager.save(userPrivilege); // eslint-disable-line no-await-in-loop
      }
      return null;
    });
    this.forgetRequestCapabilities(userId);
    return error;
  }
}
