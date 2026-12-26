import { createHash, randomUUID } from "crypto";
import fs from "fs";
import path from "path";

import { Injectable, OnModuleDestroy, OnModuleInit, Logger } from "@nestjs/common";
import { InjectDataSource } from "@nestjs/typeorm";

import { judgeInfoAllocationError, pairTestcaseFiles, resolvePairing } from "@libreoj/judge-protocol";
import { DataSource, EntityManager, In, LessThanOrEqual } from "typeorm";

import { ProblemArchivePlanEntity, ArchivePlanReceipt } from "./problem-archive-plan.entity";
import { ProblemArchiveUploadService } from "./problem-archive-upload.service";
import { ProblemEntity } from "./problem.entity";
import { ProblemFileType } from "./problem-file.entity";
import { ProblemJudgeInfoEntity } from "./problem-judge-info.entity";
import { ProblemFileService } from "./problem-file.service";
import { ProblemAccessService, ProblemPermissionType } from "./problem-access.service";
import {
  describeJudgeData,
  judgeDataDigest,
  JUDGE_DATA_REPORT_LIMIT,
  ArchiveFileChanges,
  JudgeDataFile
} from "./problem-judge-data-report";
import { judgeInfoRevision } from "./problem-judge-info-revision";
import { canonicalJson } from "./canonical-json";
import {
  ApplyTestDataZipDto,
  ArchivePairChoiceDto,
  InspectTestDataZipDto,
  TestDataZipPlanDto,
  ValidateJudgeDataDto
} from "./dto/judge-data-plan.dto";

import { ArchiveError, extractSafeZip, ExtractedArchiveFile, ZIP_LIMITS } from "../archive/safe-zip";
import { ConfigService } from "../config/config.service";
import { isTransactionConflict, transactionWithRetry } from "../database/transaction-retry";
import { FileService, hashLocalFile } from "../file/file.service";
import { UserEntity } from "../user/user.entity";
import { UserPrivilegeService, UserPrivilegeType } from "../user/user-privilege.service";
import { LockService } from "../redis/lock.service";
import { AuditLogObjectType, AuditService } from "../audit/audit.service";
import { testcasePairingOptions } from "../problem-type/common/auto-match-input-output";
import { ProblemTypeFactoryService } from "../problem-type/problem-type-factory.service";

const HOUR = 60 * 60 * 1000;

class ReviewError extends ArchiveError {
  constructor(
    code: string,
    readonly details: {
      currentRevision?: string;
      judgeInfoError?: (string | number)[];
      ambiguityCount?: number;
      largestCandidateCount?: number;
      limit?: number;
      message?: string;
    }
  ) {
    super(code);
  }
}

async function reviewResponse<T>(action: () => Promise<T>) {
  try {
    return await action();
  } catch (error) {
    if (error instanceof ReviewError) return { error: error.code, ...error.details };
    if (error instanceof ArchiveError) return { error: error.code };
    throw error;
  }
}

interface ArchiveObject {
  uuid: string;
  sha256: string;
  size: number;
  expiresAt: Date;
}

interface ArchiveContents {
  files: (ExtractedArchiveFile & JudgeDataFile)[];
  skippedFiles: string[];
}

interface CurrentData {
  problem: ProblemEntity;
  settings: ProblemJudgeInfoEntity;
  files: (JudgeDataFile & { uuid: string })[];
  revision: string;
  unlimited: boolean;
}

const resultChoices = (choices: ArchivePairChoiceDto[]) => {
  const entries = choices.map(({ input, output }) => [input, output]).sort(([a], [b]) => (a < b ? -1 : Number(a > b)));
  return createHash("sha256").update(canonicalJson(entries)).digest("hex");
};

function applyChoices(pairing: ReturnType<typeof pairTestcaseFiles>, choices: ArchivePairChoiceDto[]) {
  const required = new Map(pairing.ambiguous.map(item => [item.file, item.candidates]));
  const chosen = new Map<string, string>();
  for (const { input, output } of choices) {
    if (chosen.has(input) || !required.get(input)?.includes(output)) throw new ArchiveError("PLAN_MISMATCH");
    chosen.set(input, output);
  }
  if (chosen.size !== required.size) throw new ArchiveError("AMBIGUOUS_TESTCASES");
  return Object.fromEntries(chosen);
}

@Injectable()
export class ProblemArchivePlanService implements OnModuleInit, OnModuleDestroy {
  private cleanup: ReturnType<typeof setInterval>;
  private readonly logger = new Logger(ProblemArchivePlanService.name);

  constructor(
    @InjectDataSource() private readonly db: DataSource,
    private readonly uploads: ProblemArchiveUploadService,
    private readonly fileService: FileService,
    private readonly problemFiles: ProblemFileService,
    private readonly access: ProblemAccessService,
    private readonly privileges: UserPrivilegeService,
    private readonly types: ProblemTypeFactoryService,
    private readonly locks: LockService,
    private readonly config: ConfigService,
    private readonly audit: AuditService
  ) {}

  onModuleInit() {
    this.cleanup = setInterval(() => {
      this.expirePlans().catch(error => this.logger.error("Could not expire ZIP plans", error));
    }, HOUR / 6);
    this.cleanup.unref();
  }

  async expirePlans() {
    const repository = this.db.getRepository(ProblemArchivePlanEntity);
    const expired = LessThanOrEqual(new Date());
    const rows = await repository.find({
      select: ["id"],
      where: { expiresAt: expired },
      order: { expiresAt: "ASC" },
      take: 200
    });
    if (rows.length) await repository.delete({ id: In(rows.map(row => row.id)), expiresAt: expired });
  }

  onModuleDestroy() {
    clearInterval(this.cleanup);
  }

  private async authorize(manager: EntityManager, user: UserEntity, problemId: number, editData: boolean) {
    const problem = await manager.findOne(ProblemEntity, {
      where: { id: problemId },
      lock: { mode: "pessimistic_read" }
    });
    if (!problem) throw new ArchiveError("NO_SUCH_PROBLEM");
    const actor =
      user && (await manager.findOne(UserEntity, { where: { id: user.id }, lock: { mode: "pessimistic_read" } }));
    if (!actor || !(await this.privileges.userHasPrivilege(actor, UserPrivilegeType.ViewSite, manager)))
      throw new ArchiveError("PERMISSION_DENIED");
    const unlimited = await this.privileges.userHasPrivilege(actor, UserPrivilegeType.ManageProblem, manager);
    if (
      !(await this.access.userHasPermission(actor, problem, ProblemPermissionType.Modify, unlimited, manager)) ||
      (editData && !(await this.privileges.permissionDecision(actor, UserPrivilegeType.EditProblemData, true, manager)))
    )
      throw new ArchiveError("PERMISSION_DENIED");
    return { problem, unlimited };
  }

  private async snapshot(
    manager: EntityManager,
    user: UserEntity,
    problemId: number,
    editData: boolean
  ): Promise<CurrentData> {
    const { problem, unlimited } = await this.authorize(manager, user, problemId, editData);
    const settings = await manager.findOneOrFail(ProblemJudgeInfoEntity, {
      where: { problemId },
      lock: { mode: "pessimistic_read" }
    });
    const rows = await this.problemFiles.getProblemFiles(problem, ProblemFileType.TestData, manager);
    const revision = judgeInfoRevision(problem.type, settings, rows);
    const descriptions = await this.problemFiles.describeProblemFiles(rows, manager);
    const files: CurrentData["files"] = [];
    for (const row of descriptions) {
      let { sha256 } = row;
      if (!sha256) {
        // Pre-hash installations can preview their immutable data without updating the file registry.
        // eslint-disable-next-line no-await-in-loop -- Stream at most one historical file at a time.
        const actual = await this.fileService.hashStoredObject(row.uuid);
        if (actual.size !== row.size) throw new ArchiveError("FILE_HASH_MISMATCH");
        sha256 = actual.sha256;
      }
      files.push({ uuid: row.uuid, filename: row.filename, size: row.size, sha256 });
    }
    return { problem, unlimited, settings, revision, files };
  }

  async validate(user: UserEntity, request: ValidateJudgeDataDto) {
    return await reviewResponse(
      async () =>
        await transactionWithRetry(this.db, "SERIALIZABLE", async manager => {
          const current = await this.snapshot(manager, user, request.problemId, false);
          return {
            report: describeJudgeData(
              current.problem.type,
              request.judgeInfo ?? (current.settings.judgeInfo as Parameters<typeof describeJudgeData>[1]),
              request.submittable ?? current.settings.submittable,
              current.files,
              current.revision,
              this.types.type(current.problem.type),
              current.unlimited
            )
          };
        })
    );
  }

  /** Called inside the global extraction lease. Every read reopens the immutable, owner-bound sealed object. */
  private async contents<T>(
    user: UserEntity,
    problemId: number,
    session: string,
    work: (archive: ArchiveObject, extracted: ArchiveContents) => Promise<T>
  ) {
    return await this.uploads.withSealedArchive(user, problemId, session, async archive => {
      const base = process.env.HYHOJ_ARCHIVE_WORK_DIRECTORY || "/opt/LLMOJ/data/backend-archives";
      await fs.promises.mkdir(base, { recursive: true, mode: 0o700 });
      const workspace = await fs.promises.mkdtemp(path.join(base, "zip-"));
      try {
        const zip = path.join(workspace, "archive.zip");
        if (
          (await this.fileService.downloadFileToPath(archive.uuid, zip, ZIP_LIMITS.archiveBytes)) !== archive.size ||
          (await hashLocalFile(zip)) !== archive.sha256
        )
          throw new ArchiveError("ZIP_INTEGRITY_ERROR");
        const { files, skippedFiles } = await extractSafeZip(
          zip,
          path.join(workspace, "files"),
          {},
          undefined,
          "review"
        );
        const hashed: ArchiveContents["files"] = [];
        for (const file of files) {
          // eslint-disable-next-line no-await-in-loop -- Read bounded streams serially, including for an 8 GiB archive.
          hashed.push({ ...file, sha256: await hashLocalFile(file.path) });
        }
        return await work(archive, { files: hashed, skippedFiles });
      } finally {
        await fs.promises.rm(workspace, { recursive: true, force: true });
      }
    });
  }

  private proposal(current: CurrentData, archive: ArchiveContents, replaceExisting: boolean) {
    const byName = new Map<string, JudgeDataFile>(current.files.map(f => [f.filename.toLowerCase(), f]));
    const changes: ArchiveFileChanges = {
      added: [],
      replaced: [],
      skipped: archive.skippedFiles.map(filename => ({ filename, reason: "ARCHIVE_METADATA" })),
      renamed: []
    };
    for (const f of archive.files) {
      const old = byName.get(f.filename.toLowerCase());
      if (old && !replaceExisting) throw new ArchiveError("FILE_ALREADY_EXISTS");
      if (old) changes.replaced.push({ filename: f.filename, oldSize: old.size, size: f.size });
      else changes.added.push({ filename: f.filename, size: f.size });
      if (f.archivePath !== f.filename) changes.renamed.push({ from: f.archivePath, to: f.filename });
      byName.set(f.filename.toLowerCase(), f);
    }
    const files = [...byName.values()];
    const limits = this.config.config.resourceLimit;
    if (!current.unlimited && files.length > limits.problemTestdataFiles) throw new ArchiveError("TOO_MANY_FILES");
    if (!current.unlimited && files.reduce((sum, f) => sum + f.size, 0) > limits.problemTestdataSize)
      throw new ArchiveError("TOTAL_SIZE_TOO_LARGE");
    const options = testcasePairingOptions(current.problem.type);
    const archivePairs = pairTestcaseFiles(
      archive.files.map(f => f.filename),
      options
    );
    const info = current.settings.judgeInfo as Parameters<typeof describeJudgeData>[1];
    const pairs =
      info.subtasks == null
        ? pairTestcaseFiles(
            files.map(f => f.filename),
            options
          )
        : archivePairs;
    const report = describeJudgeData(
      current.problem.type,
      info,
      current.settings.submittable,
      files,
      current.revision,
      this.types.type(current.problem.type),
      current.unlimited,
      changes,
      pairs
    );
    if (
      info.subtasks != null &&
      (pairs.ambiguous.length > JUDGE_DATA_REPORT_LIMIT ||
        pairs.ambiguous.some(set => set.candidates.length > JUDGE_DATA_REPORT_LIMIT))
    )
      throw new ReviewError("TOO_MANY_AMBIGUOUS_TESTCASES", {
        limit: JUDGE_DATA_REPORT_LIMIT,
        ambiguityCount: pairs.ambiguous.length,
        largestCandidateCount: pairs.ambiguous.reduce((max, set) => Math.max(max, set.candidates.length), 0),
        message: "Split the ZIP into smaller archives or rename conflicting files, then inspect again."
      });
    return { report, pairs, archivePairs, options };
  }

  async inspect(user: UserEntity, request: InspectTestDataZipDto) {
    return await reviewResponse(
      async () =>
        await this.locks.lock(
          "problem-zip-extraction",
          async () =>
            await this.contents(
              user,
              request.problemId,
              request.uploadSessionId,
              async (archive, extracted) =>
                await transactionWithRetry(this.db, "SERIALIZABLE", async manager => {
                  const current = await this.snapshot(manager, user, request.problemId, true);
                  const { report } = this.proposal(current, extracted, !!request.replaceExisting);
                  const id = randomUUID();
                  const expiresAt = new Date(Math.min(Date.now() + HOUR, archive.expiresAt.getTime()));
                  if (+expiresAt <= Date.now()) throw new ArchiveError("UPLOAD_SESSION_EXPIRED");
                  await manager.insert(ProblemArchivePlanEntity, {
                    id,
                    ownerId: user.id,
                    problemId: request.problemId,
                    uploadSessionId: request.uploadSessionId,
                    archiveUuid: archive.uuid,
                    archiveSha256: archive.sha256,
                    replaceExisting: !!request.replaceExisting,
                    baseRevision: current.revision,
                    digest: report.digest,
                    expiresAt,
                    receipt: null
                  });
                  return { plan: { id, expiresAt, report } };
                })
            )
        )
    );
  }

  private async findPlan(manager: EntityManager, user: UserEntity, request: TestDataZipPlanDto, write = false) {
    const plan = await manager.findOne(ProblemArchivePlanEntity, {
      where: { id: request.planId, ownerId: user.id, problemId: request.problemId },
      lock: { mode: write ? "pessimistic_write" : "pessimistic_read" }
    });
    if (!plan || +plan.expiresAt <= Date.now()) throw new ArchiveError("PLAN_EXPIRED");
    if (plan.receipt && !("choiceDigest" in plan.receipt)) throw new ArchiveError("PLAN_MISMATCH");
    return { ...plan, receipt: plan.receipt as ArchivePlanReceipt | null };
  }

  private async lookup(user: UserEntity, request: ApplyTestDataZipDto, choiceDigest: string) {
    return await transactionWithRetry(this.db, "SERIALIZABLE", async manager => {
      await this.authorize(manager, user, request.problemId, true);
      const plan = await this.findPlan(manager, user, request);
      if (plan.digest !== request.digest || (plan.receipt && plan.receipt.choiceDigest !== choiceDigest))
        throw new ArchiveError("PLAN_MISMATCH");
      return plan;
    });
  }

  async apply(user: UserEntity, request: ApplyTestDataZipDto) {
    const choices = request.choices || [];
    const choiceDigest = resultChoices(choices);
    return await reviewResponse(async () => {
      const initial = await this.lookup(user, request, choiceDigest);
      if (initial.receipt) return initial.receipt.result;
      return await this.locks.lock("problem-zip-extraction", async () => {
        // Another request may have committed while this one waited for the extraction workspace.
        const plan = await this.lookup(user, request, choiceDigest);
        if (plan.receipt) return plan.receipt.result;
        try {
          return await this.contents(
            user,
            request.problemId,
            plan.uploadSessionId,
            async (archive, extracted) => await this.activate(user, request, plan, archive, extracted, choiceDigest)
          );
        } catch (error) {
          // A commit reply can arrive after the extraction lease changes hands. A racing approval that saw
          // the old revision must still return a receipt committed for this same digest and choice set.
          if (error instanceof ArchiveError && ["PLAN_MISMATCH", "PLAN_CONFLICT"].includes(error.code)) {
            const latest = await this.lookup(user, request, choiceDigest);
            if (latest.receipt) return latest.receipt.result;
          }
          throw error;
        }
      });
    });
  }

  private async activate(
    user: UserEntity,
    request: ApplyTestDataZipDto,
    plan: ProblemArchivePlanEntity,
    archive: ArchiveObject,
    extracted: ArchiveContents,
    choiceDigest: string
  ) {
    if (archive.uuid !== plan.archiveUuid || archive.sha256 !== plan.archiveSha256)
      throw new ArchiveError("PLAN_MISMATCH");
    const before = await transactionWithRetry(
      this.db,
      "SERIALIZABLE",
      async manager => await this.snapshot(manager, user, request.problemId, true)
    );
    if (before.revision !== plan.baseRevision)
      throw new ReviewError("PLAN_CONFLICT", { currentRevision: before.revision });
    const { report, pairs, archivePairs, options } = this.proposal(before, extracted, plan.replaceExisting);
    if (report.digest !== plan.digest) throw new ReviewError("PLAN_CONFLICT", { currentRevision: before.revision });
    const chosen = applyChoices(pairs, request.choices || []);
    const info = before.settings.judgeInfo as Parameters<typeof describeJudgeData>[1];
    // ZIP import has always preserved judge settings. Choices in the returned detection cannot silently
    // replace automatic judging with explicit subtasks or change files the setter approved.
    if (info.subtasks == null && pairs.ambiguous.length) throw new ArchiveError("EXPLICIT_TESTCASES_REQUIRED");
    if (Array.isArray(info.subtasks)) {
      const judgeInfoError = judgeInfoAllocationError(info.subtasks);
      if (judgeInfoError) throw new ReviewError("INVALID_JUDGE_INFO", { judgeInfoError });
    }
    const detectedTestcases = resolvePairing(archivePairs, chosen, options);
    let result: ArchivePlanReceipt["result"];
    await this.problemFiles
      .addProblemFilesFromDisk(
        before.problem,
        ProblemFileType.TestData,
        extracted.files.map(f => ({ ...f, expectedSha256: f.sha256 })),
        {
          replaceExisting: plan.replaceExisting,
          authorize: async () => {
            await transactionWithRetry(
              this.db,
              "READ COMMITTED",
              async manager => await this.authorize(manager, user, request.problemId, true)
            );
          },
          authorizeCommit: async (manager, problem) => {
            const permission = await this.authorize(manager, user, problem.id, true);
            const currentPlan = await this.findPlan(manager, user, request, true);
            if (currentPlan.receipt) throw new ArchiveError("PLAN_MISMATCH");
            const settings = await manager.findOneByOrFail(ProblemJudgeInfoEntity, { problemId: problem.id });
            const files = await this.problemFiles.getProblemFiles(problem, ProblemFileType.TestData, manager);
            const currentRevision = judgeInfoRevision(problem.type, settings, files);
            if (currentRevision !== plan.baseRevision) throw new ReviewError("PLAN_CONFLICT", { currentRevision });
            return { noLimit: permission.unlimited };
          },
          onRegistered: async (manager, importedFiles, afterCommit) => {
            // Record the response in the transaction that registers files and queues old data for retention.
            const files = await this.problemFiles.getProblemFiles(before.problem, ProblemFileType.TestData, manager);
            // The MariaDB filename collation can equate two distinct Unicode names. Verify the actual
            // registered names and immutable object identities against the reviewed content before committing.
            const byUuid = new Map<string, JudgeDataFile>(before.files.map(f => [f.uuid, f]));
            const incoming = new Map(extracted.files.map(f => [f.filename, f]));
            for (const f of importedFiles) byUuid.set(f.uuid, incoming.get(f.filename));
            const installed = files.map(({ uuid, filename }) => {
              const bytes = byUuid.get(uuid);
              if (!bytes) throw new ArchiveError("ZIP_INTEGRITY_ERROR");
              return { filename, size: bytes.size, sha256: bytes.sha256 };
            });
            const digest = judgeDataDigest(before.problem.type, before.settings.judgeInfo, installed);
            if (digest !== report.digest) throw new ArchiveError("ZIP_FILENAME_CONFLICT");
            const registered = {
              importedFiles,
              detectedTestcases,
              nameMap: extracted.files.map(({ archivePath, filename }) => ({ archivePath, filename })),
              skippedFiles: extracted.skippedFiles,
              judgeInfoRevision: judgeInfoRevision(before.problem.type, before.settings, files),
              digest
            };
            await manager.update(ProblemArchivePlanEntity, plan.id, {
              receipt: { choiceDigest, result: registered },
              expiresAt: new Date(Date.now() + 24 * HOUR)
            });
            afterCommit(() => {
              result = registered;
            });
          }
        }
      )
      .catch(async error => {
        const cause = error?.driverError ?? error;
        if (cause?.code === "ER_DUP_ENTRY") throw new ArchiveError("ZIP_FILENAME_CONFLICT");
        if (isTransactionConflict(error)) {
          // A competing writer may have won while our file transaction waited for a locking read.
          const current = await transactionWithRetry(
            this.db,
            "SERIALIZABLE",
            async manager => await this.snapshot(manager, user, request.problemId, true)
          );
          if (current.revision !== plan.baseRevision)
            throw new ReviewError("PLAN_CONFLICT", { currentRevision: current.revision });
        }
        throw error;
      });
    await this.audit.log("problem.upload_file", AuditLogObjectType.Problem, before.problem.id, {
      type: ProblemFileType.TestData,
      archive: true,
      planId: plan.id,
      fileCount: result.importedFiles.length,
      size: result.importedFiles.reduce((sum, f) => sum + f.size, 0)
    });
    return result;
  }

  async discard(user: UserEntity, request: TestDataZipPlanDto) {
    return await reviewResponse(
      async () =>
        await transactionWithRetry(this.db, "SERIALIZABLE", async manager => {
          await this.authorize(manager, user, request.problemId, true);
          const plan = await this.findPlan(manager, user, request, true);
          if (!plan.receipt) await manager.delete(ProblemArchivePlanEntity, plan.id);
          return {};
        })
    );
  }
}
