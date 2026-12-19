import { createHash } from "crypto";

import { EntityManager, In } from "typeorm";

import { compareTestcaseFilenames } from "@libreoj/judge-protocol";

import type { AiProblemSnapshot } from "./ai-artifact-publisher.service";
import type { Promotion } from "./ai-promotion";
import { automaticAllocationSnapshot } from "./ai-allocation-review";
import { declaredAiPublicHeaderNames } from "./ai-protocol";
import { AiError } from "./ai.types";
import { AiTestdataManifestEntity, AiManifestFileEntity, ManifestFile } from "./ai-testdata-manifest.entity";

import { ProblemFileEntity, ProblemFileType } from "../problem/problem-file.entity";
import { canonicalJson } from "../problem/canonical-json";
import { judgeDataDigest } from "../problem/problem-judge-data-report";
import { ProblemType, ProblemEntity } from "../problem/problem.entity";
import { isValidFilename } from "../common/validators";

export interface PublicationSource {
  filename: string;
  type: ProblemFileType;
  data: string | Buffer | Promotion;
  sha256: string;
  size: number;
}

export function sourceFile(filename: string, data: Buffer, type = ProblemFileType.TestData) {
  return { filename, data, type, size: data.length, sha256: createHash("sha256").update(data).digest("hex") };
}

export function publicHeaderSources(
  sources: Record<string, string>,
  publicNames: string[],
  snapshot: AiProblemSnapshot,
  existing: Pick<ProblemFileEntity, "filename">[]
) {
  const declared = new Set([
    ...publicNames,
    ...declaredAiPublicHeaderNames(snapshot.statements),
    ...existing.map(f => f.filename)
  ]);
  const selected = Object.entries(sources).filter(([name]) => declared.has(name) && /\.(?:h|hpp)$/.test(name));
  if (
    selected.length > 16 ||
    selected.some(
      ([name, source]) =>
        !/^[A-Za-z0-9_][A-Za-z0-9_.-]*\.(?:h|hpp)$/.test(name) ||
        name.includes("..") ||
        typeof source !== "string" ||
        Buffer.byteLength(source) > 256 * 1024
    )
  )
    throw new AiError("INVALID_AI_PROTOCOL");
  return selected.map(([name, source]) => sourceFile(name, Buffer.from(source), ProblemFileType.AdditionalFile));
}

const hash = (value: unknown) => createHash("sha256").update(canonicalJson(value)).digest("hex");

export function publicationBase(snapshot: AiProblemSnapshot, rows: ProblemFileEntity[], problem: ProblemEntity) {
  return hash({
    snapshot,
    displayId: problem?.displayId,
    locales: problem?.locales,
    publicTime: problem?.publicTime ? +problem.publicTime : null,
    files: rows
      .map(f => [f.type, f.filename, f.uuid])
      .sort(([a, b], [c, d]) => a.localeCompare(c) || compareTestcaseFilenames(b, d))
  });
}

export function publicationDigest(base: string, type: ProblemType, judgeInfo: unknown, files: ManifestFile[]) {
  return hash({
    version: 1,
    base,
    data: judgeDataDigest(
      type,
      judgeInfo,
      files.filter(f => f.type === ProblemFileType.TestData)
    ),
    headers: files
      .filter(f => f.type === ProblemFileType.AdditionalFile)
      .map(f => [f.filename, f.size, f.sha256])
      .sort(([a], [b]) => compareTestcaseFilenames(String(a), String(b)))
  });
}

export function validatePublicationFiles(files: PublicationSource[]) {
  const names = new Set<string>();
  for (const file of files) {
    const name = `${file.type}/${file.filename.toLowerCase()}`;
    if (
      !isValidFilename(file.filename) ||
      file.filename.length > 256 ||
      // eslint-disable-next-line no-control-regex -- Storage keys must not contain control bytes.
      /[\\\u0000-\u001f\u007f]/u.test(file.filename) ||
      names.has(name)
    )
      throw new AiError("GENERATOR_FILENAME_CONFLICT");
    if (!/^[0-9a-f]{64}$/.test(file.sha256) || !Number.isSafeInteger(file.size) || file.size < 0)
      throw new AiError("INVALID_SANDBOX_FILE");
    names.add(name);
  }
}

export function currentTestcases(snapshot: AiProblemSnapshot, files: ProblemFileEntity[]) {
  const subtasks =
    snapshot.judgeInfo.subtasks ??
    automaticAllocationSnapshot(snapshot.judgeInfo, files, snapshot.type !== ProblemType.Traditional).judgeInfo
      .subtasks;
  return (subtasks ?? []).flatMap(group => group.testcases || []);
}

/** Compare multisets so a repeated tiny-domain case can only match as often as it occurred. */
export function caseChanges(
  snapshot: AiProblemSnapshot,
  previous: ProblemFileEntity[],
  hashes: Record<string, string>,
  proposed: { subtasks?: { testcases?: { inputFile?: string; outputFile?: string }[] }[] },
  files: ManifestFile[]
) {
  const oldHashes = new Map(previous.map(f => [f.filename, hashes[f.uuid] || f.uuid]));
  const newHashes = new Map(oldHashes);
  for (const f of files) if (f.type === ProblemFileType.TestData) newHashes.set(f.filename, f.sha256);
  const keys = (subtasks: typeof proposed.subtasks, byName: Map<string, string>) =>
    (subtasks ?? []).flatMap(s =>
      (s.testcases ?? []).map(c => JSON.stringify([byName.get(c.inputFile), byName.get(c.outputFile)]))
    );
  const before = keys([{ testcases: currentTestcases(snapshot, previous) }], oldHashes);
  const after = keys(proposed.subtasks, newHashes);
  const counts = new Map<string, number>();
  for (const key of before) counts.set(key, (counts.get(key) ?? 0) + 1);
  let kept = 0;
  for (const key of after) {
    const n = counts.get(key) ?? 0;
    if (n) {
      counts.set(key, n - 1);
      kept++;
    }
  }
  return { added: after.length - kept, removed: before.length - kept, kept };
}

/** Resolve the exact private proposal using original filename/UUID ownership. Used by inspection, shadow judging and activation. */
export async function manifestLayout(
  manager: EntityManager,
  problem: ProblemEntity,
  existing: ProblemFileEntity[],
  staged: ManifestFile[],
  info: AiTestdataManifestEntity["judgeInfo"]
) {
  const installed = await manager.findBy(AiTestdataManifestEntity, { problemId: problem.id, installed: true });
  const owned = new Map<string, string>(
    installed.length
      ? (
          await manager.findBy(AiManifestFileEntity, {
            manifestId: In(installed.map(m => m.id)),
            type: ProblemFileType.TestData
          })
        ).map(f => [f.uuid, f.filename] as [string, string])
      : []
  );
  const byName = new Map(staged.map(f => [`${f.type}/${f.filename.toLowerCase()}`, f]));
  const references = new Set<string>();
  const collect = (value: unknown) => {
    if (typeof value === "string") references.add(value);
    else if (value && typeof value === "object") Object.values(value).forEach(collect);
  };
  collect(info);
  const remove = existing.filter(file => {
    const replacement = byName.get(`${file.type}/${file.filename.toLowerCase()}`);
    if (replacement) {
      if (
        file.filename !== replacement.filename ||
        replacement.type === ProblemFileType.AdditionalFile ||
        replacement.filename.startsWith("ai-managed-")
      )
        throw new AiError("FILE_ALREADY_EXISTS");
      return true;
    }
    return (
      file.type === ProblemFileType.TestData && owned.get(file.uuid) === file.filename && !references.has(file.filename)
    );
  });
  const removed = new Set(remove);
  const keep = existing.filter(f => !removed.has(f));
  return {
    installed,
    remove,
    keep,
    proposed: [...keep, ...staged.map(f => Object.assign(new ProblemFileEntity(), f, { problemId: problem.id }))]
  };
}
