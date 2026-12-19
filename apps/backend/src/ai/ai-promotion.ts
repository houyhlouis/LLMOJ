import { promises as fs } from "fs";
import path from "path";

import { EntityManager, In } from "typeorm";

import { AiExecutionEntity, AiExecutionState } from "./ai-execution.entity";
import type { AiJobEntity } from "./ai.entity";
import { AiError } from "./ai.types";
import type { PublicationSource } from "./ai-testdata-plan";

import { FileEntity } from "../file/file.entity";
import { hashLocalFile } from "../file/file.service";
import { ProblemFileType } from "../problem/problem-file.entity";

// Only the backend can supply this map. A worker's result is untrusted JSON.
export const PROMOTIONS = Symbol("AI generated case transfers");
export const promotionEnabled = () => process.env.LLMOJ_AI_REMOTE_PROMOTION === "1";

export interface Promotion {
  taskId: string;
  operationKey: string;
  name: string;
}

export type PromotedCase = Promotion & { size: number; sha256: string };

/** Bind the reported corpus to the complete set of expected sides. For remote promotion these
 * remain claims until stage() checks every SHA-256 on its sealed, private copy. */
export async function caseSources(
  result: { files: string[]; [PROMOTIONS]?: Map<string, PromotedCase> },
  directory: string,
  count: number,
  prefix: string
) {
  const names = new Set(result.files);
  const promotions = result[PROMOTIONS];
  if (promotions && promotions.size !== 2 * count) throw new AiError("INCOMPLETE_TESTDATA");
  const sources: PublicationSource[] = [];
  const hashes = new Map<string, { size: number; sha256: string }>();
  let totalSize = 0;
  for (let index = 1; index <= count; index++) {
    for (const name of [`${index}.in`, `${index}.out`]) {
      if (!names.has(name)) throw new AiError("INCOMPLETE_TESTDATA");
      let data: string | PromotedCase;
      let sha256: string;
      let size: number;
      if (promotions) {
        data = promotions.get(name);
        if (!data) throw new AiError("INCOMPLETE_TESTDATA");
        ({ sha256, size } = data);
      } else {
        data = path.join(directory, name);
        // eslint-disable-next-line no-await-in-loop -- Bound the file before opening its digest stream.
        const stat = await fs.lstat(data);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16 * 1024 * 1024)
          throw new AiError("INVALID_SANDBOX_FILE");
        size = stat.size;
        // eslint-disable-next-line no-await-in-loop -- One digest stream at a time.
        sha256 = await hashLocalFile(data);
      }
      totalSize += size;
      if (totalSize > 8 * 1024 * 1024 * 1024) throw new AiError("TESTDATA_TOO_LARGE");
      hashes.set(name, { sha256, size });
      sources.push({ type: ProblemFileType.TestData, filename: prefix + name, data, size, sha256 });
    }
  }
  return { sources, hashes, totalSize };
}

export function isPromotion(data: PublicationSource["data"]): data is Promotion {
  return typeof data !== "string" && !Buffer.isBuffer(data);
}

/** Under the problem and job locks, after reserving quota, before creating any private copies. */
export async function authorizePromotions(
  manager: EntityManager,
  job: AiJobEntity,
  current: { ownerId: number; problemId: number },
  sources: PublicationSource[],
  entries: { uuid: string }[],
  retired: { uuid: string }[]
) {
  const transfers = sources.filter(source => isPromotion(source.data));
  if (!transfers.length) return;
  if (job.ownerId !== current.ownerId || job.problemId !== current.problemId) throw new AiError("PERMISSION_DENIED");
  const first = transfers[0].data as Promotion;
  if (!promotionEnabled() || !first?.taskId || !first.operationKey || !job.runToken)
    throw new AiError("INVALID_SANDBOX_RESPONSE");
  const execution = await manager.findOne(AiExecutionEntity, {
    where: {
      jobId: job.id,
      taskId: first.taskId,
      operationKey: first.operationKey,
      operation: "generate",
      state: AiExecutionState.Complete
    },
    lock: { mode: "pessimistic_read" }
  });
  if (
    execution?.result?.status !== "Complete" ||
    !Array.isArray(execution.uploads) ||
    !Array.isArray(execution.result.files)
  )
    throw new AiError("INVALID_SANDBOX_RESPONSE");
  const allowed = new Map(execution.uploads.map(f => [f.name, f.size]));
  const reported = new Map(execution.result.files.map(f => [f.name, f]));
  for (const source of transfers) {
    const { taskId, operationKey, name } = source.data as Promotion;
    if (
      taskId !== execution.taskId ||
      operationKey !== execution.operationKey ||
      source.type !== ProblemFileType.TestData ||
      !/^([1-9]\d{0,3})\.(in|out)$/.test(name) ||
      !source.filename.startsWith("ai-managed-") ||
      !source.filename.endsWith(`-${name}`) ||
      allowed.get(name) !== source.size ||
      reported.get(name)?.size !== source.size ||
      reported.get(name)?.sha256 !== source.sha256
    )
      throw new AiError("INVALID_SANDBOX_RESPONSE");
    reported.delete(name);
  }

  // Only fresh object identities can be written. The normal deferred-deletion path will retain
  // removed registrations used by a pin. Reject an inconsistent old pin before staging any bytes.
  const fresh = new Set(entries.map(f => f.uuid));
  const uuids = [...fresh, ...retired.map(f => f.uuid)];
  const registered = new Map(
    (await manager.find(FileEntity, { where: { uuid: In(uuids) }, select: ["uuid", "sha256"] })).map(file => [
      file.uuid,
      file.sha256
    ])
  );
  if ([...fresh].some(uuid => registered.has(uuid))) throw new AiError("FILE_UUID_EXISTS");
  if (retired.some(file => !registered.has(file.uuid))) throw new AiError("FILE_HASH_MISMATCH");
  const pins: { uuid: string; sha256: string | null }[] = await manager.query(
    "SELECT DISTINCT t.uuid, t.sha256 FROM problem_data_version v, " +
      "JSON_TABLE(v.testData, '$[*]' COLUMNS (uuid char(36) PATH '$.uuid', sha256 char(64) PATH '$.sha256')) t " +
      "WHERE v.problemId = ? AND t.uuid IN (?)",
    [job.problemId, uuids]
  );
  for (const pin of pins)
    if (fresh.has(pin.uuid) || (pin.sha256 != null && registered.get(pin.uuid) !== pin.sha256))
      throw new AiError("FILE_HASH_MISMATCH");
}
