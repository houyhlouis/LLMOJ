import { createHash, randomUUID } from "crypto";
import { createReadStream, promises as fs } from "fs";
import path from "path";

import { pairTestcaseFiles } from "@libreoj/judge-protocol";
import type { EntityManager } from "typeorm";

import type { AiProblemSnapshot } from "./ai-artifact-publisher.service";
import type { AiAttachment } from "./ai-attachment";
import type { AiJobEntity } from "./ai.entity";
import { AiError } from "./ai.types";

import { ArchiveError, extractSafeZip, type ExtractedArchiveFile } from "../archive/safe-zip";
import type { FileService } from "../file/file.service";

export type AttachmentSelection = { digest: string; publicFileIds: string[] };
type Kind = "public_attachment" | "public_header" | "private_helper" | "validation_pair" | "unknown";
export type Entry = Pick<ExtractedArchiveFile, "archivePath" | "filename" | "size"> & {
  id: string;
  kind: Kind;
  selectable: boolean;
  pairId?: string;
  role?: "input" | "output";
};
export type Review = { digest: string; entries: Entry[]; skippedFiles: string[]; originalPrivate: true };
type Header = { id: string; filename: string; code: string };
const hash = (...parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");

export async function attachmentHash(filename: string) {
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(filename)) digest.update(chunk);
  return digest.digest("hex");
}

const interfaceIncludes = new Set(
  (
    "algorithm array bit bitset cassert cctype cfloat climits cmath complex cstddef cstdint cstdio cstdlib cstring " +
    "deque functional initializer_list iomanip iostream iterator limits list map memory numeric optional queue random " +
    "ranges set span sstream stack stdexcept string string_view tuple type_traits unordered_map unordered_set utility " +
    "variant vector bits/stdc++.h"
  ).split(" ")
);

// Reject non-declarations, local includes and preprocessor logic other than
// ordinary header guards. Match the entire directive, including its spacing.
function declarationHeader(code: string) {
  if (/[\uFFFD\0{}]|\\\r?\n/.test(code)) return false;
  const lines = code
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/\/\/[^\r\n]*/g, "")
    .split(/[\r\n]/);
  const declarations = [];
  for (const line of lines) {
    if (!/^\s*#/.test(line)) declarations.push(line);
    else if (!/^\s*#\s*(?:pragma\s+once|ifndef\s+\w+|define\s+\w+|endif)\s*$/.test(line)) {
      const include = /^\s*#\s*include\s*<([^>]+)>\s*$/.exec(line);
      if (!include || !interfaceIncludes.has(include[1])) return false;
    }
  }
  const text = declarations.join(" ").trim();
  if (!text.includes("(") || !text.endsWith(";")) return false;
  return text
    .slice(0, -1)
    .split(";")
    .every(
      part =>
        /^\s*using\s+namespace\s+std\s*$/.test(part) ||
        (/^[\w\s:*&,<>[\].]+\([^;{}#=]*\)\s*(?:noexcept\s*)?$/.test(part) && !/^\s*(?:auto|return)\b/.test(part))
    );
}

async function classify(file: ExtractedArchiveFile, unique: boolean): Promise<Kind> {
  const { archivePath, filename, size } = file;
  const header = /\.(?:h|hpp)$/.test(filename);
  if (/\.(?:cpp|cc|cxx|c|py|sh|java|rs|pas|exe|o|so|a|class|jar|go)$/i.test(filename)) return "private_helper";
  if (
    /(?:^|[./ _-])(?:check(?:er)?|spj|testlib|validat\w*|generator|solver|solution|helper|std|oracle)\d*(?:$|[./ _-])/i.test(
      archivePath
    ) ||
    (!header && /(?:^|[./ _-])(?:grader|manager|interactor|judge)\d*(?:$|[./ _-])/i.test(archivePath))
  )
    return "private_helper";
  if (
    /(?:^|[./ _-])(?:private|secret|hidden|data|test(?:s|data|cases?)?|answers?|inputs?|outputs?|official|internal)\d*(?:$|[./ _-])/i.test(
      archivePath
    ) ||
    /(?:^|\/)\./.test(archivePath) ||
    !size
  )
    return "unknown";
  if (/\.(?:pdf|md|png|jpg|jpeg|webp|gif)$/i.test(filename)) return "public_attachment";
  const basename = path.posix.basename(archivePath);
  if (
    !unique ||
    !/^[A-Za-z_][A-Za-z0-9_.-]*\.(?:h|hpp)$/.test(basename) ||
    basename.includes("..") ||
    basename.includes("__") ||
    size > 128 * 1024
  )
    return "unknown";
  return declarationHeader(await fs.readFile(file.path, "utf8")) ? "public_header" : "unknown";
}

export function checkedSelection(review: Review, value?: AttachmentSelection): AttachmentSelection {
  if (value === undefined) return { digest: review.digest, publicFileIds: [] };
  if (
    !value ||
    typeof value.digest !== "string" ||
    !Array.isArray(value.publicFileIds) ||
    Object.keys(value).some(k => !["digest", "publicFileIds"].includes(k))
  )
    throw new AiError("INVALID_ATTACHMENT_SELECTION");
  if (value.digest !== review.digest) throw new AiError("ATTACHMENT_REVIEW_CHANGED");
  const allowed = new Set(review.entries.filter(e => e.selectable).map(e => e.id));
  for (const id of value.publicFileIds) if (!allowed.delete(id)) throw new AiError("INVALID_ATTACHMENT_SELECTION");
  return { digest: review.digest, publicFileIds: [...value.publicFileIds] };
}

export type Material = {
  review: Review;
  files: ExtractedArchiveFile[];
  pairs: { inputFile: string; outputFile: string }[];
  original: { path: string; size: number; expectedSha256: string };
};

// The review digest still names the signed upload. Only the private storage location changes.
export async function sealAttachment(files: FileService, original: Material["original"]) {
  const uuid = randomUUID();
  try {
    await files.uploadFile(uuid, original.path);
    const { sha256, size } = await files.hashStoredObject(uuid, original.size);
    if (size !== original.size || sha256 !== original.expectedSha256) throw new AiError("ATTACHMENT_REVIEW_CHANGED");
    return {
      uuid,
      async register(manager: EntityManager) {
        if (
          (await files.registerSealedUpload({ uuid, uploadUuid: null, sha256, size }, manager)) === "FILE_UUID_EXISTS"
        )
          throw new AiError("ATTACHMENT_REVIEW_CHANGED");
      }
    };
  } catch (error) {
    await files.discardSealedUpload({ uuid });
    throw error;
  }
}

/** Review and installation consume the same extraction and never reopen the mutable upload. */
export async function withAttachment<T>(
  storage: Pick<FileService, "downloadUploadToPath" | "downloadFileToPath">,
  attachment: AiAttachment,
  type: string,
  consume: (material: Material) => Promise<T>,
  archive?: string
): Promise<T> {
  const root = process.env.HYHOJ_ARCHIVE_WORK_DIRECTORY || "/opt/LLMOJ/data/backend-archives";
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  const dir = await fs.mkdtemp(path.join(root, "ai-attachment-"));
  let extracted = false;
  try {
    const zip = path.join(dir, "original.zip");
    const size = await (
      archive
        ? storage.downloadFileToPath(archive, zip, attachment.size)
        : storage.downloadUploadToPath(attachment.uuid, zip, attachment.size)
    ).catch(() => {
      throw new AiError("ATTACHMENT_SIZE_MISMATCH");
    });
    if (size !== attachment.size || (await fs.stat(zip)).size !== size) throw new AiError("ATTACHMENT_SIZE_MISMATCH");
    const expectedSha256 = await attachmentHash(zip);
    const digest = hash("attachment-v2", attachment.ownerId, attachment.uuid, size, expectedSha256, type);
    const { files, skippedFiles } = await extractSafeZip(
      zip,
      path.join(dir, "files"),
      { archiveBytes: 67108864 },
      { direction: "inputToOutput" },
      "review"
    );
    // Protocol imports also show complete pairs, but only batch tasks can install them.
    const pairs = pairTestcaseFiles(
      files.map(f => f.filename),
      { direction: "inputToOutput" }
    ).pairs.map(({ inputFile, outputFile }) => ({ inputFile, outputFile }));
    const paired = new Map<string, Pick<Entry, "role" | "pairId">>();
    for (const { inputFile, outputFile } of pairs) {
      const pairId = hash(digest, inputFile, outputFile);
      paired.set(inputFile, { pairId, role: "input" });
      paired.set(outputFile, { pairId, role: "output" });
    }
    const counts = new Map<string, number>();
    for (const member of [...files.map(f => f.archivePath), ...skippedFiles]) {
      const key = path.posix.basename(member).toLowerCase();
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const entries: Entry[] = [];
    for (const file of files) {
      const { archivePath, filename, size: bytes } = file;
      const pair = paired.get(filename);
      const basename = path.posix.basename(archivePath);
      // eslint-disable-next-line no-await-in-loop -- Inspect at most one bounded header at a time.
      const kind = pair ? "validation_pair" : await classify(file, counts.get(basename.toLowerCase()) === 1);
      entries.push({
        id: hash(digest, archivePath),
        archivePath,
        filename: kind === "public_header" ? basename : filename,
        size: bytes,
        kind,
        selectable: kind === "public_header" || kind === "public_attachment",
        ...pair
      });
    }
    extracted = true;
    return await consume({
      review: { digest, entries, skippedFiles, originalPrivate: true },
      files,
      pairs,
      original: { path: zip, size, expectedSha256 }
    });
  } catch (error) {
    if (error instanceof ArchiveError) throw new AiError(error.code);
    if (error instanceof AiError) throw error;
    // Filesystem and decoder diagnostics may contain paths from the private archive.
    if (!extracted || error?.path || error?.syscall) throw new AiError("INVALID_ZIP");
    throw error;
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

export async function selectedAttachments(material: Material, selection: AttachmentSelection) {
  const selected = new Set(selection.publicFileIds);
  const headers: Header[] = [];
  const files: (ExtractedArchiveFile & { expectedSha256: string })[] = [];
  let remaining = 256 * 1024;
  for (const [index, entry] of material.review.entries.entries()) {
    if (!selected.has(entry.id)) continue;
    const file = { ...material.files[index], filename: entry.filename };
    // eslint-disable-next-line no-await-in-loop -- Hash selected files serially with bounded memory.
    files.push({ ...file, expectedSha256: await attachmentHash(file.path) });
    if (entry.kind === "public_header" && file.size <= remaining && headers.length < 16) {
      remaining -= file.size;
      // eslint-disable-next-line no-await-in-loop -- Enforce the cumulative prompt budget.
      headers.push({ id: entry.id, filename: file.filename, code: await fs.readFile(file.path, "utf8") });
    }
  }
  return { files, headers };
}

/** A pre-review checkpoint may contain arbitrary source files. Never reuse those references. */
export function releasedHeaders(job: AiJobEntity) {
  const selection = job.input?.attachmentSelection;
  const context = job.state.attachmentContext;
  if (!selection || context?.digest !== selection.digest || !Array.isArray(context.headers)) return [];
  if (!Array.isArray(selection.publicFileIds)) return [];
  const ids = new Set(selection.publicFileIds);
  const headers: { filename: string; code: string }[] = [];
  let remaining = 256 * 1024;
  for (const h of context.headers) {
    if (!h || !ids.delete(h.id) || typeof h.filename !== "string" || typeof h.code !== "string") continue;
    if (headers.length === 16 || Buffer.byteLength(h.code) > remaining) break;
    remaining -= Buffer.byteLength(h.code);
    headers.push({ filename: h.filename, code: h.code });
  }
  return headers;
}

export function privateHeaderAlias(snapshot: AiProblemSnapshot, name: string) {
  return Object.values(snapshot.judgeInfo?.extraSourceFiles || {}).some(aliases =>
    Object.keys(aliases || {}).some(alias => alias.toLowerCase() === name.toLowerCase())
  );
}

export function generatedPublicHeaders(job: AiJobEntity, snapshot: AiProblemSnapshot) {
  const names = new Set<string>(job.state.protocolPublicHeaderNames || []);
  const sources: Record<string, string> = job.state.protocolExtraSourceFiles || {};
  return Object.fromEntries(
    Object.entries(sources).filter(([name]) => names.has(name) && !privateHeaderAlias(snapshot, name))
  );
}
