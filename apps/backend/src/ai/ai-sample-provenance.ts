import type { AiSampleSnapshot, AiRunnerCapabilities } from "@libreoj/judge-protocol";
import { EntityManager, In } from "typeorm";

import { AiGeneratedFileEntity } from "./ai-generated-file.entity";
import { AiManifestFileEntity } from "./ai-testdata-manifest.entity";
import { bindSampleOrigins, protectedInputs, type ValidationOrigin } from "./ai-sample-origin";
import type { SampleLease } from "./ai-sample-snapshot";

import { isAiManifestObject } from "../file/ai-manifest-object";

export { protectedInputs, sampleOrigin } from "./ai-sample-origin";

/** Also used for unclassified imports. Neither changing an object's name nor dropping
 * an old registration can release these bytes as an author's validation example. */
export async function rememberProtectedFiles(manager: EntityManager, problemId: number, hashes: string[]) {
  if (hashes.length)
    await manager.upsert(
      AiGeneratedFileEntity,
      [...new Set(hashes)].sort().map(sha256 => ({ problemId, sha256 })),
      ["problemId", "sha256"]
    );
}

export async function copyProtectedFiles(manager: EntityManager, sourceId: number, destinationId: number) {
  const { metadata } = manager.getRepository(AiGeneratedFileEntity);
  const table = metadata.connection.driver.escape(metadata.tableName);
  await manager.query(`INSERT INTO ${table} (problemId,sha256) SELECT ?,sha256 FROM ${table} WHERE problemId=?`, [
    destinationId,
    sourceId
  ]);
}

/** Only look up the selected objects. A portable package must never enumerate unrelated history. */
export async function protectedFileHashes(
  manager: EntityManager,
  problemId: number,
  files: { uuid: string; sha256: string }[]
) {
  if (!files.length) return new Set<string>();
  const owned = new Set(
    (await manager.findBy(AiManifestFileEntity, { uuid: In(files.map(file => file.uuid)) })).map(file => file.uuid)
  );
  const generated = new Set(
    (
      await manager.findBy(AiGeneratedFileEntity, {
        problemId,
        sha256: In(files.map(file => file.sha256))
      })
    ).map(row => row.sha256)
  );
  for (const { uuid, sha256 } of files) if (isAiManifestObject(uuid) || owned.has(uuid)) generated.add(sha256);
  return generated;
}

export async function classifySamples(manager: EntityManager, problemId: number, lease: SampleLease) {
  const { files, snapshot } = lease;
  const generated = await protectedFileHashes(
    manager,
    problemId,
    files.flatMap(pair => [
      { uuid: pair.inputUuid, sha256: snapshot.hashes[pair.inputFile] },
      { uuid: pair.outputUuid, sha256: snapshot.hashes[pair.outputFile] }
    ])
  );
  const protectedFile = (name: string) => !snapshot.hashes[name] || generated.has(snapshot.hashes[name]);
  const origins = new Map<string, ValidationOrigin>();
  for (const pair of files) {
    const protectedPair = protectedFile(pair.inputFile) || protectedFile(pair.outputFile);
    origins.set(pair.inputFile, protectedPair ? "protected_holdout" : "author_validation");
  }
  bindSampleOrigins(snapshot, origins);
}

/** This transport hint can only withhold more. The backend always checks its own admission,
 * including when an older worker takes over or the hint wasn't sent. */
export function workerSnapshot(snapshot: AiSampleSnapshot, capabilities: AiRunnerCapabilities[]) {
  const names = protectedInputs(snapshot);
  return names.length && capabilities.length && capabilities.every(c => c?.protectedSamples === 1)
    ? { ...snapshot, protectedInputs: names }
    : snapshot;
}
