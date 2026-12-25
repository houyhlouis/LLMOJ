import { Controller, Post, Body, BadRequestException, ForbiddenException } from "@nestjs/common";
import { ApiOperation, ApiBearerAuth, ApiTags } from "@nestjs/swagger";

import { SubmissionStatus } from "@libreoj/judge-protocol";

import { ProblemArchivePlanService } from "./problem-archive-plan.service";
import {
  ApplyTestDataZipDto,
  InspectTestDataZipDto,
  TestDataZipPlanDto,
  ValidateJudgeDataDto
} from "./dto/judge-data-plan.dto";
import { ProblemArchiveService } from "./problem-archive.service";
import { ImportTestDataZipRequestDto, ImportTestDataZipResponseDto } from "./dto/import-test-data-zip.dto";

import { ProblemFileType } from "./problem-file.entity";

import { ProblemEntity } from "./problem.entity";

import { ProblemLifecycleService } from "./problem-lifecycle.service";
import { ProblemService } from "./problem.service";
import { ProblemAccessService, ProblemPermissionType, ProblemPermissionLevel } from "./problem-access.service";
import { ProblemFileService } from "./problem-file.service";
import { ProblemTagService } from "./problem-tag.service";
import { ProblemLockService } from "./problem-lock.service";
import { ProblemDataVersionService } from "./problem-data-version.service";
import { TestDataRetentionService } from "./test-data-retention.service";

import {
  CreateProblemRequestDto,
  CreateProblemResponseDto,
  CreateProblemResponseError,
  UpdateProblemStatementResponseDto,
  UpdateProblemStatementRequestDto,
  UpdateProblemStatementResponseError,
  GetProblemRequestDto,
  GetProblemResponseDto,
  GetProblemResponseError,
  SetProblemPermissionsRequestDto,
  SetProblemPermissionsResponseDto,
  SetProblemPermissionsResponseError,
  SetProblemDisplayIdRequestDto,
  SetProblemDisplayIdResponseDto,
  SetProblemDisplayIdResponseError,
  SetProblemPublicRequestDto,
  SetProblemPublicResponseDto,
  SetProblemPublicResponseError,
  QueryProblemSetRequestDto,
  QueryProblemSetResponseDto,
  QueryProblemSetResponseError,
  AddProblemFileRequestDto,
  AddProblemFileResponseDto,
  AddProblemFileResponseError,
  RemoveProblemFilesRequestDto,
  RemoveProblemFilesResponseDto,
  RemoveProblemFilesResponseError,
  DownloadProblemFilesRequestDto,
  DownloadProblemStatementRequestDto,
  DownloadProblemStatementResponseDto,
  DownloadProblemStatementResponseError,
  DownloadProblemFilesResponseDto,
  DownloadProblemFilesResponseError,
  RenameProblemFileRequestDto,
  RenameProblemFileResponseDto,
  RenameProblemFileResponseError,
  UpdateProblemJudgeInfoRequestDto,
  UpdateProblemJudgeInfoResponseDto,
  UpdateProblemJudgeInfoResponseError,
  CreateProblemTagRequestDto,
  CreateProblemTagResponseDto,
  CreateProblemTagResponseError,
  UpdateProblemTagRequestDto,
  UpdateProblemTagResponseDto,
  UpdateProblemTagResponseError,
  DeleteProblemTagRequestDto,
  DeleteProblemTagResponseDto,
  DeleteProblemTagResponseError,
  GetAllProblemTagsRequestDto,
  GetAllProblemTagsResponseDto,
  GetProblemTagDetailRequestDto,
  GetProblemTagDetailResponseDto,
  GetProblemTagDetailResponseError,
  GetAllProblemTagsOfAllLocalesResponseDto,
  GetAllProblemTagsOfAllLocalesResponseError,
  DeleteProblemRequestDto,
  DeleteProblemResponseDto,
  ChangeProblemTypeRequestDto,
  ChangeProblemTypeResponseDto,
  SetTestDataKeptRequestDto,
  SetTestDataKeptResponseDto,
  SetTestDataKeptResponseError,
  ChangeProblemTypeResponseError
} from "./dto";

import { ProofOfWork } from "../proof-of-work/proof-of-work.decorator";
import { ProofOfWorkAction } from "../proof-of-work/proof-of-work-action.enum";

import { ConfigService } from "../config/config.service";
import { UserService } from "../user/user.service";
import { GroupService } from "../group/group.service";
import { MinioSignFor, FileService } from "../file/file.service";
import { CurrentUser } from "../common/user.decorator";
import { UserEntity } from "../user/user.entity";
import { GroupEntity } from "../group/group.entity";
import { UserPrivilegeService, UserPrivilegeType } from "../user/user-privilege.service";
import { Locale } from "../common/locale.type";
import { SubmissionService } from "../submission/submission.service";
import { AuditLogObjectType, AuditService } from "../audit/audit.service";
import { DiscussionService } from "../discussion/discussion.service";
import { DiscussionType } from "../discussion/discussion-type.enum";
import { buildStatement, statementLabels } from "../statement-export/statement";
import { statementMarkdown } from "../statement-export/statement-markdown";
import { safeFileName } from "../statement-export/export-names";

@ApiTags("Problem")
@Controller("problem")
export class ProblemController {
  constructor(
    private readonly configService: ConfigService,
    private readonly problemService: ProblemService,
    private readonly problemAccess: ProblemAccessService,
    private readonly problemFiles: ProblemFileService,
    private readonly problemTags: ProblemTagService,
    private readonly problemLocks: ProblemLockService,
    private readonly problemArchiveService: ProblemArchiveService,
    private readonly userService: UserService,
    private readonly userPrivilegeService: UserPrivilegeService,
    private readonly groupService: GroupService,
    private readonly fileService: FileService,
    private readonly submissionService: SubmissionService,
    private readonly auditService: AuditService,
    private readonly discussionService: DiscussionService,
    private readonly problemDataVersions: ProblemDataVersionService,
    private readonly testDataRetention: TestDataRetentionService,
    private readonly archivePlans: ProblemArchivePlanService,
    private readonly lifecycle: ProblemLifecycleService
  ) {}

  @Post("queryProblemSet")
  @ApiBearerAuth()
  @ApiOperation({
    summary: "Query problems in problem set"
  })
  async queryProblemSet(
    @CurrentUser() currentUser: UserEntity,
    @Body() request: QueryProblemSetRequestDto
  ): Promise<QueryProblemSetResponseDto> {
    if (request.difficultyMin != null && request.difficultyMax != null && request.difficultyMin > request.difficultyMax)
      throw new BadRequestException("Minimum difficulty exceeds maximum difficulty");
    if (request.takeCount > this.configService.config.queryLimit.problemSet)
      return {
        error: QueryProblemSetResponseError.TAKE_TOO_MANY
      };

    const hasPrivilege = await this.userPrivilegeService.permissionDecision(
      currentUser,
      UserPrivilegeType.ViewHiddenProblem,
      await this.userPrivilegeService.userHasPrivilege(currentUser, UserPrivilegeType.ManageProblem)
    );

    // A non-privileged user could query problems owned by ieself, even use the "nonpublic" filter
    // This will NOT be reported as true in "permissions"
    if (
      (request.ownerId || request.nonpublic || request.archived) &&
      !hasPrivilege &&
      (!currentUser || currentUser.id !== request.ownerId)
    )
      return {
        error: QueryProblemSetResponseError.PERMISSION_DENIED
      };

    const filterTags = !request.tagIds
      ? null
      : (await this.problemTags.findProblemTagsByExistingIds(request.tagIds)).filter(tag => tag);
    const filterOwner = !request.ownerId ? null : await this.userService.findUserById(request.ownerId);
    const [problems, count] = await this.problemService.queryProblemsAndCount(
      currentUser,
      hasPrivilege,
      request.keyword,
      filterTags ? filterTags.map(tag => tag.id) : [],
      filterOwner ? filterOwner.id : null,
      request.nonpublic,
      request.skipCount,
      request.takeCount,
      request.difficultyMin,
      request.difficultyMax,
      request.archived ?? false
    );

    if (request.keyword && request.keywordMatchesId) {
      const safeParseInteger = (str: string) => (Number.isSafeInteger(Number(str)) ? Number(str) : 0);
      const matchId =
        request.keyword.substr(0, 1).toUpperCase() === "P" ? safeParseInteger(request.keyword.slice(1)) || 0 : 0;
      const matchDisplayId = safeParseInteger(request.keyword) || 0;
      if (!problems.some(problem => problem.id === matchId || problem.displayId === matchDisplayId)) {
        const problem = matchId
          ? await this.problemService.findProblemById(matchId)
          : matchDisplayId
            ? await this.problemService.findProblemByDisplayId(matchDisplayId)
            : null;
        if (
          problem &&
          !!problem.isArchived === !!request.archived &&
          (!request.archived || !request.ownerId || problem.ownerId === request.ownerId) &&
          (request.difficultyMin == null ||
            (problem.difficulty != null && problem.difficulty >= request.difficultyMin)) &&
          (request.difficultyMax == null ||
            (problem.difficulty != null && problem.difficulty <= request.difficultyMax)) &&
          (await this.problemAccess.userHasPermission(currentUser, problem, ProblemPermissionType.View, hasPrivilege))
        ) {
          problems.unshift(problem);
          if (problems.length > request.takeCount) problems.pop();
        }
      }
    }

    const [acceptedSubmissions, nonAcceptedSubmissions] = await Promise.all([
      !request.titleOnly &&
        currentUser &&
        this.submissionService.getUserLatestSubmissionByProblems(currentUser, problems, true),
      !request.titleOnly &&
        currentUser &&
        this.submissionService.getUserLatestSubmissionByProblems(currentUser, problems)
    ]);

    // Titles, tags and their names are read for the whole page at once
    const titleLocales = problems.map(problem =>
      problem.locales.includes(request.locale) ? request.locale : problem.locales[0]
    );
    const [titles, problemTags] = await Promise.all([
      this.problemService.getProblemLocalizedTitles(problems, titleLocales),
      !request.titleOnly && this.problemTags.getProblemTagsByProblems(problems)
    ]);
    const tagList = problemTags
      ? [...new Map([...problemTags.values()].flat().map(tag => [tag.id, tag])).values()]
      : [];
    const localizedTags = new Map(
      (await this.problemTags.getProblemTagsLocalized(tagList, request.locale)).map(tag => [tag.id, tag])
    );

    return {
      count,
      result: await Promise.all(
        problems.map(async (problem, index) => ({
          meta: await this.problemService.getProblemMeta(problem, true),
          title: titles[index],
          tags: !request.titleOnly && problemTags.get(problem.id).map(tag => localizedTags.get(tag.id)),
          resultLocale: titleLocales[index],
          submission:
            !request.titleOnly &&
            currentUser &&
            (acceptedSubmissions.get(problem.id) || nonAcceptedSubmissions.get(problem.id))
        }))
      ),
      permissions: !request.titleOnly && {
        createProblem: await this.problemAccess.userHasCreateProblemPermission(currentUser),
        manageTags: await this.userPrivilegeService.permissionDecision(
          currentUser,
          UserPrivilegeType.ManageProblemTags,
          await this.userPrivilegeService.userHasPrivilege(currentUser, UserPrivilegeType.ManageProblem)
        ),
        filterByOwner: hasPrivilege,
        filterNonpublic: hasPrivilege,
        filterArchived: hasPrivilege
      },
      filterTags:
        !request.titleOnly &&
        filterTags &&
        filterTags.length &&
        (await Promise.all(
          filterTags.map(problemTag => this.problemTags.getProblemTagLocalized(problemTag, request.locale))
        )),
      filterOwner: !request.titleOnly && filterOwner && (await this.userService.getUserMeta(filterOwner, currentUser))
    };
  }

  @ProofOfWork(ProofOfWorkAction.CreateProblem)
  @Post("createProblem")
  @ApiBearerAuth()
  @ApiOperation({
    summary: "Create a problem with given statement and default judge info."
  })
  async createProblem(
    @CurrentUser() currentUser: UserEntity,
    @Body() request: CreateProblemRequestDto
  ): Promise<CreateProblemResponseDto> {
    if (!(await this.problemAccess.userHasCreateProblemPermission(currentUser)))
      return {
        error: CreateProblemResponseError.PERMISSION_DENIED
      };

    const problemTags = await this.problemTags.findProblemTagsByExistingIds(request.statement.problemTagIds);
    if (problemTags.some(problemTag => problemTag == null))
      return {
        error: CreateProblemResponseError.NO_SUCH_PROBLEM_TAG
      };

    const problem = await this.problemService.createProblem(currentUser, request.type, request.statement, problemTags);
    if (!problem)
      return {
        error: CreateProblemResponseError.FAILED
      };

    await this.auditService.log("problem.create", AuditLogObjectType.Problem, problem.id, {
      type: request.type,
      statement: request.statement
    });

    return {
      id: problem.id
    };
  }

  @Post("updateStatement")
  @ApiBearerAuth()
  @ApiOperation({
    summary: "Update a problem's statement."
  })
  async updateStatement(
    @CurrentUser() currentUser: UserEntity,
    @Body() request: UpdateProblemStatementRequestDto
  ): Promise<UpdateProblemStatementResponseDto> {
    const problem = await this.problemService.findProblemById(request.problemId);
    if (!problem)
      return {
        error: UpdateProblemStatementResponseError.NO_SUCH_PROBLEM
      };

    if (!(await this.problemAccess.userHasPermission(currentUser, problem, ProblemPermissionType.Modify)))
      return {
        error: UpdateProblemStatementResponseError.PERMISSION_DENIED
      };

    const problemTags = await this.problemTags.findProblemTagsByExistingIds(request.problemTagIds);
    if (problemTags.some(problemTag => problemTag == null))
      return {
        error: UpdateProblemStatementResponseError.NO_SUCH_PROBLEM_TAG
      };

    // For audit logging
    const oldStatement = {
      localizedContents: await this.problemService.getProblemAllLocalizedContents(problem),
      problemTagIds: await this.problemTags.getProblemTagIdsByProblem(problem),
      samples: await this.problemService.getProblemSamples(problem)
    };

    const success = await this.problemService.updateProblemStatement(
      problem,
      request,
      problemTags,
      async (manager, currentProblem) => {
        if (
          !(await this.problemAccess.userHasPermission(
            currentUser,
            currentProblem,
            ProblemPermissionType.Modify,
            undefined,
            manager
          ))
        )
          throw new ForbiddenException();
      }
    );

    if (!success)
      return {
        error: UpdateProblemStatementResponseError.FAILED
      };

    await this.auditService.log("problem.update_statement", AuditLogObjectType.Problem, problem.id, {
      oldStatement,
      newStatement: {
        localizedContents: request.localizedContents,
        problemTagIds: request.problemTagIds,
        samples: request.samples
      }
    });

    return {};
  }

  @Post("getProblem")
  @ApiBearerAuth()
  @ApiOperation({
    summary: "Get any parts of a problem.",
    description:
      "Get a problem's meta and any parts of its owner, localized contents of given locale, localized contents of all locales, samples, testdata, additional files, permissions of current user, permission for users and groups and judge info. If localized contents of given locale are request but not found, they are fallbacked to default (first) locale if none for given locale."
  })
  async getProblem(
    @CurrentUser() currentUser: UserEntity,
    @Body() request: GetProblemRequestDto
  ): Promise<GetProblemResponseDto> {
    let problem: ProblemEntity;
    if (request.id) problem = await this.problemService.findProblemById(request.id);
    else if (request.displayId) problem = await this.problemService.findProblemByDisplayId(request.displayId);

    if (!problem)
      return {
        error: GetProblemResponseError.NO_SUCH_PROBLEM
      };

    if (!(await this.problemAccess.userHasPermission(currentUser, problem, ProblemPermissionType.View)))
      return {
        error: GetProblemResponseError.PERMISSION_DENIED
      };

    const result: GetProblemResponseDto = {
      meta: await this.problemService.getProblemMeta(problem, request.statistics)
    };

    const promises: Promise<unknown>[] = [];

    if (request.owner) {
      promises.push(
        this.userService
          .findUserById(problem.ownerId)
          .then(owner => this.userService.getUserMeta(owner, currentUser))
          .then(owner => (result.owner = owner))
      );
    }

    if (request.localizedContentsOfLocale != null) {
      const resultLocale = problem.locales.includes(request.localizedContentsOfLocale)
        ? request.localizedContentsOfLocale
        : problem.locales[0];

      result.localizedContentsOfLocale = {
        locale: resultLocale,
        title: null,
        contentSections: null
      };

      promises.push(
        this.problemService
          .getProblemLocalizedTitle(problem, resultLocale)
          .then(title => (result.localizedContentsOfLocale.title = title))
      );
      if (!request.localizedContentsTitleOnly) {
        promises.push(
          this.problemService
            .getProblemLocalizedContent(problem, resultLocale)
            .then(contentSections => (result.localizedContentsOfLocale.contentSections = contentSections))
        );
      }
    }

    if (request.localizedContentsOfAllLocales) {
      promises.push(
        this.problemService
          .getProblemAllLocalizedContents(problem)
          .then(localizedContentsOfAllLocales => (result.localizedContentsOfAllLocales = localizedContentsOfAllLocales))
      );
    }

    if (request.tagsOfLocale) {
      promises.push(
        this.problemTags
          .getProblemTagsByProblem(problem)
          .then(problemTags =>
            Promise.all(
              problemTags.map(problemTag => this.problemTags.getProblemTagLocalized(problemTag, request.tagsOfLocale))
            )
          )
          .then(tagsOfLocale => (result.tagsOfLocale = tagsOfLocale))
      );
    }

    if (request.tagsOfAllLocales) {
      promises.push(
        this.problemTags
          .getProblemTagsByProblem(problem)
          .then(problemTags =>
            Promise.all(
              problemTags.map(async problemTag => {
                const localizedNames = await this.problemTags.getProblemTagAllLocalizedNames(problemTag);
                return {
                  id: problemTag.id,
                  color: problemTag.color,
                  localizedNames: Object.entries(localizedNames).map(([locale, name]) => ({
                    locale: locale as Locale,
                    name
                  }))
                };
              })
            )
          )
          .then(tagsOfAllLocales => (result.tagsOfAllLocales = tagsOfAllLocales))
      );
    }

    if (request.samples) {
      promises.push(this.problemService.getProblemSamples(problem).then(samples => (result.samples = samples)));
    }

    if (
      request.testData &&
      !(await this.userPrivilegeService.permissionDecision(currentUser, UserPrivilegeType.ReadProblemData, true))
    )
      return { error: GetProblemResponseError.PERMISSION_DENIED };
    if (request.judgeInfo) {
      const settings = await this.problemService.getProblemJudgeSettings(
        problem.id,
        request.judgeInfoToBePreprocessed,
        request.testData
      );
      if (!settings) return { error: GetProblemResponseError.NO_SUCH_PROBLEM };
      const { type, ...fields } = settings;
      result.meta.type = type;
      Object.assign(result, fields);
    } else if (request.testData) {
      promises.push(
        this.problemFiles
          .listProblemFiles(problem, ProblemFileType.TestData, true)
          .then(testData => (result.testData = testData))
      );
    }

    if (request.additionalFiles) {
      if (
        !(await this.userPrivilegeService.userHasPrivilege(currentUser, UserPrivilegeType.DownloadProblemAttachments))
      )
        return { error: GetProblemResponseError.PERMISSION_DENIED };
      promises.push(
        this.problemFiles
          .listProblemFiles(problem, ProblemFileType.AdditionalFile, true)
          .then(additionalFiles => (result.additionalFiles = additionalFiles))
      );
    }

    if (request.discussionCount)
      promises.push(
        this.discussionService
          .getDiscussionCountOfProblem(currentUser, problem, DiscussionType.Discussion)
          .then(discussionCount => (result.discussionCount = discussionCount)),
        this.discussionService
          .getDiscussionCountOfProblem(currentUser, problem, DiscussionType.Solution)
          .then(solutionCount => (result.solutionCount = solutionCount))
      );

    if (request.permissionOfCurrentUser) {
      promises.push(
        this.problemAccess
          .getUserPermissions(currentUser, problem)
          .then(permissions => (result.permissionOfCurrentUser = permissions))
      );
    }

    if (request.permissions) {
      promises.push(
        (async () => {
          const [userPermissions, groupPermissions] = await this.problemService.getProblemPermissions(problem);

          result.permissions = {
            userPermissions: await Promise.all(
              userPermissions.map(async ([user, permissionLevel]) => ({
                user: await this.userService.getUserMeta(user, currentUser),
                permissionLevel
              }))
            ),
            groupPermissions: await Promise.all(
              groupPermissions.map(async ([group, permissionLevel]) => ({
                group: await this.groupService.getGroupMeta(group),
                permissionLevel
              }))
            )
          };
        })()
      );
    }

    if (request.lastSubmissionAndLastAcceptedSubmission) {
      promises.push(
        (async () => {
          if (currentUser) {
            const lastSubmission = (
              await this.submissionService.getUserLatestSubmissionByProblems(currentUser, [problem], false)
            ).get(problem.id);
            const lastAcceptedSubmission =
              lastSubmission && lastSubmission.status === SubmissionStatus.Accepted
                ? lastSubmission
                : (await this.submissionService.getUserLatestSubmissionByProblems(currentUser, [problem], true)).get(
                    problem.id
                  );

            result.lastSubmission = {
              lastSubmission: lastSubmission && (await this.submissionService.getSubmissionBasicMeta(lastSubmission)),
              lastAcceptedSubmission:
                lastAcceptedSubmission && (await this.submissionService.getSubmissionBasicMeta(lastAcceptedSubmission)),
              lastSubmissionContent:
                lastSubmission && (await this.submissionService.getSubmissionDetail(lastSubmission)).content
            };
          } else result.lastSubmission = {};
        })()
      );
    }

    await Promise.all(promises);

    return result;
  }

  @Post("setProblemPermissions")
  @ApiBearerAuth()
  @ApiOperation({
    summary: "Set who and which groups have permission to read / write this problem."
  })
  async setProblemPermissions(
    @CurrentUser() currentUser: UserEntity,
    @Body() request: SetProblemPermissionsRequestDto
  ): Promise<SetProblemPermissionsResponseDto> {
    if (!currentUser) return { error: SetProblemPermissionsResponseError.PERMISSION_DENIED };

    const missing = { error: SetProblemPermissionsResponseError.NO_SUCH_PROBLEM, errorObjectId: request.problemId };
    // Unauthorized callers never take the lock
    const current = await this.problemService.findProblemById(request.problemId);
    if (!current) return missing;
    if (!(await this.problemAccess.userHasPermission(currentUser, current, ProblemPermissionType.ManagePermission)))
      return { error: SetProblemPermissionsResponseError.PERMISSION_DENIED };

    return await this.problemLocks.lockProblemById<SetProblemPermissionsResponseDto>(
      request.problemId,
      "Read",
      async problem => {
        if (!problem) return missing;
        if (!(await this.problemAccess.userHasPermission(currentUser, problem, ProblemPermissionType.ManagePermission)))
          return {
            error: SetProblemPermissionsResponseError.PERMISSION_DENIED
          };

        const users = await this.userService.findUsersByExistingIds(
          request.userPermissions.map(userPermission => userPermission.userId)
        );
        const userPermissions: [UserEntity, ProblemPermissionLevel][] = [];
        for (const i of request.userPermissions.keys()) {
          const { userId, permissionLevel } = request.userPermissions[i];
          if (!users[i])
            return {
              error: SetProblemPermissionsResponseError.NO_SUCH_USER,
              errorObjectId: userId
            };

          userPermissions.push([users[i], permissionLevel]);
        }

        const groups = await this.groupService.findGroupsByExistingIds(
          request.groupPermissions.map(groupPermission => groupPermission.groupId)
        );
        const groupPermissions: [GroupEntity, ProblemPermissionLevel][] = [];
        for (const i of request.groupPermissions.keys()) {
          const { groupId, permissionLevel } = request.groupPermissions[i];
          if (!groups[i])
            return {
              error: SetProblemPermissionsResponseError.NO_SUCH_GROUP,
              errorObjectId: groupId
            };

          groupPermissions.push([groups[i], permissionLevel]);
        }

        const oldPermissions = await this.problemService.getProblemPermissionsWithId(problem);

        if (!(await this.problemService.setProblemPermissions(problem, currentUser, userPermissions, groupPermissions)))
          return { error: SetProblemPermissionsResponseError.PERMISSION_DENIED };

        await this.auditService.log("problem.set_permissions", AuditLogObjectType.Problem, problem.id, {
          oldPermissions: {
            userPermissions: oldPermissions[0].map(([userId, permissionLevel]) => ({
              userId,
              permissionLevel
            })),
            groupPermissions: oldPermissions[1].map(([groupId, permissionLevel]) => ({
              groupId,
              permissionLevel
            }))
          },
          newPermissions: {
            userPermissions: request.userPermissions,
            groupPermissions: request.groupPermissions
          }
        });

        return {};
      }
    );
  }

  @Post("setProblemDisplayId")
  @ApiBearerAuth()
  @ApiOperation({
    summary: "Set or clear the display ID of a problem."
  })
  async setProblemDisplayId(
    @CurrentUser() currentUser: UserEntity,
    @Body() request: SetProblemDisplayIdRequestDto
  ): Promise<SetProblemDisplayIdResponseDto> {
    const problem = await this.problemService.findProblemById(request.problemId);

    if (!problem)
      return {
        error: SetProblemDisplayIdResponseError.NO_SUCH_PROBLEM
      };

    if (!(await this.problemAccess.userHasPermission(currentUser, problem, ProblemPermissionType.ManagePublicness)))
      return {
        error: SetProblemDisplayIdResponseError.PERMISSION_DENIED
      };

    if (problem.isPublic && !request.displayId) {
      return {
        error: SetProblemDisplayIdResponseError.PUBLIC_PROBLEM_MUST_HAVE_DISPLAY_ID
      };
    }

    const oldDisplayId = problem.displayId;
    if (oldDisplayId === request.displayId) return {};

    if (!(await this.problemService.setProblemDisplayId(problem, request.displayId)))
      return {
        error: SetProblemDisplayIdResponseError.DUPLICATE_DISPLAY_ID
      };

    await this.auditService.log("problem.set_display_id", AuditLogObjectType.Problem, problem.id, {
      oldDisplayId,
      newDisplayId: request.displayId
    });

    return {};
  }

  @Post("setProblemPublic")
  @ApiBearerAuth()
  @ApiOperation({
    summary: "Set if a problem is public. The problem must have display ID."
  })
  async setProblemPublic(
    @CurrentUser() currentUser: UserEntity,
    @Body() request: SetProblemPublicRequestDto
  ): Promise<SetProblemPublicResponseDto> {
    const problem = await this.problemService.findProblemById(request.problemId);

    if (!problem)
      return {
        error: SetProblemPublicResponseError.NO_SUCH_PROBLEM
      };

    if (!problem.displayId)
      return {
        error: SetProblemPublicResponseError.NO_DISPLAY_ID
      };

    if (!(await this.problemAccess.userHasPermission(currentUser, problem, ProblemPermissionType.ManagePublicness)))
      return {
        error: SetProblemPublicResponseError.PERMISSION_DENIED
      };

    if (problem.isPublic === request.isPublic) return {};

    await this.problemService.setProblemPublic(problem, request.isPublic);

    await this.auditService.log(
      request.isPublic ? "problem.set_public" : "problem.set_non_public",
      AuditLogObjectType.Problem,
      problem.id
    );

    return {};
  }

  @ProofOfWork(ProofOfWorkAction.AddProblemFile)
  @Post("importTestDataZip")
  @ApiBearerAuth()
  @ApiOperation({ summary: "Import a ZIP archive as problem test data." })
  async importTestDataZip(
    @CurrentUser() user: UserEntity,
    @Body() request: ImportTestDataZipRequestDto
  ): Promise<ImportTestDataZipResponseDto> {
    return await this.problemArchiveService.importTestDataZip(user, request);
  }

  @Post("validateJudgeData")
  @ApiBearerAuth()
  async validateJudgeData(@CurrentUser() user: UserEntity, @Body() request: ValidateJudgeDataDto) {
    return await this.archivePlans.validate(user, request);
  }

  @Post("inspectTestDataZip")
  @ApiBearerAuth()
  async inspectTestDataZip(@CurrentUser() user: UserEntity, @Body() request: InspectTestDataZipDto) {
    return await this.archivePlans.inspect(user, request);
  }

  @Post("applyTestDataZip")
  @ApiBearerAuth()
  async applyTestDataZip(@CurrentUser() user: UserEntity, @Body() request: ApplyTestDataZipDto) {
    return await this.archivePlans.apply(user, request);
  }

  @Post("discardTestDataZip")
  @ApiBearerAuth()
  async discardTestDataZip(@CurrentUser() user: UserEntity, @Body() request: TestDataZipPlanDto) {
    return await this.archivePlans.discard(user, request);
  }

  @Post("addProblemFile")
  @ApiBearerAuth()
  @ApiOperation({
    summary: "Upload or add an existing file to a problem as its testdata or additional file."
  })
  async addProblemFile(
    @CurrentUser() currentUser: UserEntity,
    @Body() request: AddProblemFileRequestDto
  ): Promise<AddProblemFileResponseDto> {
    const problem = await this.problemService.findProblemById(request.problemId);
    if (!problem)
      return {
        error: AddProblemFileResponseError.NO_SUCH_PROBLEM
      };

    const hasPrivilege = await this.userPrivilegeService.userHasPrivilege(currentUser, UserPrivilegeType.ManageProblem);

    if (!(await this.problemAccess.userHasPermission(currentUser, problem, ProblemPermissionType.Modify, hasPrivilege)))
      return {
        error: AddProblemFileResponseError.PERMISSION_DENIED
      };

    const result = await this.problemFiles.addProblemFile(
      problem,
      request.type,
      request.uploadInfo,
      request.filename,
      hasPrivilege,
      currentUser
    );
    if (typeof result === "string")
      return {
        error: result as AddProblemFileResponseError
      };
    if (result)
      return {
        signedUploadRequest: result
      };

    await this.auditService.log("problem.upload_file", AuditLogObjectType.Problem, problem.id, {
      type: request.type,
      uploadInfo: request.uploadInfo,
      filename: request.filename
    });

    return {};
  }

  @Post("removeProblemFiles")
  @ApiBearerAuth()
  @ApiOperation({
    summary: "Remove files from a problem's testdata or additional files."
  })
  async removeProblemFiles(
    @CurrentUser() currentUser: UserEntity,
    @Body() request: RemoveProblemFilesRequestDto
  ): Promise<RemoveProblemFilesResponseDto> {
    const problem = await this.problemService.findProblemById(request.problemId);
    if (!problem)
      return {
        error: RemoveProblemFilesResponseError.NO_SUCH_PROBLEM
      };

    if (!(await this.problemAccess.userHasPermission(currentUser, problem, ProblemPermissionType.Modify)))
      return {
        error: RemoveProblemFilesResponseError.PERMISSION_DENIED
      };

    await this.problemFiles.removeProblemFiles(problem, request.type, request.filenames, currentUser);

    await this.auditService.log("problem.remove_files", AuditLogObjectType.Problem, problem.id, {
      type: request.type,
      filenames: request.filenames
    });

    return {};
  }

  @Post("setTestDataKept")
  @ApiBearerAuth()
  @ApiOperation({
    summary:
      "Keep a data version's test data until released, so results judged with it can be judged again with the same " +
      "data, or let the retention policy decide again."
  })
  async setTestDataKept(
    @CurrentUser() currentUser: UserEntity,
    @Body() request: SetTestDataKeptRequestDto
  ): Promise<SetTestDataKeptResponseDto> {
    const problem = await this.problemService.findProblemById(request.problemId);
    if (!problem) return { error: SetTestDataKeptResponseError.NO_SUCH_PROBLEM };
    if (!(await this.problemAccess.userHasPermission(currentUser, problem, ProblemPermissionType.Modify)))
      return { error: SetTestDataKeptResponseError.PERMISSION_DENIED };
    const version = await this.problemDataVersions.findByNumber(problem.id, request.version);
    if (!version) return { error: SetTestDataKeptResponseError.NO_SUCH_DATA_VERSION };

    if (request.keep) {
      if (!(await this.testDataRetention.keep(version, currentUser)))
        return { error: SetTestDataKeptResponseError.TEST_DATA_DELETED };
    } else await this.testDataRetention.release(version);
    await this.auditService.log(
      request.keep ? "problem.keep_test_data" : "problem.release_test_data",
      AuditLogObjectType.Problem,
      problem.id,
      { version: version.version }
    );
    return { testData: (await this.testDataRetention.describeAvailability([version.id])).get(version.id) };
  }

  @Post("downloadProblemFiles")
  @ApiBearerAuth()
  @ApiOperation({
    summary: "Download some of a problem's testdata or additional files."
  })
  async downloadProblemFiles(
    @CurrentUser() currentUser: UserEntity,
    @Body() request: DownloadProblemFilesRequestDto
  ): Promise<DownloadProblemFilesResponseDto> {
    const problem = await this.problemService.findProblemById(request.problemId);
    if (!problem)
      return {
        error: DownloadProblemFilesResponseError.NO_SUCH_PROBLEM
      };

    if (!(await this.problemAccess.userHasPermission(currentUser, problem, ProblemPermissionType.View)))
      return {
        error: DownloadProblemFilesResponseError.PERMISSION_DENIED
      };

    const problemFiles = await this.problemFiles.listProblemFiles(problem, request.type);
    const downloadList = problemFiles.filter(
      problemFile => request.filenameList.length === 0 || request.filenameList.includes(problemFile.filename)
    );

    return {
      downloadInfo: await Promise.all(
        downloadList.map(async problemFile => ({
          filename: problemFile.filename,
          downloadUrl: await this.fileService.signDownloadLink({
            uuid: problemFile.uuid,
            downloadFilename: problemFile.filename,
            signFor: MinioSignFor.UserDownload
          })
        }))
      )
    };
  }

  @Post("downloadProblemStatement")
  @ApiBearerAuth()
  @ApiOperation({
    summary: "Download a problem's statement as Markdown.",
    description:
      "The title, limits, input and output, every statement section with its samples, and the names of the problem's additional files (with the privilege to download them), as the problem page shows them."
  })
  async downloadProblemStatement(
    @CurrentUser() currentUser: UserEntity,
    @Body() request: DownloadProblemStatementRequestDto
  ): Promise<DownloadProblemStatementResponseDto> {
    const problem = await this.problemService.findProblemById(request.problemId);
    if (!problem) return { error: DownloadProblemStatementResponseError.NO_SUCH_PROBLEM };
    if (!(await this.problemAccess.userHasPermission(currentUser, problem, ProblemPermissionType.View)))
      return { error: DownloadProblemStatementResponseError.PERMISSION_DENIED };

    const locale = problem.locales.includes(request.locale) ? request.locale : problem.locales[0];
    const files = (await this.userPrivilegeService.userHasPrivilege(
      currentUser,
      UserPrivilegeType.DownloadProblemAttachments
    ))
      ? (await this.problemFiles.listProblemFiles(problem, ProblemFileType.AdditionalFile)).map(file => file.filename)
      : [];
    const [title, sections, samples, [judgeInfo]] = await Promise.all([
      this.problemService.getProblemLocalizedTitle(problem, locale),
      this.problemService.getProblemLocalizedContent(problem, locale),
      this.problemService.getProblemSamples(problem),
      this.problemService.getProblemPreprocessedJudgeInfo(problem)
    ]);
    const statement = buildStatement({
      locale: request.locale,
      contentLocale: locale,
      label: problem.displayId ? `#${problem.displayId}` : `P${problem.id}`,
      title,
      type: problem.type,
      judgeInfo: judgeInfo as Parameters<typeof buildStatement>[0]["judgeInfo"],
      source: problem.originalProblem,
      sections,
      samples,
      files
    });
    return {
      filename: `${safeFileName(statement.title, statementLabels(request.locale).untitled)}.md`,
      markdown: statementMarkdown(statement)
    };
  }

  @Post("renameProblemFile")
  @ApiBearerAuth()
  @ApiOperation({
    summary: "Rename a file of a problem's testdata or additional files."
  })
  async renameProblemFile(
    @CurrentUser() currentUser: UserEntity,
    @Body() request: RenameProblemFileRequestDto
  ): Promise<RenameProblemFileResponseDto> {
    const problem = await this.problemService.findProblemById(request.problemId);
    if (!problem)
      return {
        error: RenameProblemFileResponseError.NO_SUCH_PROBLEM
      };

    if (!(await this.problemAccess.userHasPermission(currentUser, problem, ProblemPermissionType.Modify)))
      return {
        error: RenameProblemFileResponseError.PERMISSION_DENIED
      };

    const renamed = await this.problemFiles.renameProblemFile(
      problem,
      request.type,
      request.filename,
      request.newFilename,
      currentUser
    );
    if (renamed === "FILE_ALREADY_EXISTS") return { error: RenameProblemFileResponseError.FILE_ALREADY_EXISTS };
    if (!renamed) return { error: RenameProblemFileResponseError.NO_SUCH_FILE };

    if (request.filename !== request.newFilename)
      await this.auditService.log("problem.rename_file", AuditLogObjectType.Problem, problem.id, {
        type: request.type,
        oldFilename: request.filename,
        newFilename: request.newFilename
      });

    return {};
  }

  @Post("updateProblemJudgeInfo")
  @ApiBearerAuth()
  @ApiOperation({
    summary: "Update a problem's judge info."
  })
  async updateProblemJudgeInfo(
    @CurrentUser() currentUser: UserEntity,
    @Body() request: UpdateProblemJudgeInfoRequestDto
  ): Promise<UpdateProblemJudgeInfoResponseDto> {
    const problem = await this.problemService.findProblemById(request.problemId);
    if (!problem)
      return {
        error: UpdateProblemJudgeInfoResponseError.NO_SUCH_PROBLEM
      };

    const hasPrivilege = await this.userPrivilegeService.userHasPrivilege(currentUser, UserPrivilegeType.ManageProblem);

    if (!(await this.problemAccess.userHasPermission(currentUser, problem, ProblemPermissionType.Modify, hasPrivilege)))
      return {
        error: UpdateProblemJudgeInfoResponseError.PERMISSION_DENIED
      };

    const old = await this.problemService.getProblemJudgeInfo(problem);

    const result = await this.problemService.saveProblemJudgeInfo(
      problem,
      request.judgeInfo,
      request.submittable,
      async (manager, currentProblem) => {
        const actor =
          currentUser &&
          (await manager.findOne(UserEntity, {
            where: { id: currentUser.id },
            lock: { mode: "pessimistic_read" }
          }));
        if (!actor) throw new ForbiddenException();
        const manage = await this.userPrivilegeService.userHasPrivilege(
          actor,
          UserPrivilegeType.ManageProblem,
          manager
        );
        if (
          !(await this.problemAccess.userHasPermission(
            actor,
            currentProblem,
            ProblemPermissionType.Modify,
            manage,
            manager
          ))
        )
          throw new ForbiddenException();
        return manage;
      },
      request.expectedRevision
    );
    if (result.error) return result;

    await this.auditService.log("problem.update_judge_info", AuditLogObjectType.Problem, problem.id, {
      old,
      new: [request.judgeInfo, request.submittable]
    });

    return result;
  }

  @Post("getAllProblemTags")
  @ApiBearerAuth()
  @ApiOperation({
    summary: "Get all problem tags with the name of given locale."
  })
  async getAllProblemTags(
    @CurrentUser() currentUser: UserEntity,
    @Body() request: GetAllProblemTagsRequestDto
  ): Promise<GetAllProblemTagsResponseDto> {
    const problemTags = await this.problemTags.getAllProblemTags();
    return {
      tags: await Promise.all(
        problemTags.map(problemTag => this.problemTags.getProblemTagLocalized(problemTag, request.locale))
      )
    };
  }

  @Post("createProblemTag")
  @ApiBearerAuth()
  @ApiOperation({
    summary: "Create a new problem tag."
  })
  async createProblemTag(
    @CurrentUser() currentUser: UserEntity,
    @Body() request: CreateProblemTagRequestDto
  ): Promise<CreateProblemTagResponseDto> {
    if (
      !(await this.userPrivilegeService.permissionDecision(
        currentUser,
        UserPrivilegeType.ManageProblemTags,
        await this.userPrivilegeService.userHasPrivilege(currentUser, UserPrivilegeType.ManageProblem)
      ))
    )
      return {
        error: CreateProblemTagResponseError.PERMISSION_DENIED
      };

    const problemTag = await this.problemTags.createProblemTag(
      request.localizedNames.map(({ locale, name }) => [locale, name]),
      request.color
    );

    await this.auditService.log("problem_tag.create", AuditLogObjectType.ProblemTag, problemTag.id);

    return {
      id: problemTag.id
    };
  }

  @Post("getProblemTagDetail")
  @ApiBearerAuth()
  @ApiOperation({
    summary: "Get the meta and all localized names of a problem tag."
  })
  async getProblemTagDetail(
    @CurrentUser() currentUser: UserEntity,
    @Body() request: GetProblemTagDetailRequestDto
  ): Promise<GetProblemTagDetailResponseDto> {
    const problemTag = await this.problemTags.findProblemTagById(request.id);
    if (!problemTag)
      return {
        error: GetProblemTagDetailResponseError.NO_SUCH_PROBLEM_TAG
      };

    const localizedNames = await this.problemTags.getProblemTagAllLocalizedNames(problemTag);
    return {
      id: problemTag.id,
      color: problemTag.color,
      localizedNames: Object.entries(localizedNames).map(([locale, name]) => ({ locale: locale as Locale, name }))
    };
  }

  @Post("updateProblemTag")
  @ApiBearerAuth()
  @ApiOperation({
    summary: "Update a problem tag's localized names and color."
  })
  async updateProblemTag(
    @CurrentUser() currentUser: UserEntity,
    @Body() request: UpdateProblemTagRequestDto
  ): Promise<UpdateProblemTagResponseDto> {
    if (
      !(await this.userPrivilegeService.permissionDecision(
        currentUser,
        UserPrivilegeType.ManageProblemTags,
        await this.userPrivilegeService.userHasPrivilege(currentUser, UserPrivilegeType.ManageProblem)
      ))
    )
      return {
        error: UpdateProblemTagResponseError.PERMISSION_DENIED
      };

    const problemTag = await this.problemTags.findProblemTagById(request.id);
    if (!problemTag)
      return {
        error: UpdateProblemTagResponseError.NO_SUCH_PROBLEM_TAG
      };

    const oldLocalizedNames = await this.problemTags.getProblemTagAllLocalizedNames(problemTag);
    const oldColor = problemTag.color;

    const localizedNameTuples: [Locale, string][] = request.localizedNames.map(({ locale, name }) => [locale, name]);
    await this.problemTags.updateProblemTag(problemTag, localizedNameTuples, request.color);

    await this.auditService.log("problem_tag.update", AuditLogObjectType.ProblemTag, problemTag.id, {
      oldLocalizedNames,
      oldColor,
      newLocalizedNames: Object.fromEntries(localizedNameTuples),
      newColor: request.color
    });

    return {};
  }

  @Post("deleteProblemTag")
  @ApiBearerAuth()
  @ApiOperation({
    summary: "Delete a problem tag and remove the tag from all problems."
  })
  async deleteProblemTag(
    @CurrentUser() currentUser: UserEntity,
    @Body() request: DeleteProblemTagRequestDto
  ): Promise<DeleteProblemTagResponseDto> {
    if (
      !(await this.userPrivilegeService.permissionDecision(
        currentUser,
        UserPrivilegeType.ManageProblemTags,
        await this.userPrivilegeService.userHasPrivilege(currentUser, UserPrivilegeType.ManageProblem)
      ))
    )
      return {
        error: DeleteProblemTagResponseError.PERMISSION_DENIED
      };

    const problemTag = await this.problemTags.findProblemTagById(request.id);
    if (!problemTag)
      return {
        error: DeleteProblemTagResponseError.NO_SUCH_PROBLEM_TAG
      };

    const localizedNames = await this.problemTags.getProblemTagAllLocalizedNames(problemTag);

    await this.problemTags.deleteProblemTag(problemTag);

    await this.auditService.log("problem_tag.delete", AuditLogObjectType.ProblemTag, problemTag.id, {
      localizedNames,
      color: problemTag.color
    });

    return {};
  }

  @Post("getAllProblemTagsOfAllLocales")
  @ApiBearerAuth()
  @ApiOperation({
    summary: "Get the meta and all localized names of all problem tags."
  })
  async getAllProblemTagsOfAllLocales(
    @CurrentUser() currentUser: UserEntity
  ): Promise<GetAllProblemTagsOfAllLocalesResponseDto> {
    if (
      !(await this.userPrivilegeService.permissionDecision(
        currentUser,
        UserPrivilegeType.ManageProblemTags,
        await this.userPrivilegeService.userHasPrivilege(currentUser, UserPrivilegeType.ManageProblem)
      ))
    )
      return {
        error: GetAllProblemTagsOfAllLocalesResponseError.PERMISSION_DENIED
      };

    const problemTags = await this.problemTags.getAllProblemTags();

    return {
      tags: await Promise.all(
        problemTags.map(async problemTag => {
          const localizedNames = await this.problemTags.getProblemTagAllLocalizedNames(problemTag);
          return {
            id: problemTag.id,
            color: problemTag.color,
            localizedNames: Object.entries(localizedNames).map(([locale, name]) => ({
              locale: locale as Locale,
              name
            }))
          };
        })
      )
    };
  }

  @Post("getProblemDeletionSummary")
  @ApiBearerAuth()
  async getProblemDeletionSummary(
    @CurrentUser() currentUser: UserEntity,
    @Body() request: DeleteProblemRequestDto
  ): Promise<DeleteProblemResponseDto> {
    return await this.lifecycle.manage(currentUser, request.problemId, "summary");
  }

  @Post("archiveProblem")
  @ApiBearerAuth()
  async archiveProblem(
    @CurrentUser() currentUser: UserEntity,
    @Body() request: DeleteProblemRequestDto
  ): Promise<DeleteProblemResponseDto> {
    return await this.lifecycle.manage(currentUser, request.problemId, "archive");
  }

  @Post("restoreProblem")
  @ApiBearerAuth()
  async restoreProblem(
    @CurrentUser() currentUser: UserEntity,
    @Body() request: DeleteProblemRequestDto
  ): Promise<DeleteProblemResponseDto> {
    return await this.lifecycle.manage(currentUser, request.problemId, "restore");
  }

  @Post("deleteProblem")
  @ApiBearerAuth()
  async deleteProblem(
    @CurrentUser() currentUser: UserEntity,
    @Body() request: DeleteProblemRequestDto
  ): Promise<DeleteProblemResponseDto> {
    return await this.lifecycle.manage(currentUser, request.problemId, "delete");
  }

  @Post("changeProblemType")
  @ApiBearerAuth()
  @ApiOperation({
    summary: "Change a problem (with no submissions)'s type"
  })
  async changeProblemType(
    @CurrentUser() currentUser: UserEntity,
    @Body() request: ChangeProblemTypeRequestDto
  ): Promise<ChangeProblemTypeResponseDto> {
    const problem = await this.problemService.findProblemById(request.problemId);

    if (!problem)
      return {
        error: ChangeProblemTypeResponseError.NO_SUCH_PROBLEM
      };

    if (!(await this.problemAccess.userHasPermission(currentUser, problem, ProblemPermissionType.Delete)))
      return {
        error: ChangeProblemTypeResponseError.PERMISSION_DENIED
      };

    // Lock the problem after permission check to avoid DDoS attacks.
    return await this.problemLocks.lockProblemById<ChangeProblemTypeResponseDto>(
      request.problemId,
      "Write",
      // eslint-disable-next-line @typescript-eslint/no-shadow
      async problem => {
        if (!problem)
          return {
            error: ChangeProblemTypeResponseError.NO_SUCH_PROBLEM
          };

        const oldType = problem.type;
        const [oldJudgeInfo] = await this.problemService.getProblemJudgeInfo(problem);

        if (!(await this.problemService.changeProblemType(problem, request.type, currentUser)))
          return {
            error: ChangeProblemTypeResponseError.PROBLEM_HAS_SUBMISSION
          };

        await this.auditService.log("problem.change_type", AuditLogObjectType.Problem, problem.id, {
          oldType,
          oldJudgeInfo
        });

        return {};
      }
    );
  }
}
