import { randomUUID } from "crypto";

import type { EntityManager } from "typeorm";

import type { AiAttachment } from "./ai-attachment";
import { checkedSelection, selectedAttachments, withAttachment, type Material } from "./ai-attachment-review";
import { resolveAiImportType } from "./ai-import-type";
import type { AiJobEntity } from "./ai.entity";
import { AiError } from "./ai.types";
import type { AiArtifactPublisher, AiProblemSnapshot } from "./ai-artifact-publisher.service";
import type { AiJobCoordinator } from "./ai-job-coordinator.service";

import type { FileService } from "../file/file.service";
import { ProblemFileType } from "../problem/problem-file.entity";
import type { ProblemFileService } from "../problem/problem-file.service";
import { ProblemEntity, ProblemType } from "../problem/problem.entity";
import type { UserEntity } from "../user/user.entity";
import { UserPrivilegeService, UserPrivilegeType } from "../user/user-privilege.service";

export async function installImportFiles(
  job: AiJobEntity,
  user: UserEntity,
  problem: ProblemEntity,
  snapshot: AiProblemSnapshot,
  attachment: AiAttachment,
  {
    files,
    problemFiles,
    privileges,
    coordinator,
    publisher
  }: {
    files: FileService;
    problemFiles: ProblemFileService;
    privileges: UserPrivilegeService;
    coordinator: AiJobCoordinator;
    publisher: AiArtifactPublisher;
  }
) {
  const type = resolveAiImportType(job.input.markdown || "", undefined, job.input.problemType);
  const install = async (material: Material) => {
    const { review, pairs, original } = material;
    const selection = checkedSelection(review, job.input.attachmentSelection);
    if (
      (selection.publicFileIds.length && problem.type !== type) ||
      (job.state.attachmentDigest && job.state.attachmentDigest !== review.digest)
    )
      throw new AiError("ATTACHMENT_REVIEW_CHANGED");
    const released = await selectedAttachments(material, selection);
    const headerNames = new Set(
      released.files.filter(file => /\.(?:h|hpp)$/.test(file.filename)).map(file => file.filename.toLowerCase())
    );
    const options = (flag: string) => ({
      authorize: async () => {
        await coordinator.assertImportAuthorization(job);
      },
      noLimit: async (manager?: EntityManager) =>
        await privileges.userHasPrivilege(
          await coordinator.assertJob(job, manager),
          UserPrivilegeType.ManageProblem,
          manager
        ),
      onRegistered: async (manager: EntityManager) => {
        if (flag === "attachmentOriginalDone")
          await manager.update(ProblemEntity, problem.id, { privateTestData: true });
        await coordinator.saveInTransaction(manager, job, {
          state: { ...job.state, attachmentDigest: review.digest, [flag]: true }
        });
      },
      authorizeCommit: async (manager: EntityManager, current: ProblemEntity) => {
        await publisher.authorizeProblemCommit(job, snapshot, manager, current);
        await coordinator.assertImportAuthorization(job, manager);
        if (flag === "attachmentAdditionalDone" && headerNames.size) {
          // Registration already checks other downloads. Check private files under the same lock.
          const data = await problemFiles.getProblemFiles(current, ProblemFileType.TestData, manager);
          if (data.some(file => headerNames.has(file.filename.toLowerCase()))) throw new AiError("FILE_ALREADY_EXISTS");
        }
      }
    });
    job.state.attachmentDigest = review.digest;
    if (!job.state.attachmentOriginalDone) {
      await problemFiles.addProblemFilesFromDisk(
        problem,
        ProblemFileType.TestData,
        [{ ...original, filename: `sample-managed-${randomUUID()}-original.zip` }],
        options("attachmentOriginalDone")
      );
      job.state.attachmentOriginalDone = true;
    }
    if (!job.state.attachmentAdditionalDone && released.files.length) {
      await problemFiles.addProblemFilesFromDisk(
        problem,
        ProblemFileType.AdditionalFile,
        released.files,
        options("attachmentAdditionalDone")
      );
      job.state.attachmentAdditionalDone = true;
    }
    if (!job.state.attachmentHiddenDone) {
      if (pairs.length && problem.type === ProblemType.Traditional)
        await problemFiles.installHiddenSamples(problem, material.files, pairs, options("attachmentHiddenDone"));
      if (pairs.length && problem.type !== ProblemType.Traditional)
        job.state.warnings = [
          ...new Set([...(job.state.warnings || []), "PROTOCOL_ATTACHMENT_SAMPLES_NOT_APPLICABLE"])
        ];
      job.state.attachmentHiddenDone = true;
    }
    job.state.attachmentContext = { digest: review.digest, headers: released.headers };
    if (job.input.attachmentArchive) await coordinator.finishAttachment(job);
    else job.state.attachmentInstalled = true;
    await coordinator.checkpoint(job, "import", job.progress);
    await coordinator.recordAiAudit(user, "attachment.import", job, {
      fileCount: material.files.length,
      sampleCount: pairs.length,
      publicFileCount: released.files.length
    });
    files.discardUploads([attachment.uuid]).catch(() => undefined);
  };
  await withAttachment(files, attachment, type, install, job.input.attachmentArchive);
}
