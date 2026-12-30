import { Injectable, forwardRef, Inject, BadRequestException, ConflictException } from "@nestjs/common";
import { InjectDataSource, InjectRepository } from "@nestjs/typeorm";

import { DataSource, Repository, EntityManager, Brackets, In } from "typeorm";

import { publishJudgingData } from "./problem-publication";
import { lockProblemRow } from "./problem-row-lock";
import {
  advanceStatement,
  mergeStatement,
  statementData,
  statementSnapshot,
  Statement,
  StatementEdit,
  validateStatement
} from "./problem-statement";
import { ProblemStatementRevisionEntity } from "./problem-statement-revision.entity";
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
import { ProblemAccessService, ProblemPermissionLevel, ProblemPermissionType } from "./problem-access.service";
import { ProblemFileService } from "./problem-file.service";
import { ProblemTagService } from "./problem-tag.service";
import {
  invalidatePreprocessedJudgeInfo,
  JUDGE_INFO_CACHE_SECONDS,
  preprocessedJudgeInfoCacheKey
} from "./problem-judge-info-cache";

import {
  ProblemStatementDto,
  UpdateProblemStatementResponseDto,
  UpdateProblemStatementResponseError,
  ProblemStatementSnapshotDto,
  UpdateProblemStatementRequestDto,
  ProblemLocalizedContentDto,
  ProblemMetaDto,
  UpdateProblemJudgeInfoResponseDto,
  UpdateProblemJudgeInfoResponseError
} from "./dto";

import { problemVisibilitySql } from "../discussion/discussion-visibility";
import { UserPrivilegeService, UserPrivilegeType } from "../user/user-privilege.service";
import { UserEntity } from "../user/user.entity";
import { GroupEntity } from "../group/group.entity";
import { LocalizedContentService } from "../localized-content/localized-content.service";
import { LocalizedContentEntity, LocalizedContentType } from "../localized-content/localized-content.entity";
import { Locale } from "../common/locale.type";
import { PermissionService, PermissionObjectType } from "../permission/permission.service";
import { RedisService } from "../redis/redis.service";
import { SubmissionService } from "../submission/submission.service";
import { AuditLogObjectType, AuditService } from "../audit/audit.service";
import { ProblemTypeFactoryService } from "../problem-type/problem-type-factory.service";
import { type AfterCommit, isTransactionConflict, transactionWithRetry } from "../database/transaction-retry";
import { escapeLike } from "../database/database.utils";
import { prefetchTeamResources, teamResourceVisibilitySql } from "../team/team-access";

export class MissingStatementTag extends Error {}

export async function readJudgingInputs(problemId: number, manager: EntityManager, types: ProblemTypeFactoryService) {
  // Publishers can already have a snapshot. Read every input at its current, locked version.
  const lock = { mode: "pessimistic_read" as const };
  const problem = await manager.findOneOrFail(ProblemEntity, { where: { id: problemId }, lock });
  const settings = await manager.findOneOrFail(ProblemJudgeInfoEntity, { where: { problemId }, lock });
  const samples = (settings.judgeInfo as { runSamples?: boolean })?.runSamples
    ? (await manager.findOneOrFail(ProblemSampleEntity, { where: { problemId }, lock })).data
    : null;
  const files = await manager.find(ProblemFileEntity, {
    where: { problemId, type: ProblemFileType.TestData },
    lock
  });
  const judgeInfo = types.type(problem.type).preprocessJudgeInfo(settings.judgeInfo, files);
  return { problemType: problem.type, judgeInfo, files, samples };
}

const metaColumns: (keyof ProblemEntity)[] = [
  "id",
  "displayId",
  "type",
  "isPublic",
  "isArchived",
  "publicTime",
  "ownerId",
  "locales",
  "difficulty",
  "originalProblem",
  "originalProblemTitle"
];

/**
 * The problem catalog: finding and listing problems, creating them, their statements, samples and judge info, who
 * has explicit permissions on them, their publicness, and changing their type. Permission rules,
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
    private readonly permissionService: PermissionService,
    @Inject(forwardRef(() => SubmissionService))
    private readonly submissionService: SubmissionService,
    private readonly redisService: RedisService,
    private readonly auditService: AuditService,
    private readonly problemAccess: ProblemAccessService,
    private readonly problemFiles: ProblemFileService,
    private readonly problemTags: ProblemTagService,
    @Inject(forwardRef(() => UserPrivilegeService)) private readonly userPrivilegeService: UserPrivilegeService
  ) {
    this.auditService.registerObjectTypeQueryHandler(AuditLogObjectType.Problem, async (ids, locale, viewer) => {
      const rows = (await this.findProblemsByExistingIds(ids, { fields: "meta", visibleTo: viewer })).filter(Boolean);
      const titles = await this.getProblemLocalizedTitles(
        rows,
        rows.map(p => (p.locales.includes(locale) ? locale : p.locales[0]))
      );
      return new Map(
        await Promise.all(rows.map(async (row, i) => [row.id, [await this.getProblemMeta(row), titles[i]]] as const))
      );
    });
  }

  async findProblemById(id: number): Promise<ProblemEntity> {
    return await this.problemRepository.findOneBy({ id });
  }

  async findProblemsByExistingIds(
    problemIds: number[],
    options: { fields?: "meta" | "titles" | "references"; visibleTo?: UserEntity } = {}
  ): Promise<ProblemEntity[]> {
    if (!problemIds.length) return [];
    const query = this.problemRepository
      .createQueryBuilder("visible_problem")
      .where("visible_problem.id IN (:...ids)", { ids: [...new Set(problemIds)] });
    if (options.fields) {
      const columns = { meta: metaColumns, titles: ["id", "locales", "isArchived"], references: ["id", "isArchived"] };
      query.select(columns[options.fields].map(column => `visible_problem.${column}`));
    }
    if ("visibleTo" in options) {
      const user = options.visibleTo;
      const privileges = this.userPrivilegeService;
      // Read membership and both direct and group grants in the same statement as the problem.
      query.andWhere(
        problemVisibilitySql(user, {
          viewProblems: await privileges.userHasPrivilege(user, UserPrivilegeType.ViewProblem),
          manageProblems: await privileges.userHasPrivilege(user, UserPrivilegeType.ManageProblem),
          hiddenProblemWithGrant: await privileges.permissionDecision(user, UserPrivilegeType.ViewHiddenProblem, true),
          hiddenProblemWithoutGrant: await privileges.permissionDecision(
            user,
            UserPrivilegeType.ViewHiddenProblem,
            false
          )
        })
      );
    }
    const records = await query.getMany();
    const map = Object.fromEntries(records.map(record => [record.id, record]));
    return problemIds.map(problemId => map[problemId]);
  }

  async archivedProblemIds(ids: number[]): Promise<Set<number>> {
    if (!ids.length) return new Set();
    const hidden = await this.problemRepository.find({ where: { id: In(ids), isArchived: true }, select: ["id"] });
    return new Set(hidden.map(row => row.id));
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
      isArchived: !!problem.isArchived,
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
    difficultyMax?: number,
    archived = false
  ): Promise<[problems: ProblemEntity[], count: number]> {
    const queryBuilder = this.problemRepository.createQueryBuilder("problem").select("problem.id", "id");
    queryBuilder.andWhere("problem.isArchived = :archived", { archived });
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

    // Counting a tag intersection must retain its HAVING clause. Keep that
    // grouped subquery narrow, including on servers with ONLY_FULL_GROUP_BY.
    const grouped = groupByAdded || !!keyword;
    const total = grouped
      ? this.connection
          .createQueryBuilder()
          .select("COUNT(*)", "count")
          .from(`(${queryBuilder.getQuery()})`, "temp")
          .setParameters(queryBuilder.getParameters())
          .getRawOne()
          .then(row => Number(row.count))
      : queryBuilder.clone().getCount();
    const page = queryBuilder
      .orderBy("problem.displayId IS NOT NULL", "DESC")
      .addOrderBy("problem.displayId", "ASC")
      .addOrderBy("problem.id", "ASC")
      .limit(takeCount)
      .offset(skipCount);
    const columns = [...metaColumns, "submissionCount", "acceptedSubmissionCount"].map(key => `problem.${key}`);
    const rows = grouped
      ? this.problemRepository
          .createQueryBuilder("problem")
          .innerJoin(`(${page.getQuery()})`, "matches", "matches.id = problem.id")
          .setParameters(page.getParameters())
          .orderBy("problem.displayId IS NOT NULL", "DESC")
          .addOrderBy("problem.displayId", "ASC")
          .addOrderBy("problem.id", "ASC")
      : page;
    const [problems, count] = await Promise.all([rows.select(columns).getMany(), total]);
    return [problems, count];
  }

  async getLatestUpdatedProblems(takeCount: number): Promise<ProblemEntity[]> {
    const problems = await this.problemRepository.find({
      select: metaColumns,
      where: {
        isPublic: true,
        isArchived: false
      },
      order: {
        publicTime: "DESC",
        id: "DESC"
      },
      take: takeCount
    });
    await prefetchTeamResources(
      this.connection,
      "problem",
      problems.map(problem => problem.id)
    );
    return problems;
  }

  async readStatement(manager: EntityManager, problem: ProblemEntity) {
    const [localizedContents, samples, problemTagIds, row] = await Promise.all([
      this.getProblemAllLocalizedContents(problem, manager),
      this.getProblemSamples(problem, manager),
      this.problemTags.getProblemTagIdsByProblem(problem, manager),
      manager.findOneBy(ProblemStatementRevisionEntity, { problemId: problem.id })
    ]);
    const current = statementSnapshot(
      {
        localizedContents,
        samples,
        problemTagIds,
        difficulty: problem.difficulty,
        originalProblem: problem.originalProblem
      },
      row
    );
    return { current, row };
  }

  private async resolveStatementTags(manager: EntityManager, ids: number[]) {
    const tags = ids.length ? await manager.findBy(ProblemTagEntity, { id: In(ids) }) : [];
    if (tags.length !== ids.length) throw new MissingStatementTag();
    return tags;
  }

  private async persistStatement(
    manager: EntityManager,
    problem: ProblemEntity,
    data: Statement,
    tags: ProblemTagEntity[],
    previous?: ProblemStatementRevisionEntity,
    before?: Statement
  ) {
    const locales = data.localizedContents.map(content => content.locale);
    const sample = new ProblemSampleEntity();
    sample.problemId = problem.id;
    sample.data = data.samples;
    if (!before || JSON.stringify(before.samples) !== JSON.stringify(data.samples)) {
      await manager.save(sample);
      publishJudgingData(manager, problem.id);
    }
    /* eslint-disable no-await-in-loop -- Persist the ordered languages on a single transaction connection. */
    for (const locale of problem.locales) {
      if (locales.includes(locale)) continue;
      await this.localizedContentService.delete(problem.id, LocalizedContentType.ProblemTitle, locale, manager);
      await this.localizedContentService.delete(problem.id, LocalizedContentType.ProblemContent, locale, manager);
    }
    for (const { locale, title, contentSections } of data.localizedContents) {
      const prior = before?.localizedContents.find(content => content.locale === locale);
      if (prior?.title === title && JSON.stringify(prior.contentSections) === JSON.stringify(contentSections)) continue;
      await this.localizedContentService.createOrUpdate(
        problem.id,
        LocalizedContentType.ProblemTitle,
        locale,
        title,
        manager
      );
      await this.localizedContentService.createOrUpdate(
        problem.id,
        LocalizedContentType.ProblemContent,
        locale,
        JSON.stringify(contentSections),
        manager
      );
    }
    /* eslint-enable no-await-in-loop */
    if (!before || JSON.stringify(before.problemTagIds) !== JSON.stringify(data.problemTagIds))
      await this.problemTags.setProblemTags(problem, tags, manager);
    return await advanceStatement(manager, problem.id, data, previous);
  }

  /** Copy a locked source to a newly inserted private problem in the same transaction. */
  async copyStatement(manager: EntityManager, source: ProblemEntity, created: ProblemEntity) {
    const { current } = await this.readStatement(manager, source);
    const data = statementData(current);
    const tags = await this.resolveStatementTags(manager, data.problemTagIds);
    return await this.persistStatement(manager, created, data, tags);
  }

  async createProblem(
    owner: UserEntity,
    type: ProblemType,
    statement: ProblemStatementDto,
    tags: ProblemTagEntity[],
    onCreated?: (
      problem: ProblemEntity,
      manager: EntityManager,
      saved: ProblemStatementSnapshotDto,
      afterCommit: AfterCommit
    ) => Promise<void>,
    authorizeCommit?: (manager: EntityManager) => Promise<void>
  ): Promise<ProblemEntity> {
    const data = statementData({ ...statement, problemTagIds: statement.problemTagIds ?? tags.map(tag => tag.id) });
    validateStatement(data);
    return await transactionWithRetry(this.connection, "SERIALIZABLE", async (manager, afterCommit) => {
      await authorizeCommit?.(manager);
      const resolved = await this.resolveStatementTags(manager, data.problemTagIds);
      const problem = new ProblemEntity();
      problem.displayId = null;
      problem.type = type;
      problem.isPublic = false;
      problem.privateTestData = false;
      problem.ownerId = owner.id;
      problem.locales = data.localizedContents.map(content => content.locale);
      problem.difficulty = data.difficulty;
      problem.originalProblem = data.originalProblem;
      problem.originalProblemTitle = "";
      problem.submissionCount = 0;
      problem.acceptedSubmissionCount = 0;
      await manager.save(problem);

      const settings = new ProblemJudgeInfoEntity();
      settings.problemId = problem.id;
      settings.judgeInfo = this.problemTypeFactoryService.type(type).getDefaultJudgeInfo();
      await manager.save(settings);

      const saved = await this.persistStatement(manager, problem, data, resolved);
      await onCreated?.(problem, manager, saved, afterCommit);
      return problem;
    });
  }

  /** The caller holds the problem lock and has rechecked the actor and any job fence. */
  async applyStatement(
    manager: EntityManager,
    problem: ProblemEntity,
    edit: StatementEdit,
    actorId: number,
    sourceTitle?: string
  ): Promise<UpdateProblemStatementResponseDto> {
    const { current, row } = await this.readStatement(manager, problem);
    const stale = edit.revision != null && edit.revision !== current.revision;
    const conflict = { error: UpdateProblemStatementResponseError.STATEMENT_CHANGED, current };
    let data: Statement;
    try {
      data = mergeStatement(current, edit);
    } catch (error) {
      if (stale && error instanceof BadRequestException) return conflict;
      throw error;
    }
    if (statementSnapshot(data, row).revision === current.revision) return { revision: current.revision };
    if (stale) return conflict;
    const tags = await this.resolveStatementTags(manager, data.problemTagIds);
    const changes: Partial<ProblemEntity> = {
      locales: data.localizedContents.map(content => content.locale),
      difficulty: data.difficulty,
      originalProblem: data.originalProblem
    };
    if (data.originalProblem !== current.originalProblem) changes.originalProblemTitle = sourceTitle ?? "";
    await manager.update(ProblemEntity, problem.id, changes);
    const saved = await this.persistStatement(manager, problem, data, tags, row, current);
    await this.auditService.logInTransaction(
      manager,
      actorId,
      "problem.update_statement",
      { oldStatement: current, newStatement: saved },
      { type: AuditLogObjectType.Problem, id: problem.id }
    );
    Object.assign(problem, changes);
    return { revision: saved.revision };
  }

  async invalidateStatement(problemId: number, locales: Locale[]) {
    await Promise.all(
      [...new Set(locales)].flatMap(locale => [
        this.localizedContentService.invalidateCache(problemId, LocalizedContentType.ProblemTitle, locale),
        this.localizedContentService.invalidateCache(problemId, LocalizedContentType.ProblemContent, locale)
      ])
    );
  }

  async updateProblemStatement(
    problem: ProblemEntity,
    request: UpdateProblemStatementRequestDto,
    actor: UserEntity
  ): Promise<UpdateProblemStatementResponseDto> {
    try {
      const result = await transactionWithRetry(this.connection, "SERIALIZABLE", async manager => {
        const locked = await lockProblemRow(manager, problem.id, "pessimistic_write");
        if (!locked) return { response: { error: UpdateProblemStatementResponseError.NO_SUCH_PROBLEM } };
        if (
          !actor ||
          !(await this.problemAccess.lockAndCheckPermission(
            manager,
            locked.id,
            actor.id,
            ProblemPermissionType.Modify,
            "pessimistic_write"
          ))
        )
          return { response: { error: UpdateProblemStatementResponseError.PERMISSION_DENIED } };
        const previous = locked.locales;
        const response = await this.applyStatement(manager, locked, request, actor.id);
        return { response, locked, previous };
      });
      if ("revision" in result.response && result.response.revision) {
        Object.assign(problem, result.locked);
        await this.invalidateStatement(problem.id, [...result.previous, ...problem.locales]);
      }
      return result.response;
    } catch (error) {
      if (error instanceof MissingStatementTag)
        return { error: UpdateProblemStatementResponseError.NO_SUCH_PROBLEM_TAG };
      throw error;
    }
  }

  async removeTagMembershipsAndDelete(tagId: number, actorId: number): Promise<boolean> {
    // Lock problems before the tag, just like a save. Recollect if a new member
    // arrived before we acquired the tag lock, so the cascade can never bypass a revision.
    /* eslint-disable no-await-in-loop -- Ordered locks and a fresh transaction on membership changes. */
    for (let attempt = 0; attempt < 5; attempt++) {
      const ids = (await this.connection.manager.findBy(ProblemTagMapEntity, { problemTagId: tagId }))
        .map(x => x.problemId)
        .sort((a, b) => a - b);
      const done = await transactionWithRetry(this.connection, "SERIALIZABLE", async manager => {
        const problems = new Map<number, ProblemEntity>();
        for (const id of ids) {
          const problem = await lockProblemRow(manager, id, "pessimistic_write");
          if (problem) problems.set(id, problem);
        }
        const tag = await manager.findOne(ProblemTagEntity, {
          where: { id: tagId },
          lock: { mode: "pessimistic_write" }
        });
        if (!tag) return true;
        const members = await manager.findBy(ProblemTagMapEntity, { problemTagId: tagId });
        if (members.some(member => !problems.has(member.problemId))) return "retry";
        if (!(await this.problemAccess.lockAndCheckTagManagement(manager, actorId))) return false;
        for (const { problemId } of members) {
          const problem = problems.get(problemId);
          const current = await this.problemTags.getProblemTagIdsByProblem(problem, manager);
          await this.applyStatement(
            manager,
            problem,
            {
              localizedContents: problem.locales.map(locale => ({ locale })),
              problemTagIds: current.filter(id => id !== tagId)
            },
            actorId
          );
        }
        await this.problemTags.deleteProblemTag(manager, tag, actorId);
        return true;
      });
      if (done !== "retry") return done;
    }
    /* eslint-enable no-await-in-loop */
    throw new ConflictException("Tag membership changed, please retry.");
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
      publishJudgingData(manager, problem.id);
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
        if (!isTransactionConflict(error)) throw error;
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
    return await readJudgingInputs(problemId, manager, this.problemTypeFactoryService);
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
    return problem.locales.map(locale => ({
      locale,
      title: titles[locale] ?? "",
      contentSections: JSON.parse(contents[locale] ?? "[]")
    }));
  }

  async getProblemSamples(problem: ProblemEntity, manager?: EntityManager): Promise<ProblemSampleData> {
    const problemSample = manager
      ? await manager.findOneBy(ProblemSampleEntity, { problemId: problem.id })
      : await this.problemSampleRepository.findOneBy({ problemId: problem.id });
    if (!problemSample) throw new ConflictException("Source problem is incomplete");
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

  /** The controller holds the problem read lock throughout validation and this write. */
  async setProblemPermissions(
    problem: ProblemEntity,
    actor: UserEntity,
    userPermissions: [user: UserEntity, permission: ProblemPermissionLevel][],
    groupPermissions: [group: GroupEntity, permission: ProblemPermissionLevel][]
  ): Promise<boolean> {
    return await transactionWithRetry(this.connection, "READ COMMITTED", async manager => {
      if (
        !(await this.problemAccess.lockAndCheckPermission(
          manager,
          problem.id,
          actor.id,
          ProblemPermissionType.ManagePermission,
          "pessimistic_write"
        ))
      )
        return false;
      await this.permissionService.replaceUsersAndGroupsPermissionForObject(
        problem.id,
        PermissionObjectType.Problem,
        userPermissions,
        groupPermissions,
        manager
      );
      return true;
    });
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

  async setProblemDisplayId(problem: ProblemEntity, displayId: number, manager?: EntityManager): Promise<boolean> {
    if (!displayId) displayId = null;
    try {
      const repository = manager ? manager.getRepository(ProblemEntity) : this.problemRepository;
      await repository.update(problem.id, { displayId });
      problem.displayId = displayId;
      return true;
    } catch (e) {
      if (e?.driverError?.code === "ER_DUP_ENTRY" || e?.driverError?.errno === 1062) return false;

      throw e;
    }
  }

  async setProblemPublic(problem: ProblemEntity, isPublic: boolean, manager?: EntityManager): Promise<void> {
    const changes = { isPublic, ...(isPublic ? { publicTime: new Date() } : {}) };
    const repository = manager ? manager.getRepository(ProblemEntity) : this.problemRepository;
    await repository.update(problem.id, changes);
    Object.assign(problem, changes);
    await this.submissionService.setSubmissionsPublic(problem.id, isPublic, manager);
  }

  /**
   * @param problem Must be locked by `ProblemService.lockProblemById(id, "Write")`.
   */
  async changeProblemType(problem: ProblemEntity, type: ProblemType, actingUser?: UserEntity): Promise<boolean> {
    if (await this.submissionService.problemHasAnySubmission(problem)) return false;
    await transactionWithRetry(this.connection, "READ COMMITTED", async transactionalEntityManager => {
      await this.problemAccess.authorizeProblemMutation(
        transactionalEntityManager,
        problem,
        actingUser,
        "pessimistic_write",
        "type"
      );
      await this.setProblemTypeDefaults(transactionalEntityManager, problem.id, type);
    });
    problem.type = type;
    await invalidatePreprocessedJudgeInfo(this.redisService.generationCache, problem.id);
    return true;
  }

  private async setProblemTypeDefaults(manager: EntityManager, problemId: number, type: ProblemType): Promise<void> {
    await manager.update(ProblemEntity, problemId, { type });
    publishJudgingData(manager, problemId);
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
