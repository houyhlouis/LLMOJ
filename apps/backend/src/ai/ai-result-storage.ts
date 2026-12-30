import { createHash } from "crypto";

import type { AiExecutionProgress } from "@libreoj/judge-protocol";

import type { AiExecutionEntity } from "./ai-execution.entity";
import { AiError } from "./ai.types";

import type { FileService } from "../file/file.service";

// Leave room for upload declarations, the result manifest and SQL framing.
// The same aggregate ceiling applies to local and remote verification evidence.
export const INLINE_RESULT_BYTES = 4 * 1024 * 1024;
const MAX_RESULT_BYTES = 48 * 1024 * 1024;
const invalid = () => new AiError("INVALID_SANDBOX_RESPONSE");
const hash = (data: Buffer) => createHash("sha256").update(data).digest("hex");

export function splitResult(progress: AiExecutionProgress) {
  const part = progress.status === "Complete" ? progress.result : progress.partialExecution;
  if (!part) return undefined;
  const text = JSON.stringify(part);
  const size = Buffer.byteLength(text);
  if (size <= INLINE_RESULT_BYTES) return undefined;
  if (size > MAX_RESULT_BYTES) throw invalid();
  const data = Buffer.from(text);
  const metadata = { ...progress };
  delete metadata.result;
  delete metadata.partialExecution;
  return { data, metadata: { ...metadata, payload: { size, sha256: hash(data) } } };
}

/** The database decides which result won the lease. Its digest also selects
 * a distinct temporary object, so a late writer cannot overwrite that result. */
export async function loadResult(files: Pick<FileService, "readObject">, prefix: string, execution: AiExecutionEntity) {
  const progress = execution.result;
  const payload = progress?.payload;
  if (!payload) return;
  if (
    !Number.isSafeInteger(payload.size) ||
    payload.size <= INLINE_RESULT_BYTES ||
    payload.size > MAX_RESULT_BYTES ||
    !/^[0-9a-f]{64}$/.test(payload.sha256)
  )
    throw invalid();
  const data = await files.readObject(prefix + payload.sha256, payload.size);
  if (data.length !== payload.size || hash(data) !== payload.sha256) throw invalid();
  const value = JSON.parse(data.toString("utf8"));
  if (progress.status === "Complete") progress.result = value;
  else progress.partialExecution = value;
  delete progress.payload;
}
