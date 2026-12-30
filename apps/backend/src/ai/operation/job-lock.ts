import { aiContractDigest } from "@libreoj/judge-protocol";
import type { EntityManager } from "typeorm";

import { AiJobEntity, type AiJobStatus } from "../ai.entity";
import { AiError } from "../ai.types";
import { ref, scope, type JobScope, type Ref } from "../v2/contracts";
import { check, uuid } from "../v2/schema";

export const EMPTY_HEAD = aiContractDigest({ version: 1, entries: [] });
export interface JobRun extends JobScope {
  runToken: string;
}

export interface LockedJob extends JobRun {
  status: AiJobStatus;
  attempt: number;
  revision: number;
  problemId: number | null;
  head: Ref | null;
}

export async function clock(manager: EntityManager) {
  const [{ seconds }] = await manager.query("SELECT UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3)) AS seconds");
  return new Date(Math.round(Number(seconds) * 1000));
}

export function identity({ ownerId, jobId }: JobScope) {
  return scope.parse({ ownerId, jobId });
}

/** All job-scoped writes take this lock first. Never hydrate legacy source state for a lease or event. */
export async function lockJob(manager: EntityManager, job: JobScope, graphOnly = true): Promise<LockedJob> {
  check(manager.queryRunner?.isTransactionActive);
  const query = manager
    .createQueryBuilder(AiJobEntity, "j")
    .select("j.status", "status")
    .addSelect("j.problemId", "problemId")
    .addSelect("j.runToken", "runToken")
    .addSelect("j.attempt", "attempt")
    .addSelect("j.revision", "revision")
    .addSelect(graphOnly ? "JSON_EXTRACT(j.state, '$.workspace')" : "NULL", "workspace")
    .where("j.id = :jobId AND CASE WHEN j.ownerId = :ownerId THEN 1 ELSE 0 END = 1", identity(job))
    .setLock("pessimistic_write");
  if (graphOnly) query.andWhere("JSON_VALUE(j.input, '$.engine') = 'graph'");
  const row = await query.getRawOne();
  if (!row) throw new AiError("NO_SUCH_JOB");
  const { workspace, ...fields } = row;
  const head = workspace == null ? null : ref.parse(typeof workspace === "string" ? JSON.parse(workspace) : workspace);
  return { ...identity(job), ...fields, head };
}

export async function lockRun(manager: EntityManager, run: JobRun) {
  const job = await lockJob(manager, run);
  if (job.status !== "running" || job.runToken !== uuid.parse(run.runToken)) throw new AiError("JOB_LEASE_LOST");
  return job;
}
