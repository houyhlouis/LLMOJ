import crypto from "crypto";

import { Injectable, forwardRef, Inject } from "@nestjs/common";
import { InjectRepository, InjectDataSource } from "@nestjs/typeorm";

import { Repository, DataSource, EntityManager, Like, MoreThan } from "typeorm";

import { ListPage, readPage } from "./list-page";
import { UserEntity } from "./user.entity";

import { UserPrivilegeService, UserPrivilegeType } from "./user-privilege.service";

import { UserInformationDto } from "./dto/user-information.dto";

import { UserInformationEntity } from "./user-information.entity";

import { UserPreference } from "./user-preference.interface";

import { UserPreferenceEntity } from "./user-preference.entity";

import {
  UpdateUserProfileResponseError,
  UserMetaDto,
  UserAvatarDto,
  UserAvatarType,
  UpdateUserSelfEmailResponseError
} from "./dto";

import { UserPermissionRuleEntity } from "../access/user-permission-rule.entity";
import { escapeLike } from "../database/database.utils";
import { ConfigService } from "../config/config.service";
import {
  AuthEmailVerificationCodeService,
  EmailVerificationCodeType
} from "../auth/auth-email-verification-code.service";
import { RegistrationApplicationEntity } from "../auth/registration-application.entity";
import { AuditLogObjectType, AuditService } from "../audit/audit.service";
import { delay, DELAY_FOR_SECURITY } from "../common/delay";

type Score = "acceptedProblemCount" | "rating";
type RankedUser = UserEntity & { rank: number };

function rankUsers(rows: UserEntity[], key: Score, higher = 0, earlierTies = 0): RankedUser[] {
  let rank = higher + 1;
  return rows.map((row, index) => {
    if (index && row[key] !== rows[index - 1][key]) rank = higher + earlierTies + index + 1;
    return Object.assign(row, { rank });
  });
}

@Injectable()
export class UserService {
  constructor(
    @InjectDataSource()
    private readonly connection: DataSource,
    @InjectRepository(UserEntity)
    private readonly userRepository: Repository<UserEntity>,
    @InjectRepository(UserInformationEntity)
    private readonly userInformationRepository: Repository<UserInformationEntity>,
    @InjectRepository(UserPreferenceEntity)
    private readonly userPreferenceRepository: Repository<UserPreferenceEntity>,
    @Inject(forwardRef(() => AuthEmailVerificationCodeService))
    private readonly authEmailVerificationCodeService: AuthEmailVerificationCodeService,
    @Inject(forwardRef(() => ConfigService))
    private readonly configService: ConfigService,
    @Inject(forwardRef(() => UserPrivilegeService))
    private readonly userPrivilegeService: UserPrivilegeService,
    private readonly auditService: AuditService
  ) {
    this.auditService.registerObjectTypeQueryHandler(AuditLogObjectType.User, async (ids, locale, viewer) => {
      const canView = await this.userPrivilegeService.userHasPrivilege(viewer, UserPrivilegeType.ViewUsers);
      const rows = (await this.findUsersByExistingIds(ids.filter(id => canView || viewer.id === id))).filter(Boolean);
      return new Map(await Promise.all(rows.map(async row => [row.id, await this.getUserMeta(row, viewer)] as const)));
    });
  }

  async findUserById(id: number): Promise<UserEntity> {
    return await this.userRepository.findOneBy({
      id
    });
  }

  /** The site guard is the board's only permission check outside its own snapshot. */
  async findBoardViewer(id: number) {
    const { entities, raw } = await this.userRepository
      .createQueryBuilder("viewer")
      .leftJoin(
        UserPermissionRuleEntity,
        "site",
        "site.userId=viewer.id AND site.permission=:permission AND site.allowed=0",
        {
          permission: UserPrivilegeType.ViewSite
        }
      )
      .addSelect("site.userId", "deniedUser")
      .where("viewer.id=:id", { id })
      .getRawAndEntities<{ deniedUser: number | null }>();
    return { user: entities[0], siteDenied: raw[0]?.deniedUser != null };
  }

  async findUserInformationByUserId(id: number): Promise<UserInformationDto> {
    return await this.userInformationRepository.findOneBy({
      userId: id
    });
  }

  async findUsersByExistingIds(userIds: number[], usernameOnly = false): Promise<UserEntity[]> {
    if (userIds.length === 0) return [];
    const uniqueIds = Array.from(new Set(userIds));
    const records = usernameOnly
      ? await this.userRepository
          .createQueryBuilder("u")
          .select(["u.id", "u.username"])
          .where("u.id IN (:...uniqueIds)", { uniqueIds })
          .getMany()
      : await this.userRepository.findByIds(uniqueIds);
    const map = Object.fromEntries(records.map(record => [record.id, record]));
    return userIds.map(userId => map[userId]);
  }

  async findUserByUsername(username: string): Promise<UserEntity> {
    return await this.userRepository.findOneBy({
      username
    });
  }

  async findUserByEmail(email: string): Promise<UserEntity> {
    return await this.userRepository.findOneBy({
      email
    });
  }

  private getUserAvatar(user: UserEntity): UserAvatarDto {
    const type = user.avatarInfo.substr(0, user.avatarInfo.indexOf(":"));
    const plainKey = user.avatarInfo.slice(user.avatarInfo.indexOf(":") + 1);

    switch (type) {
      case "github":
        return {
          type: UserAvatarType.GitHub,
          key: plainKey
        };
      case "qq":
        return {
          type: UserAvatarType.QQ,
          key: plainKey
        };
      case "gravatar":
      default:
        return {
          type: UserAvatarType.Gravatar,
          key: crypto
            .createHash("md5")
            .update((plainKey || user.email).trim().toLowerCase())
            .digest("hex")
        };
    }
  }

  /**
   * If the current user is admin or have manage user pervilege, the email will be returned
   * even if the user set public email to false.
   */
  async getUserMeta(user: UserEntity, currentUser: UserEntity): Promise<UserMetaDto> {
    return {
      id: user.id,
      username: user.username,
      email:
        user.publicEmail ||
        (currentUser &&
          (currentUser.id === user.id ||
            (await this.userPrivilegeService.permissionDecision(
              currentUser,
              UserPrivilegeType.ViewPrivateUserInfo,
              await this.userPrivilegeService.userHasPrivilege(currentUser, UserPrivilegeType.ManageUser)
            ))))
          ? user.email
          : null,
      avatar: this.getUserAvatar(user),
      nickname: user.nickname,
      bio: user.bio,
      isAdmin: user.isAdmin,
      acceptedProblemCount: user.acceptedProblemCount,
      submissionCount: user.submissionCount,
      rating: user.rating,
      registrationTime: user.registrationTime
    };
  }

  async userExists(id: number): Promise<boolean> {
    return (await this.userRepository.countBy({ id })) !== 0;
  }

  async checkUsernameAvailability(username: string): Promise<boolean> {
    return (
      (await this.userRepository.countBy({
        username
      })) === 0 &&
      (await this.connection.manager.countBy(RegistrationApplicationEntity, { reservedUsername: username })) === 0
    );
  }

  async checkEmailAvailability(email: string): Promise<boolean> {
    return (
      (await this.userRepository.countBy({
        email
      })) === 0 &&
      (await this.connection.manager.countBy(RegistrationApplicationEntity, { reservedEmail: email })) === 0
    );
  }

  /**
   * The username and email won't be updated if null.
   * The information (bio, sex, org, location) will be always updated.
   */
  async updateUserProfile(
    user: UserEntity,
    username: string,
    email: string,
    publicEmail: boolean,
    avatarInfo: string,
    nickname: string,
    bio: string,
    information: UserInformationDto,
    actorId = user.id
  ): Promise<UpdateUserProfileResponseError> {
    const changingUsername = username != null;
    const changingEmail = email != null && !this.configService.config.preference.security.requireEmailVerification;
    const profile: Partial<UserEntity> = { publicEmail, avatarInfo, nickname, bio };
    if (changingUsername) profile.username = username;
    if (changingEmail) profile.email = email;

    try {
      await this.connection.transaction("READ COMMITTED", async transactionalEntityManager => {
        const before = await transactionalEntityManager.findOneOrFail(UserEntity, {
          where: { id: user.id },
          select: ["id", "username", "email"],
          lock: { mode: "pessimistic_write" }
        });
        await transactionalEntityManager.update(
          UserInformationEntity,
          { userId: user.id },
          {
            organization: information.organization,
            location: information.location,
            url: information.url,
            telegram: information.telegram,
            qq: information.qq,
            github: information.github
          }
        );
        // The identity may predate a demotion, a rating update or a judge result. Only write profile fields.
        await transactionalEntityManager.update(UserEntity, { id: user.id }, profile);
        const object = actorId === user.id ? undefined : { type: AuditLogObjectType.User, id: user.id };
        if (changingUsername && before.username !== username)
          await this.auditService.logInTransaction(
            transactionalEntityManager,
            actorId,
            object ? "user.change_others_username" : "user.change_username",
            { oldUsername: before.username, newUsername: username },
            object
          );
        if (changingEmail && before.email !== email)
          await this.auditService.logInTransaction(
            transactionalEntityManager,
            actorId,
            object ? "user.change_others_email" : "user.change_email",
            { oldEmail: before.email, newEmail: email },
            object
          );
      });
      Object.assign(user, profile);
    } catch (e) {
      if (changingUsername && !(await this.checkUsernameAvailability(username)))
        return UpdateUserProfileResponseError.DUPLICATE_USERNAME;

      if (changingEmail && !(await this.checkEmailAvailability(email)))
        return UpdateUserProfileResponseError.DUPLICATE_EMAIL;

      throw e;
    }

    return null;
  }

  async savePasswordChange(actorId: number, userId: number, change: (manager: EntityManager) => Promise<void>) {
    await this.connection.transaction("READ COMMITTED", async manager => {
      await change(manager);
      const own = actorId === userId;
      await this.auditService.logInTransaction(
        manager,
        actorId,
        own ? "auth.change_password" : "auth.change_others_password",
        null,
        own ? undefined : { type: AuditLogObjectType.User, id: userId }
      );
    });
  }

  async updateUserSelfEmail(
    user: UserEntity,
    email: string,
    emailVerificationCode: string
  ): Promise<UpdateUserSelfEmailResponseError> {
    if (this.configService.config.preference.security.requireEmailVerification) {
      // Delay for security
      await delay(DELAY_FOR_SECURITY);
      // Used up here, for this account only. If saving the address fails, the user requests a new code.
      if (
        (await this.authEmailVerificationCodeService.consume(
          EmailVerificationCodeType.ChangeEmail,
          email,
          emailVerificationCode,
          user.id
        )) !== "used"
      )
        return UpdateUserSelfEmailResponseError.INVALID_EMAIL_VERIFICATION_CODE;
    }

    try {
      await this.connection.transaction("READ COMMITTED", async manager => {
        const before = await manager.findOneOrFail(UserEntity, {
          where: { id: user.id },
          select: ["id", "email"],
          lock: { mode: "pessimistic_write" }
        });
        await manager.update(UserEntity, { id: user.id }, { email });
        if (before.email !== email)
          await this.auditService.logInTransaction(manager, user.id, "auth.change_email", {
            oldEmail: before.email,
            newEmail: email
          });
      });
      user.email = email;
    } catch (e) {
      if (!(await this.checkEmailAvailability(email))) return UpdateUserSelfEmailResponseError.DUPLICATE_EMAIL;
      throw e;
    }

    return null;
  }

  async searchUser(query: string, wildcard: "Start" | "End" | "Both", maxTakeCount: number): Promise<UserEntity[]> {
    query = escapeLike(query);
    if (wildcard === "Start" || wildcard === "Both") query = `%${query}`;
    if (wildcard === "End" || wildcard === "Both") query += "%";

    return await this.userRepository.find({
      where: {
        username: Like(query)
      },
      order: {
        username: "ASC"
      },
      take: maxTakeCount
    });
  }

  async getUserList(
    sortBy: Score,
    skipCount: number,
    takeCount: number,
    cursor?: string
  ): Promise<ListPage<RankedUser>> {
    const [users, next, previous] = await readPage(
      this.userRepository.createQueryBuilder("u"),
      sortBy,
      skipCount,
      takeCount,
      cursor
    );
    if (!previous) return [rankUsers(users, sortBy), await this.userRepository.count(), next, previous];

    // The first tie may start many pages earlier. Count both its rank and its earlier
    // members in the same pass as the total, without trusting a position sent by the client.
    const column = sortBy === "rating" ? "u.rating" : "u.acceptedProblemCount";
    const { total, higher, earlierTies } = await this.userRepository
      .createQueryBuilder("u")
      .select("COUNT(*)", "total")
      .addSelect(`COUNT(CASE WHEN ${column} > :value THEN 1 END)`, "higher")
      .addSelect(`COUNT(CASE WHEN ${column} = :value AND u.id > :firstId THEN 1 END)`, "earlierTies")
      .setParameters({ value: users[0][sortBy], firstId: users[0].id })
      .getRawOne<{ total: string; higher: string; earlierTies: string }>();
    return [rankUsers(users, sortBy, Number(higher), Number(earlierTies)), Number(total), next, previous];
  }

  async getTopUsers(sortBy: Score, take: number) {
    const users = await this.userRepository.find({ order: { [sortBy]: "DESC", id: "DESC" }, take });
    return rankUsers(users, sortBy);
  }

  async getRankedUserMetas(users: RankedUser[], viewer: UserEntity) {
    return await Promise.all(users.map(async user => ({ ...(await this.getUserMeta(user, viewer)), rank: user.rank })));
  }

  async getUserRank(user: UserEntity): Promise<number> {
    return (
      1 +
      (await this.userRepository.countBy(
        this.configService.config.preference.misc.sortUserByRating
          ? {
              rating: MoreThan(user.rating)
            }
          : {
              acceptedProblemCount: MoreThan(user.acceptedProblemCount)
            }
      ))
    );
  }

  async getUserPreference(user: UserEntity): Promise<UserPreference> {
    const userPreference = await this.userPreferenceRepository.findOneBy({ userId: user.id });
    return userPreference.preference;
  }

  async updateUserPreference(user: UserEntity, preference: UserPreference): Promise<void> {
    const userPreference = await this.userPreferenceRepository.findOneBy({ userId: user.id });
    userPreference.preference = preference;
    await this.userPreferenceRepository.save(userPreference);
  }
}
