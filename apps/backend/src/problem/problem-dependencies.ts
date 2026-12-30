import { EntityManager } from "typeorm";

import { ProblemEntity } from "./problem.entity";

import type { ProblemDeletionSummaryDto } from "./dto";

import { ContestProblemEntity } from "../contest/contest-problem.entity";
import { sqlIdEquals, sqlTextId } from "../database/database.utils";

export interface ProblemDependencies {
  summary: ProblemDeletionSummaryDto;
  files: string[];
  tasks: string[];
  discussionIds: number[];
}

// Read the same dependency graph for preview and deletion. The latter already owns the problem row,
// so a new slot or submission cannot acquire its parent FK until this decision has committed.
export async function problemDependencies(
  manager: EntityManager,
  problem: ProblemEntity,
  lock: boolean
): Promise<ProblemDependencies> {
  const { id } = problem;
  const slots = manager
    .createQueryBuilder(ContestProblemEntity, "slot")
    .select(["slot.id", "slot.contestId", "slot.attachments"])
    .where({ problemId: id });
  if (lock) slots.setLock("pessimistic_write");
  const contests = await slots.getMany();
  // A slot can have been removed while historical evaluation records or batch pins remain.
  const linkedContests: { id: number }[] = await manager.query(
    `SELECT DISTINCT c.id FROM contest c JOIN (
       SELECT contestId FROM submission WHERE problemId=? AND contestId IS NOT NULL
       UNION SELECT contestId FROM hack WHERE problemId=? AND contestId IS NOT NULL
       UNION SELECT contestId FROM self_eval WHERE problemId=? AND contestId IS NOT NULL
       UNION SELECT contestId FROM self_eval_set WHERE problemId=? AND contestId IS NOT NULL
       UNION SELECT contestId FROM contest_rejudge_batch
         WHERE JSON_CONTAINS(pins, JSON_OBJECT('problemId', CAST(? AS SIGNED)))
     ) linked ON linked.contestId=c.id`,
    Array(5).fill(id)
  );
  const contestIds = new Set([...contests.map(row => row.contestId), ...linkedContests.map(row => row.id)]);
  const [counts] = await manager.query(
    `SELECT
       (SELECT COUNT(*) FROM submission WHERE problemId=? AND contestId IS NULL AND contestProblemId IS NULL) practice,
       (SELECT COUNT(*) FROM (
          SELECT id FROM submission WHERE problemId=? AND (contestId IS NOT NULL OR contestProblemId IS NOT NULL)
          UNION SELECT submissionId FROM contest_rejudge_item WHERE problemId=?
        ) grades) retained,
       (SELECT COUNT(*) FROM problem_data_version_keep k JOIN problem_data_version v ON v.id=k.problemDataVersionId
          WHERE v.problemId=?) keptVersions,
       (SELECT COUNT(*) FROM study_list WHERE JSON_CONTAINS(items, JSON_OBJECT('problemId', CAST(? AS SIGNED)))) studyLists,
       (SELECT COUNT(*) FROM (
          SELECT teamId FROM team_resource WHERE kind='problem' AND resourceId=?
          UNION SELECT teamId FROM team_assignment WHERE JSON_CONTAINS(items, JSON_OBJECT('problemId', CAST(? AS SIGNED)))
        ) owners) teams,
       (SELECT COUNT(*) FROM ai_job WHERE problemId=?) aiJobs,
       (SELECT COUNT(*) FROM hack WHERE problemId=?) hacks,
       (SELECT COUNT(*) FROM self_eval WHERE problemId=?) selfEvals,
       (SELECT COUNT(*) FROM self_eval_set WHERE problemId=?) selfEvalSets`,
    Array(11).fill(id)
  );
  const discussions: { id: number }[] = await manager.query("SELECT id FROM discussion WHERE problemId=?", [id]);

  // A missing queue row does not make pending work safe to discard. Retired tasks may still have a leased job.
  const work: { taskId: string; pending: number }[] = await manager.query(
    `SELECT ${sqlTextId("taskId")} taskId, (status='Pending' OR (taskId IS NOT NULL AND status <> 'Canceled')) pending
       FROM submission WHERE problemId=? AND (taskId IS NOT NULL OR status='Pending')
     UNION ALL SELECT ${sqlTextId("taskId")}, status<>'Canceled'
       FROM hack WHERE problemId=? AND (taskId IS NOT NULL OR status IN ('Pending','Running'))
     UNION ALL SELECT ${sqlTextId("taskId")}, status<>'Canceled'
       FROM self_eval WHERE problemId=? AND (taskId IS NOT NULL OR status IN ('Pending','Running'))
     UNION ALL SELECT ${sqlTextId("taskId")}, status<>'Canceled'
       FROM self_eval_set WHERE problemId=? AND (taskId IS NOT NULL OR status IN ('Pending','Running'))
     UNION ALL SELECT ${sqlTextId("taskId")}, 1
       FROM contest_rejudge_item WHERE problemId=? AND status IN ('queued','dispatched','failed')
     UNION ALL SELECT NULL, 1 FROM ai_job WHERE problemId=? AND status IN ('queued','running')
     UNION ALL SELECT ${sqlTextId("e.taskId")}, e.state IN ('Queued','Running') FROM ai_execution e JOIN ai_job j
       ON ${sqlIdEquals("e.jobId", "j.id")} WHERE j.problemId=?
     UNION ALL SELECT NULL, 1 FROM ai_testdata_manifest WHERE problemId=? AND state IN ('staging','sealed','pending')
     UNION ALL SELECT ${sqlTextId("s.taskId")}, s.active FROM ai_candidate_score s JOIN ai_testdata_manifest m
       ON ${sqlIdEquals("s.manifestId", "m.id")} WHERE m.problemId=?`,
    Array(9).fill(id)
  );
  const pendingWork = work.filter(row => Number(row.pending)).length;
  const tasks = work.filter(row => row.taskId && !Number(row.pending)).map(row => row.taskId);
  const files: { uuid: string }[] = await manager.query(
    `SELECT ${sqlTextId("uuid")} uuid FROM problem_file WHERE problemId=?
     UNION SELECT ${sqlTextId("d.fileUuid")} FROM submission_detail d JOIN submission s ON d.submissionId=s.id
       WHERE s.problemId=? AND d.fileUuid IS NOT NULL
     UNION SELECT ${sqlTextId("f.uuid")}
       FROM problem_data_version v, JSON_TABLE(v.testData, '$[*]' COLUMNS(uuid char(36) PATH '$.uuid')) f
       WHERE v.problemId=?
     UNION SELECT ${sqlTextId("f.uuid")}
       FROM hack h, JSON_TABLE(h.snapshot, '$.testData.*' COLUMNS(uuid char(36) PATH '$')) f WHERE h.problemId=?
     UNION SELECT ${sqlTextId("f.uuid")}
       FROM self_eval e, JSON_TABLE(e.snapshot, '$.testData.*' COLUMNS(uuid char(36) PATH '$')) f WHERE e.problemId=?
     UNION SELECT ${sqlTextId("f.uuid")}
       FROM self_eval_set e, JSON_TABLE(e.snapshot, '$.testData.*' COLUMNS(uuid char(36) PATH '$')) f WHERE e.problemId=?`,
    Array(6).fill(id)
  );
  const owned = new Set(files.map(row => row.uuid).filter(Boolean));
  // Staged imports and private manifests have independent ownership and expiry workers.
  const reserved: { uuid: string }[] = await manager.query(
    `SELECT ${sqlTextId("sealedUuid")} uuid FROM problem_archive_upload WHERE problemId=? AND sealedUuid IS NOT NULL
     UNION SELECT ${sqlTextId("f.uuid")}
       FROM ai_manifest_file f JOIN ai_testdata_manifest m
       ON ${sqlIdEquals("f.manifestId", "m.id")} WHERE m.problemId=?`,
    [id, id]
  );
  const linked = new Set([...owned, ...reserved.map(row => row.uuid)]);
  for (const slot of contests) for (const attachment of slot.attachments) linked.add(attachment.uuid);
  return {
    summary: {
      isArchived: problem.isArchived,
      canDelete: !contestIds.size && !Number(counts.retained) && !Number(counts.keptVersions) && !pendingWork,
      contests: contestIds.size,
      retainedGrades: Number(counts.retained),
      keptVersions: Number(counts.keptVersions),
      pendingWork,
      practiceSubmissions: Number(counts.practice),
      hacks: Number(counts.hacks),
      selfEvals: Number(counts.selfEvals),
      selfEvalSets: Number(counts.selfEvalSets),
      aiJobs: Number(counts.aiJobs),
      teams: Number(counts.teams),
      studyLists: Number(counts.studyLists),
      discussions: discussions.length,
      files: linked.size
    },
    tasks: [...new Set(tasks)],
    files: [...owned],
    discussionIds: discussions.map(d => d.id)
  };
}
