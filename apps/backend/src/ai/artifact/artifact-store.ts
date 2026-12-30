import { createHash, randomUUID } from "crypto";

import { In, type DataSource, type EntityManager } from "typeorm";

import { AiArtifactEntity } from "./artifact.entity";

import { pinArtifact } from "../../file/object-deletion";

import { transactionWithRetry } from "../../database/transaction-retry";

import type { FileService } from "../../file/file.service";
import { AiError } from "../ai.types";
import { clock, identity, lockRun, type JobRun } from "../operation/job-lock";
import { lockLease, lockedOperation, type Lease } from "../operation/lease";
import {
  artifact,
  artifactRole,
  origin,
  ref,
  refs,
  visibility,
  type Artifact,
  type JobScope,
  type Ref
} from "../v2/contracts";
import { check, instant, integer, nullable, object, string, uuid, version, type Parsed } from "../v2/schema";

const draftSchema = object({
  name: string(256),
  role: artifactRole,
  visibility,
  origin,
  parents: refs,
  expiresAt: nullable(instant)
});
export type ArtifactDraft = Parsed<typeof draftSchema>;
const parents = object({ version, refs });
type Files = Pick<
  FileService,
  "uploadFile" | "hashStoredObject" | "registerSealedUpload" | "readObject" | "discardSealedUpload" | "holdAiUpload"
>;
const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

export function toArtifact(row: AiArtifactEntity): Artifact {
  return artifact.parse({
    version: 1,
    ref: { id: row.id, digest: row.digest, revision: row.revision },
    jobId: row.jobId,
    ownerId: row.ownerId,
    role: row.role,
    size: Number(row.size),
    visibility: row.visibility,
    origin: row.origin,
    parents: parents.parse(row.parentIds).refs,
    expiresAt: row.expiresAt?.toISOString() ?? null
  });
}

export function sameRef(a: Ref, b: Ref) {
  return a.id === b.id && a.digest === b.digest && a.revision === b.revision;
}

export async function artifactRows(manager: EntityManager, scope: JobScope, required: Ref[]) {
  if (!required.length) return [];
  const ids = required.map(item => ref.parse(item).id);
  const rows = await manager
    .createQueryBuilder(AiArtifactEntity, "a")
    .where({ ...identity(scope), id: In([...new Set(ids)]) })
    .andWhere("(a.expiresAt IS NULL OR a.expiresAt > CURRENT_TIMESTAMP(3))")
    .getMany();
  const byId = new Map(rows.map(row => [row.id, row]));
  return required.map(item => {
    const row = byId.get(item.id);
    if (!row || !sameRef(item, toArtifact(row).ref)) throw new AiError("ARTIFACT_UNAVAILABLE");
    return row;
  });
}

export type ArtifactView = "public" | "development" | "author" | "independent" | "verifier";
const access: Record<ArtifactView, readonly Artifact["visibility"][]> = {
  public: ["public"],
  development: ["public", "development"],
  author: ["public", "development", "author"],
  independent: ["public", "independent"],
  verifier: ["public", "development", "author", "independent", "holdout", "shadow"]
};

export function visible(row: Pick<AiArtifactEntity, "role" | "visibility">, view: ArtifactView) {
  return (row.role !== "workspace" || view === "verifier") && access[view]?.includes(row.visibility);
}

function canDerive(from: Artifact["visibility"], to: Artifact["visibility"]) {
  return (
    from === "public" ||
    from === to ||
    (from === "development" && to === "author") ||
    (to === "holdout" && from !== "shadow") ||
    (to === "shadow" && from !== "holdout")
  );
}

/** Objects use fresh server UUIDs. Registration and the immutable metadata commit together. */
export class AiArtifactStore {
  constructor(
    private readonly db: DataSource,
    private readonly files: Files,
    private readonly quotaBytes: number
  ) {
    integer(1).parse(quotaBytes);
  }

  private readonly roots: { row: AiArtifactEntity; bytes: Buffer; checked: boolean }[] = [];
  private hold?: Awaited<ReturnType<FileService["holdAiUpload"]>>;

  // Freeze each root in memory when deciding the scope. Upload the whole batch after
  // releasing the read locks, then register it with the job after the scope is rechecked.
  stageRoot(
    scope: JobScope,
    role:
      | "statement"
      | "settings"
      | "solution"
      | "interactor"
      | "manager"
      | "grader"
      | "header"
      | "sample"
      | "input"
      | "validator",
    value: unknown,
    name: string = role
  ) {
    if (role === "solution") check(typeof value === "string" && value.trim().length > 0);
    const bytes = Buffer.from(role === "settings" || role === "statement" ? JSON.stringify(value) : String(value));
    if (this.roots.reduce((sum, r) => sum + r.bytes.length, bytes.length) > this.quotaBytes)
      throw new AiError("WORKSPACE_QUOTA");
    const row: AiArtifactEntity = {
      ...identity(scope),
      id: randomUUID(),
      objectUuid: randomUUID(),
      sessionId: null,
      operationId: null,
      role,
      nameHash: sha(name),
      revision: 1,
      digest: sha(bytes),
      size: String(bytes.length),
      visibility:
        role === "header" || role === "sample"
          ? "public"
          : role === "input"
            ? "development"
            : ["interactor", "manager", "grader", "validator"].includes(role)
              ? "author"
              : "holdout",
      origin: "snapshot",
      // The private protocol settings refer to the headers, examples and programs staged before them.
      parentIds: {
        version: 1,
        refs:
          role === "settings" ? this.roots.filter(r => r.row.role !== "statement").map(r => toArtifact(r.row).ref) : []
      },
      createdAt: new Date(),
      expiresAt: null
    };
    this.roots.push({ row, bytes, checked: false });
    return toArtifact(row).ref;
  }

  async uploadRoots(cleanup: string[]) {
    this.hold = await this.files.holdAiUpload?.(this.roots.map(root => root.row.objectUuid));
    for (const root of this.roots) {
      const { row, bytes } = root;
      cleanup.push(row.objectUuid);
      // eslint-disable-next-line no-await-in-loop -- Finish each upload before any rollback cleanup.
      await this.files.uploadFile(row.objectUuid, bytes);
      // eslint-disable-next-line no-await-in-loop -- Read the same object back before registration.
      const stored = await this.files.hashStoredObject(row.objectUuid, bytes.length);
      if (stored.size !== bytes.length || stored.sha256 !== row.digest) throw new AiError("ARTIFACT_DIGEST_MISMATCH");
      root.checked = true;
    }
  }

  async registerRoots(manager: EntityManager) {
    await this.hold?.transfer(manager);
    const createdAt = await clock(manager);
    for (const { row, checked } of this.roots) {
      check(checked);
      // eslint-disable-next-line no-await-in-loop -- File metadata and the reference use one connection.
      const file = await this.files.registerSealedUpload(
        { uuid: row.objectUuid, size: Number(row.size), sha256: row.digest, uploadUuid: null },
        manager
      );
      if (file === "FILE_UUID_EXISTS") throw new AiError("ARTIFACT_CONFLICT");
      // eslint-disable-next-line no-await-in-loop -- Registration is part of the enclosing job insert.
      await manager.insert(AiArtifactEntity, { ...row, createdAt });
      // eslint-disable-next-line no-await-in-loop -- Keep the pin atomic with root registration.
      await pinArtifact(manager, row);
    }
  }

  async releaseRootHold() {
    // An abandoned hold also expires. A cleanup failure cannot undo an admitted job.
    await this.hold?.release().catch(() => undefined);
  }

  async get(scope: JobScope, id: string, operationId: string) {
    const row = await this.db.manager.findOneBy(AiArtifactEntity, {
      ...identity(scope),
      id: uuid.parse(id),
      operationId: uuid.parse(operationId)
    });
    if (!row) throw new AiError("ARTIFACT_UNAVAILABLE");
    return toArtifact(row);
  }

  async read(scope: JobScope | Lease, handle: Ref, view: ArtifactView, reader = this.db.manager, prepared?: Buffer) {
    if ("operationId" in scope)
      await transactionWithRetry(this.db, "READ COMMITTED", manager => lockLease(manager, scope));
    const [row] = await artifactRows(reader, scope, [handle]);
    if (!visible(row, view)) throw new AiError("ARTIFACT_UNAVAILABLE");
    const info = toArtifact(row);
    const bytes = prepared ?? (await this.files.readObject(uuid.parse(row.objectUuid), info.size));
    if (bytes.length !== info.size || sha(bytes) !== info.ref.digest) throw new AiError("ARTIFACT_DIGEST_MISMATCH");
    if ("operationId" in scope)
      await transactionWithRetry(this.db, "READ COMMITTED", manager => lockLease(manager, scope));
    return { info, bytes };
  }

  async put(run: JobRun | Lease, input: ArtifactDraft, body: Buffer): Promise<Artifact> {
    const draft = draftSchema.parse(input);
    const leased = "operationId" in run;
    if (!leased && (!["snapshot", "upload", "author"].includes(draft.origin) || draft.role === "workspace"))
      throw new AiError("OPERATION_LEASE_LOST");
    if (draft.role === "workspace") check(draft.origin === "system" && draft.visibility === "author");
    if (body.length > this.quotaBytes) throw new AiError("WORKSPACE_QUOTA");
    const scope = identity(run);
    const authorize = async (manager: EntityManager) => {
      if (leased) return (await lockLease(manager, run)).row;
      await lockRun(manager, run);
      return null;
    };
    const priorAttempt = await transactionWithRetry(this.db, "READ COMMITTED", authorize);
    const bytes = Buffer.from(body);
    const objectUuid = randomUUID();
    const digest = sha(bytes);
    const nameHash = sha(draft.name);
    // A tool can lose the registration reply before the manifest or batch is committed.
    if (
      priorAttempt?.attempt > 1 &&
      priorAttempt.kind !== "model" &&
      (priorAttempt.sessionId || priorAttempt.budget.development || priorAttempt.budget.node === "solution.result")
    ) {
      const previous = await this.db.manager.findOneBy(AiArtifactEntity, {
        ...scope,
        operationId: priorAttempt.id,
        role: draft.role,
        nameHash
      });
      if (previous) {
        const info = toArtifact(previous);
        if (
          info.origin !== draft.origin ||
          info.visibility !== draft.visibility ||
          info.ref.digest !== digest ||
          info.expiresAt !== draft.expiresAt ||
          info.parents.length !== draft.parents.length ||
          !info.parents.every((p, index) => sameRef(p, draft.parents[index]))
        )
          throw new AiError("ARTIFACT_CONFLICT");
        await this.read(run, info.ref, "verifier");
        return info;
      }
    }
    try {
      await this.files.uploadFile(objectUuid, bytes);
      const stored = await this.files.hashStoredObject(objectUuid, bytes.length);
      if (stored.sha256 !== digest || stored.size !== bytes.length) throw new AiError("ARTIFACT_DIGEST_MISMATCH");
      return await transactionWithRetry(this.db, "READ COMMITTED", async manager => {
        const operation = await authorize(manager);
        const roots = await artifactRows(manager, scope, draft.parents);
        if (
          draft.role !== "workspace" &&
          roots.some(p => p.role === "workspace" || !canDerive(p.visibility, draft.visibility))
        )
          throw new AiError("ARTIFACT_VISIBILITY");
        const { used, count, previous, seconds } = await manager
          .createQueryBuilder(AiArtifactEntity, "a")
          .select("COALESCE(SUM(a.size), 0)", "used")
          .addSelect("COUNT(*)", "count")
          .addSelect("MAX(CASE WHEN a.role = :role AND a.nameHash = :hash THEN a.revision ELSE 0 END)", "previous")
          .addSelect("UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3))", "seconds")
          .setParameters({ role: draft.role, hash: nameHash })
          .where(scope)
          .getRawOne();
        if (
          Number(used) + bytes.length > this.quotaBytes ||
          (operation && Number(count) >= operation.budget.limits.artifacts)
        )
          throw new AiError("WORKSPACE_QUOTA");
        const createdAt = new Date(Math.round(Number(seconds) * 1000));
        const expiresAt = draft.expiresAt ? new Date(draft.expiresAt) : null;
        if (expiresAt && expiresAt <= createdAt) throw new AiError("ARTIFACT_UNAVAILABLE");
        const file = await this.files.registerSealedUpload(
          { uuid: objectUuid, size: bytes.length, sha256: digest, uploadUuid: null },
          manager
        );
        if (file === "FILE_UUID_EXISTS") throw new AiError("ARTIFACT_CONFLICT");
        const row: AiArtifactEntity = {
          ...scope,
          id: randomUUID(),
          sessionId: operation?.sessionId ?? null,
          operationId: operation?.id ?? null,
          role: draft.role,
          nameHash,
          revision: Number(previous || 0) + 1,
          digest,
          size: String(bytes.length),
          visibility: draft.visibility,
          origin: draft.origin,
          parentIds: { version: 1, refs: draft.parents },
          objectUuid,
          createdAt,
          expiresAt
        };
        await manager.insert(AiArtifactEntity, row);
        await pinArtifact(manager, row);
        if (leased) await lockedOperation(manager, run);
        return toArtifact(row);
      });
    } catch (e) {
      // A lost commit reply may hide a registered file. Never delete by object UUID alone.
      await this.files.discardSealedUpload({ uuid: objectUuid }).catch(() => undefined);
      throw e;
    }
  }
}
