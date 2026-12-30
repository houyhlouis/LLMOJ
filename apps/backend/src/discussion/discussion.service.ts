import { Injectable, ForbiddenException } from "@nestjs/common";
import { InjectRepository, InjectDataSource } from "@nestjs/typeorm";

import { Repository, DataSource, EntityManager, Brackets } from "typeorm";

import { DiscussionEntity } from "./discussion.entity";
import { DiscussionType } from "./discussion-type.enum";
import { discussionVisibilitySql } from "./discussion-visibility";

import { DiscussionContentEntity } from "./discussion-content.entity";

import { DiscussionReplyEntity } from "./discussion-reply.entity";

import { DiscussionReactionEntity } from "./discussion-reaction.entity";

import { DiscussionReplyReactionEntity } from "./discussion-reply-reaction.entity";

import { SetDiscussionReplyPublicResponseError } from "./dto/set-discussion-reply-public-response.dto";

import { DiscussionMetaDto } from "./dto";

import { beginCreate, CreateRequest } from "../common/create-operation";
import { ListPage, listPage } from "../user/list-page";
import { UserEntity } from "../user/user.entity";
import { AuditLogObjectType, AuditService } from "../audit/audit.service";
import { ConfigService } from "../config/config.service";
import { UserPrivilegeService, UserPrivilegeType } from "../user/user-privilege.service";
import { PermissionObjectType, PermissionService } from "../permission/permission.service";
import { GroupEntity } from "../group/group.entity";
import { ProblemEntity } from "../problem/problem.entity";
import { LockService } from "../redis/lock.service";
import { transactionWithRetry } from "../database/transaction-retry";
import { escapeLike } from "../database/database.utils";
import { ProblemService } from "../problem/problem.service";
import { ProblemAccessService, ProblemPermissionType } from "../problem/problem-access.service";
import { prefetchTeamResources, teamResourceAccess } from "../team/team-access";

export enum DiscussionReactionType {
  Discussion = "Discussion",
  DiscussionReply = "DiscussionReply"
}

export enum DiscussionPermissionType {
  View = "View",
  Modify = "Modify",
  ManagePermission = "ManagePermission",
  ManagePublicness = "ManagePublicness",
  Delete = "Delete"
}

export enum DiscussionPermissionLevel {
  Read = 1,
  Write = 2
}

export enum DiscussionReplyPermissionType {
  Modify = "Modify",
  ManagePublicness = "ManagePublicness",
  Delete = "Delete"
}

type GetReactionsResult = [reactionsCount: Record<string, number>, currentUserReactions: string[]];

interface ReplyModeration {
  canViewDiscussion: boolean;
  viewHidden: boolean;
  managePublicness: boolean;
}

@Injectable()
export class DiscussionService {
  constructor(
    @InjectDataSource()
    private readonly connection: DataSource,
    @InjectRepository(DiscussionEntity)
    private readonly discussionRepository: Repository<DiscussionEntity>,
    @InjectRepository(DiscussionContentEntity)
    private readonly discussionContentRepository: Repository<DiscussionContentEntity>,
    @InjectRepository(DiscussionReplyEntity)
    private readonly discussionReplyRepository: Repository<DiscussionReplyEntity>,
    @InjectRepository(DiscussionReactionEntity)
    private readonly discussionReactionRepository: Repository<DiscussionReactionEntity>,
    @InjectRepository(DiscussionReplyReactionEntity)
    private readonly discussionReplyReactionRepository: Repository<DiscussionReplyReactionEntity>,
    private readonly configService: ConfigService,
    private readonly auditService: AuditService,
    private readonly userPrivilegeService: UserPrivilegeService,
    private readonly permissionService: PermissionService,
    private readonly problemService: ProblemService,
    private readonly problemAccess: ProblemAccessService,
    private readonly lockService: LockService
  ) {
    this.auditService.registerObjectTypeQueryHandler(AuditLogObjectType.Discussion, async (ids, locale, viewer) => {
      const rows = await this.findVisibleDiscussionsByIds(viewer, ids);
      return new Map(await Promise.all(rows.map(async row => [row.id, await this.getDiscussionMeta(row)] as const)));
    });

    this.auditService.registerObjectTypeQueryHandler(
      AuditLogObjectType.DiscussionReply,
      async (ids, locale, viewer) => {
        const replies = await this.discussionReplyRepository
          .createQueryBuilder("r")
          .select(["r.id", "r.discussionId", "r.publisherId", "r.isPublic", "r.publishTime", "r.editTime"])
          .where("r.id IN (:...ids)", { ids })
          .getMany();
        const parents = await this.findVisibleDiscussionsByIds(viewer, [
          ...new Set(replies.map(row => row.discussionId))
        ]);
        const visible = new Set(parents.map(parent => parent.id));
        return new Map(
          replies
            .filter(
              row => visible.has(row.discussionId) && (viewer.isAdmin || row.isPublic || row.publisherId === viewer.id)
            )
            .map(row => [row.id, row])
        );
      }
    );
  }

  async discussionExists(id: number): Promise<boolean> {
    return (await this.discussionRepository.countBy({ id })) !== 0;
  }

  async discussionReplyExists(id: number): Promise<boolean> {
    return (await this.discussionReplyRepository.countBy({ id })) !== 0;
  }

  async findDiscussionById(id: number): Promise<DiscussionEntity> {
    return await this.discussionRepository.findOneBy({ id });
  }

  async findDiscussionReplyById(id: number): Promise<DiscussionReplyEntity> {
    return await this.discussionReplyRepository.findOneBy({ id });
  }

  async findDiscussionsByExistingIds(discussionIds: number[]): Promise<DiscussionEntity[]> {
    if (discussionIds.length === 0) return [];
    const uniqueIds = Array.from(new Set(discussionIds));
    const records = await this.discussionRepository.findByIds(uniqueIds);
    const map = Object.fromEntries(records.map(record => [record.id, record]));
    return discussionIds.map(discussionId => map[discussionId]);
  }

  async findVisibleDiscussionsByIds(user: UserEntity, ids: number[]) {
    if (!ids.length) return [];
    const query = await this.visibleDiscussionsQuery(user, null, -2, null, false);
    const rows = await query.andWhere("discussion.id IN (:...ids)", { ids }).getMany();
    const visible = new Map(rows.map(row => [row.id, row]));
    return ids.map(id => visible.get(id)).filter(Boolean);
  }

  async getDiscussionMeta(discussion: DiscussionEntity): Promise<DiscussionMetaDto> {
    return {
      id: discussion.id,
      title: discussion.title,
      type: discussion.type ?? DiscussionType.Discussion,
      publishTime: discussion.publishTime,
      editTime: discussion.editTime,
      sortTime: discussion.sortTime,
      replyCount: discussion.replyCount,
      isPublic: discussion.isPublic,
      publisherId: discussion.publisherId,
      problemId: discussion.problemId
    };
  }

  async userHasPermission(
    user: UserEntity,
    discussion: DiscussionEntity,
    type: DiscussionPermissionType,
    discussionProblem?: ProblemEntity,
    manager?: EntityManager
  ): Promise<boolean> {
    if (
      !discussion ||
      !(await this.userPrivilegeService.userHasPrivilege(user, UserPrivilegeType.ViewDiscussion, manager))
    )
      return false;
    if (discussion.problemId) {
      discussionProblem ??= manager
        ? await manager.findOne(ProblemEntity, {
            where: { id: discussion.problemId },
            lock: { mode: "pessimistic_read" }
          })
        : await this.problemService.findProblemById(discussion.problemId);
      if (
        !(await this.problemAccess.userHasPermission(
          user,
          discussionProblem,
          ProblemPermissionType.View,
          undefined,
          manager
        ))
      )
        return false;
    }
    const db = manager ?? this.connection;
    const teamRead = await teamResourceAccess(db, user, "discussion", discussion.id);
    if (teamRead !== null) {
      if (!teamRead) return false;
      if (type === DiscussionPermissionType.View) return true;
      if (type === DiscussionPermissionType.Modify) {
        const canManage = await teamResourceAccess(db, user, "discussion", discussion.id, "discussions");
        const active = await teamResourceAccess(db, user, "discussion", discussion.id, "post");
        const own = user?.id === discussion.publisherId;
        return (
          active &&
          (canManage || own) &&
          (await this.userPrivilegeService.permissionDecision(
            user,
            own ? UserPrivilegeType.EditOwnDiscussion : UserPrivilegeType.EditAnyDiscussion,
            true,
            manager
          ))
        );
      }
      return false;
    }
    if (type === DiscussionPermissionType.View)
      return await this.userHasPermissionOriginal(user, discussion, type, discussionProblem, manager);
    if (
      !(await this.userHasPermissionOriginal(
        user,
        discussion,
        DiscussionPermissionType.View,
        discussionProblem,
        manager
      ))
    )
      return false;
    const own = user?.id === discussion.publisherId;
    const legacy = await this.userHasPermissionOriginal(user, discussion, type, discussionProblem, manager);
    const permission = {
      [DiscussionPermissionType.View]: UserPrivilegeType.ViewDiscussion,
      [DiscussionPermissionType.Modify]: own
        ? UserPrivilegeType.EditOwnDiscussion
        : UserPrivilegeType.EditAnyDiscussion,
      [DiscussionPermissionType.Delete]: own
        ? UserPrivilegeType.DeleteOwnDiscussion
        : UserPrivilegeType.DeleteAnyDiscussion
    }[type];
    return permission ? await this.userPrivilegeService.permissionDecision(user, permission, legacy, manager) : legacy;
  }

  private async userHasPermissionOriginal(
    user: UserEntity,
    discussion: DiscussionEntity,
    type: DiscussionPermissionType,
    discussionProblem?: ProblemEntity,
    manager?: EntityManager
  ): Promise<boolean> {
    const hasViewProblemPermission = async () =>
      !discussion.problemId ||
      (await this.problemAccess.userHasPermission(
        user,
        discussionProblem,
        ProblemPermissionType.View,
        undefined,
        manager
      ));
    switch (type) {
      // Everyone can view a public discussion
      // Owner, admins and those who has read permission can view a non-public discussion
      case DiscussionPermissionType.View:
        if (discussion.isPublic) return true;
        if (user && user.id === discussion.publisherId) return true;
        if (await this.userPrivilegeService.userHasPrivilege(user, UserPrivilegeType.ManageDiscussion, manager))
          return true;
        return (
          await Promise.all([
            hasViewProblemPermission(),
            this.permissionService.userOrItsGroupsHavePermission(
              user,
              discussion.id,
              PermissionObjectType.Discussion,
              DiscussionPermissionLevel.Read,
              manager
            )
          ])
        ).every(Boolean);

      // Owner, admins and those who has write permission can modify a discussion
      case DiscussionPermissionType.Modify:
        if (user && user.id === discussion.publisherId) return true;
        if (await this.userPrivilegeService.userHasPrivilege(user, UserPrivilegeType.ManageDiscussion, manager))
          return true;
        return (
          await Promise.all([
            hasViewProblemPermission(),
            this.permissionService.userOrItsGroupsHavePermission(
              user,
              discussion.id,
              PermissionObjectType.Discussion,
              DiscussionPermissionLevel.Write,
              manager
            )
          ])
        ).every(Boolean);

      // Admins can manage a discussion's permission
      case DiscussionPermissionType.ManagePermission:
        if (await this.userPrivilegeService.userHasPrivilege(user, UserPrivilegeType.ManageDiscussion, manager))
          return true;
        else return false;

      // Admins can manage a discussion's publicness
      case DiscussionPermissionType.ManagePublicness:
        if (await this.userPrivilegeService.userHasPrivilege(user, UserPrivilegeType.ManageDiscussion, manager))
          return true;
        else return false;

      // Admins and the publisher can delete a discussion
      case DiscussionPermissionType.Delete:
        if (user && user.id === discussion.publisherId) return true;
        else if (await this.userPrivilegeService.userHasPrivilege(user, UserPrivilegeType.ManageDiscussion, manager))
          return true;
        else return false;

      default:
        return false;
    }
  }

  async getUserPermissionsOfDiscussion(
    user: UserEntity,
    discussion: DiscussionEntity,
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- Preserve the legacy optional hint without bypassing permission checks.
    hasPrivilege?: boolean
  ): Promise<DiscussionPermissionType[]> {
    const result: DiscussionPermissionType[] = [];
    for (const permission of Object.values(DiscussionPermissionType)) {
      // eslint-disable-next-line no-await-in-loop -- Permission decisions are evaluated in order.
      if (await this.userHasPermission(user, discussion, permission)) result.push(permission);
    }
    return result;
  }

  /** @param loaded The reply's discussion (and its problem) if already loaded in this request. */
  async userHasModifyDiscussionReplyPermission(
    user: UserEntity,
    discussionReply: DiscussionReplyEntity,
    hasPrivilege?: boolean,
    loaded?: { discussion: DiscussionEntity; problem?: ProblemEntity }
  ): Promise<boolean> {
    if (!user || !(await this.userPrivilegeService.userHasPrivilege(user, UserPrivilegeType.ViewDiscussion)))
      return false;
    const discussion =
      loaded?.discussion.id === discussionReply.discussionId
        ? loaded.discussion
        : await this.findDiscussionById(discussionReply.discussionId);
    const problem = loaded?.discussion === discussion ? loaded.problem : undefined;
    if (!(await this.userHasPermission(user, discussion, DiscussionPermissionType.View, problem))) return false;
    const teamPost = await teamResourceAccess(this.connection, user, "discussion", discussion.id, "post");
    if (teamPost === false) return false;
    const teamModerator = await teamResourceAccess(this.connection, user, "discussion", discussion.id, "discussions");
    const own = discussionReply.publisherId === user.id;
    const legacy =
      own ||
      teamModerator === true ||
      (hasPrivilege ?? (await this.userPrivilegeService.userHasPrivilege(user, UserPrivilegeType.ManageDiscussion)));
    return await this.userPrivilegeService.permissionDecision(
      user,
      own ? UserPrivilegeType.EditOwnReply : UserPrivilegeType.ManageDiscussionReplies,
      legacy
    );
  }

  async getReplyModeration(
    user: UserEntity,
    discussion: DiscussionEntity,
    problem?: ProblemEntity,
    manager?: EntityManager
  ): Promise<ReplyModeration> {
    const canViewDiscussion = await this.userHasPermission(
      user,
      discussion,
      DiscussionPermissionType.View,
      problem,
      manager
    );
    const ordinary = { canViewDiscussion, viewHidden: false, managePublicness: false };
    if (!canViewDiscussion || !user) return ordinary;

    const db = manager ?? this.connection;
    const delegated = await teamResourceAccess(db, user, "discussion", discussion.id, "reviewReplies");
    if (delegated === null) {
      const manage = await this.userPrivilegeService.userHasPrivilege(
        user,
        UserPrivilegeType.ManageDiscussion,
        manager
      );
      return { canViewDiscussion, viewHidden: manage, managePublicness: manage };
    }
    if (!(await this.userPrivilegeService.userHasPrivilege(user, UserPrivilegeType.ViewSite, manager)))
      return { ...ordinary, canViewDiscussion: false };
    if (
      !(await this.userPrivilegeService.permissionDecision(
        user,
        UserPrivilegeType.ManageDiscussion,
        delegated,
        manager
      )) ||
      !(await this.userPrivilegeService.permissionDecision(
        user,
        UserPrivilegeType.ManageDiscussionReplies,
        true,
        manager
      ))
    )
      return ordinary;
    // Archived teams and discussions allow review, but require restoration before a write.
    const active = await teamResourceAccess(db, user, "discussion", discussion.id, "post");
    return { canViewDiscussion, viewHidden: true, managePublicness: active === true };
  }

  async userHasViewDiscussionReplyPermission(
    user: UserEntity,
    discussionReply: DiscussionReplyEntity,
    discussion?: DiscussionEntity
  ): Promise<boolean> {
    if (!discussionReply) return false;
    if (discussion?.id !== discussionReply.discussionId)
      discussion = await this.findDiscussionById(discussionReply.discussionId);
    const { canViewDiscussion, viewHidden } = await this.getReplyModeration(user, discussion);
    return canViewDiscussion && (discussionReply.isPublic || user?.id === discussionReply.publisherId || viewHidden);
  }

  async getUserPermissionsOfReply(
    user: UserEntity,
    discussionReply: DiscussionReplyEntity,
    hasPrivilege?: boolean
  ): Promise<DiscussionReplyPermissionType[]> {
    const discussion = await this.findDiscussionById(discussionReply.discussionId);
    return (await this.getUserPermissionsOfReplies(user, discussion, [discussionReply], hasPrivilege))[0];
  }

  /** A page can reuse its moderation decision for every reply from the same discussion. */
  async getUserPermissionsOfReplies(
    user: UserEntity,
    discussion: DiscussionEntity,
    discussionReplies: DiscussionReplyEntity[],
    hasPrivilege?: boolean,
    discussionProblem?: ProblemEntity,
    moderation?: ReplyModeration
  ): Promise<DiscussionReplyPermissionType[][]> {
    if (!discussion) return discussionReplies.map(() => []);
    await prefetchTeamResources(this.connection, "discussion", [discussion.id]);
    if (discussionProblem) await prefetchTeamResources(this.connection, "problem", [discussionProblem.id]);
    moderation ??= await this.getReplyModeration(user, discussion, discussionProblem);
    if (!moderation.canViewDiscussion) return discussionReplies.map(() => []);
    const loaded = { discussion, problem: discussionProblem };
    return await Promise.all(
      discussionReplies.map(async reply => [
        ...((await this.userHasModifyDiscussionReplyPermission(user, reply, hasPrivilege, loaded))
          ? [DiscussionReplyPermissionType.Modify, DiscussionReplyPermissionType.Delete]
          : []),
        ...(moderation.managePublicness ? [DiscussionReplyPermissionType.ManagePublicness] : [])
      ])
    );
  }

  async userHasCreateDiscussionPermission(
    user: UserEntity,
    hasPrivilege?: boolean,
    manager?: EntityManager
  ): Promise<boolean> {
    if (!user) return false;
    const fallback =
      this.configService.config.preference.security.allowEveryoneCreateDiscussion ||
      (hasPrivilege ??
        (await this.userPrivilegeService.userHasPrivilege(user, UserPrivilegeType.ManageDiscussion, manager)));
    return await this.userPrivilegeService.permissionDecision(
      user,
      UserPrivilegeType.CreateDiscussion,
      fallback,
      manager
    );
  }

  async createDiscussion(
    publisher: UserEntity,
    title: string,
    content: string,
    problem: ProblemEntity,
    onCreated?: (discussion: DiscussionEntity, manager: EntityManager) => Promise<void>,
    authorizeCommit?: (manager: EntityManager) => Promise<void>,
    type: DiscussionType = DiscussionType.Discussion,
    request?: CreateRequest
  ): Promise<DiscussionEntity> {
    if (type === DiscussionType.Solution && !problem) throw new Error("SOLUTION_REQUIRES_PROBLEM");
    const isolation = authorizeCommit ? "SERIALIZABLE" : "READ COMMITTED";
    return await transactionWithRetry(this.connection, isolation, async transactionalEntityManager => {
      await authorizeCommit?.(transactionalEntityManager);
      const operation = await beginCreate(transactionalEntityManager, publisher, "discussion", request);
      if (operation?.recordId) {
        const saved = await transactionalEntityManager.findOneBy(DiscussionEntity, {
          id: Number(operation.recordId),
          publisherId: publisher.id
        });
        if (
          !saved ||
          !(await this.userHasPermission(
            operation.actor,
            saved,
            DiscussionPermissionType.View,
            undefined,
            transactionalEntityManager
          ))
        )
          throw new ForbiddenException();
        return saved;
      }
      const now = new Date();

      const discussion = new DiscussionEntity();
      discussion.title = title;
      discussion.type = type;
      discussion.publishTime = now;
      discussion.sortTime = now;
      discussion.replyCount = 0;
      discussion.isPublic = this.configService.config.preference.security.discussionDefaultPublic;
      discussion.publisherId = publisher.id;
      discussion.problemId = problem?.id;
      await transactionalEntityManager.save(discussion);

      const discussionContent = new DiscussionContentEntity();
      discussionContent.discussionId = discussion.id;
      discussionContent.content = content;
      await transactionalEntityManager.save(discussionContent);

      await onCreated?.(discussion, transactionalEntityManager);
      await operation?.save(discussion.id);
      return discussion;
    });
  }

  async setDiscussionPublic(discussion: DiscussionEntity, isPublic: boolean): Promise<void> {
    discussion.isPublic = isPublic;
    await this.discussionRepository.update(discussion.id, { isPublic });
  }

  async updateDiscussionTitleAndContent(
    discussion: DiscussionEntity,
    newTitle: string,
    newContent: string,
    classification?: { type: DiscussionType; problemId: number },
    actingUser?: UserEntity,
    authorizeCommit?: (manager: EntityManager) => Promise<void>
  ): Promise<void> {
    const changes = await transactionWithRetry(this.connection, "READ COMMITTED", async transactionalEntityManager => {
      await authorizeCommit?.(transactionalEntityManager);
      await this.authorizeTeamDiscussionWrite(
        transactionalEntityManager,
        actingUser,
        discussion.id,
        "discussion",
        discussion.publisherId
      );
      if (classification?.type === DiscussionType.Solution && !classification.problemId)
        throw new Error("SOLUTION_REQUIRES_PROBLEM");
      const patch = {
        title: newTitle,
        editTime: new Date(),
        ...(classification ? { type: classification.type, problemId: classification.problemId } : {})
      };
      await transactionalEntityManager.update(DiscussionEntity, discussion.id, patch);

      const discussionContent = await transactionalEntityManager.findOneBy(DiscussionContentEntity, {
        discussionId: discussion.id
      });
      discussionContent.content = newContent;
      await transactionalEntityManager.save(discussionContent);

      await this.updateSortTime(discussion.id, transactionalEntityManager, patch.editTime);
      return patch;
    });
    Object.assign(discussion, changes);
  }

  async getDiscussionContent(discussion: DiscussionEntity): Promise<string> {
    const discussionContent = await this.discussionContentRepository.findOneBy({ discussionId: discussion.id });
    return discussionContent.content;
  }

  /**
   * Query discussions with pagination.
   *
   * Apply discussion, problem and team View permissions before count/LIMIT.
   *
   * @param problemId `null` for global only and `-1` for ALL problems.
   */
  async queryDiscussionsAndCount(
    currentUser: UserEntity,
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- Do not trust the legacy permission hint over current capability decisions.
    hasPrivilege: boolean,
    keyword: string,
    problemId: number,
    publisherId: number,
    nonpublic: boolean,
    skipCount: number,
    takeCount: number,
    type?: DiscussionType,
    cursor?: string
  ): Promise<ListPage<DiscussionEntity>> {
    const queryBuilder = await this.visibleDiscussionsQuery(
      currentUser,
      keyword,
      problemId,
      publisherId,
      nonpublic,
      type
    );
    return await listPage(queryBuilder, "sortTime", skipCount, takeCount, cursor);
  }

  /**
   * The discussions `queryDiscussionsAndCount` lists, before pagination.
   */
  private async visibleDiscussionsQuery(
    currentUser: UserEntity,
    keyword: string,
    problemId: number,
    publisherId: number,
    nonpublic: boolean,
    type?: DiscussionType
  ) {
    const queryBuilder = this.discussionRepository.createQueryBuilder("discussion");
    const [
      viewDiscussions,
      viewProblems,
      manageDiscussions,
      manageProblems,
      hiddenProblemWithGrant,
      hiddenProblemWithoutGrant
    ] = await Promise.all([
      this.userPrivilegeService.userHasPrivilege(currentUser, UserPrivilegeType.ViewDiscussion),
      this.userPrivilegeService.userHasPrivilege(currentUser, UserPrivilegeType.ViewProblem),
      this.userPrivilegeService.userHasPrivilege(currentUser, UserPrivilegeType.ManageDiscussion),
      this.userPrivilegeService.userHasPrivilege(currentUser, UserPrivilegeType.ManageProblem),
      this.userPrivilegeService.permissionDecision(currentUser, UserPrivilegeType.ViewHiddenProblem, true),
      this.userPrivilegeService.permissionDecision(currentUser, UserPrivilegeType.ViewHiddenProblem, false)
    ]);
    queryBuilder.andWhere(
      discussionVisibilitySql(currentUser, {
        viewDiscussions,
        viewProblems,
        manageDiscussions,
        manageProblems,
        hiddenProblemWithGrant,
        hiddenProblemWithoutGrant
      })
    );

    if (type) queryBuilder.andWhere("discussion.type = :discussionType", { discussionType: type });

    if (keyword) queryBuilder.andWhere("discussion.title LIKE :like", { like: `%${escapeLike(keyword)}%` });

    if (problemId === -2) {
      // Include both general and problem discussions for "My discussions".
    } else if (problemId == null && type === DiscussionType.Solution)
      queryBuilder.andWhere("discussion.problemId IS NOT NULL");
    else if (problemId == null) queryBuilder.andWhere("discussion.problemId IS NULL");
    else if (problemId === -1) queryBuilder.andWhere("discussion.problemId IS NOT NULL");
    else queryBuilder.andWhere("discussion.problemId = :problemId", { problemId });

    if (nonpublic && (manageDiscussions || (currentUser && publisherId === currentUser.id)))
      queryBuilder.andWhere("discussion.isPublic = 0");

    if (publisherId) queryBuilder.andWhere("discussion.publisherId = :publisherId", { publisherId });

    return queryBuilder;
  }

  private getDiscussionRepliesQueryBuilder(
    currentUser: UserEntity,
    discussion: DiscussionEntity,
    viewHidden: boolean,
    order: "ASC" | "DESC" = "ASC",
    transactionalEntityManager: EntityManager = null
  ) {
    const queryBuilder = transactionalEntityManager
      ? transactionalEntityManager.createQueryBuilder().select().from(DiscussionReplyEntity, "reply")
      : this.discussionReplyRepository.createQueryBuilder("reply").select();

    queryBuilder.where("reply.discussionId = :discussionId", { discussionId: discussion.id });

    if (!viewHidden) {
      if (currentUser)
        queryBuilder.andWhere(
          new Brackets(brackets =>
            brackets
              .where("reply.isPublic = 1")
              .orWhere("reply.publisherId = :publisher", { publisher: currentUser.id })
          )
        );
      else queryBuilder.andWhere("reply.isPublic = 1");
    }

    queryBuilder.orderBy("reply.id", order);

    return queryBuilder;
  }

  async queryDiscussionRepliesInIdRange(
    currentUser: UserEntity,
    discussion: DiscussionEntity,
    viewHidden: boolean,
    beforeId: number,
    afterId: number,
    takeCount: number
  ): Promise<[replies: DiscussionReplyEntity[], count: number]> {
    const query = this.getDiscussionRepliesQueryBuilder(currentUser, discussion, viewHidden)
      .andWhere("reply.id > :afterId", { afterId })
      .andWhere("reply.id < :beforeId", { beforeId });
    if (takeCount <= 0) return [[], await query.getCount()];
    return await query.take(takeCount).getManyAndCount();
  }

  async queryDiscussionRepliesByHeadTail(
    currentUser: UserEntity,
    discussion: DiscussionEntity,
    viewHidden: boolean,
    headTakeCount: number,
    tailTakeCount: number
  ): Promise<[head: DiscussionReplyEntity[], tail: DiscussionReplyEntity[], count: number]> {
    const headQuery = this.getDiscussionRepliesQueryBuilder(currentUser, discussion, viewHidden, "ASC");
    // TypeORM take(0) removes LIMIT. An omitted count requests no rows.
    const [head, count]: [DiscussionReplyEntity[], number] =
      headTakeCount > 0 ? await headQuery.take(headTakeCount).getManyAndCount() : [[], await headQuery.getCount()];

    if (count <= head.length || tailTakeCount <= 0) return [head, [], count];

    const tail = await this.getDiscussionRepliesQueryBuilder(currentUser, discussion, viewHidden, "DESC")
      .take(Math.min(tailTakeCount, count - head.length))
      .getMany();

    // Remove possible duplications
    const headIds = head.map(reply => reply.id);

    return [head, tail.filter(reply => !headIds.includes(reply.id)).reverse(), count];
  }

  /**
   * Lock a discussion by ID with Read/Write Lock.
   * @param type `"Read"` to ensure the problem exists while holding the lock, `"Write"` is for deleting the problem.
   */
  async lockDiscussionById<T>(
    id: number,
    type: "Read" | "Write",
    callback: (discussion: DiscussionEntity) => Promise<T>
  ): Promise<T> {
    return await this.lockService.lockReadWrite(
      `AcquireDiscussion_${id}`,
      type,
      async () => await callback(await this.findDiscussionById(id))
    );
  }

  async setDiscussionPermissions(
    discussion: DiscussionEntity,
    userPermissions: [user: UserEntity, permission: DiscussionPermissionLevel][],
    groupPermissions: [group: GroupEntity, permission: DiscussionPermissionLevel][]
  ): Promise<void> {
    await this.lockDiscussionById(
      discussion.id,
      "Read",
      // eslint-disable-next-line @typescript-eslint/no-shadow
      async discussion =>
        await this.permissionService.replaceUsersAndGroupsPermissionForObject(
          discussion.id,
          PermissionObjectType.Discussion,
          userPermissions,
          groupPermissions
        )
    );
  }

  async getDiscussionPermissionsWithId(
    discussion: DiscussionEntity
  ): Promise<
    [
      [userId: number, permission: DiscussionPermissionLevel][],
      [groupId: number, permission: DiscussionPermissionLevel][]
    ]
  > {
    return await this.permissionService.getUserAndGroupPermissionListOfObject<DiscussionPermissionLevel>(
      discussion.id,
      PermissionObjectType.Discussion
    );
  }

  async getDiscussionPermissions(
    discussion: DiscussionEntity
  ): Promise<
    [
      [user: UserEntity, permission: DiscussionPermissionLevel][],
      [group: GroupEntity, permission: DiscussionPermissionLevel][]
    ]
  > {
    return await this.permissionService.getVisiblePermissionsOfObject<DiscussionPermissionLevel>(
      discussion.id,
      PermissionObjectType.Discussion
    );
  }

  private async lockDiscussionForReplyChange(discussionId: number, manager: EntityManager): Promise<void> {
    // Reply mutations and parent edits must serialize before computing MAX.
    // Hold this lock through the sortTime and replyCount writes and commit.
    await manager.findOne(DiscussionEntity, {
      where: { id: discussionId },
      lock: { mode: "pessimistic_write" }
    });
  }

  private async authorizeTeamDiscussionWrite(
    manager: EntityManager,
    user: UserEntity,
    discussionId: number,
    operation: "discussion" | "reply" | "newReply",
    publisherId?: number
  ): Promise<void> {
    const active = await teamResourceAccess(manager, user, "discussion", discussionId, "post");
    if (active === null) return;
    if (
      !active ||
      !user ||
      !(await this.userPrivilegeService.userHasPrivilege(user, UserPrivilegeType.ViewSite, manager)) ||
      !(await this.userPrivilegeService.userHasPrivilege(user, UserPrivilegeType.ViewDiscussion, manager))
    )
      throw new ForbiddenException();
    const own = user.id === publisherId;
    const delegated = await teamResourceAccess(manager, user, "discussion", discussionId, "discussions");
    if (operation !== "newReply" && !own && !delegated) throw new ForbiddenException();
    const permission =
      operation === "newReply"
        ? UserPrivilegeType.ReplyDiscussion
        : operation === "discussion"
          ? own
            ? UserPrivilegeType.EditOwnDiscussion
            : UserPrivilegeType.EditAnyDiscussion
          : own
            ? UserPrivilegeType.EditOwnReply
            : UserPrivilegeType.ManageDiscussionReplies;
    if (!(await this.userPrivilegeService.permissionDecision(user, permission, true, manager)))
      throw new ForbiddenException();
  }

  private async updateSortTime(discussionId: number, transactionalEntityManager: EntityManager, editTime?: Date) {
    const [queryResultMaxReplyTime, queryResultPublishOrEditTime] = await Promise.all([
      transactionalEntityManager
        .createQueryBuilder()
        .select("MAX(reply.publishTime)", "maxReplyTime")
        .from(DiscussionReplyEntity, "reply")
        .where("reply.discussionId = :discussionId", { discussionId })
        .getRawOne<{ maxReplyTime: Date }>(),
      !editTime &&
        transactionalEntityManager
          .createQueryBuilder()
          .select("IFNULL(discussion.editTime, discussion.publishTime)", "publishOrEditTime")
          .from(DiscussionEntity, "discussion")
          .where("discussion.id = :discussionId", { discussionId })
          .getRawOne<{ publishOrEditTime: Date }>()
    ]);

    await transactionalEntityManager
      .createQueryBuilder()
      .update(DiscussionEntity)
      .set({
        sortTime: new Date(
          Math.max(
            +(queryResultMaxReplyTime?.maxReplyTime || 0),
            +(editTime || queryResultPublishOrEditTime.publishOrEditTime)
          )
        )
      })
      .where("id = :discussionId")
      .setParameters({
        discussionId
      })
      .execute();
  }

  private async updateReplyCount(
    discussionId: number,
    incReplyCount: number,
    transactionalEntityManager: EntityManager
  ) {
    await transactionalEntityManager.increment(DiscussionEntity, { id: discussionId }, "replyCount", incReplyCount);
  }

  async addReply(
    currentUser: UserEntity,
    discussion: DiscussionEntity,
    content: string,
    request?: CreateRequest
  ): Promise<DiscussionReplyEntity> {
    return await this.connection.transaction("READ COMMITTED", async transactionalEntityManager => {
      await this.authorizeTeamDiscussionWrite(transactionalEntityManager, currentUser, discussion.id, "newReply");
      const operation = await beginCreate(transactionalEntityManager, currentUser, "reply", request);
      if (operation?.recordId) {
        const saved = await transactionalEntityManager.findOneBy(DiscussionReplyEntity, {
          id: Number(operation.recordId),
          discussionId: discussion.id,
          publisherId: currentUser.id
        });
        if (
          !saved ||
          !(await this.userHasPermission(
            operation.actor,
            discussion,
            DiscussionPermissionType.View,
            undefined,
            transactionalEntityManager
          ))
        )
          throw new ForbiddenException();
        return saved;
      }
      // Lock the parent before inserting a child: its FK otherwise takes a
      // shared parent lock that concurrent inserts would need to upgrade.
      await this.lockDiscussionForReplyChange(discussion.id, transactionalEntityManager);
      const discussionReply = new DiscussionReplyEntity();
      discussionReply.content = content;
      discussionReply.publishTime = new Date();
      discussionReply.isPublic = this.configService.config.preference.security.discussionReplyDefaultPublic;
      discussionReply.discussionId = discussion.id;
      discussionReply.publisherId = currentUser.id;
      await transactionalEntityManager.save(discussionReply);

      await this.updateSortTime(discussion.id, transactionalEntityManager);
      await this.updateReplyCount(discussion.id, 1, transactionalEntityManager);
      await operation?.save(discussionReply.id);

      return discussionReply;
    });
  }

  async updateReplyContent(
    discussionReply: DiscussionReplyEntity,
    newContent: string,
    actingUser?: UserEntity
  ): Promise<void> {
    await this.connection.transaction("READ COMMITTED", async manager => {
      await this.authorizeTeamDiscussionWrite(
        manager,
        actingUser,
        discussionReply.discussionId,
        "reply",
        discussionReply.publisherId
      );
      discussionReply.content = newContent;
      discussionReply.editTime = new Date();
      await manager.update(DiscussionReplyEntity, discussionReply.id, {
        content: discussionReply.content,
        editTime: discussionReply.editTime
      });
    });
  }

  async setReplyPublic(
    discussionReply: DiscussionReplyEntity,
    isPublic: boolean,
    user: UserEntity
  ): Promise<SetDiscussionReplyPublicResponseError | null> {
    if (!user) return SetDiscussionReplyPublicResponseError.PERMISSION_DENIED;
    // Team access first locates the resource, then locks it after its team. An intervening archive must be visible.
    const error = await this.connection.transaction("READ COMMITTED", async manager => {
      // Both site-permission editors lock the user before changing rules, including inserting a first explicit deny.
      const actor = await manager.findOne(UserEntity, {
        where: { id: user.id },
        select: { id: true, isAdmin: true },
        lock: { mode: "pessimistic_read" }
      });
      if (!actor) return SetDiscussionReplyPublicResponseError.PERMISSION_DENIED;
      const active = await teamResourceAccess(manager, actor, "discussion", discussionReply.discussionId, "post");
      if (active === false) return SetDiscussionReplyPublicResponseError.PERMISSION_DENIED;
      const discussion = await manager.findOne(DiscussionEntity, {
        where: { id: discussionReply.discussionId },
        lock: { mode: "pessimistic_read" }
      });
      if (!(await this.getReplyModeration(actor, discussion, undefined, manager)).managePublicness)
        return SetDiscussionReplyPublicResponseError.PERMISSION_DENIED;
      // A delete may have committed since the controller located the parent. An unchanged flag is a successful retry.
      const where = { id: discussionReply.id, discussionId: discussion.id };
      const reply = await manager.findOne(DiscussionReplyEntity, {
        where,
        select: { id: true, isPublic: true },
        lock: { mode: "pessimistic_write" }
      });
      if (!reply) return SetDiscussionReplyPublicResponseError.NO_SUCH_DISCUSSION_REPLY;
      if (reply.isPublic !== isPublic) await manager.update(DiscussionReplyEntity, where, { isPublic });
      return null;
    });
    if (!error) discussionReply.isPublic = isPublic;
    return error;
  }

  async deleteReply(discussionReply: DiscussionReplyEntity, actingUser?: UserEntity): Promise<void> {
    await this.connection.transaction("READ COMMITTED", async transactionalEntityManager => {
      await this.authorizeTeamDiscussionWrite(
        transactionalEntityManager,
        actingUser,
        discussionReply.discussionId,
        "reply",
        discussionReply.publisherId
      );
      await this.lockDiscussionForReplyChange(discussionReply.discussionId, transactionalEntityManager);
      const deleted = await transactionalEntityManager.delete(DiscussionReplyEntity, {
        id: discussionReply.id,
        discussionId: discussionReply.discussionId
      });
      if (!deleted.affected) return;

      await this.updateSortTime(discussionReply.discussionId, transactionalEntityManager);
      await this.updateReplyCount(discussionReply.discussionId, -deleted.affected, transactionalEntityManager);
    });
  }

  async getReactions(type: DiscussionReactionType, id: number, currentUser: UserEntity): Promise<GetReactionsResult>;

  async getReactions(
    type: DiscussionReactionType,
    ids: number[],
    currentUser: UserEntity
  ): Promise<GetReactionsResult[]>;

  async getReactions(
    type: DiscussionReactionType,
    ids: number | number[],
    currentUser: UserEntity
  ): Promise<GetReactionsResult | GetReactionsResult[]> {
    let returnOne = false;
    if (typeof ids === "number") {
      ids = [ids];
      returnOne = true;
    }

    if (ids.length === 0) return [];

    const idColumnName = type === DiscussionReactionType.Discussion ? "discussionId" : "discussionReplyId";
    const [reactionsById, currentUserReactionsById] = await Promise.all([
      (async () => {
        const reactionsAll: { id: number; emoji: Buffer; count: number }[] = await this.connection
          .createQueryBuilder()
          .select("emoji")
          .addSelect(idColumnName, "id")
          .addSelect("COUNT(*)", "count")
          .from(
            type === DiscussionReactionType.Discussion ? DiscussionReactionEntity : DiscussionReplyReactionEntity,
            "reaction"
          )
          .where(`${idColumnName} IN (:...ids)`, { ids })
          .groupBy(idColumnName)
          .addGroupBy("emoji")
          .getRawMany();
        const byId: Record<number, Record<string, number>> = Object.fromEntries(ids.map(id => [id, {}]));
        for (const { id, emoji, count } of reactionsAll) byId[id][emoji.toString("utf-8")] = count;
        return byId;
      })(),
      (async () => {
        if (!currentUser) return {};
        const currentUserReactionsAll: { id: number; emoji: Buffer }[] = await this.connection
          .createQueryBuilder()
          .select("emoji")
          .addSelect(idColumnName, "id")
          .from(
            type === DiscussionReactionType.Discussion ? DiscussionReactionEntity : DiscussionReplyReactionEntity,
            "reaction"
          )
          .where(`${idColumnName} IN (:...ids)`, { ids })
          .andWhere("userId = :userId", { userId: currentUser.id })
          .getRawMany();
        const byId: Record<number, string[]> = Object.fromEntries(ids.map(id => [id, []]));
        for (const { id, emoji } of currentUserReactionsAll) byId[id].push(emoji.toString("utf-8"));
        return byId;
      })()
    ]);

    const result = ids.map<GetReactionsResult>(id => [reactionsById[id], currentUserReactionsById[id] || []]);
    return returnOne ? result[0] : result;
  }

  async addReaction(type: DiscussionReactionType, id: number, currentUser: UserEntity, emoji: string): Promise<void> {
    await (
      type === DiscussionReactionType.Discussion
        ? this.discussionReactionRepository
        : this.discussionReplyReactionRepository
    )
      .createQueryBuilder()
      .insert()
      .values({
        [type === DiscussionReactionType.Discussion ? "discussionId" : "discussionReplyId"]: id,
        userId: currentUser.id,
        emoji: Buffer.from(emoji)
      })
      .orIgnore()
      .execute();
  }

  async removeReaction(
    type: DiscussionReactionType,
    id: number,
    currentUser: UserEntity,
    emoji: string
  ): Promise<void> {
    await (
      type === DiscussionReactionType.Discussion
        ? this.discussionReactionRepository
        : this.discussionReplyReactionRepository
    ).delete({
      [type === DiscussionReactionType.Discussion ? "discussionId" : "discussionReplyId"]: id,
      userId: currentUser.id,
      emoji: Buffer.from(emoji)
    });
  }

  async deleteDiscussion(discussion: DiscussionEntity): Promise<void> {
    await this.connection.transaction("READ COMMITTED", async transactionalEntityManager => {
      // delete permissions
      await this.permissionService.replaceUsersAndGroupsPermissionForObject(
        discussion.id,
        PermissionObjectType.Discussion,
        [],
        [],
        transactionalEntityManager
      );

      // delete everything
      await transactionalEntityManager.remove(discussion);
    });
  }

  /**
   * The number of a problem's discussions or solutions that the user's discussion or solution list shows.
   */
  async getDiscussionCountOfProblem(
    currentUser: UserEntity,
    problem: ProblemEntity,
    type: DiscussionType
  ): Promise<number> {
    return await (await this.visibleDiscussionsQuery(currentUser, null, problem.id, null, false, type)).getCount();
  }
}
