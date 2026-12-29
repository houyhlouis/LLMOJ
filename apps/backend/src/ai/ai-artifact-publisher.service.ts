import { randomUUID, createHash } from "crypto";

import { promises as fs, createReadStream } from "fs";

import path from "path";

import { Injectable } from "@nestjs/common";
import { InjectDataSource } from "@nestjs/typeorm";

import { DataSource, EntityManager } from "typeorm";

import { checkStatement } from "./graph/authoring";
import { aiSite } from "./configuration/site";

import { automaticAllocationSnapshot } from "./ai-allocation-review";

import { AiJobEntity } from "./ai.entity";
import { AiError } from "./ai.types";
import { publicHeaderSources } from "./ai-testdata-plan";

import { AiJobCoordinator } from "./ai-job-coordinator.service";

import type { ProblemJudgeInfoCommunication } from "../problem-type/types/communication/problem-judge-info.interface";
import type { ProblemJudgeInfoInteraction } from "../problem-type/types/interaction/problem-judge-info.interface";

import { UserEntity } from "../user/user.entity";
import { UserPrivilegeService, UserPrivilegeType } from "../user/user-privilege.service";
import { statementSnapshot, StatementEdit } from "../problem/problem-statement";
import { ProblemStatementRevisionEntity } from "../problem/problem-statement-revision.entity";
import { ProblemService } from "../problem/problem.service";
import { ProblemAccessService, ProblemPermissionType } from "../problem/problem-access.service";
import { ProblemFileService } from "../problem/problem-file.service";
import { ProblemTagService } from "../problem/problem-tag.service";
import { ProblemEntity } from "../problem/problem.entity";
import { isTransactionConflict } from "../database/transaction-retry";
import { FileService } from "../file/file.service";
import { ProblemFileType } from "../problem/problem-file.entity";
import { ProblemJudgeInfoTraditional } from "../problem-type/types/traditional/problem-judge-info.interface";

import { ArchiveError } from "../archive/safe-zip";
import { ProblemJudgeInfoEntity } from "../problem/problem-judge-info.entity";

export type AiProblemSnapshot = Awaited<ReturnType<AiArtifactPublisher["snapshot"]>>;

/**
 * Publishes what AI jobs make to a problem: statements, tags, test data, judge info and public headers. A job works
 * from a snapshot of the problem; each publication checks, in the same transaction and under the same locks, that
 * the problem still matches the snapshot and that the job and its owner's permissions are still current.
 */
@Injectable()
export class AiArtifactPublisher {
  constructor(
    @InjectDataSource() private readonly db: DataSource,
    private readonly privileges: UserPrivilegeService,
    private readonly problems: ProblemService,
    private readonly problemAccess: ProblemAccessService,
    private readonly problemFiles: ProblemFileService,
    private readonly problemTags: ProblemTagService,
    private readonly files: FileService,
    private readonly coordinator: AiJobCoordinator
  ) {}

  async snapshot(problem: ProblemEntity, manager?: EntityManager) {
    if (manager) return await this.readSnapshot(problem, manager);
    return await this.db.transaction("REPEATABLE READ", async transaction => {
      const current = await transaction.findOneBy(ProblemEntity, { id: problem.id });
      if (!current) throw new AiError("PROBLEM_CHANGED_DURING_AI");
      return await this.readSnapshot(current, transaction);
    });
  }

  private async readSnapshot(problem: ProblemEntity, manager: EntityManager) {
    const [judgeInfo, submittable] = await this.problems.getProblemJudgeInfo(problem, manager);
    const statements = await this.problems.getProblemAllLocalizedContents(problem, manager);
    const samples = await this.problems.getProblemSamples(problem, manager);
    const tagIds = (await this.problemTags.getProblemTagIdsByProblem(problem, manager)).sort((a, b) => a - b);
    const row = await manager.findOneBy(ProblemStatementRevisionEntity, { problemId: problem.id });
    const { revision: statementRevision } = statementSnapshot(
      {
        localizedContents: statements,
        samples,
        problemTagIds: tagIds,
        difficulty: problem.difficulty,
        originalProblem: problem.originalProblem
      },
      row
    );
    return {
      id: problem.id,
      type: problem.type,
      ownerId: problem.ownerId,
      isPublic: problem.isPublic,
      difficulty: problem.difficulty,
      originalProblem: problem.originalProblem,
      originalProblemTitle: problem.originalProblemTitle,
      statements,
      samples,
      statementRevision,
      judgeInfo: judgeInfo as Partial<ProblemJudgeInfoTraditional> & {
        interactor?: ProblemJudgeInfoInteraction["interactor"];
        manager?: ProblemJudgeInfoCommunication["manager"];
        communicationMode?: ProblemJudgeInfoCommunication["communicationMode"];
        grader?: ProblemJudgeInfoCommunication["grader"];
      },
      submittable,
      tagIds
    };
  }

  problemSnapshotFingerprint(snapshot: AiProblemSnapshot): string {
    return createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
  }

  async assertSnapshot(job: AiJobEntity, snapshot: AiProblemSnapshot) {
    const user = await this.coordinator.assertJob(job);
    const current = await this.snapshot(await this.coordinator.editable(user, job.problemId));
    if (this.problemSnapshotFingerprint(current) !== this.problemSnapshotFingerprint(snapshot))
      throw new AiError("PROBLEM_CHANGED_DURING_AI");
    return user;
  }

  async authorizeProblemCommit(
    job: AiJobEntity,
    snapshot: AiProblemSnapshot,
    manager: EntityManager,
    problem: ProblemEntity
  ) {
    // Current, locking permission reads share the save transaction with the job
    // and problem locks. An earlier external check cannot authorize this commit.
    if (!problem) throw new AiError("PROBLEM_CHANGED_DURING_AI");
    const user = await this.coordinator.assertJob(job, manager, problem);
    const current = await this.snapshot(problem, manager);
    if (this.problemSnapshotFingerprint(current) !== this.problemSnapshotFingerprint(snapshot))
      throw new AiError("PROBLEM_CHANGED_DURING_AI");
    return user;
  }

  async authorizeTestdataCommit(
    job: AiJobEntity,
    snapshot: AiProblemSnapshot,
    manager: EntityManager,
    problem: ProblemEntity
  ) {
    await this.authorizeProblemCommit(job, snapshot, manager, problem);
    checkStatement(job, snapshot);
    if (
      (job.state.provenanceRequired || aiSite().provenance) &&
      job.state.workflow?.provenance?.status !== "verified"
    ) {
      if (job.state.workflow)
        job.state.workflow.blocking = {
          kind: "provenance_policy",
          status: job.state.workflow.provenance?.status || "not_attempted"
        };
      throw new AiError("AI_PROVENANCE_POLICY");
    }
    if (job.state.allocationBaseline && !Array.isArray(snapshot.judgeInfo.subtasks)) {
      const current = automaticAllocationSnapshot(
        snapshot.judgeInfo,
        await this.problemFiles.getProblemFiles(problem, ProblemFileType.TestData, manager),
        problem.type !== "Traditional"
      );
      if (current.digest !== job.state.allocationBaseline) throw new AiError("PROBLEM_CHANGED_DURING_AI");
    }
  }

  async lockProblemCommit(job: AiJobEntity, snapshot: AiProblemSnapshot, manager: EntityManager) {
    // Keep the lock order shared with statement and testdata publication.
    const problem = await manager.findOne(ProblemEntity, {
      where: { id: job.problemId },
      lock: { mode: "pessimistic_write" }
    });
    await manager.findOne(ProblemJudgeInfoEntity, {
      where: { problemId: job.problemId },
      lock: { mode: "pessimistic_write" }
    });
    const user = await this.authorizeProblemCommit(job, snapshot, manager, problem);
    return { problem, user };
  }

  async applyStatement(
    job: AiJobEntity,
    snapshot: AiProblemSnapshot,
    manager: EntityManager,
    problem: ProblemEntity,
    patch: Partial<StatementEdit>,
    sourceTitle?: string
  ) {
    const result = await this.problems.applyStatement(
      manager,
      problem,
      {
        localizedContents: snapshot.statements.map(({ locale }) => ({ locale })),
        problemTagIds: snapshot.tagIds,
        ...patch,
        revision: snapshot.statementRevision
      },
      job.ownerId,
      sourceTitle
    );
    if (!result.revision) throw new AiError("PROBLEM_CHANGED_DURING_AI");
    return result.revision;
  }

  async commitProblem<T>(
    job: AiJobEntity,
    snapshot: AiProblemSnapshot,
    write: (manager: EntityManager, problem: ProblemEntity, user: UserEntity) => Promise<T>
  ) {
    // SERIALIZABLE catalog reads can deadlock when two independent jobs insert
    // new tags. Retry only the rolled-back database work, rechecking the job,
    // current permissions and snapshot each time; the paid model call is outside.
    for (let attempt = 0; ; attempt++) {
      try {
        // eslint-disable-next-line no-await-in-loop -- Each step depends on prior results, cancellation checks, or retry state.
        return await this.db.transaction("SERIALIZABLE", async manager => {
          const { problem, user } = await this.lockProblemCommit(job, snapshot, manager);
          return await write(manager, problem, user);
        });
      } catch (error) {
        const cause = error?.driverError || error;
        const retryable =
          isTransactionConflict(error) ||
          cause?.code === "ER_LOCK_WAIT_TIMEOUT" ||
          cause?.errno === 1205 ||
          cause?.sqlState === "40001";
        if (!retryable || attempt >= 4) throw error;
        // eslint-disable-next-line no-await-in-loop -- Each step depends on prior results, cancellation checks, or retry state.
        await new Promise(resolve => setTimeout(resolve, 25 * (attempt + 1) + Math.floor(Math.random() * 25)));
      }
    }
  }

  async publishProtocolHeaders(job: AiJobEntity, problem: ProblemEntity, snapshot: AiProblemSnapshot): Promise<void> {
    const sources = job.state.protocolExtraSourceFiles || {};
    if (!Object.keys(sources).length) return;
    const authorize = async () => {
      const current = await this.assertSnapshot(job, snapshot);
      if (!(await this.problemAccess.userHasPermission(current, problem, ProblemPermissionType.Modify)))
        throw new AiError("PERMISSION_DENIED");
    };
    await authorize();
    const existing = await this.problemFiles.getProblemFiles(problem, ProblemFileType.AdditionalFile);
    const selected = publicHeaderSources(sources, job.state.protocolPublicHeaderNames || [], snapshot, existing);
    if (!selected.length) return;
    const root = process.env.HYHOJ_AI_SAMPLE_INPUTS_DIR || "/opt/LLMOJ/data/ai-sample-inputs";
    await fs.mkdir(root, { recursive: true, mode: 0o700 });
    const directory = await fs.mkdtemp(path.join(root, ".public-headers-"));
    try {
      const pending: Array<{ filename: string; path: string; size: number; expectedSha256: string }> = [];
      for (const { filename, data: source } of selected) {
        const old = existing.find(file => file.filename.toLowerCase() === filename.toLowerCase());
        if (old) {
          // Never silently replace a public API. Case-only clashes are also ambiguous to downloaders.
          if (old.filename !== filename) throw new AiError("FILE_ALREADY_EXISTS");
          const target = path.join(directory, randomUUID());
          // eslint-disable-next-line no-await-in-loop -- Each step depends on prior results, cancellation checks, or retry state.
          await this.files.downloadFileToPath(old.uuid, target, 256 * 1024);
          // eslint-disable-next-line no-await-in-loop -- Each step depends on prior results, cancellation checks, or retry state.
          if (!(await fs.readFile(target)).equals(Buffer.from(source))) throw new AiError("FILE_ALREADY_EXISTS");
          continue;
        }
        const target = path.join(directory, filename);
        // eslint-disable-next-line no-await-in-loop -- Each step depends on prior results, cancellation checks, or retry state.
        await fs.writeFile(target, source, { mode: 0o600 });
        pending.push({
          filename,
          path: target,
          size: Buffer.byteLength(source),
          expectedSha256: createHash("sha256").update(source).digest("hex")
        });
      }
      await authorize();
      if (pending.length)
        await this.problemFiles.addProblemFilesFromDisk(problem, ProblemFileType.AdditionalFile, pending, {
          authorize,
          authorizeCommit: async (manager, currentProblem) => {
            await this.authorizeProblemCommit(job, snapshot, manager, currentProblem);
          },
          replaceExisting: false,
          noLimit: async manager =>
            await this.privileges.userHasPrivilege(
              await this.coordinator.assertJob(job, manager),
              UserPrivilegeType.ManageProblem,
              manager
            )
        });
    } catch (error) {
      if (error instanceof ArchiveError) throw new AiError(error.code);
      throw error;
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  }

  async putFile(
    problem: ProblemEntity,
    filename: string,
    data: string | Buffer,
    size: number,
    expectedSha256?: string
  ) {
    const started = Date.now();
    if (!expectedSha256) {
      const hash = createHash("sha256");
      if (typeof data === "string") {
        for await (const chunk of createReadStream(data)) hash.update(chunk);
      } else hash.update(data);
      expectedSha256 = hash.digest("hex");
    }
    if (!/^[a-f0-9]{64}$/.test(expectedSha256)) throw new AiError("INVALID_SANDBOX_FILE");
    const upload = await this.files.storeUpload(data);
    if (upload.size !== size) {
      await this.files.discardUploads([upload.uuid]);
      throw new AiError("UPLOAD_GENERATED_FILE_FAILED", "the file changed while it was stored");
    }
    const result = await (async () => {
      try {
        return await this.problemFiles.addProblemFile(
          problem,
          ProblemFileType.TestData,
          upload,
          filename,
          true,
          undefined,
          expectedSha256
        );
      } catch (error) {
        if (["FILE_HASH_MISMATCH", "FILE_SIZE_MISMATCH", "FILE_CHANGED_DURING_UPLOAD"].includes(error?.message)) {
          await this.files.discardUploads([upload.uuid]).catch(() => undefined);
          throw new AiError(error.message);
        }
        throw error;
      }
    })();
    if (result) {
      await this.files.discardUploads([upload.uuid]);
      throw new AiError(
        "UPLOAD_GENERATED_FILE_FAILED",
        typeof result === "string" ? result : "unexpected upload response"
      );
    }
    return { bytes: size, elapsedMs: Math.max(0, Date.now() - started) };
  }
}
