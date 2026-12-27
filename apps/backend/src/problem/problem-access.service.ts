import { Injectable, Inject, forwardRef, ForbiddenException } from "@nestjs/common";
import { InjectDataSource } from "@nestjs/typeorm";

import { DataSource, EntityManager } from "typeorm";

import { ProblemEntity } from "./problem.entity";
import { readProblemForAccess } from "./problem-access-read";
import { lockProblemRow } from "./problem-row-lock";

import { UserEntity } from "../user/user.entity";
import { UserPrivilegeService, UserPrivilegeType } from "../user/user-privilege.service";
import { PermissionService, PermissionObjectType } from "../permission/permission.service";
import { ConfigService } from "../config/config.service";
import { teamResourceAccess } from "../team/team-access";

export enum ProblemPermissionType {
  View = "View",
  Modify = "Modify",
  ManagePermission = "ManagePermission",
  ManagePublicness = "ManagePublicness",
  Delete = "Delete"
}

export enum ProblemPermissionLevel {
  Read = 1,
  Write = 2
}

/**
 * Who may do what with a problem: view, modify or delete it, manage its permissions or publicness, and create
 * problems. The one place for these rules; team problems follow their team's permissions.
 */
@Injectable()
export class ProblemAccessService {
  constructor(
    @InjectDataSource()
    private readonly connection: DataSource,
    @Inject(forwardRef(() => UserPrivilegeService))
    private readonly userPrivilegeService: UserPrivilegeService,
    private readonly permissionService: PermissionService,
    private readonly configService: ConfigService
  ) {}

  /** Progress delivery already joins the current problem in its authorization read.
   * An unclassified or superseded data set never grants public access. */
  async canReadTestData(user: UserEntity, problem: ProblemEntity, refresh = false): Promise<boolean> {
    if (
      !problem ||
      (refresh && !(await this.userHasPermission(user, problem, ProblemPermissionType.View, undefined, "response"))) ||
      !(await this.userPrivilegeService.permissionDecision(user, UserPrivilegeType.ReadProblemData, true))
    )
      return false;
    if (problem.privateTestData === false) return true;
    return (
      !!user &&
      ((await this.userPrivilegeService.permissionDecision(user, UserPrivilegeType.ReadProblemData, false)) ||
        (await this.userHasPermission(user, problem, ProblemPermissionType.Modify)))
    );
  }

  async userHasPermission(
    user: UserEntity,
    problem: ProblemEntity,
    type: ProblemPermissionType,
    hasPrivilege?: boolean,
    context?: EntityManager | "response"
  ): Promise<boolean> {
    if (!problem) return false;
    if (context === "response") {
      const current = await readProblemForAccess(this.connection.getRepository(ProblemEntity), problem.id, user);
      if (!current) return false;
      // Subsequent checks, including the public/private classification, must
      // use the refreshed row and cannot reuse a previously computed grant.
      Object.assign(problem, current);
      if (!(await this.userPrivilegeService.userHasPrivilege(user, UserPrivilegeType.ViewSite))) return false;
      return await this.userHasPermission(user, problem, type);
    }
    const manager = context;
    if (!(await this.userPrivilegeService.userHasPrivilege(user, UserPrivilegeType.ViewProblem, manager))) return false;
    const teamAccess = await teamResourceAccess(
      manager ?? this.connection,
      user,
      "problem",
      problem.id,
      type === ProblemPermissionType.View ? "read" : "problems"
    );
    if (teamAccess !== null) {
      if (![ProblemPermissionType.View, ProblemPermissionType.Modify].includes(type)) return false;
      return (
        teamAccess &&
        (type === ProblemPermissionType.View ||
          (await this.userPrivilegeService.permissionDecision(
            user,
            user?.id === problem.ownerId ? UserPrivilegeType.EditOwnProblem : UserPrivilegeType.EditAnyProblem,
            true,
            manager
          )))
      );
    }
    if (
      type !== ProblemPermissionType.View &&
      !(await this.userHasPermission(user, problem, ProblemPermissionType.View, hasPrivilege, manager))
    )
      return false;
    const own = user?.id === problem.ownerId;
    const legacy = await this.userHasPermissionOriginal(user, problem, type, hasPrivilege, manager);
    const permission = {
      [ProblemPermissionType.View]:
        !problem.isPublic && !own ? UserPrivilegeType.ViewHiddenProblem : UserPrivilegeType.ViewProblem,
      [ProblemPermissionType.Modify]: own ? UserPrivilegeType.EditOwnProblem : UserPrivilegeType.EditAnyProblem,
      [ProblemPermissionType.Delete]: own ? UserPrivilegeType.DeleteOwnProblem : UserPrivilegeType.DeleteAnyProblem,
      [ProblemPermissionType.ManagePermission]: UserPrivilegeType.ManageProblemPermissions,
      [ProblemPermissionType.ManagePublicness]: UserPrivilegeType.ManageProblemVisibility
    }[type];
    return permission ? await this.userPrivilegeService.permissionDecision(user, permission, legacy, manager) : legacy;
  }

  private async userHasPermissionOriginal(
    user: UserEntity,
    problem: ProblemEntity,
    type: ProblemPermissionType,
    hasPrivilege?: boolean,
    manager?: EntityManager
  ): Promise<boolean> {
    switch (type) {
      // Everyone can view a public problem
      // Owner, admins and those who has read permission can view a non-public problem
      case ProblemPermissionType.View:
        if (problem.isPublic) return true;
        if (user && user.id === problem.ownerId) return true;
        if (
          hasPrivilege ??
          (await this.userPrivilegeService.userHasPrivilege(user, UserPrivilegeType.ManageProblem, manager))
        )
          return true;
        else
          return await this.permissionService.userOrItsGroupsHavePermission(
            user,
            problem.id,
            PermissionObjectType.Problem,
            ProblemPermissionLevel.Read,
            manager
          );

      // Owner, admins and those who has write permission can modify a problem
      case ProblemPermissionType.Modify:
        if (
          user &&
          user.id === problem.ownerId &&
          (!problem.isPublic || this.configService.config.preference.security.allowNonPrivilegedUserEditPublicProblem)
        )
          return true;
        if (
          hasPrivilege ??
          (await this.userPrivilegeService.userHasPrivilege(user, UserPrivilegeType.ManageProblem, manager))
        )
          return true;
        else
          return (
            (await this.permissionService.userOrItsGroupsHavePermission(
              user,
              problem.id,
              PermissionObjectType.Problem,
              ProblemPermissionLevel.Write,
              manager
            )) &&
            (!problem.isPublic || this.configService.config.preference.security.allowNonPrivilegedUserEditPublicProblem)
          );

      // Admins can manage a problem's permission
      // Controlled by the application preference, the owner may have the permission
      case ProblemPermissionType.ManagePermission:
        if (
          user &&
          user.id === problem.ownerId &&
          this.configService.config.preference.security.allowOwnerManageProblemPermission &&
          (!problem.isPublic || this.configService.config.preference.security.allowNonPrivilegedUserEditPublicProblem)
        )
          return true;
        else if (
          hasPrivilege ??
          (await this.userPrivilegeService.userHasPrivilege(user, UserPrivilegeType.ManageProblem, manager))
        )
          return true;
        else return false;

      // Admins can manage a problem's publicness (set display id / make public or non-public)
      case ProblemPermissionType.ManagePublicness:
        if (
          hasPrivilege ??
          (await this.userPrivilegeService.userHasPrivilege(user, UserPrivilegeType.ManageProblem, manager))
        )
          return true;
        else return false;

      // Admins can delete a problem
      // Controlled by the application preference, the owner may have the permission
      case ProblemPermissionType.Delete:
        if (
          user &&
          user.id === problem.ownerId &&
          this.configService.config.preference.security.allowOwnerDeleteProblem &&
          (!problem.isPublic || this.configService.config.preference.security.allowNonPrivilegedUserEditPublicProblem)
        )
          return true;
        else if (
          hasPrivilege ??
          (await this.userPrivilegeService.userHasPrivilege(user, UserPrivilegeType.ManageProblem, manager))
        )
          return true;
        else return false;

      default:
        return false;
    }
  }

  async getUserPermissions(user: UserEntity, problem: ProblemEntity): Promise<ProblemPermissionType[]> {
    const result: ProblemPermissionType[] = [];
    for (const permission of Object.values(ProblemPermissionType)) {
      // eslint-disable-next-line no-await-in-loop -- Keep file handles, imports, and transaction operations ordered.
      if (await this.userHasPermission(user, problem, permission)) result.push(permission);
    }
    return result;
  }

  async userHasCreateProblemPermission(
    user: UserEntity,
    manager?: EntityManager,
    purpose: "ordinary" | "package" = "ordinary"
  ): Promise<boolean> {
    if (!user) return false;
    // An uploader-only package has no problem ACL. Reserve it for managers and explicitly delegated setters.
    const fallback =
      (purpose === "ordinary" && this.configService.config.preference.security.allowEveryoneCreateProblem) ||
      (await this.userPrivilegeService.userHasPrivilege(user, UserPrivilegeType.ManageProblem, manager));
    return await this.userPrivilegeService.permissionDecision(user, UserPrivilegeType.CreateProblem, fallback, manager);
  }

  async lockAndCheckTagManagement(manager: EntityManager, actorId: number): Promise<boolean> {
    const current = await manager.findOne(UserEntity, { where: { id: actorId }, lock: { mode: "pessimistic_read" } });
    return await this.canManageTags(current, manager);
  }

  async canManageTags(current: UserEntity, manager?: EntityManager): Promise<boolean> {
    return (
      !!current &&
      (await this.userPrivilegeService.userHasPrivilege(current, UserPrivilegeType.ViewSite, manager)) &&
      (await this.userPrivilegeService.userHasPrivilege(current, UserPrivilegeType.ViewProblem, manager)) &&
      (await this.userPrivilegeService.permissionDecision(
        current,
        UserPrivilegeType.ManageProblemTags,
        await this.userPrivilegeService.userHasPrivilege(current, UserPrivilegeType.ManageProblem, manager),
        manager
      ))
    );
  }

  private async lockedEditor(
    manager: EntityManager,
    problem: ProblemEntity,
    actorId: number,
    permission: ProblemPermissionType
  ) {
    if (!problem) return null;
    const actor = await manager.findOne(UserEntity, { where: { id: actorId }, lock: { mode: "pessimistic_read" } });
    if (
      !actor ||
      !(await this.userPrivilegeService.userHasPrivilege(actor, UserPrivilegeType.ViewSite, manager)) ||
      !(await this.userHasPermission(actor, problem, permission, undefined, manager))
    )
      return null;
    return actor;
  }

  async canManageVisibility(manager: EntityManager, problem: ProblemEntity, actor: UserEntity) {
    return !!actor && !!(await this.lockedEditor(manager, problem, actor.id, ProblemPermissionType.ManagePublicness));
  }

  /** Recheck both the actor and the problem under the same locks as lifecycle changes. */
  async lockAndCheckPermission(
    manager: EntityManager,
    problemId: number,
    actorId: number,
    permission: ProblemPermissionType,
    lock: "pessimistic_read" | "pessimistic_write"
  ) {
    const current = await lockProblemRow(manager, problemId, lock);
    return !!(await this.lockedEditor(manager, current, actorId, permission));
  }

  /** Reject unauthorized edits under lock. The return value controls the upload quota exemption. */
  async authorizeProblemMutation(
    manager: EntityManager,
    problem: ProblemEntity,
    actingUser?: UserEntity,
    lock: "pessimistic_read" | "pessimistic_write" = "pessimistic_read",
    mutation: "files" | "type" = "files"
  ): Promise<boolean> {
    const current = await lockProblemRow(manager, problem.id, lock);
    // Internal jobs have their own authorization, but still serialize with every publisher.
    if (!current) throw new ForbiddenException();
    if (!actingUser) return false;
    const actor = await this.lockedEditor(manager, current, actingUser.id, ProblemPermissionType.Modify);
    if (!actor) throw new ForbiddenException();
    if (mutation === "type") {
      if (!(await this.userHasPermission(actor, current, ProblemPermissionType.Delete, undefined, manager)))
        throw new ForbiddenException();
    } else if (!(await this.userPrivilegeService.userHasPrivilege(actor, UserPrivilegeType.EditProblemData, manager)))
      throw new ForbiddenException();
    return await this.userPrivilegeService.userHasPrivilege(actor, UserPrivilegeType.ManageProblem, manager);
  }
}
