import { createHash } from "crypto";

import {
  AI_BUNDLE,
  AI_BUNDLE_LIMIT,
  bundleMembers,
  bundleTrailer,
  type AiBundle,
  type AiResultFile,
  type AiBundleIdentity
} from "@libreoj/judge-protocol";

import { AiError } from "./ai.types";

/** Authenticate the entire table and every packed member before exposing
 * any bytes, including when the operation is being recollected. */
export async function unpackResults(
  identity: AiBundleIdentity,
  descriptor: AiBundle,
  files: AiResultFile[],
  signed: Map<string, number>,
  read: (bytes: number) => Promise<Buffer>
) {
  const refuse = () => new AiError("INVALID_SANDBOX_FILE");
  if (
    !identity.attemptId ||
    descriptor.version !== 1 ||
    descriptor.jobId !== identity.jobId ||
    descriptor.operationKey !== identity.operationKey ||
    descriptor.taskId !== identity.taskId ||
    descriptor.attemptId !== identity.attemptId ||
    files.some(file => file.name === AI_BUNDLE)
  )
    throw refuse();
  const { names, bytes } = bundleMembers(files);
  const trailer = bundleTrailer(identity, files, names);
  if (
    bytes + trailer.length !== descriptor.size ||
    descriptor.size > AI_BUNDLE_LIMIT ||
    signed.get(AI_BUNDLE) !== descriptor.size ||
    files.some(f => (names.has(f.name) ? signed.has(f.name) : signed.get(f.name) !== f.size)) ||
    [...signed.keys()].filter(name => !name.startsWith("evidence/")).length !== files.length - names.size + 1
  )
    throw refuse();
  const data = await read(descriptor.size);
  if (data.length !== descriptor.size || !data.subarray(bytes).equals(trailer)) throw refuse();
  const result = new Map<string, Buffer>();
  let offset = 0;
  for (const file of files) {
    if (!names.has(file.name)) continue;
    const member = data.subarray(offset, offset + file.size);
    if (createHash("sha256").update(member).digest("hex") !== file.sha256) throw refuse();
    offset += file.size;
    result.set(file.name, member);
  }
  return result;
}
