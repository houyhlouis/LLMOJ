import { Injectable, Inject, forwardRef } from "@nestjs/common";
import { InjectDataSource } from "@nestjs/typeorm";

import { DataSource } from "typeorm";

import { StudyListEntity, StudyListItem } from "./study-list.entity";

import { UserEntity } from "../user/user.entity";
import { ProblemService } from "../problem/problem.service";
import { ProblemAccessService, ProblemPermissionType } from "../problem/problem-access.service";
import { SubmissionService } from "../submission/submission.service";
import { Locale } from "../common/locale.type";
import { prefetchTeamResources } from "../team/team-access";

export interface StudyListChanges {
  title: string;
  description: string;
  items: StudyListItem[];
  starred: boolean;
  archived: boolean;
}

/**
 * Each user's own study lists. Only their owner reads or changes one; a list keeps its notes on problems that were
 * deleted or made private since, and is saved only on top of the version its editor loaded.
 */
@Injectable()
export class StudyListService {
  constructor(
    @InjectDataSource() private readonly db: DataSource,
    private readonly problems: ProblemService,
    private readonly problemAccess: ProblemAccessService,
    @Inject(forwardRef(() => SubmissionService))
    private readonly submissions: SubmissionService
  ) {}

  private async visibleSummaries(lists: StudyListEntity[]) {
    const ids = [...new Set(lists.flatMap(list => list.items.map(item => item.problemId)))];
    const archived = await this.problems.archivedProblemIds(ids);
    for (const list of lists) list.items = list.items.filter(item => !archived.has(item.problemId));
    return lists;
  }

  /** The user's lists in ID order, as the problem set lists problems. */
  async listOwned(user: UserEntity): Promise<StudyListEntity[]> {
    return await this.visibleSummaries(
      await this.db.getRepository(StudyListEntity).find({ where: { ownerId: user.id }, order: { id: "ASC" } })
    );
  }

  /**
   * One page of the user's lists, as the problem set pages its problems: in ID order (smallest first), `takeCount`
   * after `skipCount`, with the number of lists that match (and of all the user's lists). `keyword` matches titles (letter case aside), and archived
   * lists are included only when asked for.
   */
  async queryOwned(
    user: UserEntity,
    query: { keyword?: string; archived?: boolean; skipCount: number; takeCount: number }
  ): Promise<{ lists: StudyListEntity[]; count: number; total: number }> {
    const builder = this.db
      .getRepository(StudyListEntity)
      .createQueryBuilder("list")
      .where("list.ownerId = :ownerId", { ownerId: user.id });
    if (!query.archived) builder.andWhere("list.archived = :archived", { archived: false });
    const keyword = query.keyword?.trim();
    if (keyword) builder.andWhere("list.title LIKE :keyword", { keyword: `%${keyword.replace(/[\\%_]/g, "\\$&")}%` });
    const [[lists, count], total] = await Promise.all([
      builder.orderBy("list.id", "ASC").skip(query.skipCount).take(query.takeCount).getManyAndCount(),
      // All of the user's lists, so an empty page can say whether only the search found none
      this.db.getRepository(StudyListEntity).countBy({ ownerId: user.id })
    ]);
    return { lists: await this.visibleSummaries(lists), count, total };
  }

  async findOwned(user: UserEntity, id: number): Promise<StudyListEntity> {
    return await this.db.getRepository(StudyListEntity).findOneBy({ id, ownerId: user.id });
  }

  /**
   * Each item with what the owner may see of its problem now: its titles and the owner's accepted submission, or
   * `unavailable` for a problem they can no longer view.
   */
  async describeItems(user: UserEntity, list: StudyListEntity) {
    // A list has up to 1,000 problems: read them, which of them belong to teams and their titles together. Each one's
    // access is still checked on its own, with privileges read once per request.
    const problems = await this.problems.findProblemsByExistingIds(list.items.map(item => item.problemId));
    await prefetchTeamResources(
      this.db,
      "problem",
      problems.filter(problem => problem).map(problem => problem.id)
    );
    const visible: boolean[] = [];
    for (const problem of problems) {
      visible.push(
        !!problem &&
          !problem.isArchived &&
          // eslint-disable-next-line no-await-in-loop -- Checked in order; most need no query
          (await this.problemAccess.userHasPermission(user, problem, ProblemPermissionType.View))
      );
    }
    const shown = problems.filter((problem, index) => visible[index]);
    // As in the problem set: the user's latest accepted submission outside contests, if they may view submissions
    const accepted = await this.submissions.getUserLatestSubmissionByProblems(user, shown, true);
    const locales = [Locale.zh_CN, Locale.en_US];
    const titles = await Promise.all(
      locales.map(locale =>
        this.problems.getProblemLocalizedTitles(
          shown,
          shown.map(problem => (problem.locales.includes(locale) ? locale : problem.locales[0]))
        )
      )
    );
    const shownIndex = new Map(shown.map((problem, index) => [problem.id, index]));
    const details = await Promise.all(
      list.items.map(async (item, index) => {
        const problem = problems[index];
        if (!visible[index]) return { ...item, unavailable: true };
        const submission = accepted.get(problem.id);
        return {
          ...item,
          meta: await this.problems.getProblemMeta(problem),
          titles: Object.fromEntries(locales.map((locale, i) => [locale, titles[i][shownIndex.get(problem.id)]])),
          accepted: !!submission,
          submission: submission ? { id: submission.id, status: submission.status } : null
        };
      })
    );
    return details.filter((_, index) => !problems[index]?.isArchived);
  }

  /**
   * Creates a list, or changes one (`id`) if it's still at `version`. Problems already on the list keep their notes
   * whatever happened to them; newly added ones must be problems the owner may view.
   */
  async save(
    user: UserEntity,
    id: number | undefined,
    version: number | undefined,
    changes: StudyListChanges
  ): Promise<{ id: number } | { error: "INVALID" | "NOT_FOUND" | "CHANGED" | "PROBLEM_UNAVAILABLE" }> {
    const title = changes.title.trim();
    if (!title || new Set(changes.items.map(item => item.problemId)).size !== changes.items.length)
      return { error: "INVALID" };
    const repo = this.db.getRepository(StudyListEntity);
    let list = id ? await repo.findOneBy({ id, ownerId: user.id }) : repo.create({ ownerId: user.id });
    if (!list) return { error: "NOT_FOUND" };
    if (id && version !== list.version) return { error: "CHANGED" };
    const existingIds = new Set((list.items ?? []).map(item => item.problemId));
    for (const item of changes.items) {
      // Existing notes are the user's own data even if a problem was deleted or made private.
      // Only newly added references need fresh problem-view authorization.
      if (existingIds.has(item.problemId)) continue;
      // eslint-disable-next-line no-await-in-loop -- Resolve access and parent checks before processing the next list.
      const problem = await this.problems.findProblemById(item.problemId);
      if (
        !problem ||
        problem.isArchived ||
        // eslint-disable-next-line no-await-in-loop -- Check each new item before saving.
        !(await this.problemAccess.userHasPermission(user, problem, ProblemPermissionType.View))
      )
        return { error: "PROBLEM_UNAVAILABLE" };
    }
    // Archived items were omitted from the editor. Preserve them and their notes in their original positions.
    const items = [...changes.items];
    if (id) {
      const present = new Set(items.map(item => item.problemId));
      const omitted = list.items.filter(item => !present.has(item.problemId));
      if (omitted.length) {
        const hidden = await this.problems.archivedProblemIds(omitted.map(item => item.problemId));
        list.items.forEach((item, index) => {
          if (hidden.has(item.problemId)) items.splice(index, 0, item);
        });
        if (items.length > 1000) return { error: "INVALID" };
      }
    }
    const values = {
      title,
      description: changes.description,
      items,
      starred: changes.starred,
      archived: changes.archived
    };
    if (id) {
      // Only on top of the version the editor loaded
      const result = await repo.update({ id: list.id, ownerId: user.id, version }, values);
      if (!result.affected) return { error: "CHANGED" };
    } else {
      list = await repo.save(Object.assign(list, values));
    }
    return { id: list.id };
  }

  /** @returns `false` if the user has no such list. */
  async remove(user: UserEntity, id: number): Promise<boolean> {
    const result = await this.db.getRepository(StudyListEntity).delete({ id, ownerId: user.id });
    return !!result.affected;
  }
}
