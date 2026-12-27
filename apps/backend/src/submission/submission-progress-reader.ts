import { Repository } from "typeorm";

import { SubmissionEntity } from "./submission.entity";

import { applyPublishedGrade, joinPublishedScore } from "../contest/contest-publication";
import { prefetchTeamResources } from "../team/team-access";
import { JudgeJobEntity, JudgeJobState } from "../judge/judge-job.entity";

export interface ProgressRead {
  problem: boolean;
  result: boolean;
}

export type ProgressSubmission = SubmissionEntity & { progressJob?: Pick<JudgeJobEntity, "fence"> };

// The second observation and live delivery read the current task, lease and terminal image
// together. Do not load source or testcase results for a metadata subscription.
export async function progressRows(repo: Repository<SubmissionEntity>, ids: number[], options: ProgressRead) {
  const query = repo
    .createQueryBuilder("s")
    .where("s.id IN (:...ids)", { ids })
    .leftJoinAndMapOne(
      "s.progressJob",
      JudgeJobEntity,
      "job",
      "job.taskId=BINARY s.taskId AND job.state=:leased AND job.leaseUntil>NOW(3)",
      { leased: JudgeJobState.Leased }
    )
    .select([
      "s.id",
      "s.status",
      "s.score",
      "s.taskId",
      "s.submitterId",
      "s.problemId",
      "s.contestId",
      "s.isPublic",
      "s.submitTime",
      "s.codeLanguage",
      "s.answerSize",
      "s.timeUsed",
      "s.memoryUsed",
      "s.totalOccupiedTime",
      "job.taskId",
      "job.fence"
    ]);
  if (options.problem) query.innerJoinAndSelect("s.problem", "problem");
  if (options.result) query.leftJoin("s.detail", "detail").addSelect(["detail.submissionId", "detail.result"]);
  const { entities: rows, raw } = await joinPublishedScore(query, options.result).getRawAndEntities<{
    s_id: number;
    effective?: string;
  }>();
  const overrides = new Map(raw.filter(row => !!row.effective).map(row => [row.s_id, row.effective]));
  if (overrides.size)
    await Promise.all(
      rows.map(async row => {
        if (overrides.has(row.id))
          applyPublishedGrade(row, overrides.get(row.id), options.result ? await row.detail : undefined);
      })
    );
  if (rows.length > 1)
    await Promise.all([
      prefetchTeamResources(
        repo.manager.connection,
        "problem",
        rows.filter(s => !s.contestId).map(s => s.problemId)
      ),
      prefetchTeamResources(repo.manager.connection, "contest", rows.map(s => s.contestId).filter(Boolean))
    ]);
  return rows;
}
