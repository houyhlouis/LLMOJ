import { Controller, Get, Post, Body, Query, Req, Res, Inject, Optional, forwardRef } from "@nestjs/common";
import { InjectDataSource } from "@nestjs/typeorm";

import { ApiOperation, ApiBearerAuth, ApiTags } from "@nestjs/swagger";

import { DataSource } from "typeorm";

import { Response } from "express";

import { AuthEmailVerificationCodeService, EmailVerificationCodeType } from "./auth-email-verification-code.service";

import { AuthSessionService } from "./auth-session.service";
import { bearerSessionKey, cookieSessionAllowed, cookieSessionKey, sessionMarker } from "./session-cookie";

import { AuthIpLocationService } from "./auth-ip-location.service";

import { RequestWithSession } from "./auth.middleware";

import { RegistrationReviewService } from "./registration-review.service";
import { RegistrationReviewStatus } from "./registration-review.entity";
import { TwoFactorService } from "./two-factor/two-factor.service";
import {
  ListRegistrationReviewsRequestDto,
  ListRegistrationReviewsResponseDto,
  ReviewRegistrationRequestDto,
  ReviewRegistrationResponseDto
} from "./dto/registration-review.dto";

import { AuthService } from "./auth.service";

import {
  LoginRequestDto,
  LogoutResponseDto,
  RegisterRequestDto,
  LoginResponseDto,
  LoginResponseError,
  CheckAvailabilityRequestDto,
  CheckAvailabilityResponseDto,
  SendEmailVerificationCodeRequestDto,
  SendEmailVerificationCodeResponseDto,
  SendEmailVerificationCodeResponseError,
  RegisterResponseDto,
  RegisterResponseError,
  GetSessionInfoRequestDto,
  GetSessionInfoResponseDto,
  ResetPasswordRequestDto,
  ResetPasswordResponseDto,
  ResetPasswordResponseError,
  ListUserSessionsRequestDto,
  ListUserSessionsResponseDto,
  ListUserSessionsResponseError,
  RevokeUserSessionRequestDto,
  RevokeUserSessionResponseDto,
  MoveSessionToCookieResponseDto,
  RevokeUserSessionResponseError
} from "./dto";

import { offersSolution } from "../ai/rollout/policy";
import { siteDefaults } from "../ai/configuration/site";

import { ProofOfWork } from "../proof-of-work/proof-of-work.decorator";
import { ProofOfWorkAction } from "../proof-of-work/proof-of-work-action.enum";

import { appGitRepoInfo } from "../common/server-revision";
import { ConfigService } from "../config/config.service";
import { RegistrationSettingsService } from "../settings/registration-settings.service";
import { UserService } from "../user/user.service";
import { logger } from "../logger";
import { requestContext } from "../common/request-context";
import { CurrentUser } from "../common/user.decorator";
import { UserEntity } from "../user/user.entity";
import { MailService, MailTemplate } from "../mail/mail.service";
import { UserPrivilegeService, UserPrivilegeType } from "../user/user-privilege.service";
import { GroupService } from "../group/group.service";
import { AuditLogObjectType, AuditService } from "../audit/audit.service";
import { UserMigrationService } from "../migration/user-migration.service";
import { UserMigrationInfoEntity } from "../migration/user-migration-info.entity";
import { delay, DELAY_FOR_SECURITY } from "../common/delay";
import { JudgeClientService } from "../judge/judge-client.service";
import { C_ARCHITECTURES } from "../judge/judge-architecture";

// Refer to auth.middleware.ts for req.session

@ApiTags("Auth")
@Controller("auth")
export class AuthController {
  constructor(
    private readonly configService: ConfigService,
    private readonly userService: UserService,
    private readonly userPrivilegeService: UserPrivilegeService,
    private readonly authService: AuthService,
    private readonly groupService: GroupService,
    private readonly authEmailVerificationCodeService: AuthEmailVerificationCodeService,
    private readonly mailService: MailService,
    private readonly authSessionService: AuthSessionService,
    private readonly authIpLocationService: AuthIpLocationService,
    private readonly auditService: AuditService,
    private readonly userMigrationService: UserMigrationService,
    private readonly registrationReviews: RegistrationReviewService,
    private readonly registrationSettings: RegistrationSettingsService,
    private readonly twoFactorService: TwoFactorService,
    @Optional() @Inject(forwardRef(() => JudgeClientService)) private readonly judgeClientService?: JudgeClientService,
    @Optional() @InjectDataSource() private readonly rolloutDatabase?: DataSource
  ) {}

  @Get("getSessionInfo")
  @ApiOperation({
    summary: "A (JSONP or JSON) request to get current user's info and server preference.",
    description:
      "Same-origin pages send the session in the session cookie or the HTTP Authorization header. JSONP can't, so " +
      "it passes `token` instead."
  })
  async getSessionInfo(
    @Query() request: GetSessionInfoRequestDto,
    @Res({ passthrough: true }) response: Response,
    @CurrentUser() currentUser?: UserEntity,
    @Req() req?: RequestWithSession
  ): Promise<GetSessionInfoResponseDto> {
    const user = request.token ? (await this.authSessionService.accessSession(request.token))[1] : currentUser;
    const grants = user && (await this.userPrivilegeService.getUserPrivileges(user.id));

    const result: GetSessionInfoResponseDto = {
      serverPreference: {
        ...this.configService.preferenceConfigToBeSentToUser,
        misc: {
          ...this.configService.preferenceConfigToBeSentToUser.misc,
          aiSolutions: await offersSolution(this.rolloutDatabase?.manager, user),
          aiUrlImportJudges:
            grants?.includes(UserPrivilegeType.UseAi) && grants.includes(UserPrivilegeType.ImportProblem)
              ? [...siteDefaults().urlJudges]
              : []
        },
        security: {
          ...this.configService.preferenceConfigToBeSentToUser.security,
          registrationMode: await this.registrationSettings.getRegistrationMode()
        }
      },
      serverVersion: {
        hash: appGitRepoInfo.abbreviatedSha,
        date: appGitRepoInfo.committerDate
      },
      judgeArchitectures: this.judgeClientService
        ? await this.judgeClientService.getFleetArchitectures()
        : [...C_ARCHITECTURES]
    };

    if (user) {
      result.userMeta = await this.userService.getUserMeta(user, user);
      result.joinedGroupsCount = await this.groupService.getUserJoinedGroupsCount(user);
      result.userPrivileges = grants;
      result.userPreference = await this.userService.getUserPreference(user);
      if (!request.token && req?.session?.viaCookie) result.sessionMarker = sessionMarker(req.session.sessionId);
    }

    if (request.jsonp) {
      response.type("application/javascript");
      return `(window.getSessionInfoCallback || (function (sessionInfo) { window.sessionInfo = sessionInfo; }))(${JSON.stringify(
        result
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      )});` as any;
    }
    return result;
  }

  @ProofOfWork(ProofOfWorkAction.Login)
  @Post("login")
  @ApiBearerAuth()
  @ApiOperation({
    summary: "Login with given credentials.",
    description: "Return session token if success."
  })
  async login(
    @Req() req: RequestWithSession,
    @CurrentUser() currentUser: UserEntity,
    @Body() request: LoginRequestDto
  ): Promise<LoginResponseDto> {
    if (currentUser)
      return {
        error: LoginResponseError.ALREADY_LOGGEDIN
      };

    const checkNonMigratedUserPassword = async (
      userMigrationInfo: UserMigrationInfoEntity
    ): Promise<LoginResponseDto> => {
      if (!(await this.userMigrationService.checkOldPassword(userMigrationInfo, request.password))) {
        await this.auditService.log(userMigrationInfo.userId, "auth.login_failed.wrong_password");

        return { error: LoginResponseError.WRONG_PASSWORD };
      }

      return { error: LoginResponseError.USER_NOT_MIGRATED, username: userMigrationInfo.oldUsername };
    };

    const user = request.username
      ? await this.userService.findUserByUsername(request.username)
      : await this.userService.findUserByEmail(request.email);
    if (!user) {
      const applicationStatus = await this.registrationReviews.checkApplicationPassword(
        request.username,
        request.email,
        request.password
      );
      if (applicationStatus === RegistrationReviewStatus.Pending)
        return { error: LoginResponseError.REGISTRATION_PENDING };
      if (applicationStatus === RegistrationReviewStatus.Rejected)
        return { error: LoginResponseError.REGISTRATION_REJECTED };
      if (request.username) {
        // The username may be a non-migrated old user
        const userMigrationInfo = await this.userMigrationService.findUserMigrationInfoByOldUsername(request.username);
        if (userMigrationInfo) return await checkNonMigratedUserPassword(userMigrationInfo);
      }

      return {
        error: LoginResponseError.NO_SUCH_USER
      };
    }

    const userAuth = await this.authService.findUserAuthByUserId(user.id);

    if (!this.authService.checkUserMigrated(userAuth))
      return await checkNonMigratedUserPassword(await this.userMigrationService.findUserMigrationInfoByUserId(user.id));

    if (!(await this.authService.checkPassword(userAuth, request.password))) {
      await this.auditService.log(user.id, "auth.login_failed.wrong_password");

      return {
        error: LoginResponseError.WRONG_PASSWORD
      };
    }

    const registrationStatus = await this.registrationReviews.status(user);
    if (registrationStatus === RegistrationReviewStatus.Pending)
      return { error: LoginResponseError.REGISTRATION_PENDING };
    if (registrationStatus === RegistrationReviewStatus.Rejected)
      return { error: LoginResponseError.REGISTRATION_REJECTED };

    if (await this.twoFactorService.isEnabled(user.id)) {
      await this.auditService.log(user.id, "auth.login_two_factor_challenge");
      return {
        username: user.username,
        twoFactorChallenge: await this.twoFactorService.createChallenge(user.id, req.headers.origin)
      };
    }

    await this.auditService.log(user.id, "auth.login");

    return {
      token: await this.authSessionService.issueSession(user, req),
      username: user.username
    };
  }

  @Post("logout")
  @ApiBearerAuth()
  @ApiOperation({
    summary: "Logout the current session."
  })
  async logout(@Req() req: RequestWithSession): Promise<LogoutResponseDto> {
    // This route must accept logout even when the normal session lookup is unavailable.
    const key = bearerSessionKey(req) || (cookieSessionAllowed(req) ? cookieSessionKey(req) : null);
    this.authSessionService.forgetSessionCookie(req);
    const { outcome, userId } = await this.authSessionService.endSession(key);
    if (userId && outcome !== "not_signed_in")
      await requestContext.run(req, () =>
        this.auditService
          .log(userId, outcome === "pending" ? "auth.logout.pending" : "auth.logout")
          .catch(() => logger.warn(`Session audit store unavailable for ${outcome} logout of user ${userId}`))
      );
    return outcome === "pending" ? { outcome, error: "SESSION_REVOCATION_PENDING" } : { outcome };
  }

  @Post("moveSessionToCookie")
  @ApiBearerAuth()
  @ApiOperation({
    summary: "Keep the current session in the session cookie from now on.",
    description:
      "For pages that signed in before sessions were kept in cookies: a page of the API's own origin sends its " +
      "session token in the Authorization header and `X-Session-Mode: cookie`, and gets the session's marker to keep " +
      "instead of the token. Nothing changes for other clients, or when the site doesn't keep sessions in cookies."
  })
  async moveSessionToCookie(
    @CurrentUser() currentUser: UserEntity,
    @Req() req: RequestWithSession
  ): Promise<MoveSessionToCookieResponseDto> {
    const sessionKey = req.session?.sessionKey;
    if (!currentUser || !sessionKey || req.session.viaCookie) return {};
    const kept = this.authSessionService.deliverSession(req, sessionKey);
    return kept === sessionKey ? {} : { token: kept };
  }

  @Get("checkAvailability")
  @ApiBearerAuth()
  @ApiOperation({
    summary: "Check is a username or email is available."
  })
  async checkAvailability(@Query() request: CheckAvailabilityRequestDto): Promise<CheckAvailabilityResponseDto> {
    const result: CheckAvailabilityResponseDto = {};
    if (request.username != null) {
      result.usernameAvailable = await this.userService.checkUsernameAvailability(request.username);
    }

    if (request.email != null) {
      result.emailAvailable = await this.userService.checkEmailAvailability(request.email);
    }

    return result;
  }

  @ProofOfWork(ProofOfWorkAction.SendEmailVerificationCode)
  @Post("sendEmailVerificationCode")
  @ApiBearerAuth()
  @ApiOperation({
    summary: "Send email verification code for registering or changing email"
  })
  async sendEmailVerificationCode(
    @CurrentUser() currentUser: UserEntity,
    @Body() request: SendEmailVerificationCodeRequestDto
  ): Promise<SendEmailVerificationCodeResponseDto> {
    // Codes to change an address or reset a password work only for the account they were sent for.
    let codeUserId: number = null;
    if (request.type === EmailVerificationCodeType.Register) {
      if ((await this.registrationSettings.getRegistrationMode()) === "closed")
        return { error: SendEmailVerificationCodeResponseError.REGISTRATION_CLOSED };
      if (currentUser)
        return {
          error: SendEmailVerificationCodeResponseError.ALREADY_LOGGEDIN
        };

      if (!(await this.userService.checkEmailAvailability(request.email)))
        return {
          error: SendEmailVerificationCodeResponseError.DUPLICATE_EMAIL
        };
    } else if (request.type === EmailVerificationCodeType.ChangeEmail) {
      if (!currentUser)
        return {
          error: SendEmailVerificationCodeResponseError.PERMISSION_DENIED
        };
      codeUserId = currentUser.id;

      if (!(await this.userService.checkEmailAvailability(request.email)))
        return {
          error: SendEmailVerificationCodeResponseError.DUPLICATE_EMAIL
        };

      // No need to check old email === new email
    } else if (request.type === EmailVerificationCodeType.ResetPassword) {
      if (currentUser)
        return {
          error: SendEmailVerificationCodeResponseError.ALREADY_LOGGEDIN
        };

      const user = await this.userService.findUserByEmail(request.email);
      if (!user) {
        const applicationStatus = await this.registrationReviews.applicationStatusByEmail(request.email);
        if (applicationStatus === RegistrationReviewStatus.Pending)
          return { error: SendEmailVerificationCodeResponseError.REGISTRATION_PENDING };
        if (applicationStatus === RegistrationReviewStatus.Rejected)
          return { error: SendEmailVerificationCodeResponseError.REGISTRATION_REJECTED };
        return { error: SendEmailVerificationCodeResponseError.NO_SUCH_USER };
      }
      codeUserId = user.id;

      // Audit logging
      await this.auditService.log(user.id, "auth.request_reset_password");
    }

    if (!this.configService.config.preference.security.requireEmailVerification)
      return {
        error: SendEmailVerificationCodeResponseError.FAILED_TO_SEND,
        errorMessage: "Email verification code disabled."
      };

    const code = await this.authEmailVerificationCodeService.generate(request.type, request.email, codeUserId);
    if (!code)
      return {
        error: SendEmailVerificationCodeResponseError.RATE_LIMITED
      };

    const sendMailErrorMessage = await this.mailService.sendMail(
      {
        [EmailVerificationCodeType.Register]: MailTemplate.RegisterVerificationCode,
        [EmailVerificationCodeType.ChangeEmail]: MailTemplate.ChangeEmailVerificationCode,
        [EmailVerificationCodeType.ResetPassword]: MailTemplate.ResetPasswordVerificationCode
      }[request.type],
      request.locale,
      {
        code
      },
      request.email
    );

    if (sendMailErrorMessage)
      return {
        error: SendEmailVerificationCodeResponseError.FAILED_TO_SEND,
        errorMessage: sendMailErrorMessage
      };

    return {};
  }

  @ProofOfWork(ProofOfWorkAction.Register)
  @Post("register")
  @ApiBearerAuth()
  @ApiOperation({
    summary: "Register an account or submit a private application.",
    description: "Open registration returns a session; approval mode creates no user until approved."
  })
  async register(
    @Req() req: RequestWithSession,
    @CurrentUser() currentUser: UserEntity,
    @Body() request: RegisterRequestDto
  ): Promise<RegisterResponseDto> {
    if (currentUser)
      return {
        error: RegisterResponseError.ALREADY_LOGGEDIN
      };

    const [error, user] = await this.authService.register(
      request.username,
      request.email,
      request.emailVerificationCode,
      request.password
    );

    if (error)
      return {
        error
      };

    // An application has no user ID or session. Its creation timestamp is kept
    // privately with the application; administrator decisions have audit records.
    if (!user) return { registrationStatus: "pending" };
    await this.auditService.log(user.id, "auth.register", { username: request.username, email: request.email });
    return {
      registrationStatus: "approved",
      token: await this.authSessionService.issueSession(user, req)
    };
  }

  @Post("listRegistrationReviews")
  @ApiBearerAuth()
  @ApiOperation({ summary: "List registration applications (ManageRegistrationReviews permission required)." })
  async listRegistrationReviews(
    @CurrentUser() user: UserEntity,
    @Body() request: ListRegistrationReviewsRequestDto
  ): Promise<ListRegistrationReviewsResponseDto> {
    return await this.registrationReviews.list(user, request);
  }

  @Post("reviewRegistration")
  @ApiBearerAuth()
  @ApiOperation({
    summary:
      "Approve a pending/rejected application or reject a pending application (ManageRegistrationReviews required)."
  })
  async reviewRegistration(
    @CurrentUser() user: UserEntity,
    @Body() request: ReviewRegistrationRequestDto,
    @Req() req: RequestWithSession
  ): Promise<ReviewRegistrationResponseDto> {
    return await this.registrationReviews.review(user, request, req.ip);
  }

  @ProofOfWork(ProofOfWorkAction.ResetPassword)
  @Post("resetPassword")
  @ApiBearerAuth()
  @ApiOperation({
    summary: "Reset a user's password with email verification code and then login."
  })
  async resetPassword(
    @Req() req: RequestWithSession,
    @CurrentUser() currentUser: UserEntity,
    @Body() request: ResetPasswordRequestDto
  ): Promise<ResetPasswordResponseDto> {
    if (currentUser)
      return {
        error: ResetPasswordResponseError.ALREADY_LOGGEDIN
      };

    const user = await this.userService.findUserByEmail(request.email);
    if (!user) {
      const applicationStatus = await this.registrationReviews.applicationStatusByEmail(request.email);
      if (applicationStatus === RegistrationReviewStatus.Pending)
        return { error: ResetPasswordResponseError.REGISTRATION_PENDING };
      if (applicationStatus === RegistrationReviewStatus.Rejected)
        return { error: ResetPasswordResponseError.REGISTRATION_REJECTED };
      return { error: ResetPasswordResponseError.NO_SUCH_USER };
    }

    const userAuth = await this.authService.findUserAuthByUserId(user.id);

    // Delay for security
    await delay(DELAY_FOR_SECURITY);
    // The code is used up here: another request with it, even at the same time, fails. If the password change below
    // fails, the user requests a new code.
    if (
      (await this.authEmailVerificationCodeService.consume(
        EmailVerificationCodeType.ResetPassword,
        request.email,
        request.emailVerificationCode,
        user.id
      )) !== "used"
    ) {
      await this.auditService.log(user.id, "auth.reset_password_failed.wrong_code");
      return {
        error: ResetPasswordResponseError.INVALID_EMAIL_VERIFICATION_CODE
      };
    }

    const registrationStatus = await this.registrationReviews.status(user);
    if (registrationStatus === RegistrationReviewStatus.Pending)
      return { error: ResetPasswordResponseError.REGISTRATION_PENDING };
    if (registrationStatus === RegistrationReviewStatus.Rejected)
      return { error: ResetPasswordResponseError.REGISTRATION_REJECTED };

    if (this.authService.checkUserMigrated(userAuth))
      await this.authService.changePassword(userAuth, request.newPassword);
    else {
      // If the user has NOT been migrated, change its "password in old system"
      const userMigrationInfo = await this.userMigrationService.findUserMigrationInfoByUserId(user.id);
      await this.userMigrationService.changeOldPassword(userMigrationInfo, request.newPassword);
    }
    // Second-factor checks started with the old password can no longer finish.
    await this.twoFactorService.endPendingChallenges(user.id);

    // Revoke ALL previous sessions
    await this.authSessionService.revokeAllSessionsExcept(user.id, null);

    await this.auditService.log(user.id, "auth.reset_password");

    // An email reset replaces the password, not the second factor.
    if (await this.twoFactorService.isEnabled(user.id))
      return { twoFactorChallenge: await this.twoFactorService.createChallenge(user.id, req.headers.origin) };

    return {
      token: await this.authSessionService.issueSession(user, req)
    };
  }

  @Post("listUserSessions")
  @ApiBearerAuth()
  @ApiOperation({
    summary: "List a user's current logged-in sessions."
  })
  async listUserSessions(
    @Req() req: RequestWithSession,
    @CurrentUser() currentUser: UserEntity,
    @Body() request: ListUserSessionsRequestDto
  ): Promise<ListUserSessionsResponseDto> {
    if (!(
      (currentUser &&
        (request.username ? currentUser.username === request.username : currentUser.id === request.userId)) ||
      (await this.userPrivilegeService.userHasPrivilege(currentUser, UserPrivilegeType.ManageUser))
    ))
      return {
        error: ListUserSessionsResponseError.PERMISSION_DENIED
      };

    const userId = request.username
      ? (await this.userService.findUserByUsername(request.username))?.id
      : request.userId;

    const sessions = await this.authSessionService.listUserSessions(userId);

    return {
      sessions: sessions.map(sessionInfo => ({
        ...sessionInfo,
        loginIpLocation: this.authIpLocationService.query(sessionInfo.loginIp)
      })),
      currentSessionId: userId === currentUser.id ? req.session.sessionId : null
    };
  }

  @Post("revokeUserSession")
  @ApiBearerAuth()
  @ApiOperation({
    summary: "Revoke a user's one session or sessions."
  })
  async revokeUserSession(
    @Req() req: RequestWithSession,
    @CurrentUser() currentUser: UserEntity,
    @Body() request: RevokeUserSessionRequestDto
  ): Promise<RevokeUserSessionResponseDto> {
    if (!(
      (currentUser && currentUser.id === request.userId) ||
      (await this.userPrivilegeService.userHasPrivilege(currentUser, UserPrivilegeType.ManageUser))
    ))
      return {
        error: RevokeUserSessionResponseError.PERMISSION_DENIED
      };

    const user = request.userId === currentUser.id ? currentUser : await this.userService.findUserById(request.userId);
    if (!user)
      return {
        error: RevokeUserSessionResponseError.NO_SUCH_USER
      };

    if (request.sessionId) {
      await this.authSessionService.revokeSession(request.userId, request.sessionId);

      if (request.userId === currentUser.id) await this.auditService.log("auth.session.revoke");
      else await this.auditService.log("auth.session.revoke_others", AuditLogObjectType.User, request.userId);
    } else {
      if (request.userId === currentUser.id) {
        await this.authSessionService.revokeAllSessionsExcept(request.userId, req.session.sessionId);
        await this.auditService.log("auth.session.revoke_all_except_current");
      } else {
        await this.authSessionService.revokeAllSessionsExcept(request.userId, null);
        await this.auditService.log("auth.session.revoke_others_all", AuditLogObjectType.User, request.userId);
      }
    }

    return {};
  }
}
