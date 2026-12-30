import fs from "fs";
import path from "path";
import { AsyncLocalStorage } from "async_hooks";

import { Injectable } from "@nestjs/common";
import { InjectDataSource } from "@nestjs/typeorm";

import { DataSource, EntityManager } from "typeorm";
import { judgeInfoAllocationError } from "@libreoj/judge-protocol";

import { ProblemService } from "./problem.service";
import { ProblemAccessService, ProblemPermissionType } from "./problem-access.service";
import { ProblemFileService } from "./problem-file.service";
import { ProblemArchiveUploadService } from "./problem-archive-upload.service";

import { ProblemFileType } from "./problem-file.entity";
import { ProblemEntity } from "./problem.entity";

import { ImportTestDataZipRequestDto, ImportTestDataZipResponseDto } from "./dto/import-test-data-zip.dto";

import { testcasePairingOptions } from "../problem-type/common/auto-match-input-output";
import type { ProblemJudgeInfoTraditional } from "../problem-type/types/traditional/problem-judge-info.interface";
import { ArchiveError, detectArchivePairs, extractSafeZip, ZIP_LIMITS } from "../archive/safe-zip";
import { FileEntity } from "../file/file.entity";
import { FileService } from "../file/file.service";
import { RedisService } from "../redis/redis.service";
import { LockService } from "../redis/lock.service";
import { assertLockLeasesHeld, LockLeaseLostError } from "../redis/lock-lease";
import { UserService } from "../user/user.service";
import { UserPrivilegeService, UserPrivilegeType } from "../user/user-privilege.service";
import { UserEntity } from "../user/user.entity";
import { AuditService, AuditLogObjectType } from "../audit/audit.service";

class InvalidArchiveAllocation extends ArchiveError {
  constructor(readonly judgeInfoError: (string | number)[]) {
    super("INVALID_JUDGE_INFO");
  }
}

@Injectable()
export class ProblemArchiveService {
  constructor(
    @InjectDataSource() private readonly connection: DataSource,
    private readonly problemService: ProblemService,
    private readonly problemAccess: ProblemAccessService,
    private readonly problemFiles: ProblemFileService,
    private readonly fileService: FileService,
    private readonly redisService: RedisService,
    private readonly lockService: LockService,
    private readonly userService: UserService,
    private readonly userPrivilegeService: UserPrivilegeService,
    private readonly auditService: AuditService,
    private readonly archiveUploads: ProblemArchiveUploadService
  ) {}

  async importTestDataZip(
    user: UserEntity,
    request: ImportTestDataZipRequestDto
  ): Promise<ImportTestDataZipResponseDto> {
    try {
      if (!user) throw new ArchiveError("PERMISSION_DENIED");
      if (!/\.zip$/i.test(request.filename)) throw new ArchiveError("INVALID_ZIP_FILENAME");
      if (
        !Number.isSafeInteger(request.uploadInfo?.size) ||
        request.uploadInfo.size < 22 ||
        request.uploadInfo.size > ZIP_LIMITS.archiveBytes
      )
        throw new ArchiveError("ZIP_SIZE_LIMIT");
      const authorize = async (manager?: EntityManager) => {
        const problem = manager
          ? await manager.findOne(ProblemEntity, {
              where: { id: request.problemId },
              lock: { mode: "pessimistic_read" }
            })
          : await this.problemService.findProblemById(request.problemId);
        const freshUser = manager
          ? await manager.findOne(UserEntity, { where: { id: user.id }, lock: { mode: "pessimistic_read" } })
          : await this.userService.findUserById(user.id);
        if (!problem) throw new ArchiveError("NO_SUCH_PROBLEM");
        const noLimit = await this.userPrivilegeService.userHasPrivilege(
          freshUser,
          UserPrivilegeType.ManageProblem,
          manager
        );
        if (
          !freshUser ||
          !(await this.userPrivilegeService.userHasPrivilege(freshUser, UserPrivilegeType.ViewSite, manager)) ||
          !(await this.problemAccess.userHasPermission(
            freshUser,
            problem,
            ProblemPermissionType.Modify,
            noLimit,
            manager
          )) ||
          !(await this.userPrivilegeService.permissionDecision(
            freshUser,
            UserPrivilegeType.EditProblemData,
            true,
            manager
          ))
        )
          throw new ArchiveError("PERMISSION_DENIED");
        return { problem, noLimit };
      };
      const { problem } = await authorize();
      const lease = {
        ownerId: user.id,
        problemId: problem.id,
        filename: request.filename,
        size: request.uploadInfo.size,
        replaceExisting: !!request.replaceExisting
      };
      if (!request.uploadInfo.uuid) {
        const signed = await this.fileService.prepareUploadRequest(request.uploadInfo.size, () => null);
        if (typeof signed === "string") throw new ArchiveError(signed);
        const redis = this.redisService.getClient();
        try {
          await redis.setex(`problem-zip:${signed.uuid}`, 600, JSON.stringify(lease));
        } finally {
          await redis.quit();
        }
        return { signedUploadRequest: signed };
      }
      // The sealed archive is private to this attempt. Once it is no longer being read, delete its
      // temporary registration even if the import lost its lease. Never clean up by the upload UUID.
      const discardArchive = AsyncLocalStorage.bind(async (uuid: string) => {
        const remove = await this.connection.transaction(manager => this.fileService.deleteFile(uuid, manager));
        await remove();
      });
      return await this.lockService.lock("problem-zip-extraction", async () => {
        const install = async (archiveUuid: string) => {
          let workspace: string;
          try {
            assertLockLeasesHeld();
            const base = process.env.HYHOJ_ARCHIVE_WORK_DIRECTORY || "/opt/LLMOJ/data/backend-archives";
            await fs.promises.mkdir(base, { recursive: true, mode: 0o700 });
            workspace = await fs.promises.mkdtemp(path.join(base, "zip-"));
            const zip = path.join(workspace, "archive.zip");
            if (
              (await this.fileService.downloadFileToPath(archiveUuid, zip, ZIP_LIMITS.archiveBytes)) !==
              request.uploadInfo.size
            )
              throw new ArchiveError("ZIP_INTEGRITY_ERROR");
            const extracted = await extractSafeZip(
              zip,
              path.join(workspace, "files"),
              {},
              testcasePairingOptions(problem.type)
            );
            let detectedTestcases = extracted.pairs;
            assertLockLeasesHeld();
            const importedFiles = await this.problemFiles.addProblemFilesFromDisk(
              problem,
              ProblemFileType.TestData,
              extracted.files,
              {
                authorize: async () => {
                  await authorize();
                },
                noLimit: async manager => (await authorize(manager)).noLimit,
                replaceExisting: !!request.replaceExisting,
                authorizeCommit: async (manager, currentProblem, afterCommit) => {
                  const options = testcasePairingOptions(currentProblem.type);
                  const pairs = detectArchivePairs(extracted.files, options);
                  afterCommit(() => {
                    detectedTestcases = pairs;
                  });
                  const [settings] = await this.problemService.getProblemJudgeInfo(currentProblem, manager);
                  const { subtasks } = settings as ProblemJudgeInfoTraditional;
                  if (subtasks) {
                    const judgeInfoError = judgeInfoAllocationError(subtasks);
                    if (judgeInfoError) throw new InvalidArchiveAllocation(judgeInfoError);
                  } else {
                    // A new .out can make an existing .in/.ans pair ambiguous. Check the merged names before registration.
                    const current = await this.problemFiles.getProblemFiles(
                      currentProblem,
                      ProblemFileType.TestData,
                      manager
                    );
                    const incoming = new Set(extracted.files.map(file => file.filename.toLowerCase()));
                    const retained = current.filter(file => !incoming.has(file.filename.toLowerCase()));
                    detectArchivePairs([...retained, ...extracted.files], options);
                  }
                }
              }
            );
            await this.auditService.log("problem.upload_file", AuditLogObjectType.Problem, problem.id, {
              type: ProblemFileType.TestData,
              filename: request.filename,
              archive: true,
              fileCount: importedFiles.length,
              size: importedFiles.reduce((sum, file) => sum + file.size, 0)
            });
            return {
              importedFiles,
              detectedTestcases,
              nameMap: extracted.files.map(({ archivePath, filename }) => ({ archivePath, filename })),
              skippedFiles: extracted.skippedFiles
            };
          } finally {
            if (workspace) await fs.promises.rm(workspace, { recursive: true, force: true });
          }
        };
        const leaseKey = `problem-zip:${request.uploadInfo.uuid}`;
        const actualLease = await this.redisService.cacheGet(leaseKey);
        if (!actualLease && (await this.archiveUploads.exists(request.uploadInfo.uuid)))
          return await this.archiveUploads.withSealedArchive(
            user,
            problem.id,
            request.uploadInfo.uuid,
            async archive => {
              if (archive.size !== request.uploadInfo.size) throw new ArchiveError("ZIP_INTEGRITY_ERROR");
              return await install(archive.uuid);
            }
          );
        if (!actualLease || actualLease !== JSON.stringify(lease)) throw new ArchiveError("FILE_NOT_UPLOADED");
        const claimed = await this.connection.transaction(manager =>
          this.fileService.processUploadRequest(request.uploadInfo, () => null, manager, false)
        );
        if (!(claimed instanceof FileEntity))
          throw new ArchiveError(typeof claimed === "string" ? claimed : "INVALID_ZIP");
        try {
          return await install(claimed.uuid);
        } finally {
          await discardArchive(claimed.uuid);
          assertLockLeasesHeld();
          await this.redisService.cacheDelete(leaseKey);
        }
      });
    } catch (error) {
      if (error instanceof LockLeaseLostError) throw error;
      return {
        error: error instanceof ArchiveError ? error.code : "INVALID_ZIP",
        ...(error instanceof InvalidArchiveAllocation ? { judgeInfoError: error.judgeInfoError } : {})
      };
    }
  }
}
