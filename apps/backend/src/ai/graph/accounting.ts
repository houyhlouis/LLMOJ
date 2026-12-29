import { In, type EntityManager } from "typeorm";
import { storageCounts, validStorage, STORAGE_LEGS } from "@libreoj/judge-protocol";

import { AiUsageEntity } from "../ai-usage.entity";
import { AiReservationEntity } from "../ai-reservation.entity";
import { AiVerificationReceiptEntity } from "../ai-verification-receipt.entity";
import { AiArtifactEntity } from "../artifact/artifact.entity";
import { accountRequests } from "../observability/accounting";
import type { JobScope } from "../v2/contracts";
import { identity } from "../operation/job-lock";

/** Count one verified summary per physical invocation. Graph proofs point to that invocation and add no work. */
export function verificationUsage(rows: AiVerificationReceiptEntity[]) {
  const attempts = new Set<string>();
  const transfers = new Set<string>();
  const storage = storageCounts();
  let freshBuilds = 0;
  let compilerSteps = 0;
  let launches = 0;
  let comparisons = 0;
  let complete = true;
  for (const { summary, attemptId, id } of rows) {
    if (summary?.kind === "operation" && !attempts.has(attemptId)) {
      attempts.add(attemptId);
      const { counters } = summary;
      freshBuilds += counters.freshBuilds;
      compilerSteps += counters.compilerSteps;
      if (counters.programLaunches == null || counters.comparisons == null) complete = false;
      else {
        launches += counters.programLaunches;
        comparisons += counters.comparisons;
      }
    }
    if (summary?.kind === "storage" && validStorage(summary.counts) && !transfers.has(id)) {
      transfers.add(id);
      for (const leg of STORAGE_LEGS) {
        storage[leg].requests += summary.counts[leg].requests;
        storage[leg].bytes += summary.counts[leg].bytes;
      }
    }
  }
  const known = attempts.size > 0;
  return {
    attempts: attempts.size,
    storage: transfers.size ? storage : null,
    freshBuilds: known ? freshBuilds : null,
    compilerSteps: known ? compilerSteps : null,
    launches: known && complete ? launches : null,
    comparisons: known && complete ? comparisons : null
  };
}

export async function jobAccount(manager: EntityManager, scope: JobScope) {
  const where = identity(scope);
  const requests = await manager.find(AiUsageEntity, { where, order: { createdAt: "ASC", id: "ASC" }, take: 8193 });
  const reservations = await manager.findBy(AiReservationEntity, where);
  const summaries = await manager.findBy(AiVerificationReceiptEntity, {
    jobId: scope.jobId,
    kind: In(["operation", "storage"])
  });
  const measured = await manager
    .createQueryBuilder(AiVerificationReceiptEntity, "receipt")
    .select("SUM(JSON_VALUE(receipt.summary, '$.item.timeMs'))", "cpuMs")
    .where({ jobId: scope.jobId, kind: In(["build", "run", "comparison"]), fresh: 1 })
    .getRawOne();
  const searchCpuMs = summaries.reduce(
    (sum, { summary }) => sum + (summary.kind === "operation" ? summary.unusedSearch?.cpuMs || 0 : 0),
    0
  );
  const totals = await manager
    .createQueryBuilder(AiArtifactEntity, "a")
    .select("COUNT(*)", "artifacts")
    .addSelect("COALESCE(SUM(a.size),0)", "bytes")
    .where(where)
    .getRawOne();
  return {
    version: 1,
    provider: accountRequests(requests.slice(0, 8192), requests.length > 8192),
    heldTokens: reservations.reduce((sum, item) => sum + Number(item.tokens), 0),
    outstanding: reservations.filter(item => !item.settledAt).length,
    verifier: {
      ...verificationUsage(summaries),
      reportedCpuMs: measured.cpuMs == null && !searchCpuMs ? null : Number(measured.cpuMs ?? 0) + searchCpuMs
    },
    artifacts: Number(totals.artifacts),
    storedBytes: Number(totals.bytes)
  };
}
