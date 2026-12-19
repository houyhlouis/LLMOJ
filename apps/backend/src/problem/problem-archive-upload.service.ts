import { randomUUID } from "crypto";

import { Injectable, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { InjectDataSource } from "@nestjs/typeorm";

import { DataSource, EntityManager, IsNull, LessThanOrEqual, MoreThan } from "typeorm";

import { ProblemArchiveUploadEntity } from "./problem-archive-upload.entity";
import { ProblemAccessService, ProblemPermissionType } from "./problem-access.service";
import { ProblemEntity } from "./problem.entity";

import { ArchiveError, ZIP_LIMITS } from "../archive/safe-zip";
import { FileEntity } from "../file/file.entity";
import { FileService } from "../file/file.service";
import { archiveUploadPartName, UPLOAD_PART_SIZE, uploadPartCount, uploadPartSize } from "../file/multipart-upload";
import { LockService } from "../redis/lock.service";
import { logger } from "../logger";
import { UserEntity } from "../user/user.entity";
import { UserPrivilegeService, UserPrivilegeType } from "../user/user-privilege.service";

const HOUR = 60 * 60 * 1000;
const IDLE = 24 * HOUR;
const ABSOLUTE = 7 * 24 * HOUR;
const SEALED = 48 * HOUR;
const SWEEP_INTERVAL = 10 * 60 * 1000;

// D3's immutable owner/scope pair. All actual problem IDs are positive.
export const PACKAGE_UPLOAD_SCOPE = 0;

interface ClaimedArchive {
  uuid: string;
  size: number;
  sha256: string;
  expiresAt: Date;
}

function checkSize(size: number) {
  if (!Number.isSafeInteger(size) || size < 22 || size > ZIP_LIMITS.archiveBytes)
    throw new ArchiveError("ZIP_SIZE_LIMIT");
}

@Injectable()
export class ProblemArchiveUploadService implements OnModuleInit, OnModuleDestroy {
  private timer: ReturnType<typeof setInterval>;
  private sweeping = false;

  constructor(
    @InjectDataSource() private readonly db: DataSource,
    private readonly access: ProblemAccessService,
    private readonly privileges: UserPrivilegeService,
    private readonly files: FileService,
    private readonly locks: LockService
  ) {}

  onModuleInit() {
    this.timer = setInterval(() => {
      if (this.sweeping) return;
      this.sweeping = true;
      this.sweep()
        .catch(error => logger.error(`Archive upload cleanup failed: ${error}`))
        .finally(() => {
          this.sweeping = false;
        });
    }, SWEEP_INTERVAL);
    this.timer.unref();
  }

  onModuleDestroy() {
    clearInterval(this.timer);
  }

  private async authorizationError(
    user: UserEntity,
    problemId: number,
    manager?: EntityManager
  ): Promise<string | null> {
    if (!user) return "PERMISSION_DENIED";
    // Bypass request-cached capabilities, including for a claim that has waited for another extractor.
    if (!manager)
      return await this.db.transaction("READ COMMITTED", tx => this.authorizationError(user, problemId, tx));
    if (problemId === PACKAGE_UPLOAD_SCOPE)
      return (await this.packageImporter(user, manager)) ? null : "PERMISSION_DENIED";
    const problem = await manager.findOne(ProblemEntity, {
      where: { id: problemId },
      lock: { mode: "pessimistic_read" }
    });
    if (!problem) return "NO_SUCH_PROBLEM";
    const fresh = await manager.findOne(UserEntity, { where: { id: user.id }, lock: { mode: "pessimistic_read" } });
    if (
      !fresh ||
      !(await this.privileges.userHasPrivilege(fresh, UserPrivilegeType.ViewSite, manager)) ||
      !(await this.access.userHasPermission(fresh, problem, ProblemPermissionType.Modify, undefined, manager)) ||
      !(await this.privileges.permissionDecision(fresh, UserPrivilegeType.EditProblemData, true, manager))
    )
      return "PERMISSION_DENIED";
    return null;
  }

  async packageImporter(user: UserEntity, manager: EntityManager) {
    const fresh =
      user && (await manager.findOne(UserEntity, { where: { id: user.id }, lock: { mode: "pessimistic_read" } }));
    if (
      !fresh ||
      !(await this.privileges.userHasPrivilege(fresh, UserPrivilegeType.ViewSite, manager)) ||
      !(await this.privileges.userHasPrivilege(fresh, UserPrivilegeType.ViewProblem, manager)) ||
      !(await this.access.userHasCreateProblemPermission(fresh, manager, "package")) ||
      !(await this.privileges.permissionDecision(fresh, UserPrivilegeType.EditOwnProblem, true, manager)) ||
      !(await this.privileges.permissionDecision(fresh, UserPrivilegeType.EditProblemData, true, manager))
    )
      return null;
    return fresh;
  }

  async prepare(user: UserEntity, problemId: number, size: number, sha256?: string) {
    const error = await this.authorizationError(user, problemId);
    if (error) throw new ArchiveError(error);
    checkSize(size);
    if (sha256 !== undefined && !/^[a-f0-9]{64}$/i.test(sha256)) throw new ArchiveError("INVALID_SHA256");
    const createdAt = new Date(Date.now());
    const expiresAt = new Date(+createdAt + IDLE);
    const uuid = randomUUID();
    const partCount = uploadPartCount(size);
    const signed = partCount
      ? {}
      : { signedUploadRequest: await this.files.signUploadPart(uuid, size, expiresAt, archiveUploadPartName(uuid, 1)) };
    await this.db.manager.insert(ProblemArchiveUploadEntity, {
      uuid,
      ownerId: user.id,
      problemId,
      size,
      expectedSha256: sha256?.toLowerCase() ?? null,
      sealedUuid: null,
      state: "uploading",
      createdAt,
      expiresAt
    });
    return { uploadSession: { uuid, size, partSize: UPLOAD_PART_SIZE, partCount, expiresAt }, ...signed };
  }

  async exists(uuid: string): Promise<boolean> {
    return !!(await this.db.manager.countBy(ProblemArchiveUploadEntity, { uuid }));
  }

  private async owned<T>(
    user: UserEntity,
    problemId: number,
    uuid: string,
    work: (row: ProblemArchiveUploadEntity) => Promise<T>
  ): Promise<T> {
    return await this.locks.lock(`problem-archive-upload:${uuid}`, async () => {
      const row = await this.db.manager.findOneBy(ProblemArchiveUploadEntity, { uuid });
      if (!row || +row.expiresAt <= Date.now()) throw new ArchiveError("UPLOAD_SESSION_EXPIRED");
      if (!user || user.id !== row.ownerId || problemId !== row.problemId) throw new ArchiveError("PERMISSION_DENIED");
      const error = await this.authorizationError(user, problemId);
      if (error) {
        if (row.state !== "cancelled") await this.revoke(row);
        throw new ArchiveError(error);
      }
      return await work(row);
    });
  }

  private async renew(row: ProblemArchiveUploadEntity) {
    if (row.state !== "uploading") throw new ArchiveError("UPLOAD_NOT_OPEN");
    row.expiresAt = new Date(Math.min(+row.createdAt + ABSOLUTE, Date.now() + IDLE));
    await this.db.manager.update(ProblemArchiveUploadEntity, { uuid: row.uuid }, { expiresAt: row.expiresAt });
  }

  async part(user: UserEntity, problemId: number, uuid: string, part: number) {
    return await this.owned(user, problemId, uuid, async row => {
      if (!Number.isInteger(part) || part < 1 || part > uploadPartCount(row.size))
        throw new ArchiveError("INVALID_UPLOAD_PART");
      await this.renew(row);
      return {
        signedUploadRequest: await this.files.signUploadPart(
          uuid,
          uploadPartSize(row.size, part),
          row.expiresAt,
          archiveUploadPartName(uuid, part)
        )
      };
    });
  }

  async status(user: UserEntity, problemId: number, uuid: string) {
    return await this.owned(user, problemId, uuid, async row => {
      if (row.state !== "uploading") return { uploadedParts: [], state: row.state };
      await this.renew(row);
      const parts = uploadPartCount(row.size) ? await this.files.uploadedArchiveParts(uuid, row.size) : [];
      return { uploadedParts: parts.map(p => p.part), state: row.state };
    });
  }

  async complete(user: UserEntity, problemId: number, uuid: string) {
    return await this.owned(user, problemId, uuid, async row => {
      if (row.state === "sealed") return { state: "sealed" as const };
      checkSize(row.size);
      await this.renew(row);
      // A process can disappear during S3 composition. Keep its private destination in SQL until
      // it can be checked and cleaned. A retry writes a fresh key to fence the previous storage call.
      if (row.sealedUuid) await this.files.discardArchiveCandidate(row.sealedUuid);
      const candidate = randomUUID();
      await this.db.manager.update(ProblemArchiveUploadEntity, { uuid }, { sealedUuid: candidate });
      const sealed = await this.files.sealArchiveUpload(uuid, row.size, candidate);
      if (sealed === "FILE_NOT_UPLOADED") throw new ArchiveError("FILE_NOT_UPLOADED");
      try {
        if (row.expectedSha256 && sealed.sha256 !== row.expectedSha256) throw new ArchiveError("FILE_HASH_MISMATCH");
        if (+row.expiresAt <= Date.now()) throw new ArchiveError("UPLOAD_SESSION_EXPIRED");
        const admissionError = await this.db.transaction("READ COMMITTED", async manager => {
          const current = await manager.findOne(ProblemArchiveUploadEntity, {
            where: { uuid },
            lock: { mode: "pessimistic_write" }
          });
          if (current?.state !== "uploading" || current.sealedUuid !== candidate || +current.expiresAt <= Date.now())
            throw new ArchiveError("UPLOAD_SESSION_EXPIRED");
          const error = await this.authorizationError(user, problemId, manager);
          if (error) {
            await this.revoke(current, manager);
            return error;
          }
          const file = await this.files.registerSealedUpload(sealed, manager);
          if (typeof file === "string") throw new ArchiveError(file);
          await manager.update(
            ProblemArchiveUploadEntity,
            { uuid },
            { state: "sealed", expiresAt: new Date(Date.now() + SEALED) }
          );
          return null;
        });
        if (admissionError) throw new ArchiveError(admissionError);
      } catch (error) {
        // Also protects a committed registration whose acknowledgement was lost.
        await this.files.discardSealedUpload(sealed);
        throw error;
      }
      await this.files
        .discardArchiveParts(uuid, row.size)
        .catch(error => logger.error(`Failed to discard archive parts: ${error}`));
      return { state: "sealed" as const };
    });
  }

  /** Must be called after acquiring the extraction lock. Keep cleanup out until the caller has finished reading. */
  async withSealedArchive<T>(
    user: UserEntity,
    problemId: number,
    uuid: string,
    read: (archive: ClaimedArchive) => Promise<T>
  ): Promise<T> {
    return await this.owned(user, problemId, uuid, async row => {
      if (row.state !== "sealed") throw new ArchiveError("UPLOAD_NOT_SEALED");
      checkSize(row.size);
      const file = await this.db.manager.findOneBy(FileEntity, { uuid: row.sealedUuid, uploadUuid: row.uuid });
      if (
        !file ||
        !file.sha256 ||
        file.size !== row.size ||
        (await this.files.archiveObjectSize(file.uuid)) !== row.size
      )
        throw new ArchiveError("ZIP_INTEGRITY_ERROR");
      return await read({ uuid: file.uuid, size: file.size, sha256: file.sha256, expiresAt: row.expiresAt });
    });
  }

  private async revoke(row: ProblemArchiveUploadEntity, manager = this.db.manager) {
    // Earlier forms may still be posted after cancellation. Keep the reservation through that window.
    await manager.update(
      ProblemArchiveUploadEntity,
      { uuid: row.uuid },
      {
        state: "cancelled",
        expiresAt: new Date(Math.min(+row.expiresAt, Date.now() + SWEEP_INTERVAL))
      }
    );
  }

  private async hasPlan(uuid: string) {
    return !!(await this.db.manager.countBy("problem_archive_plan", {
      uploadSessionId: uuid,
      receipt: IsNull(),
      expiresAt: MoreThan(new Date(Date.now()))
    }));
  }

  async cancel(user: UserEntity, problemId: number, uuid: string) {
    return await this.owned(user, problemId, uuid, async row => {
      if (row.state === "cancelled") return {};
      if (row.state === "sealed" && (await this.hasPlan(uuid))) throw new ArchiveError("UPLOAD_IN_USE");
      await this.revoke(row);
      return {};
    });
  }

  async sweep() {
    const rows = await this.db.manager.find(ProblemArchiveUploadEntity, {
      select: ["uuid"],
      where: { expiresAt: LessThanOrEqual(new Date(Date.now())) },
      order: { expiresAt: "ASC" },
      take: 100
    });
    for (const { uuid } of rows) {
      // eslint-disable-next-line no-await-in-loop -- One reservation's IO and lock at a time.
      await this.locks.lock(`problem-archive-upload:${uuid}`, async () => {
        const row = await this.db.manager.findOneBy(ProblemArchiveUploadEntity, { uuid });
        if (!row || +row.expiresAt > Date.now() || (await this.hasPlan(uuid))) return;
        await this.files.discardArchiveParts(uuid, row.size);
        if (row.sealedUuid) {
          // A finalized archive is owned by this reservation only if both identities match.
          await this.db.manager.delete(FileEntity, { uuid: row.sealedUuid, uploadUuid: uuid });
          await this.files.discardArchiveCandidate(row.sealedUuid);
        }
        await this.db.manager.delete(ProblemArchiveUploadEntity, { uuid });
      });
    }
  }
}
