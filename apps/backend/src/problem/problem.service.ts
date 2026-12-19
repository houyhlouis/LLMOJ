import { Injectable, forwardRef, Inject, BadRequestException, ConflictException } from "@nestjs/common";
import { InjectDataSource, InjectRepository } from "@nestjs/typeorm";

import { DataSource, Repository, EntityManager, Brackets } from "typeorm";

import { judgeInfoRevision, changedJudgeInfoFields } from "./problem-judge-info-revision";
import { normalizeProblemSource, problemSourceLabel } from "./problem-source";

import { ProblemJudgeInfo } from "./problem-judge-info.interface";
import { ProblemSampleData } from "./problem-sample-data.interface";
import { ProblemContentSection } from "./problem-content.interface";
import { ProblemTagMapEntity } from "./problem-tag-map.entity";
import { ProblemTagEntity } from "./problem-tag.entity";
import { ProblemFileType, ProblemFileEntity } from "./problem-file.entity";
import { ProblemSampleEntity } from "./problem-sample.entity";
import { ProblemJudgeInfoEntity } from "./problem-judge-info.entity";
import { ProblemEntity, ProblemType } from "./problem.entity";
import { ProblemAccessService, ProblemPermissionLevel } from "./problem-access.service";
import { ProblemFileService } from "./problem-file.service";
import { ProblemTagService } from "./problem-tag.service";
import { ProblemLockService } from "./problem-lock.service";
import {
  invalidatePreprocessedJudgeInfo,
  JUDGE_INFO_CACHE_SECONDS,
  preprocessedJudgeInfoCacheKey
} from "./problem-judge-info-cache";

import {
  ProblemStatementDto,
  UpdateProblemStatementRequestDto,
  ProblemLocalizedContentDto,
  ProblemMetaDto,
  UpdateProblemJudgeInfoResponseDto,
  UpdateProblemJudgeInfoResponseError
} from "./dto";

import { UserEntity } from "../user/user.entity";
import { GroupEntity } from "../group/group.entity";
import { LocalizedContentService } from "../localized-content/localized-content.service";
import { LocalizedContentEntity, LocalizedContentType } from "../localized-content/localized-content.entity";
import { Locale } from "../common/locale.type";
import { PermissionService, PermissionObjectType } from "../permission/permission.service";
import { UserService } from "../user/user.service";
import { FileService } from "../file/file.service";
import { RedisService } from "../redis/redis.service";
import { SubmissionService } from "../submission/submission.service";
import { AuditLogObjectType, AuditService } from "../audit/audit.service";
import { ProblemTypeFactoryService } from "../problem-type/problem-type-factory.service";
import { escapeLike } from "../database/database.utils";
import { teamResourceVisibilitySql } from "../team/team-access";

function assertProblemHasTitle(contents: { title?: string }[]): void {
  if (!contents.some(content => typeof content.title === "string" && content.title.trim()))
    throw new BadRequestException("A problem title is required in at least one language.");
}

/**
 * The problem catalog: finding and listing problems, creating them, their statements, samples and judge info, who
 * has explicit permissions on them, their publicness, and deleting them or changing their type. Permission rules,
 * files, tags and the problem lock have services of their own.
 */
@Injectable()
export class ProblemService {
  constructor(
    @InjectDataSource()
    private readonly connection: DataSource,
    @InjectRepository(ProblemEntity)
    private readonly problemRepository: Repository<ProblemEntity>,
    @InjectRepository(ProblemJudgeInfoEntity)
    private readonly problemJudgeInfoRepository: Repository<ProblemJudgeInfoEntity>,
    @InjectRepository(ProblemSampleEntity)
    private readonly problemSampleRepository: Repository<ProblemSampleEntity>,
    private readonly problemTypeFactoryService: ProblemTypeFactoryService,
    private readonly localizedContentService: LocalizedContentService,
    @Inject(forwardRef(() => UserService))
    private readonly userService: UserService,
    private readonly permissionService: PermissionService,
    private readonly fileService: FileService,
    @Inject(forwardRef(() => SubmissionService))
    private readonly submissionService: SubmissionService,
    private readonly redisService: RedisService,
    private readonly auditService: AuditService,
    private readonly problemAccess: ProblemAccessService,
    private readonly problemFiles: ProblemFileService,
    private readonly problemTags: ProblemTagService,
    private readonly problemLocks: ProblemLockService
  ) {
    this.auditService.registerObjectTypeQueryHandler(AuditLogObjectType.Problem, async (problemId, locale) => {
      const problem = await this.findProblemById(problemId);
      return !problem
        ? null
        : await Promise.all([
            this.getProblemMeta(problem),
            this.getProblemLocalizedTitle(problem, problem.locales.includes(locale) ? locale : problem.locales[0])
          ]);
    });
  }

  async findProblemById(id: number): Promise<ProblemEntity> {
    return await this.problemRepository.findOneBy({ id });
  }

  async findProblemsByExistingIds(problemIds: number[]): Promise<ProblemEntity[]> {
    if (problemIds.length === 0) return [];
    const uniqueIds = Array.from(new Set(problemIds));
    const records = await this.problemRepository.findByIds(uniqueIds);
    const map = Object.fromEntries(records.map(record => [record.id, record]));
    return problemIds.map(problemId => map[problemId]);
  }

  async findProblemByDisplayId(displayId: number): Promise<ProblemEntity> {
    return await this.problemRepository.findOneBy({
      displayId
    });
  }

  async getProblemMeta(problem: ProblemEntity, includeStatistics?: boolean): Promise<ProblemMetaDto> {
    const meta: ProblemMetaDto = {
      id: problem.id,
      displayId: problem.displayId,
      type: problem.type,
      publicTime: problem.publicTime,
      isPublic: problem.isPublic,
      ownerId: problem.ownerId,
      locales: problem.locales,
      difficulty: problem.difficulty,
      originalProblem: normalizeProblemSource(problem.originalProblem),
      originalProblemTitle: problem.originalProblemTitle || "",
      originalProblemLabel: problem.originalProblemTitle
        ? problemSourceLabel(problem.originalProblem, problem.originalProblemTitle)
        : undefined
    };

    if (includeStatistics) {
      meta.acceptedSubmissionCount = problem.acceptedSubmissionCount;
      meta.submissionCount = problem.submissionCount;
    }

    return meta;
  }

  /**
   * Query problem set with pagination.
   *
   * If the user has manage problem privilege, show all problems.
   * If the user has no manage problem privilege, show only public and the user owned problems.
   *
   * Sort: problems with display ID first (by displayId asc), then without display ID (by id asc).
   */
  async queryProblemsAndCount(
    currentUser: UserEntity,
    hasPrivilege: boolean,
    keyword: string,
    tagIds: number[],
    ownerId: number,
    nonpublic: boolean,
    skipCount: number,
    takeCount: number,
    difficultyMin?: number,
    difficultyMax?: number
  ): Promise<[problems: ProblemEntity[], count: number]> {
    const queryBuilder = this.problemRepository.createQueryBuilder("problem").select("problem.id", "id");
    queryBuilder.andWhere(teamResourceVisibilitySql("problem", "problem.id", currentUser));
    if (difficultyMin != null) queryBuilder.andWhere("problem.difficulty >= :difficultyMin", { difficultyMin });
    if (difficultyMax != null) queryBuilder.andWhere("problem.difficulty <= :difficultyMax", { difficultyMax });
    let groupByAdded = false;

    if (tagIds && tagIds.length > 0) {
      queryBuilder
        .innerJoin(ProblemTagMapEntity, "map", "problem.id = map.problemId")
        .andWhere("map.problemTagId IN (:...tagIds)", { tagIds })
        .groupBy("problem.id");
      groupByAdded = true;
      if (tagIds.length > 1) queryBuilder.having("COUNT(DISTINCT map.problemTagId) = :count", { count: tagIds.length });
    }

    if (keyword) {
      queryBuilder
        .innerJoin(
          LocalizedContentEntity,
          "localizedContent",
          "localizedContent.type = :type AND problem.id = localizedContent.objectId",
          { type: LocalizedContentType.ProblemTitle }
        )
        .andWhere("localizedContent.data LIKE :like", { like: `%${escapeLike(keyword)}%` });

      if (!groupByAdded) queryBuilder.groupBy("problem.id");
    }

    if (!hasPrivilege && !(currentUser && ownerId === currentUser.id)) {
      if (currentUser)
        queryBuilder.andWhere(
          new Brackets(brackets =>
            brackets.where("problem.isPublic = 1").orWhere("problem.ownerId = :ownerId", { ownerId: currentUser.id })
          )
        );
      else queryBuilder.andWhere("problem.isPublic = 1");
    } else if (nonpublic) {
      queryBuilder.andWhere("problem.isPublic = 0");
    }
    if (ownerId) {
      queryBuilder.andWhere("problem.ownerId = :ownerId", { ownerId });
    }

    // QueryBuilder.getManyAndCount() has bug with GROUP BY
    const count = Number(
      (
        await this.connection
          .createQueryBuilder()
          .select("COUNT(*)", "count")
          .from(`(${queryBuilder.getQuery()})`, "temp")
          .setParameters(queryBuilder.expressionMap.parameters)
          .getRawOne()
      ).count
    );

    queryBuilder
      .orderBy("problem.displayId IS NOT NULL", "DESC")
      .addOrderBy("problem.displayId", "ASC")
      .addOrderBy("problem.id", "ASC");
    const result = await queryBuilder.limit(takeCount).offset(skipCount).getRawMany();
    return [await this.findProblemsByExistingIds(result.map(row => row.id)), count];
  }

  async getLatestUpdatedProblems(takeCount: number): Promise<ProblemEntity[]> {
    return await this.problemRepository.find({
      where: {
        isPublic: true
      },
      order: {
        publicTime: "DESC"
      },
      take: takeCount
    });
  }

  async createProblem(
    owner: UserEntity,
    type: ProblemType,
    statement: ProblemStatementDto,
    tags: ProblemTagEntity[],
    onCreated?: (problem: ProblemEntity, manager: EntityManager) => Promise<void>,
    authorizeCommit?: (manager: EntityManager) => Promise<void>
  ): Promise<ProblemEntity> {
    assertProblemHasTitle(statement.localizedContents);
    let problem: ProblemEntity;
    await this.connection.transaction(
      authorizeCommit ? "SERIALIZABLE" : "READ COMMITTED",
      async transactionalEntityManager => {
        // The caller's authorization runs before any row is created. Serializable
        // locking reads also protect absent permission overrides until commit.
        await authorizeCommit?.(transactionalEntityManager);
        problem = new ProblemEntity();
        problem.displayId = null;
        problem.type = type;
        problem.isPublic = false;
        problem.ownerId = owner.id;
        problem.locales = statement.localizedContents.map(localizedContent => localizedContent.locale);
        problem.difficulty = statement.difficulty ?? null;
        problem.originalProblem = normalizeProblemSource(statement.originalProblem);
        problem.originalProblemTitle = "";
        problem.submissionCount = 0;
        problem.acceptedSubmissionCount = 0;
        await transactionalEntityManager.save(problem);

        const problemJudgeInfo = new ProblemJudgeInfoEntity();
        problemJudgeInfo.problemId = problem.id;
        problemJudgeInfo.judgeInfo = this.problemTypeFactoryService.type(type).getDefaultJudgeInfo();
        await transactionalEntityManager.save(problemJudgeInfo);

        const problemSample = new ProblemSampleEntity();
        problemSample.problemId = problem.id;
        problemSample.data = statement.samples;
        await transactionalEntityManager.save(problemSample);

        for (const localizedContent of statement.localizedContents) {
          // eslint-disable-next-line no-await-in-loop
          await this.localizedContentService.createOrUpdate(
            problem.id,
            LocalizedContentType.ProblemTitle,
            localizedContent.locale,
            localizedContent.title,
            transactionalEntityManager
          );
          // eslint-disable-next-line no-await-in-loop
          await this.localizedContentService.createOrUpdate(
            problem.id,
            LocalizedContentType.ProblemContent,
            localizedContent.locale,
            JSON.stringify(localizedContent.contentSections),
            transactionalEntityManager
          );
        }
        /* eslint-enable no-await-in-loop */

        await this.problemTags.setProblemTags(problem, tags, transactionalEntityManager);
        await onCreated?.(problem, transactionalEntityManager);
      }
    );

    return problem;
  }

  async updateProblemStatement(
    problem: ProblemEntity,
    request: UpdateProblemStatementRequestDto,
    tags: ProblemTagEntity[],
    authorizeCommit?: (manager: EntityManager, currentProblem: ProblemEntity) => Promise<void>
  ): Promise<boolean> {
    let previousLocales = problem.locales;
    if (request.localizedContents.every(content => content.title != null))
      assertProblemHasTitle(request.localizedContents);
    await this.connection.transaction(
      authorizeCommit ? "SERIALIZABLE" : "READ COMMITTED",
      async transactionalEntityManager => {
        // Read current metadata under the row lock: omitted fields and the source
        // title must come from the database rather than the controller's old entity.
        const currentProblem = await transactionalEntityManager.findOne(ProblemEntity, {
          where: { id: problem.id },
          lock: { mode: "pessimistic_write" }
        });
        if (!currentProblem) throw new BadRequestException("No such problem.");
        previousLocales = currentProblem.locales;
        if (authorizeCommit) {
          await transactionalEntityManager.findOne(ProblemJudgeInfoEntity, {
            where: { problemId: problem.id },
            lock: { mode: "pessimistic_write" }
          });
          await authorizeCommit(transactionalEntityManager, currentProblem);
        }
        // Omitted optional fields retain their previous value; explicit empty arrays
        // and strings clear content without requiring a complete statement.
        const previousContents = request.localizedContents.some(
          content => content.title == null || content.contentSections == null
        )
          ? await this.getProblemAllLocalizedContents(currentProblem, transactionalEntityManager)
          : [];
        request = {
          ...request,
          localizedContents: request.localizedContents.map(content => {
            const previous = previousContents.find(item => item.locale === content.locale);
            return {
              ...content,
              title: content.title ?? previous?.title ?? "",
              contentSections: content.contentSections ?? previous?.contentSections ?? []
            };
          })
        };
        assertProblemHasTitle(request.localizedContents);
        const problemSample = await transactionalEntityManager.findOneBy(ProblemSampleEntity, {
          problemId: problem.id
        });
        if (request.samples != null) problemSample.data = request.samples;
        await transactionalEntityManager.save(problemSample);

        const newLocales = request.localizedContents.map(localizedContent => localizedContent.locale);

        const deletingLocales = currentProblem.locales.filter(locale => !newLocales.includes(locale));
        for (const deletingLocale of deletingLocales) {
          // eslint-disable-next-line no-await-in-loop
          await this.localizedContentService.delete(
            problem.id,
            LocalizedContentType.ProblemTitle,
            deletingLocale,
            transactionalEntityManager
          );
          // eslint-disable-next-line no-await-in-loop
          await this.localizedContentService.delete(
            problem.id,
            LocalizedContentType.ProblemContent,
            deletingLocale,
            transactionalEntityManager
          );
        }

        const changes: Partial<ProblemEntity> = { locales: newLocales };
        if (request.difficulty !== undefined) changes.difficulty = request.difficulty;
        if (request.originalProblem !== undefined) {
          const source = normalizeProblemSource(request.originalProblem);
          if (source !== normalizeProblemSource(currentProblem.originalProblem)) changes.originalProblemTitle = "";
          changes.originalProblem = source;
        }

        for (const localizedContent of request.localizedContents) {
          // eslint-disable-next-line no-await-in-loop
          await this.localizedContentService.createOrUpdate(
            problem.id,
            LocalizedContentType.ProblemTitle,
            localizedContent.locale,
            localizedContent.title,
            transactionalEntityManager
          );
          // eslint-disable-next-line no-await-in-loop
          await this.localizedContentService.createOrUpdate(
            problem.id,
            LocalizedContentType.ProblemContent,
            localizedContent.locale,
            JSON.stringify(localizedContent.contentSections),
            transactionalEntityManager
          );
        }

        await this.problemTags.setProblemTags(currentProblem, tags, transactionalEntityManager);

        await transactionalEntityManager.update(ProblemEntity, problem.id, changes);
        Object.assign(problem, changes);
      }
    );

    if (authorizeCommit) {
      // A reader may repopulate old cached text while the transaction is open.
      // Evict after commit, including locales removed by this statement update.
      await Promise.all(
        [...new Set([...previousLocales, ...problem.locales])].flatMap(locale => [
          this.localizedContentService.invalidateCache(problem.id, LocalizedContentType.ProblemTitle, locale),
          this.localizedContentService.invalidateCache(problem.id, LocalizedContentType.ProblemContent, locale)
        ])
      );
    }
    return true;
  }

  async updateProblemJudgeInfo(
    problem: ProblemEntity,
    judgeInfo: ProblemJudgeInfo,
    submittable: boolean,
    ignoreLimitsOnValidation: boolean,
    authorizeCommit?: (manager: EntityManager, currentProblem: ProblemEntity) => Promise<void>
  ): Promise<string[]> {
    // AI and self-evaluation activation retain their existing validation-error return contract.
    const result = await this.saveProblemJudgeInfo(problem, judgeInfo, submittable, async (manager, current) => {
      await authorizeCommit?.(manager, current);
      return ignoreLimitsOnValidation;
    });
    if (result.error === UpdateProblemJudgeInfoResponseError.NO_SUCH_PROBLEM)
      throw new BadRequestException("Problem no longer exists");
    return result.judgeInfoError ?? null;
  }

  async saveProblemJudgeInfo(
    problem: ProblemEntity,
    judgeInfo: ProblemJudgeInfo,
    submittable: boolean,
    authorizeValidation: (manager: EntityManager, currentProblem: ProblemEntity) => Promise<boolean>,
    expectedRevision?: string
  ): Promise<UpdateProblemJudgeInfoResponseDto> {
    let inputsLocked = false;
    const save = async (manager: EntityManager): Promise<UpdateProblemJudgeInfoResponseDto> => {
      const current = await manager.findOne(ProblemEntity, {
        where: { id: problem.id },
        lock: { mode: "pessimistic_write" }
      });
      if (!current) return { error: UpdateProblemJudgeInfoResponseError.NO_SUCH_PROBLEM };
      const settings = await manager.findOne(ProblemJudgeInfoEntity, {
        where: { problemId: current.id },
        lock: { mode: "pessimistic_write" }
      });
      const ignoreLimitsOnValidation = await authorizeValidation(manager, current);
      const files = await this.problemFiles.getProblemFiles(current, ProblemFileType.TestData, manager);
      inputsLocked = true;
      if (expectedRevision != null) {
        const currentRevision = judgeInfoRevision(current.type, settings, files);
        if (currentRevision !== expectedRevision)
          return {
            error: UpdateProblemJudgeInfoResponseError.JUDGE_INFO_CONFLICT,
            conflict: {
              currentRevision,
              currentType: current.type,
              changed: changedJudgeInfoFields(expectedRevision, currentRevision)
            }
          };
      }
      try {
        this.problemTypeFactoryService
          .type(current.type)
          .validateAndFilterJudgeInfo(judgeInfo, files, ignoreLimitsOnValidation);
      } catch (error) {
        if (Array.isArray(error))
          return {
            error: UpdateProblemJudgeInfoResponseError.INVALID_JUDGE_INFO,
            judgeInfoError: error,
            currentType: current.type
          };
        throw error;
      }
      settings.judgeInfo = judgeInfo;
      settings.submittable = submittable;
      await manager.save(settings);
      return { judgeInfoRevision: judgeInfoRevision(current.type, settings, files) };
    };
    let result: UpdateProblemJudgeInfoResponseDto;
    for (let attempt = 1; ; attempt++) {
      try {
        // Keep the file range and permission reads protected through commit, including currently absent rows.
        // eslint-disable-next-line no-await-in-loop -- A stale MariaDB snapshot needs a new transaction.
        result = await this.connection.transaction("SERIALIZABLE", save);
        break;
      } catch (error) {
        const cause = error?.driverError ?? error;
        if (cause?.code !== "ER_CHECKREAD" && cause?.errno !== 1020) throw error;
        // A writer committed while the locking read waited. Restart only the read/authorization phase, before
        // the validator filters the caller's object or any settings are saved.
        if (inputsLocked || attempt >= 3)
          throw new ConflictException("Judge settings changed concurrently. Reload the problem and retry.");
      }
    }
    if (!result.error) await invalidatePreprocessedJudgeInfo(this.redisService.generationCache, problem.id);
    return result;
  }

  /** Read each pinned input at the instant the file set is read, including while a setter is editing. */
  async readJudgingInputs(problemId: number, manager: EntityManager) {
    // The submission transaction uses READ COMMITTED. Shared locks hold the type, settings and optional samples
    // stable while the file list is read in one statement. Its UUIDs name immutable objects.
    const lock = { mode: "pessimistic_read" as const };
    const problem = await manager.findOneOrFail(ProblemEntity, { where: { id: problemId }, lock });
    const settings = await manager.findOneOrFail(ProblemJudgeInfoEntity, { where: { problemId }, lock });
    const samples = (settings.judgeInfo as { runSamples?: boolean })?.runSamples
      ? (await manager.findOneOrFail(ProblemSampleEntity, { where: { problemId }, lock })).data
      : null;
    const files = await this.problemFiles.getProblemFiles(problem, ProblemFileType.TestData, manager);
    const judgeInfo = this.problemTypeFactoryService.type(problem.type).preprocessJudgeInfo(settings.judgeInfo, files);
    return { problemType: problem.type, judgeInfo, files, samples };
  }

  /** Use one MVCC snapshot for the editor's fields, displayed files and revision. */
  async getProblemJudgeSettings(problemId: number, preprocess = false, listFiles = false) {
    return await this.connection.transaction("REPEATABLE READ", async manager => {
      const current = await manager.findOneBy(ProblemEntity, { id: problemId });
      if (!current) return null;
      const settings = await manager.findOneBy(ProblemJudgeInfoEntity, { problemId });
      const files = await this.problemFiles.getProblemFiles(current, ProblemFileType.TestData, manager);
      const revision = judgeInfoRevision(current.type, settings, files);
      return {
        type: current.type,
        judgeInfo: preprocess
          ? this.problemTypeFactoryService.type(current.type).preprocessJudgeInfo(settings.judgeInfo, files)
          : settings.judgeInfo,
        submittable: settings.submittable,
        judgeInfoRevision: revision,
        ...(listFiles ? { testData: await this.problemFiles.describeProblemFiles(files, manager) } : {})
      };
    });
  }

  async getProblemLocalizedTitle(problem: ProblemEntity, locale: Locale): Promise<string> {
    return await this.localizedContentService.get(problem.id, LocalizedContentType.ProblemTitle, locale);
  }

  /** `getProblemLocalizedTitle` of each problem in its locale, read together. */
  async getProblemLocalizedTitles(problems: ProblemEntity[], locales: Locale[]): Promise<string[]> {
    return await this.localizedContentService.getMany(
      problems.map((problem, index) => ({
        objectId: problem.id,
        type: LocalizedContentType.ProblemTitle,
        locale: locales[index]
      }))
    );
  }

  async getProblemLocalizedContent(problem: ProblemEntity, locale: Locale): Promise<ProblemContentSection[]> {
    const data = await this.localizedContentService.get(problem.id, LocalizedContentType.ProblemContent, locale);
    if (data != null) return JSON.parse(data);
    return null;
  }

  async getProblemAllLocalizedContents(
    problem: ProblemEntity,
    manager?: EntityManager
  ): Promise<ProblemLocalizedContentDto[]> {
    const get = async (type: LocalizedContentType) => {
      if (!manager) return await this.localizedContentService.getOfAllLocales(problem.id, type);
      const rows = await manager.findBy(LocalizedContentEntity, { objectId: problem.id, type });
      return Object.fromEntries(rows.map(row => [row.locale, row.data]));
    };
    const [titles, contents] = await Promise.all([
      get(LocalizedContentType.ProblemTitle),
      get(LocalizedContentType.ProblemContent)
    ]);
    return Object.keys(titles).map((locale: Locale) => ({
      locale,
      title: titles[locale],
      contentSections: JSON.parse(contents[locale])
    }));
  }

  async getProblemSamples(problem: ProblemEntity, manager?: EntityManager): Promise<ProblemSampleData> {
    const problemSample = manager
      ? await manager.findOneBy(ProblemSampleEntity, { problemId: problem.id })
      : await this.problemSampleRepository.findOneBy({ problemId: problem.id });
    return problemSample.data;
  }

  async getProblemJudgeInfo(
    problem: ProblemEntity,
    manager?: EntityManager
  ): Promise<[judgeInfo: ProblemJudgeInfo, submittable: boolean]> {
    const problemJudgeInfo = manager
      ? await manager.findOneBy(ProblemJudgeInfoEntity, { problemId: problem.id })
      : await this.problemJudgeInfoRepository.findOneBy({ problemId: problem.id });
    return [problemJudgeInfo.judgeInfo, problemJudgeInfo.submittable];
  }

  /**
   * Judge info needs to be preprocessed before sending to clients or judge clients.
   * Currently preprocessing is detecting testcases from testdata files.
   *
   * The cache gets cleared when the testdata files or judge info changed.
   */
  async getProblemPreprocessedJudgeInfo(
    problem: ProblemEntity
  ): Promise<[judgeInfo: ProblemJudgeInfo, submittable: boolean]> {
    const { id, type } = problem;
    return await this.redisService.generationCache.read<[ProblemJudgeInfo, boolean]>(
      preprocessedJudgeInfoCacheKey(id),
      type,
      JUDGE_INFO_CACHE_SECONDS,
      async () => {
        const [judgeInfo, submittable] = await this.getProblemJudgeInfo(problem);
        const testData = await this.problemFiles.getProblemFiles(problem, ProblemFileType.TestData);
        return [this.problemTypeFactoryService.type(type).preprocessJudgeInfo(judgeInfo, testData), submittable];
      }
    );
  }

  /**
   * @param problem Should be locked by `ProblemService.lockProblemById(id, "Read")`.
   */
  async setProblemPermissions(
    problem: ProblemEntity,
    userPermissions: [user: UserEntity, permission: ProblemPermissionLevel][],
    groupPermissions: [group: GroupEntity, permission: ProblemPermissionLevel][]
  ): Promise<void> {
    await this.problemLocks.lockProblemById(
      problem.id,
      "Read",
      // eslint-disable-next-line @typescript-eslint/no-shadow
      async problem =>
        await this.permissionService.replaceUsersAndGroupsPermissionForObject(
          problem.id,
          PermissionObjectType.Problem,
          userPermissions,
          groupPermissions
        )
    );
  }

  async getProblemPermissionsWithId(
    problem: ProblemEntity
  ): Promise<
    [[userId: number, permission: ProblemPermissionLevel][], [groupId: number, permission: ProblemPermissionLevel][]]
  > {
    return await this.permissionService.getUserAndGroupPermissionListOfObject<ProblemPermissionLevel>(
      problem.id,
      PermissionObjectType.Problem
    );
  }

  async getProblemPermissions(
    problem: ProblemEntity
  ): Promise<
    [
      [user: UserEntity, permission: ProblemPermissionLevel][],
      [group: GroupEntity, permission: ProblemPermissionLevel][]
    ]
  > {
    return await this.permissionService.getVisiblePermissionsOfObject<ProblemPermissionLevel>(
      problem.id,
      PermissionObjectType.Problem
    );
  }

  async setProblemDisplayId(problem: ProblemEntity, displayId: number): Promise<boolean> {
    if (!displayId) displayId = null;
    try {
      await this.problemRepository.update(problem.id, { displayId });
      problem.displayId = displayId;
      return true;
    } catch (e) {
      if (e?.driverError?.code === "ER_DUP_ENTRY" || e?.driverError?.errno === 1062) return false;

      throw e;
    }
  }

  async setProblemPublic(problem: ProblemEntity, isPublic: boolean): Promise<void> {
    const changes = { isPublic, ...(isPublic ? { publicTime: new Date() } : {}) };
    await this.problemRepository.update(problem.id, changes);
    Object.assign(problem, changes);
    await this.submissionService.setSubmissionsPublic(problem.id, isPublic);
  }

  /**
   * @param problem Must be locked by `ProblemService.lockProblemById(id, "Write")`.
   */
  async deleteProblem(problem: ProblemEntity): Promise<void> {
    const problemId = problem.id; // TypeORM clears the primary key on remove.
    let deleteFilesActually: () => Promise<void> = null;
    let cancelTasks: () => Promise<void>;
    await this.connection.transaction("REPEATABLE READ", async transactionalEntityManager => {
      // update user submission count and accepted problem count
      await this.userService.onDeleteProblem(problem.id, transactionalEntityManager);

      // delete files
      const problemFiles = await transactionalEntityManager.findBy(ProblemFileEntity, {
        problemId: problem.id
      });
      deleteFilesActually = await this.fileService.deleteFile(
        problemFiles.map(problemFile => problemFile.uuid),
        transactionalEntityManager
      );
      await transactionalEntityManager.remove(problemFiles);

      // delete permissions
      await this.permissionService.replaceUsersAndGroupsPermissionForObject(
        problem.id,
        PermissionObjectType.Problem,
        [],
        [],
        transactionalEntityManager
      );

      // cancel submissions
      cancelTasks = await this.submissionService.onDeleteProblem(problem.id, transactionalEntityManager);

      // delete everything
      await transactionalEntityManager.remove(problem);
    });
    await Promise.all([
      this.submissionService.onProblemDeleted(problemId),
      invalidatePreprocessedJudgeInfo(this.redisService.generationCache, problemId)
    ]);
    await cancelTasks();
    if (deleteFilesActually) await deleteFilesActually();
  }

  /**
   * @param problem Must be locked by `ProblemService.lockProblemById(id, "Write")`.
   */
  async changeProblemType(problem: ProblemEntity, type: ProblemType, actingUser?: UserEntity): Promise<boolean> {
    if (await this.submissionService.problemHasAnySubmission(problem)) return false;
    await this.connection.transaction("READ COMMITTED", async transactionalEntityManager => {
      await this.problemAccess.authorizeProblemMutation(transactionalEntityManager, problem, actingUser);
      await this.setProblemTypeDefaults(transactionalEntityManager, problem.id, type);
    });
    problem.type = type;
    await invalidatePreprocessedJudgeInfo(this.redisService.generationCache, problem.id);
    return true;
  }

  private async setProblemTypeDefaults(manager: EntityManager, problemId: number, type: ProblemType): Promise<void> {
    await manager.update(ProblemEntity, problemId, { type });
    // Conversion preserves the stored submittable flag. Updating only judgeInfo also preserves a concurrent flag edit.
    await manager.update(
      ProblemJudgeInfoEntity,
      { problemId },
      {
        judgeInfo: this.problemTypeFactoryService.type(type).getDefaultJudgeInfo()
      }
    );
  }
}
