import { randomUUID } from "crypto";
import fs from "fs/promises";
import path from "path";

import { Injectable } from "@nestjs/common";
import { InjectDataSource } from "@nestjs/typeorm";

import { DataSource, EntityManager, In } from "typeorm";

import { ProblemAccessService, ProblemPermissionType } from "./problem-access.service";
import { ProblemArchivePlanEntity } from "./problem-archive-plan.entity";
import { PACKAGE_UPLOAD_SCOPE, ProblemArchiveUploadService } from "./problem-archive-upload.service";
import { privateDataForCopy } from "./problem-test-data-privacy";
import { registerSealedProblemFiles } from "./problem-file.service";
import { ProblemFileEntity, ProblemFileType } from "./problem-file.entity";
import { describeJudgeData } from "./problem-judge-data-report";
import { ProblemJudgeInfoEntity } from "./problem-judge-info.entity";
import {
  compareAssets,
  PackageData,
  packageDigest,
  packageInfo,
  readPackageZip,
  standardOmissions,
  validatePackageData,
  writePackageZip
} from "./problem-package";
import { ProblemSampleEntity } from "./problem-sample.entity";
import { ProblemEntity } from "./problem.entity";
import { ProblemService } from "./problem.service";

import { protectedFileHashes, rememberProtectedFiles } from "../ai/ai-sample-provenance";
import { ArchiveError, ZIP_LIMITS } from "../archive/safe-zip";
import { AuditLogObjectType, AuditService } from "../audit/audit.service";
import { transactionWithRetry } from "../database/transaction-retry";
import { ConfigService } from "../config/config.service";
import { FileEntity } from "../file/file.entity";
import { FileService, hashLocalFile, MinioSignFor } from "../file/file.service";
import { LocalizedContentEntity, LocalizedContentType } from "../localized-content/localized-content.entity";
import { ProblemTypeFactoryService } from "../problem-type/problem-type-factory.service";
import { LockService } from "../redis/lock.service";
import { assertLockLeasesCurrent, LockLeaseLostError } from "../redis/lock-lease";
import { UserEntity } from "../user/user.entity";
import { UserPrivilegeService, UserPrivilegeType } from "../user/user-privilege.service";

const HOUR = 3600_000;
const DOWNLOAD_SECONDS = 600;
type PackageContents = Awaited<ReturnType<typeof readPackageZip>>;

@Injectable()
export class ProblemPackageService {
  constructor(
    @InjectDataSource() private readonly db: DataSource,
    private readonly uploads: ProblemArchiveUploadService,
    private readonly files: FileService,
    private readonly access: ProblemAccessService,
    private readonly privileges: UserPrivilegeService,
    private readonly types: ProblemTypeFactoryService,
    private readonly problems: ProblemService,
    private readonly locks: LockService,
    private readonly config: ConfigService,
    private readonly audit: AuditService
  ) {}

  private async importer(user: UserEntity, manager: EntityManager) {
    const actor = await this.uploads.packageImporter(user, manager);
    if (!actor) throw new ArchiveError("PERMISSION_DENIED");
    return {
      actor,
      unlimited: await this.privileges.userHasPrivilege(actor, UserPrivilegeType.ManageProblem, manager)
    };
  }

  private async exporter(user: UserEntity, problemId: number, manager: EntityManager) {
    const lock = { mode: "pessimistic_read" as const };
    const problem = await manager.findOne(ProblemEntity, { where: { id: problemId }, lock });
    if (!problem) throw new ArchiveError("NO_SUCH_PROBLEM");
    const actor = user && (await manager.findOne(UserEntity, { where: { id: user.id }, lock }));
    if (
      !actor ||
      !(await this.privileges.userHasPrivilege(actor, UserPrivilegeType.ViewSite, manager)) ||
      !(await this.access.userHasPermission(actor, problem, ProblemPermissionType.Modify, undefined, manager)) ||
      !(await this.privileges.permissionDecision(actor, UserPrivilegeType.ReadProblemData, true, manager))
    )
      throw new ArchiveError("PERMISSION_DENIED");
    return {
      problem,
      attachments: await this.privileges.userHasPrivilege(actor, UserPrivilegeType.DownloadProblemAttachments, manager)
    };
  }

  /** Read exactly the fields in the portable format, through the transaction that owns the snapshot. */
  private async snapshot(manager: EntityManager, problem: ProblemEntity, attachments: boolean) {
    const problemId = problem.id;
    const localized = await manager.findBy(LocalizedContentEntity, {
      objectId: problemId,
      type: In([LocalizedContentType.ProblemTitle, LocalizedContentType.ProblemContent])
    });
    const localizedContents = problem.locales.map(locale => {
      const lookup = (type: LocalizedContentType) =>
        localized.find(row => row.type === type && row.locale === locale)?.data;
      const title = lookup(LocalizedContentType.ProblemTitle);
      const sections = lookup(LocalizedContentType.ProblemContent);
      if (title == null || sections == null) throw new ArchiveError("INVALID_PACKAGE");
      return { locale, title, contentSections: JSON.parse(sections) };
    });
    const sample = await manager.findOneByOrFail(ProblemSampleEntity, { problemId });
    const settings = await manager.findOneByOrFail(ProblemJudgeInfoEntity, { problemId });
    const omittedAttachments =
      !attachments && (await manager.existsBy(ProblemFileEntity, { problemId, type: ProblemFileType.AdditionalFile }));
    const mappings = await manager.findBy(
      ProblemFileEntity,
      attachments ? { problemId } : { problemId, type: ProblemFileType.TestData }
    );
    if (mappings.length + 1 > ZIP_LIMITS.files) throw new ArchiveError("ZIP_FILE_COUNT_LIMIT");
    const objects = mappings.length
      ? await manager.findBy(FileEntity, { uuid: In(mappings.map(file => file.uuid)) })
      : [];
    const registry = new Map(objects.map(file => [file.uuid, file]));
    const contents = mappings
      .map(({ type, filename, uuid }) => {
        const object = registry.get(uuid);
        if (!object) throw new ArchiveError("ZIP_INTEGRITY_ERROR");
        return { type, filename, uuid, size: object.size, sha256: object.sha256 };
      })
      .sort(compareAssets);
    const data: Omit<PackageData, "protectedFileHashes"> = {
      type: problem.type,
      submittable: settings.submittable,
      privateTestData: privateDataForCopy(problem.privateTestData, mappings),
      statement: { localizedContents, samples: sample.data, difficulty: problem.difficulty },
      judgeInfo: settings.judgeInfo as PackageData["judgeInfo"],
      files: contents.map(({ type, filename, size, sha256 }) => ({ type, filename, size, sha256 }))
    };
    const omissions = [...standardOmissions];
    if (omittedAttachments)
      omissions.push({ path: "attachments/*", reason: "DownloadProblemAttachments permission required." });
    return { data, uuids: contents.map(file => file.uuid), omissions };
  }

  private async withProvenance(
    manager: EntityManager,
    problemId: number,
    { data, uuids }: Awaited<ReturnType<ProblemPackageService["snapshot"]>>
  ): Promise<PackageData> {
    const objects = data.files.map(({ sha256 }, i) => ({ sha256, uuid: uuids[i] }));
    return { ...data, protectedFileHashes: [...(await protectedFileHashes(manager, problemId, objects))].sort() };
  }

  // The same global bound as D2, including package compression and expansion.
  private async workspace<T>(work: (dir: string) => Promise<T>) {
    return await this.locks.lock("problem-zip-extraction", async () => {
      const base = process.env.HYHOJ_ARCHIVE_WORK_DIRECTORY || "/opt/LLMOJ/data/backend-archives";
      await fs.mkdir(base, { recursive: true, mode: 0o700 });
      // The exclusive extraction lease fences previous workers. Reclaim their abandoned package
      // directories after a process exit, without touching other archive workflows or following links.
      for (const entry of await fs.readdir(base, { withFileTypes: true })) {
        if (entry.isDirectory() && /^llmoj-package-v1-[a-zA-Z0-9]{6}$/.test(entry.name)) {
          const old = path.join(base, entry.name);
          // eslint-disable-next-line no-await-in-loop -- Recent work may still be unwinding a lost lease.
          const stat = await fs.lstat(old).catch(error => {
            if (error.code !== "ENOENT") throw error;
            return null;
          });
          if (!stat?.isDirectory() || stat.mtimeMs + HOUR > Date.now()) continue;
          // eslint-disable-next-line no-await-in-loop -- Check ownership before deleting a stale directory.
          await assertLockLeasesCurrent();
          // eslint-disable-next-line no-await-in-loop -- A previous process may have left a large tree.
          await fs.rm(old, { recursive: true, force: true });
        }
      }
      const dir = await fs.mkdtemp(path.join(base, "llmoj-package-v1-"));
      try {
        return await work(dir);
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    });
  }

  async export(user: UserEntity, problemId: number) {
    await transactionWithRetry(this.db, "READ COMMITTED", manager => this.exporter(user, problemId, manager));
    return await this.workspace(async dir => {
      const snapshot = await transactionWithRetry(this.db, "SERIALIZABLE", async manager => {
        const { problem, attachments } = await this.exporter(user, problemId, manager);
        return await this.snapshot(manager, problem, attachments);
      });
      const { data: assets, uuids, omissions } = snapshot;
      const size = assets.files.reduce((sum, file) => sum + file.size, 0);
      if (size > ZIP_LIMITS.totalBytes) throw new ArchiveError("ZIP_TOTAL_SIZE_LIMIT");
      if (assets.files.some(file => file.size > ZIP_LIMITS.fileBytes)) throw new ArchiveError("ZIP_FILE_SIZE_LIMIT");
      const free = await fs.statfs(dir);
      if (free.bavail * free.bsize < 2 * size + 2 * 1024 ** 3) throw new ArchiveError("ZIP_INSUFFICIENT_STORAGE");
      await fs.mkdir(path.join(dir, "assets"), { mode: 0o700 });
      for (const [i, file] of assets.files.entries()) {
        const destination = path.join(dir, "assets", String(i));
        // eslint-disable-next-line no-await-in-loop -- At most one file and storage stream at a time.
        const bytes = await this.files.downloadFileToPath(uuids[i], destination, file.size);
        // eslint-disable-next-line no-await-in-loop -- Pre-hash installations also get actual content hashes.
        const hash = await hashLocalFile(destination);
        if (bytes !== file.size || (file.sha256 && file.sha256 !== hash)) throw new ArchiveError("ZIP_INTEGRITY_ERROR");
        file.sha256 = hash;
      }
      // Include the verified hashes even on pre-hash installations.
      const data = await this.withProvenance(this.db.manager, problemId, snapshot);
      validatePackageData(data, this.types, true);
      const zip = await writePackageZip(dir, data, omissions);
      // A server-owned, unregistered UUID is private and collected after FileService's existing one-hour grace.
      const uuid = randomUUID();
      try {
        await this.files.uploadFile(uuid, zip);
        const filename = `problem-${problemId}.zip`;
        const download = await transactionWithRetry(this.db, "SERIALIZABLE", async manager => {
          const { attachments } = await this.exporter(user, problemId, manager);
          if (!attachments && data.files.some(f => f.type === ProblemFileType.AdditionalFile))
            throw new ArchiveError("PERMISSION_DENIED");
          const expiresAt = new Date(Date.now() + DOWNLOAD_SECONDS * 1000);
          const url = await this.files.signDownloadLink({
            uuid,
            downloadFilename: filename,
            signFor: MinioSignFor.UserDownload,
            expiresSeconds: DOWNLOAD_SECONDS
          });
          return { url, filename, expiresAt };
        });
        return { package: packageInfo(data, "LLMOJ", omissions), download, digest: packageDigest(data) };
      } catch (error) {
        await this.files.discardSealedUpload({ uuid });
        throw error;
      }
    });
  }

  private quota(data: PackageData, unlimited: boolean) {
    if (unlimited) return;
    const limits = this.config.config.resourceLimit;
    for (const type of Object.values(ProblemFileType)) {
      const files = data.files.filter(file => file.type === type);
      const testData = type === ProblemFileType.TestData;
      if (files.length > (testData ? limits.problemTestdataFiles : limits.problemAdditionalFileFiles))
        throw new ArchiveError("TOO_MANY_FILES");
      if (
        files.reduce((sum, file) => sum + file.size, 0) >
        (testData ? limits.problemTestdataSize : limits.problemAdditionalFileSize)
      )
        throw new ArchiveError("TOTAL_SIZE_TOO_LARGE");
    }
  }

  private async contents<T>(
    dir: string,
    user: UserEntity,
    uploadSessionId: string,
    work: (contents: PackageContents, archive: { uuid: string; sha256: string; expiresAt: Date }) => Promise<T>
  ) {
    return await this.uploads.withSealedArchive(user, PACKAGE_UPLOAD_SCOPE, uploadSessionId, async archive => {
      const { unlimited } = await transactionWithRetry(this.db, "READ COMMITTED", manager =>
        this.importer(user, manager)
      );
      const zip = path.join(dir, "archive.zip");
      if (
        (await this.files.downloadFileToPath(archive.uuid, zip, ZIP_LIMITS.archiveBytes)) !== archive.size ||
        (await hashLocalFile(zip)) !== archive.sha256
      )
        throw new ArchiveError("ZIP_INTEGRITY_ERROR");
      const contents = await readPackageZip(zip, path.join(dir, "files"), this.types, unlimited);
      this.quota(contents.data, unlimited);
      return await work(contents, archive);
    });
  }

  async inspect(user: UserEntity, uploadSessionId: string) {
    await transactionWithRetry(this.db, "READ COMMITTED", manager => this.importer(user, manager));
    return await this.workspace(dir =>
      this.contents(dir, user, uploadSessionId, async ({ data, info }, archive) => {
        const id = randomUUID();
        const expiresAt = new Date(Math.min(+archive.expiresAt, Date.now() + HOUR));
        const testData = data.files.filter(file => file.type === ProblemFileType.TestData);
        const digest = packageDigest(data);
        const baseRevision = "package-v1";
        const report = await transactionWithRetry(this.db, "SERIALIZABLE", async manager => {
          const { unlimited } = await this.importer(user, manager);
          const described = describeJudgeData(
            data.type,
            data.judgeInfo,
            data.submittable,
            testData,
            baseRevision,
            this.types.type(data.type),
            unlimited,
            {
              added: testData.map(({ filename, size }) => ({ filename, size })),
              skipped: [],
              replaced: [],
              renamed: []
            }
          );
          if (described.problems.some(p => p.severity === "error" && p.code !== "NO_TESTCASES"))
            throw new ArchiveError("INVALID_PACKAGE");
          if (+expiresAt <= Date.now()) throw new ArchiveError("PLAN_EXPIRED");
          await manager.insert(ProblemArchivePlanEntity, {
            id,
            ownerId: user.id,
            problemId: PACKAGE_UPLOAD_SCOPE,
            uploadSessionId,
            archiveUuid: archive.uuid,
            archiveSha256: archive.sha256,
            baseRevision,
            digest,
            expiresAt,
            replaceExisting: false,
            receipt: null
          });
          return { ...described, judgeDataDigest: described.digest, digest, package: info };
        });
        return { plan: { id, expiresAt, report } };
      })
    );
  }

  private async plan(manager: EntityManager, user: UserEntity, id: string, write = false) {
    if (!user) throw new ArchiveError("PERMISSION_DENIED");
    const plan = await manager.findOne(ProblemArchivePlanEntity, {
      where: { id, ownerId: user.id, problemId: PACKAGE_UPLOAD_SCOPE },
      lock: { mode: write ? "pessimistic_write" : "pessimistic_read" }
    });
    if (!plan || +plan.expiresAt <= Date.now()) throw new ArchiveError("PLAN_EXPIRED");
    if (plan.receipt && !("problemId" in plan.receipt)) throw new ArchiveError("PLAN_MISMATCH");
    return { ...plan, receipt: plan.receipt as { problemId: number } | null };
  }

  async import(user: UserEntity, planId: string, digest: string) {
    const lookup = async () => {
      const plan = await transactionWithRetry(this.db, "READ COMMITTED", async manager => {
        await this.importer(user, manager);
        return await this.plan(manager, user, planId);
      });
      if (plan.digest !== digest) throw new ArchiveError("PLAN_MISMATCH");
      return plan;
    };
    const initial = await lookup();
    if (initial.receipt) return initial.receipt;
    return await this.workspace(async dir => {
      const plan = await lookup();
      if (plan.receipt) return plan.receipt;
      return await this.contents(dir, user, plan.uploadSessionId, async ({ data, paths }, archive) => {
        if (
          plan.archiveSha256 !== archive.sha256 ||
          plan.archiveUuid !== archive.uuid ||
          packageDigest(data) !== digest
        )
          throw new ArchiveError("PLAN_MISMATCH");
        const uuids: string[] = [];
        try {
          for (const [i, file] of data.files.entries()) {
            const uuid = randomUUID();
            uuids.push(uuid);
            // eslint-disable-next-line no-await-in-loop -- Bound work and track every private destination before writing.
            if ((await this.files.uploadFile(uuid, paths[i])) !== file.sha256)
              throw new ArchiveError("ZIP_INTEGRITY_ERROR");
            // eslint-disable-next-line no-await-in-loop -- Verify the bytes that a re-export will actually read.
            const stored = await this.files.hashStoredObject(uuid);
            if (stored.size !== file.size || stored.sha256 !== file.sha256)
              throw new ArchiveError("ZIP_INTEGRITY_ERROR");
          }
          const problem = await this.problems.createProblem(
            user,
            data.type,
            { ...data.statement, problemTagIds: [] },
            [],
            async (draft, manager, saved) => {
              await manager.update(
                ProblemJudgeInfoEntity,
                { problemId: draft.id },
                { judgeInfo: data.judgeInfo, submittable: data.submittable }
              );
              if (data.privateTestData) await manager.update(ProblemEntity, draft.id, { privateTestData: true });
              await registerSealedProblemFiles(
                manager,
                draft.id,
                data.files.map((file, i) => ({ ...file, uuid: uuids[i] }))
              );
              await rememberProtectedFiles(manager, draft.id, data.protectedFileHashes);
              const actual = await this.snapshot(
                manager,
                await manager.findOneByOrFail(ProblemEntity, { id: draft.id }),
                true
              );
              if (packageDigest(await this.withProvenance(manager, draft.id, actual)) !== digest)
                throw new ArchiveError("PLAN_MISMATCH");
              await manager.update(
                ProblemArchivePlanEntity,
                { id: plan.id },
                { receipt: { problemId: draft.id }, expiresAt: new Date(Date.now() + 24 * HOUR) }
              );
              await this.audit.logInTransaction(
                manager,
                user.id,
                "problem.import_package",
                { planId, digest, revision: saved.revision },
                { type: AuditLogObjectType.Problem, id: draft.id }
              );
              await assertLockLeasesCurrent();
            },
            async manager => {
              const { unlimited } = await this.importer(user, manager);
              const current = await this.plan(manager, user, planId, true);
              if (current.receipt || current.digest !== digest) throw new ArchiveError("PLAN_MISMATCH");
              validatePackageData({ ...data, statement: { ...data.statement } }, this.types, unlimited, true);
              this.quota(data, unlimited);
              await assertLockLeasesCurrent();
            }
          );
          return { problemId: problem.id };
        } catch (error) {
          // A lost commit reply may leave registered files. The ordinary ownership check preserves those.
          if (!(error instanceof LockLeaseLostError)) {
            for (const uuid of uuids) {
              // eslint-disable-next-line no-await-in-loop -- Bound cleanup after a large failed import.
              await this.files.discardSealedUpload({ uuid });
            }
          }
          if (error?.driverError?.code === "ER_DUP_ENTRY") throw new ArchiveError("ZIP_FILENAME_CONFLICT");
          throw error;
        }
      });
    });
  }

  async discard(user: UserEntity, planId: string) {
    return await transactionWithRetry(this.db, "SERIALIZABLE", async manager => {
      await this.importer(user, manager);
      const plan = await this.plan(manager, user, planId, true);
      if (!plan.receipt) await manager.delete(ProblemArchivePlanEntity, plan.id);
      return {};
    });
  }
}
