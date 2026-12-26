import { Injectable } from "@nestjs/common";
import { InjectDataSource } from "@nestjs/typeorm";

import { DataSource, EntityManager, In } from "typeorm";

import { ProblemAccessService, ProblemPermissionType } from "./problem-access.service";
import { recordCleanup } from "./problem-cleanup.entity";
import { problemDependencies, ProblemDependencies } from "./problem-dependencies";
import { ProblemFileService } from "./problem-file.service";
import { publishJudgingData } from "./problem-publication";
import { invalidatePreprocessedJudgeInfo } from "./problem-judge-info-cache";
import { ProblemLockService } from "./problem-lock.service";
import { lockProblemRow } from "./problem-row-lock";
import { ProblemEntity } from "./problem.entity";
import { ProblemService } from "./problem.service";
import { deferTestDataDeletion } from "./deferred-file-deletion";
import { DeleteProblemResponseDto, DeleteProblemResponseError as Failure } from "./dto/delete-problem-response.dto";

import { transactionWithRetry } from "../database/transaction-retry";
import { AuditLogObjectType, AuditService } from "../audit/audit.service";
import { HackEntity, HackProblemEntity } from "../hack/hack.entity";
import { LocalizedContentEntity, LocalizedContentType } from "../localized-content/localized-content.entity";
import { PermissionObjectType, PermissionService } from "../permission/permission.service";
import { RedisService } from "../redis/redis.service";
import { SelfEvalEntity, SelfEvalSetEntity } from "../self-eval/self-eval.entity";
import { StatisticsOutboxService } from "../submission/statistics-outbox.service";
import { SubmissionService } from "../submission/submission.service";
import { TeamResourceEntity } from "../team/team.entity";
import { UserPrivilegeService, UserPrivilegeType } from "../user/user-privilege.service";
import { UserEntity } from "../user/user.entity";

type Action = "summary" | "archive" | "restore" | "delete";

@Injectable()
export class ProblemLifecycleService {
  constructor(
    @InjectDataSource() private readonly db: DataSource,
    private readonly problems: ProblemService,
    private readonly files: ProblemFileService,
    private readonly access: ProblemAccessService,
    private readonly privileges: UserPrivilegeService,
    private readonly locks: ProblemLockService,
    private readonly permissions: PermissionService,
    private readonly counts: StatisticsOutboxService,
    private readonly submissions: SubmissionService,
    private readonly audit: AuditService,
    private readonly redis: RedisService
  ) {}

  async manage(user: UserEntity, id: number, action: Action): Promise<DeleteProblemResponseDto> {
    if (!user) return { error: Failure.PERMISSION_DENIED };
    const current = await this.problems.findProblemById(id);
    if (!current) return { error: Failure.NO_SUCH_PROBLEM };
    // Reject unauthorized callers before taking the distributed write lock.
    if (!(await this.access.userHasPermission(user, current, ProblemPermissionType.Delete)))
      return { error: Failure.PERMISSION_DENIED };
    const preview = action === "summary";
    return await this.locks.lockProblemById(id, preview ? "Read" : "Write", async () => {
      const response = await transactionWithRetry<DeleteProblemResponseDto>(
        this.db,
        preview ? "REPEATABLE READ" : "READ COMMITTED",
        async manager => {
          const problem = await lockProblemRow(manager, id, preview ? "pessimistic_read" : "pessimistic_write");
          if (!problem) return { error: Failure.NO_SUCH_PROBLEM };
          const actor = await manager.findOne(UserEntity, {
            where: { id: user.id },
            lock: { mode: "pessimistic_read" }
          });
          if (
            !actor ||
            !(await this.privileges.userHasPrivilege(actor, UserPrivilegeType.ViewSite, manager)) ||
            !(await this.access.userHasPermission(actor, problem, ProblemPermissionType.Delete, undefined, manager))
          )
            return { error: Failure.PERMISSION_DENIED };
          if (preview) return { summary: (await problemDependencies(manager, problem, false)).summary };
          const object = { type: AuditLogObjectType.Problem, id };
          if (action !== "delete") {
            const isArchived = action === "archive";
            if (isArchived !== problem.isArchived) {
              await manager.update(ProblemEntity, id, { isArchived });
              if (!isArchived) publishJudgingData(manager, id);
              await this.invalidateListEditors(manager, id);
              await this.audit.logInTransaction(manager, actor.id, `problem.${action}`, { problemId: id }, object);
            }
            return {};
          }
          const dependencies = await problemDependencies(manager, problem, true);
          const { summary } = dependencies;
          if (!summary.canDelete) return { error: Failure.PROBLEM_IN_USE, summary };
          const localizedContents = await this.problems.getProblemAllLocalizedContents(problem, manager);
          const title =
            localizedContents.find(c => c.locale === problem.locales[0])?.title ||
            localizedContents.find(c => c.title)?.title ||
            `P${id}`;
          const statement = {
            judgeInfo: await this.problems.getProblemJudgeInfo(problem, manager),
            localizedContents,
            samples: await this.problems.getProblemSamples(problem, manager)
          };
          await this.audit.logInTransaction(
            manager,
            actor.id,
            "problem.delete",
            {
              problemId: id,
              title,
              type: problem.type,
              isPublic: problem.isPublic,
              displayId: problem.displayId,
              statement,
              summary
            },
            object
          );
          if (problem.isArchived) await this.invalidateListEditors(manager, id);
          await this.remove(manager, id, dependencies);
          return {};
        }
      );
      if (!response.error && action === "delete") {
        await Promise.all([
          this.submissions.onProblemDeleted(id),
          invalidatePreprocessedJudgeInfo(this.redis.generationCache, id)
        ]);
      }
      return response;
    });
  }

  // A stale editor that never saw a hidden item must not drop its notes after restoration.
  private async invalidateListEditors(manager: EntityManager, id: number) {
    await manager.query(
      "UPDATE study_list SET version = version + 1 WHERE JSON_CONTAINS(items, JSON_OBJECT('problemId', CAST(? AS SIGNED)))",
      [id]
    );
  }

  private async remove(manager: EntityManager, problemId: number, dependencies: ProblemDependencies) {
    // Storage deletion follows the normal grace period and checks surviving file references and retained pins.
    await deferTestDataDeletion(dependencies.files, manager);
    await recordCleanup(manager, "task", dependencies.tasks);
    await this.files.detachAll(manager, problemId);
    await this.permissions.replaceUsersAndGroupsPermissionForObject(
      problemId,
      PermissionObjectType.Problem,
      [],
      [],
      manager
    );
    for (const id of dependencies.discussionIds) {
      // eslint-disable-next-line no-await-in-loop -- Remove each discussion's independent permissions before cascade.
      await this.permissions.replaceUsersAndGroupsPermissionForObject(
        id,
        PermissionObjectType.Discussion,
        [],
        [],
        manager
      );
    }
    if (dependencies.discussionIds.length)
      await manager.delete(TeamResourceEntity, { kind: "discussion", resourceId: In(dependencies.discussionIds) });
    await manager.delete(LocalizedContentEntity, {
      objectId: problemId,
      type: In([LocalizedContentType.ProblemTitle, LocalizedContentType.ProblemContent])
    });
    await manager.delete(HackEntity, { problemId });
    await manager.delete(HackProblemEntity, { problemId });
    // Quotas belong to the entire contest and survive individual set removal.
    await manager.delete(SelfEvalEntity, { problemId });
    await manager.delete(SelfEvalSetEntity, { problemId });
    await this.counts.removeProblem(manager, problemId, () => manager.delete(ProblemEntity, { id: problemId }));
  }
}
