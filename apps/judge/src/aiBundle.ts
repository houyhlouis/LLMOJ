import { createHash } from "crypto";
import fs from "fs";
import path from "path";

import {
  AI_BUNDLE,
  AI_BUNDLE_LIMIT,
  generatedFileLimit,
  bundleMembers,
  bundleTrailer,
  type AiResultFile,
  type AiBundleIdentity
} from "@libreoj/judge-protocol";

/** Stream each file once into the bounded form payload while computing
 * its digest. Large members travel separately and can be copied in S3. */
export async function uploadResults(
  identity: AiBundleIdentity,
  directory: string,
  names: string[],
  sign: (files: { name: string; size: number }[]) => Promise<(data: Buffer, name: string) => Promise<void>>,
  check: () => void
) {
  if (new Set(names).size !== names.length || names.includes(AI_BUNDLE)) throw new Error("Unexpected generated file");
  const files: AiResultFile[] = [];
  for (const name of names) {
    check();
    // eslint-disable-next-line no-await-in-loop -- Bound metadata operations.
    const stat = await fs.promises.lstat(path.join(directory, name));
    if (!stat.isFile() || stat.size > generatedFileLimit(name)) throw new Error("Unexpected generated file");
    files.push({ name, size: stat.size, sha256: "0".repeat(64) });
  }
  const { names: packed, bytes } = bundleMembers(files);
  const size = bytes + bundleTrailer(identity, files, packed).length;
  if (size > AI_BUNDLE_LIMIT) throw new Error("Unexpected generated file");
  const bundle = { ...identity, version: 1 as const, size };
  const separate = files.filter(f => !packed.has(f.name)).map(file => ({ name: file.name, size: file.size }));
  const upload = await sign([...separate, { name: AI_BUNDLE, size }]);
  const payload = Buffer.allocUnsafe(size);
  let position = 0;
  for (const file of files) {
    check();
    const combined = packed.has(file.name);
    const data = combined ? payload.subarray(position, position + file.size) : Buffer.allocUnsafe(file.size);
    const hash = createHash("sha256");
    let offset = 0;
    // eslint-disable-next-line no-await-in-loop -- One private descriptor at a time.
    const stream = (
      await fs.promises.open(
        path.join(directory, file.name),
        // eslint-disable-next-line no-bitwise
        fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW
      )
    ).createReadStream();
    for await (const chunk of stream) {
      check();
      if (offset + chunk.length > data.length) throw new Error("Unexpected generated file");
      hash.update(chunk);
      offset += chunk.copy(data, offset);
    }
    if (offset !== data.length) throw new Error("Unexpected generated file");
    file.sha256 = hash.digest("hex");
    if (combined) position += offset;
    // eslint-disable-next-line no-await-in-loop -- At most one separate file resident alongside the bundle.
    else await upload(data, file.name);
  }
  const trailer = bundleTrailer(identity, files, packed);
  if (position + trailer.length !== size) throw new Error("Unexpected generated file");
  trailer.copy(payload, position);
  await upload(payload, AI_BUNDLE);
  return { files, bundle };
}
